import type { Db } from '../db/pool.js';
import { verifyPassword } from '../lib/password.js';
import type { LoginRateLimiter } from './loginRateLimiter.js';

export interface UserRow {
  id: number;
  username: string;
  email: string | null;
  full_name: string;
  password_hash: string;
  role_id: number;
  role_name: string;
  store_id: number | null;
  is_active: number;
  failed_login_count: number;
  locked_until: string | null;
  /** seconds until locked_until, computed by the database (its session time zone is IST) */
  lock_secs?: number | null;
}

export type VerifyResult =
  | { success: true; message: string; user: UserRow }
  | { success: false; message: string; user: null };

export interface AuthOptions {
  maxLoginAttempts: number;
  lockoutMinutes: number;
}

/** Roles that manage deliveries (Auth::DELIVERY_MANAGER_ROLES in PHP). */
export const DELIVERY_MANAGER_ROLES = ['Super Admin', 'Admin', 'Store Manager', 'Delivery Manager'];

/** Valid bcrypt hash of a random string; only used to burn the same CPU time for unknown usernames. */
const DUMMY_HASH = '$2a$10$tVS6cL3VzfDmOwb/tPtNFOJGz3Jk9oKQ3spomCbe0rPmHQBzalFqO';

export class AuthService {
  constructor(
    private readonly db: Db,
    private readonly limiter: LoginRateLimiter,
    private readonly opts: AuthOptions,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Port of Auth::verifyCredentials(): same order of checks (IP block → unknown user → account
   * lock → inactive → wrong password) and same side effects, with identical messages.
   * Local time is only used for lock comparison; DB writes use the same formats as PHP.
   */
  async verifyCredentials(username: string, password: string, ip: string | null): Promise<VerifyResult> {
    const fail = (message: string): VerifyResult => ({ success: false, message, user: null });

    const ipBlocked = await this.limiter.blockedMinutesRemaining(ip);
    if (ipBlocked !== null) {
      return fail(`Login temporarily locked for this network. Try again in ${ipBlocked} minute(s).`);
    }

    const rows = await this.db.query<UserRow>(
      `SELECT u.*, r.role_name, TIMESTAMPDIFF(SECOND, NOW(), u.locked_until) AS lock_secs FROM users u JOIN roles r ON r.id = u.role_id
       WHERE u.username = ? OR u.email = ? LIMIT 1`,
      [username, username],
    );
    const user = rows[0];
    if (!user) {
      // equalise timing with a real bcrypt check so unknown usernames cannot be told apart by response time
      await verifyPassword(password, DUMMY_HASH);
      await this.limiter.recordFailure(ip);
      return fail('Invalid username or password.');
    }

    // locked_until is written by SQL NOW() in the connection's (IST) time zone, so compare it in SQL - parsing it as UTC made a 15-minute lock last 345 minutes
    if (user.locked_until && Number(user.lock_secs) > 0) {
      const mins = Math.ceil(Number(user.lock_secs) / 60);
      return fail(`Account locked. Try again in ${mins} minute(s).`);
    }

    if (!user.is_active) {
      // only someone who knows the password learns the account is deactivated; everyone else gets the generic message
      if (!(await verifyPassword(password, user.password_hash))) { await this.limiter.recordFailure(ip); return fail('Invalid username or password.'); }
      return fail('Your account is deactivated. Contact administrator.');
    }

    if (!(await verifyPassword(password, user.password_hash))) {
      await this.limiter.recordFailure(ip);
      const fails = Number(user.failed_login_count) + 1;
      const lockSql = fails >= this.opts.maxLoginAttempts;
      await this.db.execute(
        `UPDATE users SET failed_login_count = ?, locked_until = ${
          lockSql ? `NOW() + INTERVAL ${Math.max(1, this.opts.lockoutMinutes)} MINUTE` : 'NULL'
        } WHERE id = ?`,
        [fails, user.id],
      );
      return fail('Invalid username or password.');
    }

    await this.db.execute(
      'UPDATE users SET failed_login_count = 0, locked_until = NULL, last_login_at = NOW(), last_login_ip = ? WHERE id = ?',
      [ip, user.id],
    );
    return { success: true, message: 'Login successful.', user };
  }

  async permissionsForRole(roleId: number): Promise<string[]> {
    const rows = await this.db.query<{ permission_key: string }>(
      `SELECT p.permission_key FROM role_permissions rp
       JOIN permissions p ON p.id = rp.permission_id WHERE rp.role_id = ?`,
      [roleId],
    );
    return rows.map((r) => r.permission_key);
  }
}
