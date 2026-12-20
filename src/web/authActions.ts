import { createHash } from 'node:crypto';
import type { Services } from '../app.js';
import { hashPassword, verifyPassword } from '../lib/password.js';
import type { WebCtx } from './context.js';

/** Auth::attempt(): credentials → fresh session with user + permissions. */
export async function attemptLogin(ctx: WebCtx, username: string, password: string): Promise<{ success: boolean; message: string }> {
  const { auth, audit } = ctx.svc;
  const r = await auth.verifyCredentials(username, password, ctx.req.ip);
  if (!r.success) return { success: false, message: r.message };
  const u = r.user;
  ctx.regenerateId();
  ctx.set('user_id', Number(u.id));
  ctx.set('user', { id: Number(u.id), full_name: u.full_name, username: u.username, role_id: Number(u.role_id), role_name: u.role_name, store_id: u.store_id === null ? null : Number(u.store_id) });
  ctx.set('permissions', await auth.permissionsForRole(Number(u.role_id)));
  ctx.set('last_activity', ctx.now);
  await audit.record({ action: 'login', module: 'auth', recordId: String(u.id), userId: Number(u.id), ip: ctx.req.ip });
  return { success: true, message: 'Login successful.' };
}

export async function logoutUser(ctx: WebCtx): Promise<void> {
  if (ctx.data.user_id !== undefined) {
    await ctx.svc.audit.record({ action: 'logout', module: 'auth', recordId: String(ctx.data.user_id), userId: ctx.data.user_id, ip: ctx.req.ip });
  }
  ctx.logout();
}

/** After a password change/reset: every other web session and every mobile token of that user stops working. */
export async function revokeAccess(svc: Services, userId: number, keepSid: string | null): Promise<void> {
  await svc.web.sessions.destroyForUser(userId, keepSid);
  await svc.apiAuth.revokeAllForUser(userId);
}

export async function resetPasswordWithToken(svc: Services, rawToken: string, newPassword: string, ip: string | null) {
  const hashed = createHash('sha256').update(rawToken).digest('hex');
  const rows = await svc.db.query<{ id: number }>('SELECT id FROM users WHERE reset_token = ? AND reset_token_expires > NOW() LIMIT 1', [hashed]);
  if (!rows[0]) return { success: false, message: 'This reset link is invalid or has expired.' };
  await svc.db.execute('UPDATE users SET password_hash = ?, reset_token = NULL, reset_token_expires = NULL WHERE id = ?', [await hashPassword(newPassword), rows[0].id]);
  await revokeAccess(svc, rows[0].id, null);
  await svc.audit.record({ action: 'edit', module: 'auth', recordId: String(rows[0].id), newValue: 'password reset via token', userId: null, ip });
  return { success: true, message: 'Password has been reset. You can now log in.' };
}

export async function changePassword(svc: Services, userId: number, current: string, next: string, ip: string | null, keepSid: string | null = null) {
  const rows = await svc.db.query<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = ?', [userId]);
  if (!rows[0] || !(await verifyPassword(current, rows[0].password_hash))) return { success: false, message: 'Current password is incorrect.' };
  await svc.db.execute('UPDATE users SET password_hash = ? WHERE id = ?', [await hashPassword(next), userId]);
  await revokeAccess(svc, userId, keepSid);
  await svc.audit.record({ action: 'edit', module: 'auth', recordId: String(userId), newValue: 'password changed by user', userId, ip });
  return { success: true, message: 'Password changed successfully.' };
}
