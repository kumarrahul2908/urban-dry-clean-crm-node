/**
 * One search box for dues: every space-separated word must match at least one of
 * amount (due or total, nearest rupee), mobile, customer name, invoice/order number, address.
 * Expects aliases ar (accounts_receivable), o (orders), c (customers).
 * Returns [sqlFragment, params] where sqlFragment starts with " AND " (or '' if empty query). Port of includes/DueSearch.php.
 */
export function dueSearchClause(qIn: string): [string, unknown[]] {
  const q = qIn.trim();
  if (q === '') return ['', []];
  let sql = '';
  const params: unknown[] = [];
  for (const term of q.split(/\s+/)) {
    if (term === '') continue;
    const like = `%${term}%`;
    const parts = [
      'c.full_name LIKE ?', 'c.mobile LIKE ?', 'c.alt_mobile LIKE ?',
      'o.order_number LIKE ?', 'o.short_order_code LIKE ?',
      'c.address LIKE ?', 'c.area LIKE ?', 'c.city LIKE ?', 'c.pincode LIKE ?',
    ];
    const p: unknown[] = parts.map(() => like);
    const num = term.split(',').join('').split('₹').join('').split('Rs.').join('').split('rs.').join('').split('Rs').join('').split('rs').join('');
    if (num !== '' && Number.isFinite(Number(num)) && /^\s*[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?\s*$/i.test(num)) {
      parts.push('ROUND(ar.due_amount) = ROUND(?)', 'ROUND(ar.total_amount) = ROUND(?)');
      p.push(Number(num), Number(num));
    }
    sql += ` AND (${parts.join(' OR ')})`;
    params.push(...p);
  }
  return [sql, params];
}
