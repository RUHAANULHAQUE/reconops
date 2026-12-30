import type { Request, Response, NextFunction } from 'express';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { eq } from 'drizzle-orm';
import { adminAuth, hasFirebaseServiceAccount } from '../lib/firebase-admin.ts';
import { db } from '../db/index.ts';
import { invitedUsers, users } from '../db/schema.ts';
import { appendAuditLog } from '../db/repository.ts';

export type UserRole = 'analyst' | 'finance_manager' | 'admin';

export interface DbUserRecord {
  id: number;
  uid: string;
  email: string;
  displayName: string;
  role: UserRole;
  disabledAt?: string | null;
}

export interface AuthRequest extends Request {
  user?: DecodedIdToken;
  dbUser?: DbUserRecord;
}

export interface AccessPolicyInput {
  email: string;
  existingRole?: UserRole | null;
  invitedRole?: UserRole | null;
  disabledAt?: Date | string | null;
  inviteRevokedAt?: Date | string | null;
  allowedDomains: string[];
  bootstrapAdminEmail?: string;
}

export type AccessPolicyDecision =
  | { allowed: true; role: UserRole; source: 'existing' | 'bootstrap_admin' | 'invite_list' | 'domain_allowlist' }
  | { allowed: false; reason: string };

/**
 * Pure, unit-testable Access Control & Instant Offboarding evaluator (Audit #20):
 * 1. Explicitly disabled/offboarded users are denied immediately (even if previously provisioned)
 * 2. Revoked invitations are denied BEFORE checking `existingRole`
 * 3. No hardcoded emails in source; BOOTSTRAP_ADMIN_EMAIL is env-only
 * 4. Enforces Corporate Email Domain Allowlist + Admin Invite Allowlist
 */
export function evaluateUserAccessPolicy(input: AccessPolicyInput): AccessPolicyDecision {
  const email = input.email.trim().toLowerCase();
  if (!email || !email.includes('@')) {
    return { allowed: false, reason: 'Invalid or missing verified email address.' };
  }

  const bootstrap = (input.bootstrapAdminEmail ?? '').trim().toLowerCase();
  const isBootstrap = Boolean(bootstrap && email === bootstrap);

  // Audit #20: Check explicit disablement and invite revocation BEFORE existingRole!
  if (input.disabledAt) {
    return {
      allowed: false,
      reason: `Access revoked: Account ${email} has been disabled/offboarded by an administrator.`,
    };
  }

  if (input.inviteRevokedAt && !isBootstrap) {
    return {
      allowed: false,
      reason: `Access revoked: Invitation for ${email} was revoked by an administrator.`,
    };
  }

  const domain = email.split('@')[1] ?? '';
  const normalizedDomains = input.allowedDomains
    .map((d) => d.trim().toLowerCase().replace(/^@/, ''))
    .filter(Boolean);
  const isAllowedDomain = normalizedDomains.length > 0 && normalizedDomains.includes(domain);

  if (input.existingRole) {
    // Ensure existing users still satisfy domain/invite/bootstrap policy unless open-domain admin-provisioned
    if (isBootstrap || input.invitedRole || isAllowedDomain || normalizedDomains.length === 0) {
      return { allowed: true, role: input.existingRole, source: 'existing' };
    }
    return {
      allowed: false,
      reason: `Access denied for ${email}. Account domain is no longer in ALLOWED_EMAIL_DOMAINS and no active invite exists.`,
    };
  }

  if (isBootstrap) {
    return { allowed: true, role: 'admin', source: 'bootstrap_admin' };
  }

  if (input.invitedRole) {
    return { allowed: true, role: input.invitedRole, source: 'invite_list' };
  }

  if (isAllowedDomain) {
    return { allowed: true, role: 'analyst', source: 'domain_allowlist' };
  }

  return {
    allowed: false,
    reason: `Access denied for ${email}. Account must belong to an authorized domain (ALLOWED_EMAIL_DOMAINS) or be pre-invited by an Admin (\`users invite\`).`,
  };
}

export function getAllowedEmailDomains(): string[] {
  const raw = process.env['ALLOWED_EMAIL_DOMAINS'] ?? '';
  return raw
    .split(',')
    .map((s) => s.trim().toLowerCase().replace(/^@/, ''))
    .filter((d) => d.includes('.'));
}

/**
 * Audit #22: Rely exclusively on Express's `req.ip` (governed by bounded `trust proxy` hop count)
 * rather than blindly trusting spoofable `x-forwarded-for` headers.
 */
export function getRequestMeta(req?: Request): { ipAddress: string | null; userAgent: string | null } {
  if (!req) return { ipAddress: null, userAgent: null };
  const ip = req.ip || req.socket?.remoteAddress || null;
  const ua = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'].slice(0, 240) : null;
  return { ipAddress: ip, userAgent: ua };
}

export class AccessDeniedError extends Error {
  statusCode = 403;
  constructor(message: string) {
    super(message);
    this.name = 'AccessDeniedError';
  }
}

export async function syncAuthenticatedUser(
  decoded: DecodedIdToken,
  req?: Request,
): Promise<DbUserRecord> {
  const meta = getRequestMeta(req);
  const email = (decoded.email ?? '').trim().toLowerCase();
  const displayName = decoded.name ?? (email ? email.split('@')[0] : 'operator');

  try {
    const existing = await db.select().from(users).where(eq(users.uid, decoded.uid)).limit(1);
    const inviteRows = email
      ? await db.select().from(invitedUsers).where(eq(invitedUsers.email, email)).limit(1)
      : [];
    const inviteRow = inviteRows[0] ?? null;

    const decision = evaluateUserAccessPolicy({
      email,
      existingRole: existing.length > 0 ? (existing[0].role as UserRole) : null,
      disabledAt: existing[0]?.disabledAt ?? null,
      invitedRole: inviteRow && !inviteRow.revokedAt ? (inviteRow.role as UserRole) : null,
      inviteRevokedAt: inviteRow?.revokedAt ?? null,
      allowedDomains: getAllowedEmailDomains(),
      bootstrapAdminEmail: process.env['BOOTSTRAP_ADMIN_EMAIL'],
    });

    if (!decision.allowed) {
      await appendAuditLog({
        actor: { uid: decoded.uid, email: email || 'unknown', role: 'analyst' },
        action: 'LOGIN_DENIED',
        target: email || decoded.uid,
        details: decision.reason,
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      }).catch(() => {});
      throw new AccessDeniedError(decision.reason);
    }

    if (existing.length > 0) {
      const [updated] = await db
        .update(users)
        .set({ email, displayName })
        .where(eq(users.uid, decoded.uid))
        .returning();
      return {
        id: updated.id,
        uid: updated.uid,
        email: updated.email,
        displayName: updated.displayName,
        role: updated.role as UserRole,
        disabledAt: updated.disabledAt ? updated.disabledAt.toISOString() : null,
      };
    }

    const [inserted] = await db
      .insert(users)
      .values({
        uid: decoded.uid,
        email,
        displayName,
        role: decision.role,
      })
      .onConflictDoUpdate({
        target: users.uid,
        set: { email, displayName },
      })
      .returning();

    await appendAuditLog({
      actor: { uid: inserted.uid, email: inserted.email, role: inserted.role as UserRole },
      action: 'USER_PROVISIONED',
      target: inserted.email,
      details: `Provisioned role=${inserted.role} via ${decision.source}`,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      afterJson: { email: inserted.email, role: inserted.role, source: decision.source },
    });

    return {
      id: inserted.id,
      uid: inserted.uid,
      email: inserted.email,
      displayName: inserted.displayName,
      role: inserted.role as UserRole,
      disabledAt: inserted.disabledAt ? inserted.disabledAt.toISOString() : null,
    };
  } catch (error) {
    if (error instanceof AccessDeniedError) throw error;
    console.error('Database user synchronization failed:', error);
    throw new Error('Database query failed. Please try again later.', { cause: error });
  }
}

export const requireAuth = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Unauthorized: Missing Bearer token. Run `login` first.' });
    return;
  }

  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) {
    res.status(401).json({ error: 'Unauthorized: Empty Bearer token.' });
    return;
  }

  try {
    // Audit #20: Cryptographically verify ID token (RS256 signature, iss, aud, exp).
    // Only invoke Firebase Identity Toolkit `checkRevoked=true` when a Firebase service account
    // is configured; otherwise Cloud Run ADC fails with 403 SERVICE_DISABLED on the host project.
    // Instant offboarding is ALWAYS enforced on every request via PostgreSQL `users.disabled_at`
    // and `invited_users.revoked_at` inside `syncAuthenticatedUser` below.
    let decoded: DecodedIdToken;
    if (hasFirebaseServiceAccount) {
      try {
        decoded = await adminAuth.verifyIdToken(token, true);
      } catch (err) {
        const errCode = (err as { code?: string })?.code ?? '';
        if (errCode === 'auth/internal-error') {
          console.warn('[Auth] Identity Toolkit checkRevoked unavailable; falling back to local JWKS + DB revocation check.');
          decoded = await adminAuth.verifyIdToken(token, false);
        } else {
          throw err;
        }
      }
    } else {
      decoded = await adminAuth.verifyIdToken(token, false);
    }
    req.user = decoded;
    req.dbUser = await syncAuthenticatedUser(decoded, req);
    next();
  } catch (error) {
    if (error instanceof AccessDeniedError) {
      res.status(403).json({ error: error.message });
      return;
    }
    console.error('Auth verification or user sync failed:', error);
    const code = (error as { code?: string })?.code ?? '';
    if (code === 'auth/id-token-revoked') {
      res.status(401).json({ error: 'Unauthorized: Session was revoked by an administrator. Please re-authenticate.' });
      return;
    }
    const msg =
      error instanceof Error && error.message.includes('Database query failed')
        ? error.message
        : 'Unauthorized: Invalid or expired Firebase ID token.';
    res.status(msg.includes('Database') ? 500 : 401).json({ error: msg });
  }
};

export function requireRole(allowed: UserRole[]) {
  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    const role = req.dbUser?.role;
    if (!role || !allowed.includes(role)) {
      res.status(403).json({
        error: `Forbidden: Requires role [${allowed.join(' | ')}]. Current role: ${role ?? 'none'}.`,
      });
      return;
    }
    next();
  };
}
