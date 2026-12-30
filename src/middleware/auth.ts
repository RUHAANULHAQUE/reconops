import type { Request, Response, NextFunction } from 'express';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { and, eq, isNull } from 'drizzle-orm';
import { adminAuth } from '../lib/firebase-admin.ts';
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
}

export interface AuthRequest extends Request {
  user?: DecodedIdToken;
  dbUser?: DbUserRecord;
}

export interface AccessPolicyInput {
  email: string;
  existingRole?: UserRole | null;
  invitedRole?: UserRole | null;
  allowedDomains: string[];
  bootstrapAdminEmail?: string;
}

export type AccessPolicyDecision =
  | { allowed: true; role: UserRole; source: 'existing' | 'bootstrap_admin' | 'invite_list' | 'domain_allowlist' }
  | { allowed: false; reason: string };

/**
 * Pure, unit-testable Access Control evaluator (Audit Item #14):
 * - No hardcoded emails in source; BOOTSTRAP_ADMIN_EMAIL is env-only
 * - No uncontrolled first-user admin takeover
 * - Enforces Corporate Email Domain Allowlist + Admin Invite Allowlist
 */
export function evaluateUserAccessPolicy(input: AccessPolicyInput): AccessPolicyDecision {
  const email = input.email.trim().toLowerCase();
  if (!email || !email.includes('@')) {
    return { allowed: false, reason: 'Invalid or missing verified email address.' };
  }

  if (input.existingRole) {
    return { allowed: true, role: input.existingRole, source: 'existing' };
  }

  const bootstrap = (input.bootstrapAdminEmail ?? '').trim().toLowerCase();
  if (bootstrap && email === bootstrap) {
    return { allowed: true, role: 'admin', source: 'bootstrap_admin' };
  }

  if (input.invitedRole) {
    return { allowed: true, role: input.invitedRole, source: 'invite_list' };
  }

  const domain = email.split('@')[1] ?? '';
  const normalizedDomains = input.allowedDomains
    .map((d) => d.trim().toLowerCase().replace(/^@/, ''))
    .filter(Boolean);

  if (normalizedDomains.length > 0 && normalizedDomains.includes(domain)) {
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

export function getRequestMeta(req?: Request): { ipAddress: string | null; userAgent: string | null } {
  if (!req) return { ipAddress: null, userAgent: null };
  const forwarded = req.headers['x-forwarded-for'];
  const ip = Array.isArray(forwarded)
    ? forwarded[0]
    : typeof forwarded === 'string'
      ? forwarded.split(',')[0].trim()
      : req.ip ?? null;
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
    const activeInvites = email
      ? await db
          .select()
          .from(invitedUsers)
          .where(and(eq(invitedUsers.email, email), isNull(invitedUsers.revokedAt)))
          .limit(1)
      : [];

    const decision = evaluateUserAccessPolicy({
      email,
      existingRole: existing.length > 0 ? (existing[0].role as UserRole) : null,
      invitedRole: activeInvites.length > 0 ? (activeInvites[0].role as UserRole) : null,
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

    // Audit Item #18: Explicitly audit every user provisioning event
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
    const decoded = await adminAuth.verifyIdToken(token);
    req.user = decoded;
    req.dbUser = await syncAuthenticatedUser(decoded, req);
    next();
  } catch (error) {
    if (error instanceof AccessDeniedError) {
      res.status(403).json({ error: error.message });
      return;
    }
    console.error('Auth verification or user sync failed:', error);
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
