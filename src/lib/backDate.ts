import { todayIn } from './dates.js';
import { datetimeIn } from './tzFormat.js';

/**
 * Back-dated entries: order create, delivery mark and payment mark can carry a past date.
 * Admin/Owner only, never a future date. Returns the full datetime to store (chosen date + current time of day)
 * or null when today/empty (= normal NOW() behaviour). Port of PHP includes/BackDate.php.
 */
export const BACK_DATE_ADMIN_ROLES = ['Super Admin', 'Admin'];

export const isAdminRole = (roleName: string | null | undefined): boolean => BACK_DATE_ADMIN_ROLES.includes(String(roleName ?? ''));

/** @returns [datetime|null, error|null] */
export function resolveBackDate(date: unknown, isAdmin: boolean, tz: string, now: Date = new Date()): [string | null, string | null] {
  const d = (typeof date === 'string' || typeof date === 'number' ? String(date) : '').trim();
  if (d === '') return [null, null];
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d);
  const valid = m !== null && new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!)).toISOString().slice(0, 10) === d;
  if (!valid) return [null, 'Date galat format me hai (YYYY-MM-DD chahiye).'];
  const today = todayIn(tz, now);
  if (d > today) return [null, 'Future date allowed nahi hai.'];
  if (d === today) return [null, null];
  if (!isAdmin) return [null, 'Back date sirf Admin/Owner use kar sakta hai.'];
  return [`${d} ${datetimeIn(tz, now.getTime()).slice(11, 19)}`, null];
}
