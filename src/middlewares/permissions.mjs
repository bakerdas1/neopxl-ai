/**
 * Permission keys shared by the role/permission system.
 *
 * Pages:
 *   dashboard, tasks.view, templates.view, schemas
 * Task actions (CRUD):
 *   tasks.create, tasks.rerun, tasks.delete
 * Template actions (CRUD):
 *   templates.create, templates.edit, templates.delete
 *
 * Settings is intentionally NOT a permission: it is admin-only (role 1).
 */

export const PERMISSION_KEYS = [
  'dashboard',
  'tasks.view',
  'tasks.create',
  'tasks.share',
  'tasks.report',
  'tasks.rerun',
  'tasks.delete',
  'templates.view',
  'templates.create',
  'templates.edit',
  'templates.delete',
  'groups.create',
  'groups.read',
  'groups.update',
  'groups.delete',
  'schemas',
  'fields.model',
  'fields.parser',
];

/** Full access (admin, or a role with everything checked). */
export function fullPermissions() {
  return Object.fromEntries(PERMISSION_KEYS.map((k) => [k, true]));
}

/** Default for a newly created role: pages + view on, mutations off. */
export function defaultPermissions() {
  const p = {};
  for (const k of PERMISSION_KEYS) {
    p[k] = k === 'dashboard' || k === 'schemas' || k.endsWith('.view') || k.endsWith('.read') || k.startsWith('fields.');
  }
  return p;
}

export function permissionLabel(key) {
  const labels = {
    dashboard: 'Dashboard',
    'tasks.view': 'Tasks — view',
    'tasks.create': 'Tasks — create (extract)',
    'tasks.share': 'Tasks — share',
    'tasks.report': 'Tasks — report issue',
    'tasks.rerun': 'Tasks — re-run',
    'tasks.delete': 'Tasks — delete',
    'templates.view': 'Templates — view',
    'templates.create': 'Templates — create',
    'templates.edit': 'Templates — edit',
    'templates.delete': 'Templates — delete',
    'groups.create': 'Folders — create',
    'groups.read': 'Folders — view',
    'groups.update': 'Folders — rename',
    'groups.delete': 'Folders — delete',
    schemas: 'Schema Generator',
    'fields.model': 'Show Model field',
    'fields.parser': 'Show Parser field',
  };
  return labels[key] || key;
}
