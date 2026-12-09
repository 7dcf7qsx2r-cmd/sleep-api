import type { Context, Next } from 'hono';
import { verifyToken, type AuthPayload } from '../lib/jwt.js';
import { query } from '../db/client.js';

export type AuthVariables = {
  auth: AuthPayload;
};

async function getUserStatus(userId: string): Promise<string | null> {
  const result = await query<{ status: string }>(
    `SELECT status FROM users WHERE id = $1 AND deleted_at IS NULL`,
    [userId],
  );
  return result.rows[0]?.status ?? null;
}

export async function authenticateBearer(header?: string): Promise<
  { auth: AuthPayload } | { status: 401 | 403; error: string; message: string }
> {
  const token = header?.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) {
    return { status: 401, error: 'unauthorized', message: 'Missing Bearer token' };
  }
  const payload = await verifyToken(token);
  if (!payload) {
    return { status: 401, error: 'unauthorized', message: 'Invalid or expired token' };
  }
  if (payload.type === 'user') {
    const status = await getUserStatus(payload.sub);
    if (!status) {
      return { status: 401, error: 'unauthorized', message: '用户不存在或已注销' };
    }
    if (status !== 'active') {
      return { status: 403, error: 'user_banned', message: '账号已被封禁，请联系客服' };
    }
  }
  return { auth: payload };
}

export async function requireAuth(c: Context<{ Variables: AuthVariables }>, next: Next) {
  const result = await authenticateBearer(c.req.header('Authorization'));
  if ('error' in result) return c.json({ error: result.error, message: result.message }, result.status);
  c.set('auth', result.auth);
  await next();
}
