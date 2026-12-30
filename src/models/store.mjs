import crypto from 'crypto';
import { pool } from './db.mjs';
import { fullPermissions } from '../middlewares/permissions.mjs';

const JSONB_COLS = new Set(['timing', 'tokens', 'cost', 'schema', 'filter', 'stored_files']);

function jsonb(v) {
  return v === undefined || v === null ? null : JSON.stringify(v);
}

const REPORT_COLS = 'r.extracted_all AS report_extracted_all, r.accurate AS report_accurate, r.comment AS report_comment, r.priority AS report_priority, r.proposed_solution AS report_proposed_solution, r.status AS report_status, r.created_at AS report_created_at';
const REPORT_JOIN = 'LEFT JOIN job_reports r ON r.job_id = j.id';

export async function loadStore() {}

function displayStatusOf(r) {
  if (r.report_status === 'fixed') return 'fixed';
  if (r.report_status === 'open') {
    return r.status === 'done' ? 'done-reported' : r.status === 'error' ? 'error-reported' : 'reported';
  }
  return r.status || 'in-progress';
}

/**
 * Classify a raw job error message into one of the three dashboard failure
 * categories:
 *   credit      — LLM Low Credit (402/429/quota/rate limit)
 *   interrupted — Interrupted (system restarts / aborted / timeout)
 *   process     — System Process (parser, extraction, schema/validation failed)
 */
export function categorizeError(errText) {
  const msg = String(errText || '').toLowerCase();
  if (/402|429|payment required|quota|credits?\s*(exhausted|expired|exceeded|depleted)|insufficient (credit|quota|balance)|rate limit/i.test(msg)) return 'credit';
  if (/server restarted|killed|interrupted|terminated|aborted|timeout|timed out/i.test(msg)) return 'interrupted';
  return 'process';
}

function rowToJob(r) {
  if (!r) return null;
  return {
    id: r.id,
    fileName: r.file_name || '',
    pages: r.pages || 0,
    status: r.status || 'in-progress',
    displayStatus: displayStatusOf(r),
    timing: r.timing || {},
    tokens: r.tokens || {},
    cost: r.cost || {},
    geminiCalls: r.gemini_calls || 0,
    schema: r.schema ?? null,
    filter: r.filter ?? null,
    additionalPrompt: r.additional_prompt ?? null,
    model: r.model ?? null,
    templateName: r.template_name ?? null,
    userId: r.user_id || 'system',
    apiKeyName: r.api_key_name ?? null,
    userEmail: r.user_email ?? null,
    userFirstName: r.user_first_name ?? null,
    userLastName: r.user_last_name ?? null,
    userName: [r.user_first_name, r.user_last_name].filter(Boolean).join(' ') || r.user_email || null,
    createdAt: r.created_at == null ? null : Number(r.created_at),
    completedAt: r.completed_at == null ? null : Number(r.completed_at),
    error: r.error ?? null,
    statusMessage: r.status_message ?? null,
    resultData: r.result_data ?? null,
    storedFiles: r.stored_files ?? null,
    reportExtractedAll: r.report_extracted_all ?? null,
    reportAccurate: r.report_accurate ?? null,
    reportComment: r.report_comment ?? null,
    reportPriority: r.report_priority ?? null,
    reportProposedSolution: r.report_proposed_solution ?? null,
    reportStatus: r.report_status ?? null,
    reportCreatedAt: r.report_created_at == null ? null : Number(r.report_created_at),
  };
}

export async function addJob(jobId, meta, userId) {
  const row = {
    id: jobId,
    file_name: meta?.fileName || '',
    pages: meta?.pages || 0,
    status: meta?.status || 'in-progress',
    timing: jsonb(meta?.timing || {}),
    tokens: jsonb(meta?.tokens || {}),
    cost: jsonb(meta?.cost || {}),
    gemini_calls: meta?.geminiCalls || 0,
    schema: jsonb(meta?.schema ?? null),
    filter: jsonb(meta?.filter ?? null),
    additional_prompt: meta?.additionalPrompt ?? null,
    model: meta?.model ?? null,
    template_name: meta?.templateName ?? null,
    user_id: userId || 'system',
    api_key_name: meta?.apiKeyName ?? null,
    status_message: meta?.statusMessage ?? null,
    created_at: meta?.createdAt || Date.now(),
  };
  const cols = Object.keys(row);
  const vals = cols.map(c => row[c]);
  const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
  const r = await pool.query(
    `INSERT INTO jobs (${cols.map(c => `"${c}"`).join(', ')}) VALUES (${placeholders}) RETURNING *`,
    vals
  );
  return rowToJob(r.rows[0]);
}

export async function updateJob(jobId, updates) {
  const u = { ...updates };
  let resultData = null;
  if (u.resultData) {
    try { resultData = JSON.stringify(u.resultData); } catch {}
    delete u.resultData;
  }

  const cols = [];
  const vals = [];
  const map = {
    fileName: 'file_name', pages: 'pages', status: 'status', geminiCalls: 'gemini_calls',
    templateName: 'template_name', apiKeyName: 'api_key_name', error: 'error', userId: 'user_id',
    statusMessage: 'status_message', additionalPrompt: 'additional_prompt', model: 'model',
    createdAt: 'created_at', completedAt: 'completed_at',
  };
  for (const [k, col] of Object.entries(map)) {
    if (u[k] !== undefined) { cols.push(`"${col}" = $${vals.length + 1}`); vals.push(u[k]); }
  }
  for (const col of JSONB_COLS) {
    const k = col === 'stored_files' ? 'storedFiles' : col;
    if (u[k] !== undefined) {
      if (u[k] === null) { cols.push(`"${col}" = NULL`); }
      else { cols.push(`"${col}" = $${vals.length + 1}::jsonb`); vals.push(JSON.stringify(u[k])); }
    }
  }
  if (resultData !== null) { cols.push(`"result_data" = $${vals.length + 1}`); vals.push(resultData); }

  const isTerminal = u.status === 'done' || u.status === 'error';
  if (isTerminal) { cols.push(`"completed_at" = $${vals.length + 1}`); vals.push(Date.now()); }

  if (cols.length) {
    await pool.query(`UPDATE jobs SET ${cols.join(', ')} WHERE id = $${vals.length + 1}`, [...vals, jobId]);
  }

  if (isTerminal) {
    const before = await pool.query('SELECT status, gemini_calls, cost FROM jobs WHERE id = $1', [jobId]);
    const prev = before.rows[0];
    if (prev && prev.status !== 'done' && prev.status !== 'error') {
      const gc = u.geminiCalls ?? prev.gemini_calls ?? 0;
      const cost = u.cost?.total ?? prev.cost?.total ?? 0;
      await pool.query(
        `UPDATE stats SET total_calls = total_calls + 1,
           total_gemini_calls = total_gemini_calls + $1,
           successful = successful + $2,
           failed = failed + $3,
           total_cost = total_cost + $4
         WHERE id = 1`,
        [gc, u.status === 'done' ? 1 : 0, u.status === 'error' ? 1 : 0, cost]
      );
    }
  }

  const r = await pool.query('SELECT * FROM jobs WHERE id = $1', [jobId]);
  return rowToJob(r.rows[0]);
}

export async function getJobs(userId, isAdmin, opts = {}) {
  const cols = `j.id, j.file_name, j.pages, j.status, j.timing, j.tokens, j.cost, j.gemini_calls, j.schema, j.filter, j.additional_prompt, j.model, j.template_name, j.user_id, j.api_key_name, j.created_at, j.completed_at, j.error, j.status_message, j.stored_files, ${REPORT_COLS}, u.email AS user_email, u.first_name AS user_first_name, u.last_name AS user_last_name`;
  if (isAdmin) {
    const q = await pool.query(`SELECT ${cols} FROM jobs j LEFT JOIN users u ON u.id = j.user_id ${REPORT_JOIN} ORDER BY j.created_at DESC`);
    return q.rows.map(rowToJob);
  }
  const { includeShared = false, companyId = null } = opts;
  const params = [userId, 'system'];
  let sharedClause = '';
  if (includeShared && companyId) {
    params.push(companyId);
    sharedClause = ` OR EXISTS (SELECT 1 FROM job_shares s WHERE s.job_id = j.id AND s.shared_with_user_id = $1 AND u.company_id = $${params.length})`;
  }
  const q = await pool.query(`SELECT ${cols} FROM jobs j LEFT JOIN users u ON u.id = j.user_id ${REPORT_JOIN} WHERE j.user_id = $1 OR j.user_id = $2${sharedClause} ORDER BY j.created_at DESC`, params);
  return q.rows.map(rowToJob);
}

export async function getRecentJobs(limit, userId, isAdmin) {
  const cols = `j.id, j.file_name, j.pages, j.status, j.timing, j.tokens, j.cost, j.gemini_calls, j.schema, j.filter, j.additional_prompt, j.model, j.template_name, j.user_id, j.api_key_name, j.created_at, j.completed_at, j.error, j.status_message, j.stored_files, ${REPORT_COLS}, u.email AS user_email, u.first_name AS user_first_name, u.last_name AS user_last_name`;
  const base = isAdmin
    ? `SELECT ${cols} FROM jobs j LEFT JOIN users u ON u.id = j.user_id ${REPORT_JOIN}`
    : `SELECT ${cols} FROM jobs j LEFT JOIN users u ON u.id = j.user_id ${REPORT_JOIN} WHERE j.user_id = $1 OR j.user_id = $2`;
  const params = isAdmin ? [] : [userId, 'system'];
  const r = await pool.query(`${base} ORDER BY j.created_at DESC LIMIT $${params.length + 1}`, [...params, limit]);
  return r.rows.map(rowToJob);
}

function buildJobFilterClause(filter, params) {
  const conds = [];
  if (filter.schema === 'schema') {
    conds.push("j.template_name = 'schema-generation'");
  } else if (filter.schema === 'extraction') {
    conds.push("(j.template_name IS NULL OR j.template_name <> 'schema-generation')");
  }
  if (filter.q) {
    params.push(`%${filter.q}%`);
    const i = params.length;
    conds.push(`(j.file_name ILIKE $${i} OR j.id::text ILIKE $${i} OR j.template_name ILIKE $${i} OR u.email ILIKE $${i} OR CONCAT(COALESCE(u.first_name,''),' ',COALESCE(u.last_name,'')) ILIKE $${i})`);
  }
  if (filter.status) {
    if (filter.status === 'reported') {
      conds.push("r.status = 'open'");
    } else if (filter.status === 'fixed') {
      conds.push("r.status = 'fixed'");
    } else {
      params.push(filter.status);
      conds.push(`j.status = $${params.length}`);
      if (filter.status === 'done' || filter.status === 'error') {
        conds.push('r.job_id IS NULL');
      }
    }
  }
  const tpl = (filter.tpl || []).filter(Boolean);
  if (tpl.length) {
    const hasNone = tpl.includes('__none__');
    const rest = tpl.filter(t => t !== '__none__');
    if (hasNone && !rest.length) {
      conds.push('j.template_name IS NULL');
    } else if (hasNone) {
      params.push(rest);
      conds.push(`(j.template_name IS NULL OR j.template_name = ANY($${params.length}))`);
    } else {
      params.push(rest);
      conds.push(`j.template_name = ANY($${params.length})`);
    }
  }
  if (filter.from) {
    params.push(Number(filter.from));
    conds.push(`j.created_at >= $${params.length}`);
  }
  if (filter.to) {
    params.push(Number(filter.to));
    conds.push(`j.created_at <= $${params.length}`);
  }
  return conds;
}

export async function getJobCards(userId, isAdmin, limit, offset, filter = {}) {
  const cols = `j.id, j.file_name, j.pages, j.status, j.timing, j.cost, j.gemini_calls, j.template_name, j.status_message, j.created_at, ${REPORT_COLS}, u.email AS user_email, u.first_name AS user_first_name, u.last_name AS user_last_name`;
  const params = [];
  const conds = [];
  if (!isAdmin) { params.push(userId, 'system'); conds.push('(j.user_id = $1 OR j.user_id = $2)'); }
  conds.push(...buildJobFilterClause(filter, params));
  const where = conds.length ? ' WHERE ' + conds.join(' AND ') : '';
  let sql = `SELECT ${cols} FROM jobs j LEFT JOIN users u ON u.id = j.user_id ${REPORT_JOIN}${where} ORDER BY j.created_at DESC`;
  if (limit) {
    params.push(limit);
    sql += ` LIMIT $${params.length}`;
    if (offset) {
      params.push(offset);
      sql += ` OFFSET $${params.length}`;
    }
  }
  const r = await pool.query(sql, params);
  return r.rows.map(rowToJob);
}

export async function getJobCounts(userId, isAdmin, filter = {}) {
  const gParams = [];
  const gConds = [];
  if (!isAdmin) { gParams.push(userId, 'system'); gConds.push('(j.user_id = $1 OR j.user_id = $2)'); }
  const gWhere = gConds.length ? ' WHERE ' + gConds.join(' AND ') : '';
  const r = await pool.query(
    `SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE j.template_name = 'schema-generation')::int AS schema_gen FROM jobs j${gWhere}`,
    gParams
  );
  const fParams = [];
  const fConds = [];
  if (!isAdmin) { fParams.push(userId, 'system'); fConds.push('(j.user_id = $1 OR j.user_id = $2)'); }
  fConds.push(...buildJobFilterClause(filter, fParams));
  const fWhere = fConds.length ? ' WHERE ' + fConds.join(' AND ') : '';
  const rf = await pool.query(
    `SELECT COUNT(*)::int AS c FROM jobs j LEFT JOIN users u ON u.id = j.user_id ${REPORT_JOIN}${fWhere}`,
    fParams
  );
  return { total: r.rows[0].total, schemaGen: r.rows[0].schema_gen, filteredTotal: rf.rows[0].c };
}

/* ------------------------------------------------------------------ */
/* Task sharing                                                        */
/* ------------------------------------------------------------------ */

export async function shareJob(jobId, sharedByUserId, userIds) {
  if (!Array.isArray(userIds) || !userIds.length) return [];
  const created = Date.now();
  const params = [];
  const values = [];
  userIds.forEach((uid) => {
    params.push(jobId, uid, sharedByUserId || null, created);
    const i = (params.length / 4) - 1;
    values.push(`($${i * 4 + 1}, $${i * 4 + 2}, $${i * 4 + 3}, $${i * 4 + 4})`);
  });
  await pool.query(
    `INSERT INTO job_shares (job_id, shared_with_user_id, shared_by_user_id, created_at) VALUES ${values.join(', ')} ON CONFLICT (job_id, shared_with_user_id) DO NOTHING`,
    params
  );
  return userIds;
}

export async function getJobShares(jobId) {
  const r = await pool.query(
    `SELECT s.shared_with_user_id, s.shared_by_user_id, s.created_at, u.first_name, u.last_name, u.email
     FROM job_shares s JOIN users u ON u.id = s.shared_with_user_id
     WHERE s.job_id = $1 AND u.active = true
     ORDER BY s.created_at DESC`,
    [jobId]
  );
  return r.rows.map((r) => ({
    userId: r.shared_with_user_id,
    sharedByUserId: r.shared_by_user_id || null,
    sharedAt: r.created_at == null ? null : Number(r.created_at),
    name: [r.first_name, r.last_name].filter(Boolean).join(' ') || r.email || null,
    email: r.email || null,
  }));
}

export async function getShareForUser(jobId, userId) {
  const r = await pool.query(
    `SELECT s.shared_by_user_id, s.created_at, sb.first_name, sb.last_name, sb.email
     FROM job_shares s LEFT JOIN users sb ON sb.id = s.shared_by_user_id
     WHERE s.job_id = $1 AND s.shared_with_user_id = $2`,
    [jobId, userId]
  );
  const row = r.rows[0];
  if (!row) return null;
  return {
    sharedByUserId: row.shared_by_user_id || null,
    sharedAt: row.created_at == null ? null : Number(row.created_at),
    sharedByName: [row.first_name, row.last_name].filter(Boolean).join(' ') || row.email || null,
  };
}

export async function getSharedJobCards(userId, companyId, limit, offset, filter = {}) {
  if (!companyId) return [];
  const cols = `j.id, j.file_name, j.pages, j.status, j.timing, j.cost, j.gemini_calls, j.template_name, j.status_message, j.created_at, ${REPORT_COLS}, u.email AS user_email, u.first_name AS user_first_name, u.last_name AS user_last_name, s.created_at AS shared_at, sb.first_name AS shared_by_first_name, sb.last_name AS shared_by_last_name, sb.email AS shared_by_email`;
  const params = [userId, companyId];
  const conds = ['s.shared_with_user_id = $1', 'u.company_id = $2'];
  conds.push(...buildJobFilterClause(filter, params));
  let sql = `SELECT ${cols} FROM job_shares s JOIN jobs j ON j.id = s.job_id LEFT JOIN users u ON u.id = j.user_id LEFT JOIN users sb ON sb.id = s.shared_by_user_id ${REPORT_JOIN} WHERE ${conds.join(' AND ')} ORDER BY j.created_at DESC`;
  if (limit) {
    params.push(limit);
    sql += ` LIMIT $${params.length}`;
    if (offset) {
      params.push(offset);
      sql += ` OFFSET $${params.length}`;
    }
  }
  const r = await pool.query(sql, params);
  return r.rows.map((r) => ({
    ...rowToJob(r),
    sharedAt: r.shared_at == null ? null : Number(r.shared_at),
    sharedBy: [r.shared_by_first_name, r.shared_by_last_name].filter(Boolean).join(' ') || r.shared_by_email || null,
  }));
}

export async function getSharedJobCounts(userId, companyId, filter = {}) {
  if (!companyId) return { total: 0, filteredTotal: 0 };
  const r = await pool.query(
    `SELECT COUNT(*)::int AS total FROM job_shares s JOIN jobs j ON j.id = s.job_id JOIN users u ON u.id = j.user_id WHERE s.shared_with_user_id = $1 AND u.company_id = $2`,
    [userId, companyId]
  );
  const fParams = [userId, companyId];
  const fConds = ['s.shared_with_user_id = $1', 'u.company_id = $2'];
  fConds.push(...buildJobFilterClause(filter, fParams));
  const rf = await pool.query(
    `SELECT COUNT(*)::int AS c FROM job_shares s JOIN jobs j ON j.id = s.job_id LEFT JOIN users u ON u.id = j.user_id WHERE ${fConds.join(' AND ')}`,
    fParams
  );
  return { total: r.rows[0].total, filteredTotal: rf.rows[0].c };
}

export async function reportJob(jobId, report) {
  const r = await pool.query(
    `INSERT INTO job_reports (job_id, extracted_all, accurate, comment, priority, status, created_at)
     VALUES ($1, $2, $3, $4, NULL, 'open', $5)
     ON CONFLICT (job_id) DO NOTHING RETURNING job_id`,
    [jobId, report.extractedAll ? true : false, report.accurate ? true : false, report.comment || '', Date.now()]
  );
  return r.rows[0] ? r.rows[0].job_id : null;
}

export async function updateReport(jobId, updates) {
  const cols = [];
  const vals = [];
  if (updates.priority !== undefined) { cols.push(`priority = $${vals.length + 1}`); vals.push(updates.priority || null); }
  if (updates.status !== undefined) { cols.push(`status = $${vals.length + 1}`); vals.push(updates.status); }
  if (updates.proposedSolution !== undefined) { cols.push(`proposed_solution = $${vals.length + 1}`); vals.push(updates.proposedSolution || null); }
  if (updates.extractedAll !== undefined) { cols.push(`extracted_all = $${vals.length + 1}`); vals.push(updates.extractedAll ? true : false); }
  if (updates.accurate !== undefined) { cols.push(`accurate = $${vals.length + 1}`); vals.push(updates.accurate ? true : false); }
  if (!cols.length) return null;
  const r = await pool.query(`UPDATE job_reports SET ${cols.join(', ')} WHERE job_id = $${vals.length + 1} RETURNING job_id`, [...vals, jobId]);
  return r.rows[0] ? r.rows[0].job_id : null;
}

export async function getReports(filter = {}) {
  const cols = `r.job_id AS id, COALESCE(j.file_name, '') AS file_name, COALESCE(j.pages, 0) AS pages, COALESCE(j.status, 'done') AS status, j.template_name, j.created_at, ${REPORT_COLS}, u.email AS user_email, u.first_name AS user_first_name, u.last_name AS user_last_name, (j.id IS NOT NULL) AS job_exists`;
  const params = [];
  const conds = ['1=1'];
  if (filter.status) { params.push(filter.status); conds.push(`r.status = $${params.length}`); }
  if (filter.priority) { params.push(filter.priority); conds.push(`r.priority = $${params.length}`); }
  if (filter.q) { params.push(`%${filter.q}%`); conds.push(`(COALESCE(j.file_name,'') ILIKE $${params.length} OR r.job_id ILIKE $${params.length} OR r.comment ILIKE $${params.length} OR COALESCE(r.proposed_solution,'') ILIKE $${params.length})`); }
  const q = await pool.query(`SELECT ${cols} FROM job_reports r LEFT JOIN jobs j ON j.id = r.job_id LEFT JOIN users u ON u.id = j.user_id WHERE ${conds.join(' AND ')} ORDER BY r.created_at DESC`, params);
  return q.rows.map(row => ({ ...rowToJob(row), jobExists: row.job_exists === true }));
}

export async function getFailureStats(userId, isAdmin) {
  const q = isAdmin
    ? await pool.query(`SELECT error FROM jobs WHERE status = 'error'`)
    : await pool.query(`SELECT error FROM jobs WHERE status = 'error' AND (user_id = $1 OR user_id = $2)`, [userId, 'system']);
  const counts = { credit: 0, interrupted: 0, process: 0 };
  for (const row of q.rows) counts[categorizeError(row.error)] += 1;
  return [
    { name: 'LLM Low Credit', key: 'credit', count: counts.credit, hint: '402 / 429 — credits, quota or rate limit' },
    { name: 'Interrupted', key: 'interrupted', count: counts.interrupted, hint: 'System restarts, aborts or timeouts' },
    { name: 'System Process', key: 'process', count: counts.process, hint: 'Parser, extraction, schema or validation errors' },
  ].filter(x => x.count > 0);
}

export async function getTicketCounts() {
  const r = await pool.query(
    `SELECT COUNT(*) FILTER (WHERE status = 'open')::int AS open, COUNT(*) FILTER (WHERE status = 'fixed')::int AS fixed FROM job_reports`
  );
  return { open: r.rows[0].open, fixed: r.rows[0].fixed };
}

export async function getStats(userId, isAdmin) {
  const q = isAdmin
    ? await pool.query('SELECT status, gemini_calls, cost, created_at FROM jobs')
    : await pool.query('SELECT status, gemini_calls, cost, created_at FROM jobs WHERE user_id = $1 OR user_id = $2', [userId, 'system']);
  const all = q.rows;
  const done = all.filter(j => j.status === 'done');
  const failed = all.filter(j => j.status === 'error');
  const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const recent = all.filter(j => Number(j.created_at) >= weekAgo);
  const recentDone = recent.filter(j => j.status === 'done').length;
  return {
    totalJobs: all.length,
    successful: done.length,
    failed: failed.length,
    inProgress: all.filter(j => j.status === 'in-progress').length,
    totalCost: all.reduce((s, j) => s + (j.cost?.total || 0), 0),
    totalGeminiCalls: all.reduce((s, j) => s + (j.gemini_calls || 0), 0),
    totalCalls: all.length,
    last7d: {
      totalJobs: recent.length,
      successful: recentDone,
      failed: recent.filter(j => j.status === 'error').length,
      completionRate: recent.length ? recentDone / recent.length : null,
    },
  };
}

export async function getUsers() {
  const r = await pool.query(`SELECT u.id, u.email, u.role, u.role_id, u.active, u.first_name, u.last_name, u.company_id, u.company_name, u.created_at, r.name AS role_name
    FROM users u LEFT JOIN roles r ON r.id = u.role_id ORDER BY u.created_at`);
  return r.rows;
}

export async function getUserByEmail(email) {
  const r = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
  return r.rows[0] || null;
}

export async function addUser(user) {
  const exists = await pool.query('SELECT 1 FROM users WHERE email = $1', [user.email]);
  if (exists.rowCount) return null;
  const id = crypto.randomBytes(12).toString('hex');
  const u = { id, email: user.email, password_hash: user.password_hash, role: user.role || 2, role_id: user.role_id || null, first_name: user.first_name || null, last_name: user.last_name || null, company_id: user.company_id || null, company_name: user.company_name || '', created_at: Date.now() };
  const r = await pool.query(
    'INSERT INTO users (id, email, password_hash, role, role_id, first_name, last_name, company_id, company_name, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *',
    [u.id, u.email, u.password_hash, u.role, u.role_id, u.first_name, u.last_name, u.company_id, u.company_name, u.created_at]
  );
  return r.rows[0];
}

export async function updateUser(id, updates) {
  const cols = [];
  const vals = [];
  const map = { email: 'email', password_hash: 'password_hash', role: 'role', role_id: 'role_id', first_name: 'first_name', last_name: 'last_name', company_id: 'company_id', company_name: 'company_name' };
  for (const [k, col] of Object.entries(map)) {
    if (updates[k] !== undefined) { cols.push(`"${col}" = $${vals.length + 1}`); vals.push(updates[k]); }
  }
  if (!cols.length) return null;
  const r = await pool.query(`UPDATE users SET ${cols.join(', ')} WHERE id = $${vals.length + 1} RETURNING *`, [...vals, id]);
  return r.rows[0] || null;
}

export async function deleteUser(id) {
  await pool.query('DELETE FROM job_shares WHERE shared_with_user_id = $1 OR job_id IN (SELECT id FROM jobs WHERE user_id = $1)', [id]);
  const r = await pool.query('DELETE FROM users WHERE id = $1 RETURNING id', [id]);
  return r.rowCount > 0;
}

/** Archive (deactivate) or reactivate a user without deleting them or their jobs. */
export async function setUserActive(id, active) {
  const r = await pool.query('UPDATE users SET active = $1 WHERE id = $2 RETURNING id, active', [active ? true : false, id]);
  return r.rows[0] || null;
}

export async function deleteJob(id) {
  const r = await pool.query('SELECT status, gemini_calls, cost FROM jobs WHERE id = $1', [id]);
  const job = r.rows[0];
  if (!job) return false;
  await pool.query('DELETE FROM job_shares WHERE job_id = $1', [id]);
  const d = await pool.query('DELETE FROM jobs WHERE id = $1 RETURNING id', [id]);
  if (d.rowCount > 0) {
    await pool.query(
      `UPDATE stats SET total_calls = GREATEST(total_calls - 1, 0),
         total_gemini_calls = GREATEST(total_gemini_calls - $1, 0),
         successful = GREATEST(successful - $2, 0),
         failed = GREATEST(failed - $3, 0),
         total_cost = GREATEST(total_cost - $4, 0)
       WHERE id = 1`,
      [job.gemini_calls || 0, job.status === 'done' ? 1 : 0, job.status === 'error' ? 1 : 0, job.cost?.total || 0]
    );
  }
  return d.rowCount > 0;
}

export async function cancelJob(id) {
  const r = await pool.query(
    `UPDATE jobs SET status = 'error', error = 'Cancelled by user', completed_at = $1 WHERE id = $2 AND status = 'in-progress' RETURNING id`,
    [Date.now(), id]
  );
  return r.rowCount > 0;
}

export async function markOrphanedJobsAsError(beforeTs) {
  // Only mark jobs that existed before this server started; anything created after
  // the start time belongs to this process and must not be treated as orphaned.
  const cutoff = Number.isFinite(beforeTs) ? beforeTs : Date.now();
  await pool.query(`UPDATE jobs SET status = 'error', error = 'Server restarted before this task completed', completed_at = $1 WHERE status = 'in-progress' AND created_at < $2`, [Date.now(), cutoff]);
}

export async function getJobResultData(id) {
  const r = await pool.query('SELECT result_data FROM jobs WHERE id = $1', [id]);
  return r.rows[0]?.result_data ?? null;
}

export async function getCompanies() {
  const r = await pool.query('SELECT * FROM companies');
  return r.rows;
}

export async function addCompany(name) {
  const id = crypto.randomBytes(8).toString('hex');
  const r = await pool.query('INSERT INTO companies (id, name, created_at) VALUES ($1,$2,$3) RETURNING *', [id, name, Date.now()]);
  return r.rows[0];
}

export async function updateCompany(id, name) {
  const r = await pool.query('UPDATE companies SET name = $2 WHERE id = $1 RETURNING *', [id, name]);
  return r.rows[0] || null;
}

export async function deleteCompany(id) {
  const r = await pool.query('DELETE FROM companies WHERE id = $1 RETURNING id', [id]);
  return r.rowCount > 0;
}

export async function getTemplates() {
  const r = await pool.query('SELECT * FROM templates ORDER BY created_at ASC, id ASC');
  return r.rows.map(t => ({ ...t, groupId: t.group_id || null, verifyCoverage: t.verify_coverage === 1 || t.verify_coverage === true, verifyTotals: t.verify_totals === 0 ? false : true, perPage: t.per_page === 1 || t.per_page === true, dropSummaryRows: t.drop_summary_rows === 1 || t.drop_summary_rows === true, dateFormat: t.date_format || null, dateInputFormat: t.date_input_format || null }));
}

export async function getGroups() {
  const r = await pool.query(
    `SELECT g.id, g.name, g.created_at,
            (SELECT COUNT(*)::int FROM templates t WHERE t.group_id = g.id) AS template_count
     FROM template_groups g
     ORDER BY g.created_at ASC, g.id ASC`
  );
  return r.rows.map(g => ({ id: g.id, name: g.name, created_at: g.created_at, templateCount: g.template_count }));
}

export async function addGroup(name) {
  const trimmed = String(name || '').trim();
  if (!trimmed) throw new Error('Folder name is required');
  const dup = await pool.query('SELECT 1 FROM template_groups WHERE name = $1', [trimmed]);
  if (dup.rowCount) throw new Error('A folder with this name already exists');
  const id = 'grp_' + crypto.randomBytes(6).toString('hex');
  const r = await pool.query(
    'INSERT INTO template_groups (id, name, created_at) VALUES ($1, $2, $3) RETURNING *',
    [id, trimmed, Date.now()]
  );
  return { id: r.rows[0].id, name: r.rows[0].name, created_at: r.rows[0].created_at };
}

export async function updateGroup(id, updates) {
  const trimmed = String(updates.name || '').trim();
  if (!trimmed) throw new Error('Folder name is required');
  const dup = await pool.query('SELECT 1 FROM template_groups WHERE name = $1 AND id <> $2', [trimmed, id]);
  if (dup.rowCount) throw new Error('A folder with this name already exists');
  const r = await pool.query('UPDATE template_groups SET name = $1 WHERE id = $2 RETURNING *', [trimmed, id]);
  if (!r.rows[0]) return null;
  return { id: r.rows[0].id, name: r.rows[0].name, created_at: r.rows[0].created_at };
}

export async function deleteGroup(id) {
  const c = await pool.query('SELECT COUNT(*)::int AS n FROM templates WHERE group_id = $1', [id]);
  const count = c.rows[0].n;
  if (count > 0) return { blocked: true, count };
  const r = await pool.query('DELETE FROM template_groups WHERE id = $1 RETURNING id', [id]);
  return r.rowCount > 0 ? { deleted: true } : { deleted: false };
}

export async function addTemplate(template) {
  const counter = await getSetting('templateCounter');
  const num = (Number.isFinite(counter) ? counter : 0) + 1;
  await setSetting('templateCounter', num);
  const id = 'np_' + String(num).padStart(3, '0');
  const verifyCoverage = template.verifyCoverage ? 1 : 0;
  const verifyTotals = template.verifyTotals === false ? 0 : 1;
  const perPage = template.perPage ? 1 : 0;
  const dropSummaryRows = template.dropSummaryRows ? 1 : 0;
  const r = await pool.query(
    'INSERT INTO templates (id, name, schema, filter, keywords, verify_coverage, verify_totals, per_page, drop_summary_rows, date_format, date_input_format, domain, group_id, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *',
    [id, template.name, template.schema || '', template.filter || '', template.keywords || '', verifyCoverage, verifyTotals, perPage, dropSummaryRows, template.dateFormat || null, template.dateInputFormat || null, template.domain || null, template.groupId || null, Date.now()]
  );
  const created = { ...r.rows[0], groupId: r.rows[0].group_id || null, verifyCoverage: r.rows[0].verify_coverage === 1, verifyTotals: r.rows[0].verify_totals === 0 ? false : true, perPage: r.rows[0].per_page === 1, dropSummaryRows: r.rows[0].drop_summary_rows === 1, dateFormat: r.rows[0].date_format || null, dateInputFormat: r.rows[0].date_input_format || null };
  await recordRevision(id);
  return created;
}

/** Duplicate an existing template under a new id, with " - clone" appended to its name. */
export async function cloneTemplate(id) {
  const r = await pool.query('SELECT * FROM templates WHERE id = $1', [id]);
  const src = r.rows[0];
  if (!src) return null;
  return addTemplate({
    name: `${src.name} - clone`,
    schema: src.schema || '',
    filter: src.filter || '',
    keywords: src.keywords || '',
    verifyCoverage: src.verify_coverage === 1,
    verifyTotals: src.verify_totals !== 0,
    perPage: src.per_page === 1,
    dropSummaryRows: src.drop_summary_rows === 1,
    dateFormat: src.date_format || null,
    dateInputFormat: src.date_input_format || null,
    domain: src.domain || null,
    groupId: src.group_id || null,
  });
}

export async function updateTemplate(id, updates) {
  const existing = await pool.query('SELECT * FROM templates WHERE id = $1', [id]);
  if (!existing.rows[0]) return null;

  // Only record a revision if at least one field actually changed.
  if (!templateFieldsChanged(existing.rows[0], updates)) {
    const r = { ...existing.rows[0], groupId: existing.rows[0].group_id || null, verifyCoverage: existing.rows[0].verify_coverage === 1, verifyTotals: existing.rows[0].verify_totals === 0 ? false : true, perPage: existing.rows[0].per_page === 1, dropSummaryRows: existing.rows[0].drop_summary_rows === 1, dateFormat: existing.rows[0].date_format || null, dateInputFormat: existing.rows[0].date_input_format || null };
    return r;
  }

  const cols = [];
  const vals = [];
  const map = { name: 'name', schema: 'schema', filter: 'filter', keywords: 'keywords', domain: 'domain', groupId: 'group_id' };
  for (const [k, col] of Object.entries(map)) {
    if (updates[k] !== undefined) { cols.push(`"${col}" = $${vals.length + 1}`); vals.push(updates[k]); }
  }
  if (updates.verifyCoverage !== undefined) {
    cols.push(`verify_coverage = $${vals.length + 1}`);
    vals.push(updates.verifyCoverage ? 1 : 0);
  }
  if (updates.verifyTotals !== undefined) {
    cols.push(`verify_totals = $${vals.length + 1}`);
    vals.push(updates.verifyTotals === false ? 0 : 1);
  }
  if (updates.perPage !== undefined) {
    cols.push(`per_page = $${vals.length + 1}`);
    vals.push(updates.perPage ? 1 : 0);
  }
  if (updates.dropSummaryRows !== undefined) {
    cols.push(`drop_summary_rows = $${vals.length + 1}`);
    vals.push(updates.dropSummaryRows ? 1 : 0);
  }
  if (updates.dateFormat !== undefined) {
    cols.push(`date_format = $${vals.length + 1}`);
    vals.push(updates.dateFormat || null);
  }
  if (updates.dateInputFormat !== undefined) {
    cols.push(`date_input_format = $${vals.length + 1}`);
    vals.push(updates.dateInputFormat || null);
  }
  if (!cols.length) return null;
  const r = await pool.query(`UPDATE templates SET ${cols.join(', ')} WHERE id = $${vals.length + 1} RETURNING *`, [...vals, id]);
  if (!r.rows[0]) return null;
  const updated = { ...r.rows[0], groupId: r.rows[0].group_id || null, verifyCoverage: r.rows[0].verify_coverage === 1, verifyTotals: r.rows[0].verify_totals === 0 ? false : true, perPage: r.rows[0].per_page === 1, dropSummaryRows: r.rows[0].drop_summary_rows === 1, dateFormat: r.rows[0].date_format || null, dateInputFormat: r.rows[0].date_input_format || null };
  await recordRevision(id);
  return updated;
}

function templateFieldsChanged(existing, updates) {
  // existing row from DB uses snake_case column names; updates use camelCase keys.
  const fields = [
    ['name', 'name'],
    ['schema', 'schema'],
    ['filter', 'filter'],
    ['keywords', 'keywords'],
    ['domain', 'domain'],
    ['group_id', 'groupId'],
    ['verify_coverage', 'verifyCoverage'],
    ['verify_totals', 'verifyTotals'],
    ['per_page', 'perPage'],
    ['drop_summary_rows', 'dropSummaryRows'],
    ['date_format', 'dateFormat'],
    ['date_input_format', 'dateInputFormat'],
  ];

  for (const [dbKey, updateKey] of fields) {
    if (updates[updateKey] === undefined) continue;

    const existingVal = existing[dbKey];
    const newVal = updates[updateKey];

    // Normalize booleans: DB stores 0/1, updates come as booleans.
    if (typeof existingVal === 'number' && typeof newVal === 'boolean') {
      if (existingVal !== (newVal ? 1 : 0)) return true;
    } else if (typeof existingVal === 'boolean' && typeof newVal === 'number') {
      if ((existingVal ? 1 : 0) !== newVal) return true;
    } else {
      // Normalize null/undefined/empty string for comparison.
      const normExisting = existingVal == null ? '' : String(existingVal);
      const normNew = newVal == null ? '' : String(newVal);
      if (normExisting !== normNew) return true;
    }
  }

  return false;
}

export async function deleteTemplate(id) {
  const r = await pool.query('DELETE FROM templates WHERE id = $1 RETURNING id', [id]);
  return r.rowCount > 0;
}

// --- Template revisions ------------------------------------------------

function templateSnapshot(row) {
  return {
    name: row.name,
    schema: row.schema || '',
    filter: row.filter || '',
    keywords: row.keywords || '',
    domain: row.domain || null,
    groupId: row.group_id || null,
    verifyCoverage: row.verify_coverage === 1 || row.verify_coverage === true,
    verifyTotals: row.verify_totals === 0 ? false : true,
    perPage: row.per_page === 1 || row.per_page === true,
    dropSummaryRows: row.drop_summary_rows === 1 || row.drop_summary_rows === true,
    dateFormat: row.date_format || null,
    dateInputFormat: row.date_input_format || null,
  };
}

async function recordRevision(templateId) {
  const r = await pool.query('SELECT * FROM templates WHERE id = $1', [templateId]);
  if (!r.rows[0]) return;
  const id = 'rev_' + crypto.randomBytes(6).toString('hex');
  await pool.query(
    'INSERT INTO template_revisions (id, template_id, snapshot, created_at) VALUES ($1, $2, $3, $4)',
    [id, templateId, JSON.stringify(templateSnapshot(r.rows[0])), Date.now()]
  );
  // Keep only the 10 most recent revisions for this template.
  await pool.query(
    `DELETE FROM template_revisions
     WHERE template_id = $1 AND id IN (
       SELECT id FROM template_revisions WHERE template_id = $1
       ORDER BY created_at DESC, id DESC OFFSET 10
     )`,
    [templateId]
  );
}

export async function getRevisions(templateId) {
  const r = await pool.query(
    'SELECT id, snapshot, created_at FROM template_revisions WHERE template_id = $1 ORDER BY created_at DESC, id DESC',
    [templateId]
  );
  return r.rows.map(rev => ({ id: rev.id, created_at: rev.created_at, snapshot: rev.snapshot }));
}

export async function restoreRevision(templateId, revisionId) {
  const r = await pool.query('SELECT snapshot FROM template_revisions WHERE id = $1 AND template_id = $2', [revisionId, templateId]);
  if (!r.rows[0]) return null;
  // updateTemplate already records a revision of the restored state, so do not
  // record again here (a second record would duplicate the history entry and
  // run the 10-cap eviction twice).
  return updateTemplate(templateId, r.rows[0].snapshot);
}

function hashApiKey(key) {
  return crypto.createHash('sha256').update(String(key)).digest('hex');
}

export async function createApiKey(userId, name) {
  const rawKey = 'neopxl_' + crypto.randomBytes(24).toString('hex');
  const keyHash = hashApiKey(rawKey);
  const id = crypto.randomBytes(8).toString('hex');
  const r = await pool.query(
    'INSERT INTO api_keys (id, user_id, key, name, created_at, last_used) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *',
    [id, userId, keyHash, name || 'API Key', Date.now(), null]
  );
  return { ...r.rows[0], key: rawKey, rawKey };
}

export async function getUserApiKeys(userId) {
  const r = await pool.query('SELECT id, user_id, key, name, created_at, last_used FROM api_keys WHERE user_id = $1 ORDER BY created_at DESC', [userId]);
  return r.rows.map(k => ({
    ...k,
    key: 'neopxl_••••••••••••••••',
  }));
}

export async function getApiKeyUser(key) {
  if (!key || typeof key !== 'string') return null;
  const keyHash = hashApiKey(key);
  // Support both SHA-256 hash and legacy unhashed keys
  const r = await pool.query('SELECT * FROM api_keys WHERE key = $1 OR key = $2', [keyHash, key]);
  const k = r.rows[0];
  if (!k) return null;
  // If stored as legacy raw key, automatically upgrade to SHA-256 hash
  if (k.key === key) {
    await pool.query('UPDATE api_keys SET key = $1, last_used = $2 WHERE id = $3', [keyHash, Date.now(), k.id]);
  } else {
    await pool.query('UPDATE api_keys SET last_used = $1 WHERE id = $2', [Date.now(), k.id]);
  }
  const u = (await pool.query('SELECT * FROM users WHERE id = $1', [k.user_id])).rows[0];
  if (!u) return null;
  const company = (await pool.query('SELECT * FROM companies WHERE id = $1', [u.company_id])).rows[0];
  return { id: u.id, email: u.email, role: u.role, role_id: u.role_id || null, active: u.active !== false, company_id: u.company_id, company_name: company?.name || '', _apiKeyId: k.id, _apiKeyName: k.name };
}

export async function revokeApiKey(id, userId) {
  const r = await pool.query('DELETE FROM api_keys WHERE id = $1 AND user_id = $2 RETURNING id', [id, userId]);
  return r.rowCount > 0;
}

/* ------------------------------------------------------------------ */
/* Roles & permissions                                                 */
/* ------------------------------------------------------------------ */

export async function getRoles() {
  const r = await pool.query('SELECT id, name, permissions, is_admin, created_at FROM roles ORDER BY is_admin DESC, created_at');
  return r.rows;
}

export async function getRole(id) {
  const r = await pool.query('SELECT id, name, permissions, is_admin, created_at FROM roles WHERE id = $1', [id]);
  return r.rows[0] || null;
}

export async function addRole(role) {
  const id = (role.id || 'role_' + crypto.randomBytes(6).toString('hex'));
  const r = await pool.query(
    'INSERT INTO roles (id, name, permissions, is_admin, created_at) VALUES ($1, $2, $3::jsonb, false, $4) RETURNING *',
    [id, role.name, JSON.stringify(role.permissions || {}), Date.now()]
  );
  return r.rows[0];
}

export async function updateRole(id, updates) {
  const r = await pool.query(
    `UPDATE roles SET name = $1, permissions = $2::jsonb WHERE id = $3 AND is_admin = false RETURNING *`,
    [updates.name, JSON.stringify(updates.permissions || {}), id]
  );
  return r.rows[0] || null;
}

export async function deleteRole(id) {
  // Never delete the admin role; unassign any users pointing at this role.
  const r = await pool.query(`DELETE FROM roles WHERE id = $1 AND is_admin = false RETURNING id`, [id]);
  if (r.rowCount) await pool.query(`UPDATE users SET role_id = NULL WHERE role_id = $1`, [id]);
  return r.rowCount > 0;
}

/**
 * Effective permissions for a user: admin gets everything; otherwise the
 * permissions of the assigned role (empty object when no role).
 */
export async function getUserPermissions(user) {
  if (!user) return {};
  if (user.role === 1) return fullPermissions();
  const role = user.role_id ? await getRole(user.role_id) : null;
  return (role && role.permissions) || {};
}

/** Fetch the current role/role_id for a user (fresh from DB). */
export async function getUserAuth(id) {
  const r = await pool.query('SELECT id, email, role, role_id, active, company_id, company_name, first_name, last_name FROM users WHERE id = $1', [id]);
  return r.rows[0] || null;
}

export async function getSetting(key) {
  const r = await pool.query('SELECT value FROM app_settings WHERE key = $1', [key]);
  if (!r.rows[0]) return null;
  const v = r.rows[0].value;
  return v === null ? null : v;
}

export async function setSetting(key, value) {
  await pool.query(
    'INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, $3) ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = $3',
    [key, JSON.stringify(value), Date.now()]
  );
}
