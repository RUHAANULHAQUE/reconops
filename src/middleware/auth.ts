import type { Request, Response, NextFunction } from 'express';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { count, eq } from 'drizzle-orm';
import { adminAuth } from '../lib/firebase-admin.ts';
import { db } from '../db/index.ts';
import { users } from '../db/schema.ts';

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

const BOOTSTRAP_ADMIN_EMAIL = 'ruhaanonly@gmail.com';

export async function syncAuthenticatedUser(decoded: DecodedIdToken): Promise<DbUserRecord> {
  try {
    const email = (decoded.email ?? `${decoded.uid}@unknown.local`).toLowerCase();
    const displayName = decoded.name ?? email.split('@')[0] ?? 'operator';

    const existing = await db.select().from(users).where(eq(users.uid, decoded.uid)).limit(1);
    if (existing.length > 0) {
      const updated = await db
        .update(users)
        .set({ email, displayName })
        .where(eq(users.uid, decoded.uid))
        .returning();
      const row = updated[0];
      return {
        id: row.id,
        uid: row.uid,
        email: row.email,
        displayName: row.displayName,
        role: row.role as UserRole,
      };
    }

    const totalUsersResult = await db.select({ total: count() }).from(users);
    const totalUsers = Number(totalUsersResult[0]?.total ?? 0);
    const initialRole: UserRole =
      totalUsers === 0 || email === BOOTSTRAP_ADMIN_EMAIL ? 'admin' : 'analyst';

    const inserted = await db
      .insert(users)
      .values({
        uid: decoded.uid,
        email,
        displayName,
        role: initialRole,
      })
      .onConflictDoUpdate({
        target: users.uid,
        set: { email, displayName },
      })
      .returning();

    const row = inserted[0];
    return {
      id: row.id,
      uid: row.uid,
      email: row.email,
      displayName: row.displayName,
      role: row.role as UserRole,
    };
  } catch (error) {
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
    req.dbUser = await syncAuthenticatedUser(decoded);
    next();
  } catch (error) {
    console.error('Auth verification or user sync failed:', error);
    const msg = error instanceof Error && error.message.includes('Database query failed')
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
