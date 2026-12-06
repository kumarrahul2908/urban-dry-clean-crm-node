import type { FastifyInstance } from 'fastify';
import { toInt } from '../../lib/php.js';
import { WebRedirect, WebText, webPage } from '../context.js';
import { e, raw } from '../html.js';
import { layout } from '../layout.js';

type Row = Record<string, any>;
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const csrfFail = () => new WebText('Invalid or expired security token (CSRF). Please refresh the page and try again.', 419);
const SUPER = 'Super Admin';

/** Admin → Roles: create shop-level roles (Store Manager, Counter Staff …) and choose what each may do. Only a Super Admin can open it (handing out permissions is privilege escalation). */
export function registerAdminRolesPage(app: FastifyInstance) {
  const { db, audit } = app.services;
  webPage(app, '/modules/admin/roles', { auth: 'users.manage' }, async (ctx, req) => {
    if (ctx.roleName() !== SUPER) return new WebText('Only a Super Admin can manage roles.', 403);
    const q = (req.query ?? {}) as Record<string, unknown>;
    const actorId = ctx.data.user_id ?? null;
    const errors: string[] = [];

    if (req.method === 'POST') {
      if (!ctx.csrfValid()) return csrfFail();
      const p = (req.body ?? {}) as Record<string, unknown>;
      const action = str(p.action);
      if (action === 'create') {
        const name = str(p.role_name).trim();
        const copyFrom = toInt(p.copy_from);
        if (name.length < 2 || name.length > 50) errors.push('Role name must be 2–50 characters.');
        else if ((await db.query('SELECT 1 FROM roles WHERE role_name = ?', [name])).length) errors.push('A role with this name already exists.');
        if (!errors.length) {
          const r = await db.execute('INSERT INTO roles (role_name) VALUES (?)', [name]);
          if (copyFrom) await db.execute('INSERT IGNORE INTO role_permissions (role_id, permission_id) SELECT ?, permission_id FROM role_permissions WHERE role_id = ?', [r.insertId, copyFrom]);
          await audit.record({ action: 'create', module: 'roles', recordId: String(r.insertId), newValue: { role_name: name, copy_from: copyFrom || null }, userId: actorId, ip: req.ip });
          ctx.flashSet('success', `Role "${name}" created — now choose its permissions.`);
          return new WebRedirect(`modules/admin/roles.php?id=${r.insertId}`);
        }
      } else if (action === 'save' || action === 'delete') {
        const id = toInt(p.role_id);
        const [role] = await db.query<Row>('SELECT id, role_name FROM roles WHERE id = ?', [id]);
        if (!role) errors.push('Role not found.');
        else if (role.role_name === SUPER) errors.push('The Super Admin role always has every permission and cannot be changed or deleted.');
        else if (action === 'delete') {
          const [{ n }] = await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM users WHERE role_id = ?', [id]) as [{ n: number }];
          if (Number(n) > 0) errors.push(`${n} user(s) still have this role — move them to another role first.`);
          else {
            await db.execute('DELETE FROM role_permissions WHERE role_id = ?', [id]);
            await db.execute('DELETE FROM roles WHERE id = ?', [id]);
            await audit.record({ action: 'delete', module: 'roles', recordId: String(id), oldValue: { role_name: role.role_name }, userId: actorId, ip: req.ip });
            ctx.flashSet('success', `Role "${role.role_name}" deleted.`);
            return new WebRedirect('modules/admin/roles.php');
          }
        } else {
          const want = new Set((Array.isArray(p.perms) ? p.perms : p.perms ? [p.perms] : []).map(String));
          const valid = (await db.query<{ id: number; permission_key: string }>('SELECT id, permission_key FROM permissions')).filter((x) => want.has(x.permission_key));
          await db.tx(async (t) => {
            await t.execute('DELETE FROM role_permissions WHERE role_id = ?', [id]);
            for (const x of valid) await t.execute('INSERT INTO role_permissions (role_id, permission_id) VALUES (?, ?)', [id, x.id]);
          });
          await audit.record({ action: 'edit', module: 'roles', recordId: String(id), newValue: { permissions: valid.map((x) => x.permission_key) }, userId: actorId, ip: req.ip });
          ctx.flashSet('success', `Saved ${valid.length} permission(s) for "${role.role_name}".`);
          return new WebRedirect(`modules/admin/roles.php?id=${id}`);
        }
      }
    }

    const roles = await db.query<Row>(
      `SELECT r.id, r.role_name, (SELECT COUNT(*) FROM users u WHERE u.role_id = r.id) AS users, (SELECT COUNT(*) FROM role_permissions rp WHERE rp.role_id = r.id) AS perms FROM roles r ORDER BY r.id`);
    const editId = toInt(q.id);
    const editing = editId ? roles.find((r) => Number(r.id) === editId) : undefined;
    const csrf = ctx.csrfField().toString();
    const err = errors.length ? `<div class="alert alert-danger"><ul class="mb-0">${errors.map((x) => `<li>${e(x)}</li>`).join('')}</ul></div>` : '';

    let editor = '';
    if (editing) {
      if (editing.role_name === SUPER) editor = `<div class="alert alert-info">The <strong>Super Admin</strong> role always has every permission and cannot be edited.</div>`;
      else {
        const all = await db.query<{ permission_key: string }>('SELECT permission_key FROM permissions ORDER BY permission_key');
        const have = new Set((await db.query<{ permission_key: string }>('SELECT p.permission_key FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id WHERE rp.role_id = ?', [editing.id])).map((x) => x.permission_key));
        const groups = new Map<string, string[]>();
        for (const x of all) { const g = x.permission_key.split(/[._]/)[0]!; groups.set(g, [...(groups.get(g) ?? []), x.permission_key]); }
        editor = `<div class="card mb-4"><div class="card-header"><strong>Permissions for ${e(editing.role_name)}</strong></div><div class="card-body">
<form method="post">${csrf}<input type="hidden" name="action" value="save"><input type="hidden" name="role_id" value="${editing.id}">
<div class="row">${[...groups].map(([g, keys]) => `<div class="col-md-4 mb-3"><div class="fw-bold text-uppercase small text-muted mb-1">${e(g)}</div>${keys.map((k) => `<div class="form-check"><input class="form-check-input" type="checkbox" name="perms" value="${e(k)}" id="p_${e(k)}"${have.has(k) ? ' checked' : ''}><label class="form-check-label" for="p_${e(k)}">${e(k)}</label></div>`).join('')}</div>`).join('')}</div>
<button class="btn btn-primary" type="submit">Save permissions</button> <a class="btn btn-outline-secondary" href="roles.php">Close</a></form></div></div>`;
      }
    }

    const body = `<div class="d-flex justify-content-between align-items-center mb-3"><h4 class="mb-0">Roles</h4><a href="users.php" class="btn btn-outline-secondary btn-sm">← Users</a></div>${err}${editor}
<div class="card mb-4"><div class="card-body p-0"><table class="table table-hover mb-0"><thead><tr><th>Role</th><th>Users</th><th>Permissions</th><th></th></tr></thead><tbody>
${roles.map((r) => `<tr><td>${e(r.role_name)}</td><td>${Number(r.users)}</td><td>${r.role_name === SUPER ? 'All' : Number(r.perms)}</td><td class="text-end">${r.role_name === SUPER ? '' : `<a class="btn btn-sm btn-outline-primary" href="roles.php?id=${r.id}">Edit permissions</a>
<form method="post" class="d-inline" onsubmit="return confirm('Delete this role?')">${csrf}<input type="hidden" name="action" value="delete"><input type="hidden" name="role_id" value="${r.id}"><button class="btn btn-sm btn-outline-danger" type="submit"${Number(r.users) > 0 ? ' disabled title="Users still have this role"' : ''}>Delete</button></form>`}</td></tr>`).join('')}
</tbody></table></div></div>
<div class="card"><div class="card-header"><strong>New role</strong></div><div class="card-body"><form method="post" class="row g-2 align-items-end">${csrf}<input type="hidden" name="action" value="create">
<div class="col-md-4"><label class="form-label small mb-1">Role name</label><input class="form-control" name="role_name" maxlength="50" required></div>
<div class="col-md-4"><label class="form-label small mb-1">Start from (copy permissions)</label><select class="form-select" name="copy_from"><option value="">Nothing — start empty</option>${roles.filter((r) => r.role_name !== SUPER).map((r) => `<option value="${r.id}">${e(r.role_name)}</option>`).join('')}</select></div>
<div class="col-md-4"><button class="btn btn-primary" type="submit">Create role</button></div></form></div></div>`;
    return layout(ctx, { title: 'Roles' }, raw(body));
  });
}
