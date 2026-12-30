import { createServer } from 'http';
import { writeFile, mkdtemp, rm } from 'fs/promises';
import { readFileSync } from 'fs';
import { join, extname, basename } from 'path';
import { dirname } from 'path';
import { fileURLToPath } from 'url';
const __dirname = dirname(fileURLToPath(import.meta.url));
import { tmpdir } from 'os';
import crypto from 'crypto';
import pLimit from 'p-limit';
import { loadStore, addJob, updateJob, getStats, getFailureStats, getTicketCounts, getJobs, getJobCards, getJobCounts, shareJob, getJobShares, getShareForUser, getSharedJobCards, getSharedJobCounts, reportJob, updateReport, getReports, getTemplates, addTemplate, updateTemplate, deleteTemplate, cloneTemplate, getGroups, addGroup, updateGroup, deleteGroup, getRevisions, restoreRevision, getUsers, getUserByEmail, addUser, updateUser, deleteUser, setUserActive, getCompanies, addCompany, updateCompany, deleteCompany, createApiKey, getUserApiKeys, revokeApiKey, deleteJob, cancelJob, markOrphanedJobsAsError, getJobResultData, getSetting, setSetting, getRoles, getRole, addRole, updateRole, deleteRole, getUserPermissions, getUserAuth } from './models/store.mjs';
import { PERMISSION_KEYS, fullPermissions, permissionLabel } from './middlewares/permissions.mjs';
import { hashPassword, comparePassword, signToken, verifyToken, authGuard } from './middlewares/auth.mjs';
import 'dotenv/config';
import { neopxl } from 'core';
import { generateMarkdownDocument } from '../extractor/src/utils/generateMarkdown.js';
import { convertToZodSchema } from '../extractor/src/utils/convertToZodSchema.js';
import { getExtractor, OpenAIModels, GoogleModels, isNuExtractModel } from '../extractor/src/extractors/index.js';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { BASE_EXTRACTION_PROMPT } from '../extractor/src/prompts.js';
import { verifyTotals, verifyCoverage, applyTotalFromItems } from './services/verifyTotals.mjs';
import { templates } from '../extractor/src/services/templates.js';
import { sendNotificationEmail, testEmailConnector } from './services/email.mjs';
import { generateSchema } from '../schema-service/generateSchema.js';
import { initDb, closeDb } from './models/db.mjs';
import { loadStorageConfig, getStorageConnectors, getStorageConnector, addStorageConnector, deleteStorageConnector, setActiveStorageConnector, putJobFiles, openJobFile, testS3Connection, deleteJobFiles } from './services/storage.mjs';
import { buildCsvExport } from './services/csvExport.mjs';
import { dropSummaryRowsFromResult } from './middlewares/rowGuards.mjs';
import { normalizeCurrencyFields, findCurrencyFieldGroups, reconcileCurrencyAmounts } from './services/currencyFields.mjs';
import { repairPipeTablesPages } from './services/pipeTableRepair.mjs';
import { PDF_PREVIEW_EXT, CONVERT_TO_PDF_EXT, streamToBuffer, fileToPreviewPdf, convertFileToPdfPath } from './services/pdfPreview.mjs';
import { buildAdditionalInstruction, sanitizeSchema } from './middlewares/promptGuard.mjs';
import { PORT, PYTHON, ALLOWED, SCHEMA_ALLOWED, MAX_SCHEMA_FILES, MAX_BODY_SIZE } from './config/index.mjs';

// Default domain profiles and prompt templates. These are overridable at runtime
// via app_settings (editable under AI Settings) — nothing here is a hard contract.
const DEFAULT_DOMAINS = {
  aviation: {
    label: 'Aviation',
    prompt: '',
    chargeTypeAliases: {
      'LANDING FEES': ['^landing', '^atterrissage', '^diritto approdo', '^aterrizaje'],
      'TAKE OFF FEES': ['^take[- ]?off', '^takeoff', '^decollo'],
    },
    movementPattern: { flightPrefix: '[A-Z0-9]{2,3}', runwayKeyword: 'RWY', defaultAirport: null },
    fieldVocabulary: {
      flight_number: "\\b(?=[A-Z0-9]{0,3}[A-Z])[A-Z0-9]{2,3}\\s?\\d{2,4}(?:/[A-Z])?\\b(?![-.]\\d)",
      aircraft_registration: "\\b(?:A6[A-Z]{3}|[A-Z]{5}|\\d[A-Z]{3}|[A-Z]{4})\\b",
      date: "\\b\\d{1,2}[-./]\\d{1,2}(?:[-./]\\d{2,4})?\\b",
      time: "\\b\\d{1,2}:\\d{2}\\b",
      origin: "\\b[A-Z]{4}\\b",
      destination: "\\b[A-Z]{4}\\b",
    },
  },
  generic: { label: 'Generic', prompt: '', chargeTypeAliases: {}, movementPattern: null, fieldVocabulary: {} },
};

const DEFAULT_CLASSIFY_PROMPT = `You are a document classifier. Analyze the document and determine which single template below best matches it.

AVAILABLE TEMPLATES:
{{TEMPLATES}}

RULES:
- Choose the template whose name, description, and keywords best match the document's content and structure.
- Do NOT guess from generic words like "amount", "quantity", "date", or "total" — those appear in most documents.
- If no template clearly matches, return Unknown.
- Do NOT fabricate a template id — only use ids from the list above.

Return ONLY the template id (e.g., np_001) or the word Unknown.`;

// Runtime AI configuration cache (base prompt, classify prompt, domains).
let _aiConfig = null;
let _aiModel = null;
let _parser = null;
let _emailConnector = null;
let _notifications = null;
function getAiConfig() {
  return _aiConfig || { basePrompt: BASE_EXTRACTION_PROMPT, classifyPrompt: DEFAULT_CLASSIFY_PROMPT, domains: DEFAULT_DOMAINS };
}
async function loadAiConfig() {
  const [base, classify, domains, model, parser, emailConnector, notifications] = await Promise.all([
    getSetting('ai.base_prompt'),
    getSetting('ai.classify_prompt'),
    getSetting('domains'),
    getSetting('ai.model'),
    getSetting('parser'),
    getSetting('email_connector'),
    getSetting('notifications'),
  ]);
  _aiConfig = {
    basePrompt: typeof base === 'string' && base.trim() ? base : BASE_EXTRACTION_PROMPT,
    classifyPrompt: typeof classify === 'string' && classify.trim() ? classify : DEFAULT_CLASSIFY_PROMPT,
    domains: domains && typeof domains === 'object' && !Array.isArray(domains) ? domains : DEFAULT_DOMAINS,
  };
  _aiModel = (typeof model === 'string' && model.trim()) ? model.trim() : (process.env.MODEL || 'gemini-2.5-flash');
  _parser = (typeof parser === 'string' && parser.trim()) ? parser.trim() : 'ocria';
  _emailConnector = emailConnector && typeof emailConnector === 'object' && !Array.isArray(emailConnector) ? emailConnector : null;
  _notifications = notifications && typeof notifications === 'object' && !Array.isArray(notifications) ? notifications : {};
  return _aiConfig;
}

// The single source of truth for the active Gemini model: the persisted
// setting first, then the MODEL env var, then the default.
function getModel() {
  return _aiModel || process.env.MODEL || 'gemini-2.5-flash';
}

function getParser() {
  return _parser || 'ocria';
}

function getEmailConnector() {
  return _emailConnector;
}

function getNotifications() {
  return _notifications || {};
}

// Redact secrets from the connector before it is ever sent to the browser.
function redactEmailConnector(conn) {
  const c = { provider: conn.provider, to: conn.to || '' };
  if (conn.smtp) c.smtp = { ...conn.smtp, pass: undefined, hasPass: !!conn.smtp.pass };
  if (conn.gmail) c.gmail = { ...conn.gmail, appPassword: undefined, hasAppPassword: !!conn.gmail.appPassword };
  if (conn.azure) c.azure = { ...conn.azure, clientSecret: undefined, hasClientSecret: !!conn.azure.clientSecret };
  return c;
}

// Merge an incoming connector payload onto the stored one, keeping a secret
// that was not re-entered (the form leaves secrets blank to mean "unchanged").
function mergeEmailConnector(existing, incoming) {
  const merged = {
    provider: incoming.provider || existing.provider || 'smtp',
    to: incoming.to !== undefined ? incoming.to : (existing.to || ''),
  };
  if (incoming.smtp || existing.smtp) {
    merged.smtp = {
      ...(existing.smtp || {}),
      ...(incoming.smtp || {}),
      pass: incoming.smtp?.pass ? incoming.smtp.pass : (existing.smtp?.pass || ''),
    };
  }
  if (incoming.gmail || existing.gmail) {
    merged.gmail = {
      ...(existing.gmail || {}),
      ...(incoming.gmail || {}),
      appPassword: incoming.gmail?.appPassword ? incoming.gmail.appPassword : (existing.gmail?.appPassword || ''),
    };
  }
  if (incoming.azure || existing.azure) {
    merged.azure = {
      ...(existing.azure || {}),
      ...(incoming.azure || {}),
      clientSecret: incoming.azure?.clientSecret ? incoming.azure.clientSecret : (existing.azure?.clientSecret || ''),
    };
  }
  return merged;
}

// Fire a failure notification if the "notify on error" toggle is on. Best-effort:
// a notification that fails to send must never take down the job pipeline.
async function notifyOnError(jobId, errMsg) {
  try {
    const notif = getNotifications();
    const conn = getEmailConnector();
    if (!conn || !conn.to) return;
    const msg = errMsg || 'unknown error';
    const creditRelated = /402|429|payment required|quota|credits?\s*(?:exhausted|expired|exceeded|depleted)/i.test(msg);
    if (notif && notif.notifyOnError) {
      await sendNotificationEmail(conn, { subject: `Neopxl AI — task ${jobId} failed`, text: `Task ${jobId} failed: ${msg}` });
    }
    if (notif && notif.notifyOnCreditLow && creditRelated) {
      await sendNotificationEmail(conn, { subject: 'Neopxl AI — Gemini credits low', text: `Task ${jobId} hit a credit/quota error: ${msg}` });
    }
  } catch (_) {
    console.error('Failed to send error notification:', _.message || _);
  }
}

/* ------------------------------------------------------------------ */
/* Permissions                                                         */
/* ------------------------------------------------------------------ */

function isAdmin(user) {
  return !!(user && user.role === 1);
}

/**
 * Authenticate and require a permission. Returns the user on success, or null
 * after writing a 401/403 response. Admin bypasses all checks.
 */
async function authWithPerm(req, res, perm) {
  const user = await authGuard(req, res);
  if (!user) return null;
  if (isAdmin(user)) return user;
  const perms = await getUserPermissions(user);
  if (perm && !perms[perm]) {
    sendJSON(res, 403, { error: 'Forbidden' });
    return null;
  }
  return user;
}

async function publicUser(user) {
  if (!user) return null;
  const perms = await getUserPermissions(user);
  let roleName = null;
  if (isAdmin(user)) roleName = 'Admin';
  else if (user.role_id) { const r = await getRole(user.role_id); roleName = r?.name || null; }
  return {
    id: user.id, email: user.email, role: user.role, role_id: user.role_id || null,
    role_name: roleName, permissions: perms, active: user.active !== false,
    company_id: user.company_id, company_name: user.company_name,
    first_name: user.first_name || null, last_name: user.last_name || null,
  };
}

const MIME = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  txt: 'text/plain; charset=utf-8',
  html: 'text/html; charset=utf-8',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel',
  csv: 'text/csv; charset=utf-8',
};
const jobs = new Map();
const schemaJobs = new Map();

function setStatusMessage(jobId, message) {
  if (!jobId) return;
  const cur = jobs.get(jobId);
  if (cur) jobs.set(jobId, { ...cur, statusMessage: message });
  if (message) updateJob(jobId, { statusMessage: message }).catch(() => {});
}

async function persistJobFiles(jobId, files) {
  return putJobFiles(jobId, files);
}

async function readBodyBuffer(req, maxSize = MAX_BODY_SIZE) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > maxSize) {
        req.destroy();
        reject(new Error('Request payload exceeds maximum allowed size (50MB)'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readBodyText(req, maxSize = 5 * 1024 * 1024) {
  const buf = await readBodyBuffer(req, maxSize);
  return buf.toString('utf-8');
}

function safeUploadFilename(fn) {
  return (fn || 'document').split(/[/\\]/).pop().replace(/[^\w.\- ]+/g, '_') || 'document';
}

function getBoundary(contentType) {
  const m = contentType?.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
  return (m?.[1] || m?.[2])?.trim();
}

// Parse a multipart/form-data body into an array of uploaded files and a map of
// plain fields. Unlike the old single-file parser, every part carrying a
// filename is collected — repeated `file` fields are allowed.
function parseMultipartBuffer(buf, boundary) {
  const raw = buf.toString('latin1');
  const parts = raw.split(`--${boundary}`).filter(p => p.includes('name='));
  const files = [];
  const fields = {};
  for (const part of parts) {
    const trimmed = part.trim();
    if (trimmed === '' || trimmed === '--') continue;
    const hEnd = part.indexOf('\r\n\r\n');
    if (hEnd === -1) continue;
    const header = part.slice(0, hEnd);
    const body = part.slice(hEnd + 4);
    const name = header.match(/name="([^"]+)"/)?.[1];
    const fn = header.match(/filename="([^"]*)"/)?.[1];
    if (fn !== undefined) {
      const dataStr = body.endsWith('\r\n') ? body.slice(0, -2) : body;
      files.push({ data: Buffer.from(dataStr, 'latin1'), filename: safeUploadFilename(fn) });
    } else if (name) {
      fields[name] = body.replace(/\r?\n$/, '');
    }
  }
  return { files, fields };
}

// Rename duplicate uploads (e.g. two files both called "invoice.pdf") so stored
// names never collide on disk or in object storage.
function uniqueFilenames(files) {
  const seen = new Set();
  return files.map(f => {
    let name = f.filename;
    let i = 2;
    while (seen.has(name)) {
      const dot = f.filename.lastIndexOf('.');
      name = dot === -1 ? `${f.filename}_${i}` : `${f.filename.slice(0, dot)}_${i}${f.filename.slice(dot)}`;
      i++;
    }
    seen.add(name);
    return { ...f, filename: name };
  });
}

function joinFileNames(files) {
  return (files || []).map(f => f.filename || f.name || 'document').join(' + ');
}

function sendJSON(res, code, data) {
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-cache',
    'Access-Control-Allow-Origin': '*',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
  });
  res.end(JSON.stringify(data));
}

function authFromQuery(url, res) {
  const tok = url.searchParams.get('token');
  if (!tok) return null;
  try { return verifyToken(tok); } catch { return null; }
}

function jsonSchemaToNeopxl(obj) {
  if (Array.isArray(obj)) return obj;
  if (obj.name !== undefined && obj.type) return obj;
  const props = obj.properties;
  if (props && typeof props === 'object') {
    const req = Array.isArray(obj.required) ? obj.required : null;
    return Object.entries(props).map(([name, def]) => {
      const field = { name, type: def.type || 'string' };
      if (def.description) field.description = def.description;
      if (def.format) field.format = def.format;
      if (req) field.required = req.includes(name);
      if (def.properties) field.children = jsonSchemaToNeopxl(def);
      if (def.type === 'array' && def.items) {
        field.children = jsonSchemaToNeopxl(def.items);
        if (field.children.length === 0) field.children = undefined;
      }
      return field;
    });
  }
  return null;
}

const DATE_MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December'];
const DATE_MONTHS_SHORT = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

function isDateField(field) {
  if (!field || typeof field !== 'object') return false;
  if (field.type && field.type !== 'string') return false;
  const name = field.name || '';
  const fmt = field.format || '';
  if (/\bdate\b/i.test(name.replace(/[_-]/g, ' '))) return true;
  if (/(?<=[a-z])Date/.test(name)) return true;
  if (/date/i.test(fmt)) return true;
  if (/[YD]/.test(fmt)) return true;
  return false;
}

function dateFieldPaths(fields, prefix = []) {
  const paths = [];
  for (const f of fields || []) {
    if (!f || typeof f !== 'object') continue;
    const path = [...prefix, f.name];
    if (f.children && Array.isArray(f.children) && f.children.length) {
      paths.push(...dateFieldPaths(f.children, path));
    } else if (isDateField(f)) {
      paths.push({ path, hint: f.format || '' });
    }
  }
  return paths;
}

function parseDateParts(value, hint = '') {
  if (value == null) return null;
  let s = String(value).trim().replace(/[Tt]/g, ' ');
  if (!s) return null;
  const timeMatch = s.match(/\d{1,2}:\d{2}(:\d{2})?\s*(AM|PM)?/i);
  if (timeMatch) s = s.slice(0, timeMatch.index).trim();
  if (!s) return null;
  const months = { jan:1,feb:2,mar:3,apr:4,may:5,jun:6,jul:7,aug:8,sep:9,oct:10,nov:11,dec:12 };
  let month = null;
  const monMatch = s.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*/i);
  if (monMatch) month = months[monMatch[1].toLowerCase()];
  const nums = (s.match(/\d+/g) || []).map(Number);
  if (nums.length < 2) return null;
  let year = null;
  const yearFirst = /^Y/i.test(hint);
  const yearLeading = /^\s*\d{4}[-\/.\s]/.test(s);
  for (let i = 0; i < nums.length; i++) {
    if (nums[i] > 1000 && nums[i] < 3000) { year = nums[i]; nums.splice(i, 1); break; }
  }
  if (year === null) {
    if (nums.length >= 3) year = 2000 + nums.pop();
    else return null;
  }
  let day = null;
  if (month !== null) {
    day = nums[0];
  } else if (nums.length >= 2) {
    let a = nums[0], b = nums[1];
    if (a > 12) { day = a; month = b; }
    else if (b > 12) { month = a; day = b; }
    else if (yearFirst || yearLeading) { month = a; day = b; }
    else if (/^D/i.test(hint)) { day = a; month = b; }
    else if (/^M/i.test(hint)) { month = a; day = b; }
    else { day = a; month = b; }
  } else return null;
  if (!month || !day || month < 1 || month > 12 || day < 1 || day > 31) return null;
  return { year, month, day };
}

function renderDate(parts, format) {
  if (!parts || !format) return null;
  const { year, month, day } = parts;
  const pad = n => String(n).padStart(2, '0');
  const tokens = {
    YYYY: String(year),
    YY: String(year).slice(-2),
    MMMM: DATE_MONTHS[month - 1],
    MMM: DATE_MONTHS_SHORT[month - 1],
    MM: pad(month),
    M: String(month),
    DD: pad(day),
    D: String(day),
  };
  return format.replace(/YYYY|YY|MMMM|MMM|MM|DD|D|M/g, t => tokens[t] ?? t);
}

function reformatDate(value, format, hint = '') {
  const parts = parseDateParts(value, hint);
  if (!parts) return null;
  return renderDate(parts, format);
}

function applyDateFormats(data, paths, format) {
  for (const p of paths) {
    const path = p.path || p;
    const hint = p.hint || '';
    const setAt = (node, idx) => {
      if (node == null || typeof node !== 'object') return;
      if (idx === path.length - 1) {
        const val = node[path[idx]];
        if (typeof val === 'string' && val.trim()) {
          const formatted = reformatDate(val, format, hint);
          if (formatted !== null) node[path[idx]] = formatted;
        }
        return;
      }
      const next = node[path[idx]];
      if (Array.isArray(next)) {
        for (const item of next) setAt(item, idx + 1);
      } else if (next && typeof next === 'object') {
        setAt(next, idx + 1);
      }
    };
    setAt(data, 0);
  }
  return data;
}

function fixDatesFromSource(markdown, data, paths, inputFormat, outputFormat) {
  if (!markdown || !data || typeof data !== 'object') return data;
  markdown = String(markdown).replace(/<br\s*\/?>/gi, ' ');
  const lines = markdown.split('\n');
  const isDayFirst = /^DD/i.test(inputFormat || '');
  const findDateFor = row => {
    if (!row || typeof row !== 'object') return null;
    const fl = String(row.flight_number || row.flight_no || row.flight || row.movement_number || '').replace(/\s/g, '');
    if (!fl) return null;
    const times = [row.ata, row.atd, row.time, row.movement_time].filter(t => t && /^\d{1,2}:\d{2}/.test(String(t)));
    for (const line of lines) {
      if (!line.replace(/\s/g, '').includes(fl)) continue;
      if (times.length && !times.some(t => line.includes(String(t)))) continue;
      const m = line.match(/\b(\d{1,2})[.\-\/](\d{1,2})[.\-\/](\d{4})\b/);
      if (m) {
        const a = +m[1], b = +m[2], y = +m[3];
        const day = isDayFirst ? a : b;
        const month = isDayFirst ? b : a;
        if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
          return renderDate({ year: y, month, day }, outputFormat);
        }
      }
    }
    return null;
  };
  for (const p of paths) {
    const path = p.path || p;
    const setAt = (node, idx) => {
      if (node == null || typeof node !== 'object') return;
      if (idx === path.length - 1) {
        if (typeof node[path[idx]] === 'string') {
          const fixed = findDateFor(node);
          if (fixed) node[path[idx]] = fixed;
        }
        return;
      }
      const next = node[path[idx]];
      if (Array.isArray(next)) {
        for (const item of next) setAt(item, idx + 1);
      } else if (next && typeof next === 'object') {
        setAt(next, idx + 1);
      }
    };
    setAt(data, 0);
  }
  return data;
}

function monthYearFromMarkdown(markdown) {
  const md = String(markdown || '');
  const months = { jan:1,feb:2,mar:3,apr:4,may:5,jun:6,jul:7,aug:8,sep:9,oct:10,nov:11,dec:12 };
  const named = md.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{4})\b/i);
  if (named) return { year: +named[2], month: months[named[1].toLowerCase().slice(0, 3)] };
  const numeric = md.match(/\b(0?[1-9]|1[0-2])[\/\-.](\d{4})\b/);
  if (numeric) return { year: +numeric[2], month: +numeric[1] };
  return null;
}

// The model sometimes emits a bare day number ("01", "09") for a date field when
// the document lists only days in a table and states the month/year in a header
// or summary block. Pair the day with that month/year and write the full date.
function fixBareDayDates(markdown, data, paths, outputFormat) {
  const my = monthYearFromMarkdown(markdown);
  if (!my) return data;
  const format = outputFormat || 'YYYY-MM-DD';
  for (const p of paths) {
    const path = p.path || p;
    const setAt = (node, idx) => {
      if (node == null || typeof node !== 'object') return;
      if (idx === path.length - 1) {
        const val = node[path[idx]];
        if (typeof val === 'string' && /^\d{1,2}$/.test(val.trim())) {
          const day = +val.trim();
          if (day >= 1 && day <= 31) {
            const rendered = renderDate({ year: my.year, month: my.month, day }, format);
            if (rendered) node[path[idx]] = rendered;
          }
        }
        return;
      }
      const next = node[path[idx]];
      if (Array.isArray(next)) {
        for (const item of next) setAt(item, idx + 1);
      } else if (next && typeof next === 'object') {
        setAt(next, idx + 1);
      }
    };
    setAt(data, 0);
  }
  return data;
}

function parseFilterConfig(str) {
  if (!str || typeof str !== 'string') return null;
  let parsed = null;
  try { parsed = JSON.parse(str); } catch { return null; }
  while (typeof parsed === 'string') {
    try { parsed = JSON.parse(parsed); } catch { break; }
  }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
}

function normalizeChargeTypes(data, aliases) {
  if (!data || typeof data !== 'object') return data;
  const matchers = [];
  if (aliases && typeof aliases === 'object') {
    for (const [canonical, variants] of Object.entries(aliases)) {
      const list = Array.isArray(variants) ? variants : [variants];
      for (const v of list) {
        if (typeof v === 'string' && v) matchers.push({ canonical, re: new RegExp(v, 'i') });
      }
    }
  }
  if (!matchers.length) return data;
  const walk = node => {
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (!node || typeof node !== 'object') return;
    if (typeof node.charges_type === 'string') {
      const t = node.charges_type.trim();
      for (const m of matchers) { if (m.re.test(t)) { node.charges_type = m.canonical; break; } }
    }
    Object.values(node).forEach(walk);
  };
  walk(data);
  return data;
}

function canonicalizeMovements(data, markdown) {
  if (!data || typeof data !== 'object') return data;
  markdown = String(markdown || '').replace(/<br\s*\/?>/gi, ' ');
  const lines = markdown ? markdown.split('\n') : [];
  const pick = r => {
    for (const f of ['flight_number', 'flight_no', 'flight', 'movement_number']) {
      const v = r[f];
      if (v !== undefined && v !== null && String(v).trim() !== '' && String(v).trim().toLowerCase() !== 'null') return String(v).trim();
    }
    return null;
  };
  const dateOf = r => {
    for (const f of ['date', 'movement_date', 'flight_date', 'landing_date']) {
      const v = r[f];
      if (v !== undefined && v !== null && String(v).trim() !== '' && String(v).trim().toLowerCase() !== 'null') return String(v).trim();
    }
    return null;
  };
  const timeOf = r => {
    for (const f of ['ata', 'atd', 'movement_time', 'time', 'departure_time', 'arrival_time']) {
      const v = r[f];
      if (v !== undefined && v !== null && String(v).trim() !== '' && String(v).trim().toLowerCase() !== 'null') {
        const m = String(v).match(/\d{1,2}:\d{2}/);
        if (m) return m[0];
      }
    }
    return null;
  };
  const typeOf = r => {
    for (const f of ['charges_type', 'charge_type', 'type']) {
      const v = r[f];
      if (v !== undefined && v !== null && String(v).trim() !== '' && String(v).trim().toLowerCase() !== 'null') return String(v).trim();
    }
    return null;
  };
  const completeness = r => Object.keys(r).filter(k => {
    const v = r[k];
    return v !== undefined && v !== null && String(v).trim() !== '' && String(v).trim().toLowerCase() !== 'null';
  }).length;
  const findSourceTime = (fl, date) => {
    const flat = fl.replace(/\s+/g, '');
    const dm = String(date).match(/^(\d{2})-(\d{2})-(\d{4})$/);
    if (!dm) return null;
    const matches = [];
    for (const line of lines) {
      if (!line.replace(/\s+/g, '').includes(flat)) continue;
      const dmatch = line.match(/\b(\d{1,2})[.\-\/](\d{1,2})[.\-\/](\d{4})\b/);
      if (!dmatch) continue;
      const y = +dmatch[3], mo = +dmatch[2], dd = +dmatch[1];
      if (y !== +dm[3] || mo !== +dm[2] || dd !== +dm[1]) continue;
      const t = line.match(/\b(\d{1,2}):(\d{2})\b/);
      matches.push({ line, time: t ? t[0] : null });
    }
    if (matches.length === 1) return matches[0].time;
    return null;
  };
  const bestOf = rows => {
    if (rows.length === 1) return rows[0];
    const types = {};
    for (const r of rows) { const t = typeOf(r) || '(none)'; types[t] = (types[t] || 0) + 1; }
    const top = Object.entries(types).sort((a, b) => b[1] - a[1]);
    const fl = pick(rows[0]) || '';
    const suffixA = /\/A$/i.test(fl);
    const suffixD = /\/D$/i.test(fl);
    if (top.length > 1 && top[0][1] === top[1][1] && (suffixA || suffixD)) {
      const prefer = suffixA ? /landing/i : /take\s?-?off/i;
      const favored = rows.find(r => prefer.test(typeOf(r) || ''));
      if (favored) return favored;
    }
    return rows.sort((a, b) => completeness(b) - completeness(a))[0];
  };
  const processArray = arr => {
    const out = [];
    const groups = new Map();
    for (const r of arr) {
      if (!r || typeof r !== 'object') { out.push(r); continue; }
      const fl = pick(r), date = dateOf(r);
      if (!fl || !date) { out.push(r); continue; }
      const key = `${fl}|${date}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(r);
    }
    for (const [key, rows] of groups) {
      const [fl, date] = key.split('|');
      const correctedTime = findSourceTime(fl, date);
      if (correctedTime) {
        const best = bestOf(rows);
        if ('atd' in best) best.atd = correctedTime;
        if ('ata' in best) best.ata = correctedTime;
        out.push(best);
        continue;
      }
      const timeGroups = new Map();
      for (const r of rows) {
        const t = timeOf(r) || '';
        if (!timeGroups.has(t)) timeGroups.set(t, []);
        timeGroups.get(t).push(r);
      }
      const times = [...timeGroups.keys()];
      const timed = times.filter(t => t !== '');
      const noTimeRows = timeGroups.get('') || [];
      if (noTimeRows.length) {
        timeGroups.delete('');
        if (timed.length === 1) timeGroups.get(timed[0]).push(...noTimeRows);
        else for (let i = 0; i < noTimeRows.length; i++) timeGroups.set(`?${out.length}_${i}`, [noTimeRows[i]]);
      }
      for (const [, trows] of timeGroups) out.push(bestOf(trows));
    }
    return out;
  };
  const walk = node => {
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) walk(node[i]);
      return;
    }
    if (!node || typeof node !== 'object') return;
    for (const [k, v] of Object.entries(node)) {
      if (Array.isArray(v)) node[k] = processArray(v);
      else if (v && typeof v === 'object') walk(v);
    }
  };
  walk(data);
  return data;
}

// The model sometimes emits a "null" placeholder as a *string* instead of JSON
// null — and can embellish it (e.g. ":::null:::", "NULL", " null "). Scrub every
// such placeholder to a real null so downstream consumers see a clean value.
// Only strings that are PURELY a null-ish token are touched; a real value like
// "null island" or "Null" inside a longer string is left alone.
const NULL_TOKEN_RE = /^[^A-Za-z0-9]*(?:null|nil|none|n\/a|undefined)[^A-Za-z0-9]*$/i;

function scrubNullStrings(data) {
  if (data === null || typeof data !== 'object') return data;
  const walk = (node) => {
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        if (typeof node[i] === 'string' && NULL_TOKEN_RE.test(node[i].trim())) node[i] = null;
        else if (node[i] && typeof node[i] === 'object') walk(node[i]);
      }
    } else {
      for (const k of Object.keys(node)) {
        const v = node[k];
        if (typeof v === 'string' && NULL_TOKEN_RE.test(v.trim())) node[k] = null;
        else if (v && typeof v === 'object') walk(v);
      }
    }
  };
  walk(data);
  return data;
}

function normalizeMarkdown(md) {
  return String(md || '').replace(/<br\s*\/?>/gi, ' ').replace(/\*\*/g, '');
}

function parseAmountGeneric(s) {
  const t = String(s ?? '').replace(/\*\*/g, '').trim();
  const m = t.match(/\d[\d.,]*/);
  if (!m) return null;
  const raw = m[0];
  const ci = raw.lastIndexOf(',');
  const di = raw.lastIndexOf('.');
  let n;
  if (ci >= 0 && di >= 0) {
    n = ci > di ? raw.replace(/\./g, '').replace(',', '.') : raw.replace(/,/g, '');
  } else if (ci >= 0) {
    n = raw.slice(ci + 1).length <= 2 ? raw.replace(',', '.') : raw.replace(/,/g, '');
  } else if (di >= 0) {
    n = raw;
  } else {
    n = raw.length >= 4 ? raw.slice(0, -2) + '.' + raw.slice(-2) : raw;
  }
  const v = parseFloat(n);
  return Number.isFinite(v) ? v : null;
}

function formatDateGeneric(d, year, dateFormat) {
  const m = String(d ?? '').match(/^(\d{1,2})[-./](\d{1,2})(?:[-./](\d{2,4}))?$/);
  if (!m) return d || null;
  const dd = +m[1], mm = +m[2];
  let y = m[3] ? +m[3] : (year || null);
  if (y && y < 100) y += 2000;
  if (mm < 1 || mm > 12 || dd < 1 || dd > 31) return d;
  return renderDate({ year: y, month: mm, day: dd }, dateFormat || 'DD-MM-YYYY');
}

function cleanChargeName(n) {
  return String(n ?? '').replace(/^\s*[A-Z0-9]\s+/, '').replace(/^\s*(?:[A-Z]{3}\s+)+/, '').trim();
}

// Generic, schema/domain-driven record extractor. Replaces the previous per-layout
// parsers. It locates record rows (a line with a flight number + a registration + a date),
// then associates amount/description charges with the nearest preceding record whose
// direction matches (landing → arrival, take-off → departure). All field patterns and
// charge-type names come from config (domain fieldVocabulary + chargeTypeAliases).
function extractRecords(markdown, chargeAliases, vocab, dateFormat) {
  const lines = normalizeMarkdown(markdown).split('\n');
  const year = String(markdown).match(/\b(20\d{2})\b/)?.[1] || null;
  const v = vocab || {};
  const flightRe = new RegExp(v.flight_number || "\\b(?=[A-Z0-9]{0,3}[A-Z])[A-Z0-9]{2,3}\\s?\\d{2,4}(?:/[A-Z])?\\b(?![-.]\\d)", 'g');
  const regRe = new RegExp(v.aircraft_registration || "\\b(?:A6[A-Z]{3}|[A-Z]{5}|\\d[A-Z]{3}|[A-Z]{4})\\b");
  const dateRe = new RegExp(v.date || "\\b\\d{1,2}[-./]\\d{1,2}(?:[-./]\\d{2,4})?\\b", 'g');
  // Recover dates whose separators were dropped by the converter, e.g. "2162026" → "21-6-2026".
  const degradedDateRe = /\b(\d{1,2})(\d{1,2})((?:19|20)\d{2})\b/g;
  const collectDates = line => {
    const out = [];
    for (const m of line.matchAll(dateRe)) out.push(m[0]);
    for (const m of line.matchAll(degradedDateRe)) {
      const d = +m[1], mo = +m[2], y = +m[3];
      if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) out.push(`${d}-${mo}-${y}`);
    }
    return out;
  };
  const timeRe = new RegExp(v.time || "\\b\\d{1,2}:\\d{2}\\b");
  const icaoRe = new RegExp(v.origin || "\\b[A-Z]{4}\\b", 'g');
  // Monetary amounts only (decimal + 2 digits, not followed by a digit or dot) — avoids
  // matching serial numbers ("1.952.449") and dates ("22.07.") as amounts.
  const amountRe = /(\d[\d,]*(?:\.\d{2}|,\d{2}))(?![\d.])/g;
  const feeTypes = Object.entries(chargeAliases || {}).map(([name, variants]) => ({
    name,
    re: new RegExp((Array.isArray(variants) ? variants : [variants]).map(x => String(x).replace(/^\^/, '')).map(x => '(' + x + ')').join('|'), 'i'),
    isTakeoff: /take/i.test(name),
  }));

  const out = [];
  let lastArrival = null, lastDeparture = null, stopCharges = false;
  const pushNameCharges = t => {
    const nameRe = /([A-Za-z][A-Za-z .&/-]{2,30}?)\s*:/g;
    const names = [...t.matchAll(nameRe)].map(m => cleanChargeName(m[1])).filter(n => n.length > 2);
    const amts = [...t.matchAll(amountRe)].map(m => m[0]);
    if (!names.length || !amts.length) return false;
    for (let i = 0; i < names.length && i < amts.length; i++) {
      const amt = parseAmountGeneric(amts[i]);
      if (!amt) continue;
      const isTakeoff = /take\s?-?off|takeoff/i.test(names[i]);
      const mov = isTakeoff ? lastDeparture : lastArrival;
      if (!mov) continue;
      out.push({ flight_number: isTakeoff ? mov.departure : mov.arrival, aircraft_registration: mov.reg, date: formatDateGeneric(mov.date, year, dateFormat), origin: mov.origin, net_amount: amt, base_amount: amt, description: names[i], charges_type: names[i], ata: isTakeoff ? null : mov.time, atd: isTakeoff ? mov.time : null, airport: null });
    }
    return true;
  };
  // A markdown table header is the row immediately followed by a separator row
  // like `|---|---|---|` (only pipes, dashes, colons, spaces). A repeated header
  // on a continued table must NOT be treated as a summary/total marker.
  const isSeparatorRow = s => /^\s*\|[\s:|-]+\|\s*$/.test(s);
  // A summary/total row carries a monetary VALUE, whereas a repeated column
  // header like "Total Charge" has only column names and no amount. Tables from
  // some converters omit the separator row entirely, so this is the reliable
  // signal that a line is a total ROW rather than a header.
  const hasMonetaryAmount = s => /(\d[\d,]*(?:\.\d{2}|,\d{2}))(?![\d.])/.test(s);
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    const t = line.trim();
    if (!t.startsWith('|') || !t.endsWith('|')) continue;
    if (stopCharges) continue;
    const isHeader = li + 1 < lines.length && isSeparatorRow(lines[li + 1]);
    // Summary / grand-total section marker — stop associating charges past it.
    // Only a total ROW (with a monetary value) stops; a repeated header must not.
    if (!isHeader && hasMonetaryAmount(t) && /(riepilogo|grand[- ]?total|\btotal\b)/i.test(t) && (lastArrival || lastDeparture)) {
      stopCharges = true;
      continue;
    }
    const flights = [...t.matchAll(flightRe)].map(m => m[0].replace(/\s+/g, ' ').toUpperCase());
    const reg = t.match(regRe);
    const dates = collectDates(t);
    if (flights.length && reg && dates.length) {
      const hasSuffix = flights.some(f => /\/[AD]$/.test(f));
      const arrival = hasSuffix ? (flights.find(f => /\/A$/.test(f)) || null) : (flights[0] || null);
      const departure = hasSuffix ? (flights.find(f => /\/D$/.test(f)) || null) : (flights[1] || null);
      const cells = t.slice(1, -1).split('|').map(c => c.trim()).filter(c => c !== '');
      const lastCell = cells[cells.length - 1];
      const inRowVal = parseAmountGeneric(lastCell);
      const inRow = (/[.,]/.test(lastCell) || (inRowVal != null && inRowVal > 200)) ? inRowVal : null;
      const icaos = [...t.matchAll(icaoRe)].map(m => m[0]).filter(x => x !== reg[0]);
      const mov = { arrival, departure, reg: reg[0], date: dates[0], time: t.match(timeRe)?.[0] || null, origin: icaos[0] || null };
      if (arrival) lastArrival = mov;
      if (departure) lastDeparture = mov;
      if (inRow && inRow > 1) {
        out.push({ flight_number: arrival, aircraft_registration: mov.reg, date: formatDateGeneric(mov.date, year, dateFormat), origin: mov.origin, net_amount: inRow, base_amount: inRow, description: null, charges_type: null, ata: null, atd: null, airport: null });
      }
      // Charges may be interleaved into a record row (transposed header+charges) — extract them too.
      pushNameCharges(t);
      continue;
    }
    if (pushNameCharges(t)) continue;
    for (const ft of feeTypes) {
      if (!ft.re.test(t)) continue;
      const amts = [...t.matchAll(amountRe)].map(m => parseAmountGeneric(m[0])).filter(x => x && x > 1);
      if (!amts.length) continue;
      const amt = amts[amts.length - 1];
      const mov = ft.isTakeoff ? lastDeparture : lastArrival;
      if (!mov) continue;
      out.push({ flight_number: ft.isTakeoff ? mov.departure : mov.arrival, aircraft_registration: mov.reg, date: formatDateGeneric(mov.date, year, dateFormat), origin: mov.origin, net_amount: amt, base_amount: amt, description: ft.name, charges_type: ft.name, ata: ft.isTakeoff ? null : mov.time, atd: ft.isTakeoff ? mov.time : null, airport: null });
      break;
    }
  }
  return out;
}

function reconcileMovementRows(markdown, data, arraySchema, dateInputFormat, dateFormat, pattern = {}, chargeAliases, vocab) {
  if (!markdown || !data || typeof data !== 'object') return data;
  const records = extractRecords(markdown, chargeAliases, vocab, dateFormat);
  if (records.length < 10) return data;
  const arrays = (arraySchema || []).filter(a => a.type === 'array' && Array.isArray(a.children) && a.children.length);
  if (!arrays.length) return data;
  const airportFrom = rows => {
    const counts = new Map();
    for (const r of rows) {
      const a = r?.airport;
      if (!a || String(a).trim() === '' || String(a).trim().toLowerCase() === 'null') continue;
      counts.set(String(a).trim(), (counts.get(String(a).trim()) || 0) + 1);
    }
    let mode = null, mc = 0;
    for (const [val, c] of counts) {
      if (/s\.p\.a|marconi/i.test(val)) continue;
      if (c > mc) { mode = val; mc = c; }
    }
    return mode || (pattern && pattern.defaultAirport) || null;
  };
  for (const arr of arrays) {
    if (!(arr.name in data) || !Array.isArray(data[arr.name])) continue;
    const existing = data[arr.name];
    // The regex extractor is a deterministic fallback, NOT an authoritative
    // source. The LLM reads the full document and is far better at arbitrary
    // layouts, so never let the regex REDUCE the number of rows the LLM already
    // extracted — only adopt the regex result when it recovered MORE rows
    // (i.e. the LLM missed some).
    if (Array.isArray(existing) && existing.length >= records.length) continue;
    const airport = airportFrom(existing);
    const itemFields = arr.children || [];
    data[arr.name] = records.map(r => {
      const row = {};
      for (const f of itemFields) {
        if (r[f.name] !== undefined) row[f.name] = r[f.name];
        else if (f.name === 'net_amount' || f.name === 'base_amount') row[f.name] = 0;
        else if (f.name === 'tax' || f.name === 'tax_rate' || f.name === 'line_total_aed' || f.name === 'line_total_usd' || f.name === 'quantity') row[f.name] = 0;
        else row[f.name] = null;
      }
      if (row.description == null) row.description = 'Landing Charge';
      if (row.charges_type == null) row.charges_type = row.description;
      if (row.airport == null) row.airport = airport;
      return row;
    });
  }
  return data;
}

// A table row split across a page boundary can be extracted twice: once as an
// incomplete row (flight number ending in a comma, e.g. "ABY587,") and once as
// the reconstructed full row ("ABY587,ABY588"). Collapse these: when two rows
// share the same date + registration and one flight number is an incomplete
// prefix of the other, drop the shorter one.
function dedupeSplitRows(data, arraySchema) {
  if (!data || typeof data !== 'object') return data;
  const trim = s => String(s ?? '').trim().replace(/,\s*$/, '');
  const field = (r, names) => {
    for (const n of names) {
      const v = r?.[n];
      if (v !== undefined && v !== null && String(v).trim() !== '') return String(v).trim();
    }
    return null;
  };
  for (const arr of arraySchema || []) {
    const rows = data[arr.name];
    if (!Array.isArray(rows) || rows.length < 2) continue;
    const remove = new Set();
    for (let i = 0; i < rows.length; i++) {
      const a = rows[i];
      const fa = trim(field(a, ['flight_number', 'flight', 'flight_no']));
      const ra = field(a, ['aircraft_registration', 'registration']);
      const da = field(a, ['date', 'movement_date', 'flight_date', 'landing_date']);
      if (!fa || !ra || !da) continue;
      for (let j = i + 1; j < rows.length; j++) {
        const b = rows[j];
        const fb = trim(field(b, ['flight_number', 'flight', 'flight_no']));
        const rb = field(b, ['aircraft_registration', 'registration']);
        const db = field(b, ['date', 'movement_date', 'flight_date', 'landing_date']);
        if (ra !== rb || da !== db || !fb || fa === fb) continue;
        if (fb.startsWith(fa + ',')) { remove.add(i); break; }
        if (fa.startsWith(fb + ',')) remove.add(j);
      }
    }
    if (remove.size) data[arr.name] = rows.filter((_, i) => !remove.has(i));
  }
  return data;
}

function applyFilter(data, filterConfig) {
  if (!filterConfig || !data || typeof data !== 'object') return data;
  const { dropIf, keepIf } = filterConfig;
  const result = Array.isArray(data) ? [...data] : { ...data };
  if (Array.isArray(result)) return result;

  const wordList = v => Array.isArray(v) ? v.filter(w => typeof w === 'string' && w !== '').map(w => w.toLowerCase()) : null;
  const norm = s => String(s ?? '').toLowerCase().replace(/[-\u2013\u2014_]+/g, ' ');
  // Match against every text-like field an item may use for its label, so the
  // filter works for any array schema (e.g. summary_of_charges uses
  // "charge_subject", flight_details uses "description"/"charges_type").
  const itemText = item => {
    if (!item || typeof item !== 'object') return '';
    const fields = ['description', 'charges_type', 'charge_type', 'charge_subject', 'subject', 'service', 'services', 'title'];
    return fields.map(f => norm(item[f])).filter(Boolean).join(' ');
  };
  // keepIf is a whitelist: require the FULL normalized phrase to match, so a
  // generic word like "charge" can't smuggle in "PRM charge" / "Security
  // charge" rows when the whitelist only intends "Take-off charge".
  const hitStrict = (text, w) => text.includes(norm(w));

  // dropIf is a blacklist: the loose single-word fallback stays, so variations
  // like "Handling Company's platform" still match "handling charges".
  const hitLoose = (text, w) => {
    const nw = norm(w);
    if (text.includes(nw)) return true;
    return nw.split(/\s+/).filter(Boolean).some(word => word.length >= 3 && text.includes(word));
  };
  const dropWords = wordList(dropIf);
  const keepWords = wordList(keepIf);

  for (const [key, value] of Object.entries(result)) {
    if (!Array.isArray(value)) continue;
    let rows = value;

    if (dropWords || keepWords) {
      rows = rows.filter(item => {
        const t = itemText(item);
        // keepIf takes precedence over dropIf: an item matching a keep keyword
        // is kept even if it also mentions a drop keyword (e.g. "Landing &
        // Security Charges" is a landing charge despite the word "security").
        // Only items that do NOT match keepIf are then subject to the drop list,
        // which exists to discard noise on top of "not in keepIf".
        if (keepWords && keepWords.length) {
          return keepWords.some(w => hitStrict(t, w));
        }
        if (dropWords && dropWords.some(w => hitLoose(t, w))) return false;
        return true;
      });
      result[key] = rows;
      continue;
    }

    if (dropIf && dropIf[key]) {
      const conditions = dropIf[key];
      rows = rows.filter(item => {
        for (const [field, pattern] of Object.entries(conditions)) {
          const val = item[field];
          if (Array.isArray(pattern)) {
            if (pattern.some(w => typeof w === 'string' && w !== '' && norm(val).includes(norm(w)))) return false;
          } else if (typeof pattern === 'string' && pattern !== '') {
            if (new RegExp(pattern, 'i').test(String(val ?? ''))) return false;
          } else if (pattern === '' || pattern === null) {
            if (val === undefined || val === null || val === '') return false;
          } else if (typeof val === 'number' || typeof val === 'string') {
            if (val === pattern) return false;
          }
        }
        return true;
      });
    }

    if (keepIf && keepIf[key]) {
      const conditions = keepIf[key];
      rows = rows.filter(item => {
        for (const [field, required] of Object.entries(conditions)) {
          if (required) {
            const val = item[field];
            if (Array.isArray(required)) {
              if (!required.some(w => typeof w === 'string' && w !== '' && norm(val).includes(norm(w)))) return false;
            } else if (typeof required === 'string') {
              if (!new RegExp(required, 'i').test(String(val ?? ''))) return false;
            } else if (val === undefined || val === null || val === '') {
              return false;
            }
          }
        }
        return true;
      });
    }

    result[key] = rows;
  }

  return result;
}

function arraySchemaOnly(schema) {
  if (!Array.isArray(schema)) return schema;
  return schema.filter(f => f.type === 'array');
}

// Deterministic, code-only validation of the extracted data against the schema.
// This is NOT an LLM pass — it just flags required fields that came back empty
// and scalar values of the wrong type, so gaps are visible instead of silently
// flipping between runs. Returns { missing, invalid, ok }.
function validateResult(data, schemaUsed) {
  const missing = [];
  const invalid = [];
  const isMissing = (v) => v === null || v === undefined || (typeof v === 'string' && v.trim() === '');

  const walk = (node, fields, path) => {
    if (!node || typeof node !== 'object' || !Array.isArray(fields)) return;
    for (const f of fields) {
      const val = node[f.name];
      const p = path ? `${path}.${f.name}` : f.name;
      if (f.type === 'object' && Array.isArray(f.children)) {
        if (val && typeof val === 'object') walk(val, f.children, p);
        else if (f.required && isMissing(val)) missing.push(p);
      } else if (f.type === 'array') {
        if (f.required && (!Array.isArray(val) || val.length === 0)) missing.push(p);
      } else {
        if (f.required && isMissing(val)) missing.push(p);
        else if (!isMissing(val) && (f.type === 'number' || f.type === 'integer') && typeof val !== 'number') {
          invalid.push({ field: p, expected: f.type, got: typeof val });
        }
      }
    }
  };

  walk(data, schemaUsed, '');
  return { missing, invalid, ok: missing.length === 0 && invalid.length === 0 };
}

async function extractPage(markdown, zodSchema, model, stats, prompt = getAiConfig().basePrompt, extraPrompt) {
  const extractor = getExtractor(model);
  const start = Date.now();
  const finalPrompt = extraPrompt ? `${prompt}\n\n${extraPrompt}` : prompt;
  // NuExtract fills a fixed-size template; cap its output so the weaker 2B can't
  // run away into a verbose, never-ending response (131072 let it grind 20+ min).
  const maxOutputTokens = isNuExtractModel(model) ? 4096 : 131072;
  const result = await extractor({ markdown, zodSchema, prompt: finalPrompt, model, repairJson: true, maxOutputTokens });
  const data = result?.data !== undefined ? result.data : result;
  const usage = result?.usage || {};
  stats.time += Date.now() - start;
  stats.inputTokens += usage.inputTokens || 0;
  stats.outputTokens += usage.outputTokens || 0;
  stats.calls = (stats.calls || 0) + 1;
  return { data, usage };
}

async function runExtraction(coreResult, schemaUsed, model, opts = {}) {
  // NuExtract is a single-pass, purpose-built extractor — skip the totals/coverage
  // verification passes (their generic re-extraction prompts don't match NuExtract's
  // template format, and NuExtract is trained to extract correctly in one pass).
  if (isNuExtractModel(model)) {
    opts = { ...opts, verifyTotals: false, verifyCoverage: false };
  }
  const pages = coreResult.pages;
  const fullZod = convertToZodSchema(schemaUsed);
  const arraySchema = arraySchemaOnly(schemaUsed);
  // Numeric fields whose names embed a currency (line_total_aed, line_total_usd,
  // ...) are reconciled into their neutral sibling (line_total) after extraction.
  const currencyGroups = findCurrencyFieldGroups(schemaUsed);
  const protectArrays = (pages.length > 20 || opts.perPage) && arraySchema.length > 0;
  const stats = { time: 0, inputTokens: 0, outputTokens: 0 };
  const markdown = pages.map(p => p.content).join('\n\n');
  const datePaths = dateFieldPaths(schemaUsed);
  const inputHint = opts.dateInputFormat ? (/^DD/i.test(opts.dateInputFormat) ? 'DD' : /^MM/i.test(opts.dateInputFormat) ? 'MM' : /^YYYY/i.test(opts.dateInputFormat) ? 'YYYY' : '') : '';
  for (const p of datePaths) { if (p.hint) continue; if (inputHint) p.hint = inputHint; }
  const inputNote = opts.dateInputFormat ? ` The SOURCE document writes dates as "${opts.dateInputFormat}" (for example, with source format "DD.MM.YYYY", the value "01.07.2026" means 1 July 2026, and "13.07.2026" means 13 July 2026). When reading source dates, always respect this order.` : '';
  const dateNote = opts.dateFormat ? `DATE FORMAT: Write every date value in the output (${(datePaths.map(p => (p.path || p).join('.')).join(', ')) || 'all date fields'}) as YYYY-MM-DD, in unambiguous ISO order — first the 4-digit year, then the 2-digit month, then the 2-digit day (for example, 1 July 2026 is "2026-07-01", and 13 July 2026 is "2026-07-13"). First read the source date in its documented order, then convert it to YYYY-MM-DD. Apply this to every date value, including dates inside array items, without exception.${inputNote}` : null;
  const ai = getAiConfig();
  const domainCfg = (opts.domain && ai.domains?.[opts.domain]) || null;
  const chargeAliases = domainCfg?.chargeTypeAliases || null;
  const movementPattern = domainCfg?.movementPattern || {};
  const basePrompt = [ai.basePrompt, domainCfg?.prompt || '', opts.additionalPrompt].filter(Boolean).join('\n\n');
  const finish = async (data, coverageInfo = {}) => {
    const { skipGlobal = false, preAdjusted = false, gap = null } = coverageInfo;
    let out = scrubNullStrings(data);
    if (currencyGroups.length > 0) {
      const initial = reconcileCurrencyAmounts(out, currencyGroups, out?.currency);
      if (initial.moved || initial.dropped) {
        console.info(`[currency] canonicalized ${initial.moved} amount(s), cleared ${initial.dropped} currency-suffixed duplicate(s).`);
      }
    }
    let reconciled = false;
    let coverageAdjusted = preAdjusted;
    let coverageGap = gap;
    const rowsOf = d => arraySchema.reduce((s, a) => s + (Array.isArray(d?.[a.name]) ? d[a.name].length : 0), 0);
    const arrLog = d => arraySchema.map(a => `${a.name}=${Array.isArray(d?.[a.name]) ? d[a.name].length : '?'}`).join(' ');
    console.info(`[finish] pre verifyTotals: ${arrLog(out)}`);
    if (opts.verifyTotals !== false) {
      if (opts.jobId) setStatusMessage(opts.jobId, 'Verifying…');
      const totalCheck = await verifyTotals(markdown, out, schemaUsed, model, stats, fullZod, extractPage, 2, { protectArrays });
      out = totalCheck.data;
      reconciled = totalCheck.reconciled;
    }
    console.info(`[finish] post verifyTotals (reconciled=${reconciled}): ${arrLog(out)}`);
    if (datePaths.length) out = applyDateFormats(out, datePaths, opts.dateFormat);
    const mdStructure = coreResult.pymupdfMarkdown || markdown;
    if (opts.dateInputFormat && datePaths.length) out = fixDatesFromSource(mdStructure, out, datePaths, opts.dateInputFormat, opts.dateFormat);
    if (datePaths.length) out = fixBareDayDates(mdStructure, out, datePaths, opts.dateFormat);
    out = canonicalizeMovements(out, mdStructure);
    console.info(`[finish] post canonicalizeMovements: ${arrLog(out)}`);
    out = reconcileMovementRows(mdStructure, out, arraySchema, opts.dateInputFormat, opts.dateFormat, movementPattern, chargeAliases, ai.domains?.[opts.domain]?.fieldVocabulary);
    console.info(`[finish] post reconcileMovementRows: ${arrLog(out)}`);
    out = normalizeChargeTypes(out, chargeAliases);
    out = dedupeSplitRows(out, arraySchema);
    // FINAL completeness check: count the records actually present in the
    // document and, if the final arrays are short, re-extract them. This runs
    // for every schema with arrays (unless the per-page path already handled
    // coverage) so under-extraction is caught regardless of document layout.
    if (!skipGlobal && arraySchema.length > 0) {
      const coverageCheck = await verifyCoverage(markdown, out, schemaUsed, model, stats, fullZod, extractPage);
      out = coverageCheck.data;
      coverageAdjusted = coverageAdjusted || coverageCheck.adjusted;
      coverageGap = coverageGap || coverageCheck.gap;
    }
    // Coverage/reconciliation passes can re-emit rows, so canonicalize again at
    // the very end: amounts always end up in the neutral field, never in a
    // field named for a different currency.
    if (currencyGroups.length > 0) {
      const final = reconcileCurrencyAmounts(out, currencyGroups, out?.currency);
      if (final.moved || final.dropped) {
        console.info(`[currency] final canonicalization: moved ${final.moved}, cleared ${final.dropped}.`);
      }
    }
    if (opts.mixedCharges) {
      out = applyTotalFromItems(out, schemaUsed);
      console.info('[finish] mixed charges: total field(s) set from extracted line items.');
    }
    return { data: out, reconciled, coverageAdjusted, coverageGap, usage: { inputTokens: stats.inputTokens, outputTokens: stats.outputTokens, calls: stats.calls || 0 }, time: stats.time };
  };

  const coverageInfo = { skipGlobal: !opts.verifyCoverage, preAdjusted: false, gap: null };

  if (pages.length <= 20 && !opts.perPage) {
    const totalRowsOf = data => arraySchema.reduce((s, a) => s + (Array.isArray(data?.[a.name]) ? data[a.name].length : 0), 0);
    const minRows = pages.length >= 6 ? 5 : 0;
    // Single call (temperature is already 0). A second sample just re-rolls the
    // model's non-determinism and makes results flip between runs, so run once.
    const attempts = 1;
    let best = null;
    let bestRows = -1;
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        const { data } = await extractPage(markdown, fullZod, model, stats, basePrompt, dateNote || undefined);
        const totalRows = totalRowsOf(data);
        console.info(`[extraction] single-call attempt ${attempt + 1} produced ${totalRows} array rows.`);
        if (totalRows > bestRows) { best = data; bestRows = totalRows; }
        if (minRows === 0 || bestRows >= minRows) break;
      } catch (e) {
        if (!(e instanceof SyntaxError) || !e.message.includes('JSON')) throw e;
      }
    }
    if (best) {
      if (minRows === 0 || bestRows >= minRows) return await finish(best, coverageInfo);
      console.info(`[extraction] best single-call produced ${bestRows} array rows (min ${minRows}) — falling back to per-page.`);
    } else {
      console.info('[extraction] single-call extraction failed — falling back to per-page.');
    }
  }

  if (!arraySchema.length) {
    const { data } = await extractPage(markdown, fullZod, model, stats, basePrompt, dateNote || undefined);
    return await finish(data);
  }

  const arrayZod = convertToZodSchema(arraySchema);
  const concurrency = Math.min(8, pages.length);
  const limit = pLimit(concurrency);

  const page1Full = await extractPage(pages[0].content, fullZod, model, stats, basePrompt, dateNote || undefined);

  const TAIL_LINES = 25;
  const MARKER = '===== CURRENT PAGE BELOW =====';
  const CONTINUATION_NOTE = `The text above the "${MARKER}" marker is the TAIL of the PREVIOUS page, provided as context only.
- Data rows FULLY above the marker belong to the PREVIOUS page — DO NOT extract them (they were already extracted from that page).
- Data rows FULLY below the marker belong to the CURRENT page — extract every one of them, without skipping any.
- If a single data row is SPLIT ACROSS the marker (some of its values appear above the marker, the rest below), it is ONE row that continues onto this page — RECONSTRUCT it as one complete row with every visible value. Do not skip it, do not duplicate it, and do not leave visible values empty.`;
  const PAGE_NOTE = [CONTINUATION_NOTE, dateNote].filter(Boolean).join('\n\n');

  const inputs = pages.map((p, i) => {
    if (i === 0) return p.content;
    const prevTail = pages[i - 1].content.split('\n').slice(-TAIL_LINES).join('\n');
    return `${prevTail}\n\n${MARKER}\n\n${p.content}`;
  });

  const extractAllPages = () => Promise.all(
    inputs.map(input => limit(() => extractPage(input, arrayZod, model, stats, basePrompt, PAGE_NOTE)))
  );

  const arrayResults = await extractAllPages();

  const mergeArrays = () => {
    const out = { ...page1Full.data };
    for (const field of arraySchema) {
      const name = field.name;
      out[name] = dedupeRowsAcrossPages(arrayResults.map(r => r.data?.[name] || []));
    }
    return out;
  };
  const merged = mergeArrays();
  // Coverage is the final gate and runs cheaply: when enabled, finish() performs
  // ONE global row-count and (only on mismatch) ONE repair re-extraction. This
  // replaces the old per-page count+repair loop, which added two model calls per
  // page and inflated extraction time on multi-page documents.
  return await finish(merged, coverageInfo);
}

const ID_KEY_RE = /flight|registr|reg\b|date|number|_no$|_id$|reference|ref$|serial|invoice|code$/i;

function rowKey(r) {
  const keys = Object.keys(r).filter(k => ID_KEY_RE.test(k));
  if (!keys.length) return null;
  return keys.sort().map(k => String(r[k] ?? '')).join('|');
}

function mergeRowSubset(a, b) {
  const values = o => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined && v !== ''));
  const av = values(a), bv = values(b);
  const isSubsetOf = (small, big) => Object.keys(small).length > 0 && Object.keys(small).every(k => k in big && String(small[k]).trim() === String(big[k]).trim());
  if (isSubsetOf(av, bv)) return b;
  if (isSubsetOf(bv, av)) return a;
  return null;
}

function dedupeRowsAcrossPages(pageArrays) {
  const out = [];
  const recent = [];
  const DEDUPE_WINDOW = 50;
  for (const rows of pageArrays || []) {
    for (const r of rows || []) {
      if (!r || typeof r !== 'object') { out.push(r); continue; }
      const exact = JSON.stringify(Object.entries(r).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
      const idKey = rowKey(r);
      const exactIdx = recent.findIndex(e => e.exact === exact);
      if (exactIdx !== -1) continue;
      let keyIdx = -1;
      if (idKey) keyIdx = recent.findIndex(e => e.idKey === idKey);
      if (keyIdx !== -1) {
        const merged = mergeRowSubset(recent[keyIdx].r, r);
        if (merged) {
          out[recent[keyIdx].outIdx] = merged;
          recent[keyIdx].r = merged;
          continue;
        }
      }
      const entry = { exact, idKey, r, outIdx: out.length };
      recent.push(entry);
      out.push(r);
      if (recent.length > DEDUPE_WINDOW) recent.shift();
    }
  }
  return out;
}

function renderPage(templateNames) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Neopxl Test</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:-apple-system,BlinkMacSystemFont,sans-serif;background:#f5f5f5;padding:2rem;color:#333}
.container{max-width:900px;margin:0 auto}
h1{font-size:1.5rem;margin-bottom:.5rem}
.card{background:#fff;border-radius:8px;padding:1.5rem;box-shadow:0 1px 3px rgba(0,0,0,.1);margin-bottom:1rem}
label{display:block;font-weight:600;margin-bottom:.4rem;font-size:.9rem}
input,select{width:100%;padding:.5rem;border:1px solid #ccc;border-radius:4px;font-size:.9rem}
button{background:#2563eb;color:#fff;border:none;padding:.6rem 1.2rem;border-radius:4px;font-size:.9rem;cursor:pointer}
button:hover{background:#1d4ed8}
button:disabled{background:#93c5fd;cursor:not-allowed}
#result{margin-top:1rem;white-space:pre-wrap;font-family:ui-monospace,monospace;font-size:.8rem;line-height:1.4;max-height:600px;overflow:auto;background:#1e1e2e;color:#cdd6f4;padding:1rem;border-radius:6px;display:none}
.status-bar{display:none;margin-top:.5rem;padding:.4rem .8rem;border-radius:4px;font-size:.85rem}
.status-processing{background:#dbeafe;color:#1e40af}
.status-done{background:#dcfce7;color:#166534}
.status-error{background:#fee2e2;color:#991b1b}
.form-row{display:flex;gap:1rem;align-items:end;flex-wrap:wrap}
.form-row>div{flex:1;min-width:200px}
.form-row button{height:fit-content;padding:.5rem 1.5rem}
</style>
</head>
<body>
<div class="container">
<h1>Neopxl &mdash; Document Extraction</h1>
<p>Upload a document to extract structured data using AI. Large files may take a minute or two.</p>
<div class="card">
<form id="uploadForm" enctype="multipart/form-data">
<div class="form-row">
<div>
<label for="file">Document(s)</label>
<input type="file" id="file" name="file" multiple required accept=".pdf,.png,.jpg,.jpeg,.txt,.docx,.xlsx,.xls,.csv">
<div style="font-size:.75rem;color:#666;margin-top:.3rem">Multiple documents are merged into a single extraction (pages are concatenated in the order selected).</div>
</div>
<div>
<label for="template">Template</label>
<select id="template" name="template">
<option value="">None (raw markdown)</option>
<option value="__custom__">Custom schema (paste below)</option>
${templateNames.map(t => `<option value="${t}">${t.replace(/_/g, ' ')}</option>`).join('')}
</select>
</div>
</div>
<div style="margin-top:.8rem">
<label for="schema">Custom Schema (JSON)</label>
<textarea id="schema" name="schema" rows="6" style="width:100%;font-family:ui-monospace,monospace;font-size:.8rem;padding:.5rem;border:1px solid #ccc;border-radius:4px;resize:vertical" placeholder='[{"name":"fieldName","type":"string","description":"Field description"}]'></textarea>
</div>
<div style="margin-top:.5rem">
<label for="filter">Filter Rules (JSON, optional)</label>
<textarea id="filter" name="filter" rows="3" style="width:100%;font-family:ui-monospace,monospace;font-size:.78rem;padding:.5rem;border:1px solid #ccc;border-radius:4px;resize:vertical" placeholder='{"dropIf":{"transactions":{"description":"^Account Credit"}},"keepIf":{"transactions":{"date":true}}}'></textarea>
</div>
<button type="submit" id="submitBtn" style="margin-top:.8rem">Extract</button>
</form>
<div id="statusBar" class="status-bar"></div>
<pre id="result"></pre>
</div>
</div>
<script>
const form = document.getElementById('uploadForm');
const submitBtn = document.getElementById('submitBtn');
const result = document.getElementById('result');
const statusBar = document.getElementById('statusBar');
const templateSelect = document.getElementById('template');
const schemaArea = document.getElementById('schema');

templateSelect.addEventListener('change', () => {
  schemaArea.disabled = templateSelect.value !== '__custom__';
  if (templateSelect.value !== '__custom__') schemaArea.value = '';
});
schemaArea.addEventListener('input', () => {
  if (schemaArea.value.trim()) {
    templateSelect.value = '__custom__';
    schemaArea.disabled = false;
  }
});
schemaArea.disabled = true;

form.onsubmit = async (e) => {
  e.preventDefault();
  const fd = new FormData();
  for (const f of document.getElementById('file').files) fd.append('file', f);
  fd.append('template', document.getElementById('template').value);
  fd.append('schema', document.getElementById('schema').value);
  fd.append('filter', document.getElementById('filter').value);
  submitBtn.disabled = true;
  result.style.display = 'none';
  statusBar.style.display = 'block';
  statusBar.className = 'status-bar status-processing';
  statusBar.textContent = 'Submitting...';

  try {
    const r = await fetch('/extract', { method: 'POST', body: fd });
    const job = await r.json();
    if (job.error) { showError(job.error); return; }

    const jobId = job.jobId;
    statusBar.textContent = 'Processing document... (this may take a while for large files)';

    const poll = setInterval(async () => {
      try {
        const res = await fetch('/result/' + jobId);
        const d = await res.json();
        if (d.status === 'error') {
          clearInterval(poll);
          showError(d.meta?.error || 'Extraction failed');
        } else if (d.status === 'done') {
          clearInterval(poll);
          const m = d.meta || {};
          const t = m.timing || {};
          const tk = m.tokens || {};
          const c = m.cost || {};
          statusBar.className = 'status-bar status-done';
          statusBar.innerHTML = 'Fetching data...';
          submitBtn.disabled = false;
          try {
            const dr = await fetch('/data/' + jobId);
            const data = await dr.json();
            statusBar.innerHTML = 'Done! ' + (m.pages||'') + ' pages &mdash; ' +
              (t.total ? (t.total/1000).toFixed(1) + 's' : '') +
              (c.total ? ' | ' + (tk.total?.input||0).toLocaleString() + ' in / ' + (tk.total?.output||0).toLocaleString() + ' out tokens' : '') +
              (c.total ? ' | $' + c.total : '');
            const display = data.data || data.markdown || data;
            result.textContent = JSON.stringify(display, null, 2);
            result.style.display = 'block';
          } catch (err) {
            showError('Failed to load data: ' + err.message);
          }
        }
      } catch (err) {
        clearInterval(poll);
        showError('Polling failed: ' + err.message);
      }
    }, 2000);
  } catch (err) {
    showError('Submit failed: ' + err.message);
  }
};

function showError(msg) {
  statusBar.className = 'status-bar status-error';
  statusBar.textContent = 'Error: ' + msg;
  submitBtn.disabled = false;
}
</script>
</body>
</html>`;
}

const tpls = templates.list();
const model = getModel();

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);

  if (url.pathname === '/api/docs') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Neopxl API Documentation</title>
<link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css">
<style>html{box-sizing:border-box;overflow:-moz-scrollbars-vertical;overflow-y:scroll}*,:after,:before{box-sizing:inherit}body{margin:0;background:#fafafa}.swagger-ui .topbar{display:none}</style>
</head>
<body>
<div id="swagger-ui"></div>
<script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js" crossorigin></script>
<script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-standalone-preset.js" crossorigin></script>
<script>SwaggerUIBundle({url:'/api/docs/openapi.json',dom_id:'#swagger-ui',presets:[SwaggerUIBundle.presets.apis,SwaggerUIStandalonePreset],layout:'StandaloneLayout'})</script>
</body>
</html>`);
    return;
  }

  if (url.pathname === '/api/docs/openapi.json') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(readFileSync(join(__dirname, '..', 'openapi.json'), 'utf-8'));
    return;
  }

  if (url.pathname === '/favicon.ico' || url.pathname === '/favicon.png') {
    const icon = url.pathname.endsWith('.png') ? 'favicon.png' : 'favicon.ico';
    res.writeHead(200, { 'Content-Type': url.pathname.endsWith('.png') ? 'image/png' : 'image/x-icon' });
    res.end(readFileSync(join(__dirname, '..', icon)));
    return;
  }

  if (url.pathname === '/login') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(readFileSync(join(__dirname, '..', 'pages', 'login.html'), 'utf-8'));
    return;
  }

  function servePage(pageFile, title, activePage) {
    const layout = readFileSync(join(__dirname, '..', 'pages', 'layout.html'), 'utf-8');
    const content = readFileSync(join(__dirname, '..', 'pages', pageFile), 'utf-8');
    const html = layout
      .replace('{{TITLE}}', title)
      .split('{{CONTENT}}').join(content)
      .replace('{{HOME_ACTIVE}}', activePage === 'home' ? 'active' : '')
      .replace('{{TASKS_ACTIVE}}', activePage === 'tasks' ? 'active' : '')
      .replace('{{KEYS_ACTIVE}}', activePage === 'keys' ? 'active' : '')
      .replace('{{REFERENCE_ACTIVE}}', activePage === 'reference' ? 'active' : '')
      .replace('{{DEV_ACTIVE}}', (activePage === 'keys' || activePage === 'reference') ? 'active' : '')
      .replace('{{DEV_OPEN}}', (activePage === 'keys' || activePage === 'reference') ? 'block' : 'none')
      .replace('{{SCHEMAS_ACTIVE}}', activePage === 'schemas' ? 'active' : '')
      .replace('{{TEMPLATES_ACTIVE}}', activePage === 'templates' ? 'active' : '')
      .replace('{{SUPPORT_ACTIVE}}', activePage === 'support' ? 'active' : '')
      .replace('{{SETTINGS_ACTIVE}}', activePage === 'settings' ? 'active' : '');
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'SAMEORIGIN',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
    });
    res.end(html);
  }

  if (url.pathname === '/' || url.pathname === '/index.html') {
    return servePage('home.html', 'Dashboard', 'home');
  }

  if (url.pathname === '/tasks') {
    return servePage('tasks.html', 'Tasks', 'tasks');
  }

  if (url.pathname.startsWith('/tasks/')) {
    const jobId = url.pathname.split('/')[2];
    if (jobId) return servePage('task-details.html', 'Task Details', 'tasks');
  }

  if (url.pathname === '/keys') {
    return servePage('keys.html', 'API Keys', 'keys');
  }

  if (url.pathname === '/reference') {
    const base = process.env.BASE_URL || `http://localhost:${PORT}`;
    const layout = readFileSync(join(__dirname, '..', 'pages', 'layout.html'), 'utf-8');
    let content = readFileSync(join(__dirname, '..', 'pages', 'reference.html'), 'utf-8');
    content = content.replace(/\{\{BASE_URL\}\}/g, base);
    content = content.replace('id="refBaseUrl"', `id="refBaseUrl">${base}`);
    const html = layout
      .replace('{{TITLE}}', 'API Reference')
      .split('{{CONTENT}}').join(content)
      .replace('{{HOME_ACTIVE}}', '')
      .replace('{{TASKS_ACTIVE}}', '')
      .replace('{{KEYS_ACTIVE}}', '')
      .replace('{{REFERENCE_ACTIVE}}', 'active')
      .replace('{{DEV_ACTIVE}}', 'active')
      .replace('{{DEV_OPEN}}', 'block')
      .replace('{{SCHEMAS_ACTIVE}}', '')
      .replace('{{TEMPLATES_ACTIVE}}', '')
      .replace('{{SUPPORT_ACTIVE}}', '')
      .replace('{{SETTINGS_ACTIVE}}', '');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
    return;
  }

  if (url.pathname === '/schemas') {
    return servePage('schemas.html', 'Schema Generator', 'schemas');
  }

  if (url.pathname === '/templates') {
    return servePage('templates.html', 'Templates', 'templates');
  }

  if (url.pathname === '/settings') {
    return servePage('settings.html', 'Settings', 'settings');
  }

  if (url.pathname === '/support') {
    return servePage('support.html', 'Support', 'support');
  }

  if (url.pathname === '/api/stats' && req.method === 'GET') {
    const user = await authWithPerm(req, res, 'dashboard');
    if (!user) return;
    const stats = await getStats(user.id, user.role === 1);
    const failures = await getFailureStats(user.id, user.role === 1);
    const tickets = user.role === 1 ? await getTicketCounts() : { open: 0, fixed: 0 };
    // Reliability + accuracy roll-up for the dashboard card.
    const reported = (tickets.open || 0) + (tickets.fixed || 0);
    const completionRate = stats.totalJobs ? stats.successful / stats.totalJobs : null;
    const accuracyRate = stats.successful ? Math.max(0, (stats.successful - reported) / stats.successful) : null;
    const resolutionRate = reported ? (tickets.fixed || 0) / reported : null;
    const reliability = {
      completionRate,          // successful jobs / total jobs
      failureRate: stats.totalJobs ? stats.failed / stats.totalJobs : null,
      accuracyRate,            // (successful jobs - reported issues) / successful jobs
      resolutionRate,          // fixed tickets / all tickets
      reported,                // total reported issues
      resolved: tickets.fixed || 0,
      open: tickets.open || 0,
    };
    return sendJSON(res, 200, { ...stats, failures, tickets, reliability });
  }

  if (url.pathname === '/api/stats/templates' && req.method === 'GET') {
    const user = await authWithPerm(req, res, 'dashboard');
    if (!user) return;
    const jobs = (await getJobs(user.id, user.role === 1)).filter(j => j.status === 'done');
    const tpls = await getTemplates();
    const tplById = Object.fromEntries(tpls.map(t => [t.id, t.name]));

    const agg = {};
    jobs.forEach(j => {
      let label;
      if (j.templateName && tplById[j.templateName]) {
        label = tplById[j.templateName];
      } else if (j.templateName) {
        label = j.templateName;
      } else if (j.schema) {
        label = 'Custom Schema';
      } else {
        label = 'Raw Markdown';
      }
      agg[label] = agg[label] || { count: 0, cost: 0 };
      agg[label].count += 1;
      agg[label].cost += j.cost?.total || 0;
    });
    return sendJSON(res, 200, Object.entries(agg).map(([name, v]) => ({ name, count: v.count, cost: v.cost })));
  }

  if (url.pathname === '/api/tasks' && req.method === 'GET') {
    const user = await authWithPerm(req, res, 'tasks.view');
    if (!user) return;
    const limit = parseInt(url.searchParams.get('limit')) || 0;
    const offset = parseInt(url.searchParams.get('offset')) || 0;
    const view = url.searchParams.get('view') === 'shared' ? 'shared' : 'own';
    const filter = {
      schema: url.searchParams.get('tab') || undefined,
      q: url.searchParams.get('q')?.trim() || undefined,
      status: url.searchParams.get('status') || undefined,
      tpl: url.searchParams.get('tpl')?.split(',').map(v => v.trim()).filter(Boolean),
      from: url.searchParams.get('from') || undefined,
      to: url.searchParams.get('to') || undefined,
    };
    if (filter.schema !== 'schema' && filter.schema !== 'extraction') filter.schema = undefined;
    const withUsers = jobs => jobs.map(j => ({ ...j, userName: j.userName || 'System' }));
    const companyId = user.company_id || null;
    const sharedCounts = await getSharedJobCounts(user.id, companyId);

    if (view === 'shared') {
      const jobs = await getSharedJobCards(user.id, companyId, limit, offset, filter);
      const sharedFiltered = await getSharedJobCounts(user.id, companyId, filter);
      const ownCounts = await getJobCounts(user.id, user.role === 1);
      return sendJSON(res, 200, { jobs: withUsers(jobs), total: ownCounts.total, schemaCount: ownCounts.schemaGen, sharedCount: sharedCounts.total, hasMore: offset + jobs.length < sharedFiltered.filteredTotal });
    }

    if (limit > 0) {
      const [jobs, counts] = await Promise.all([getJobCards(user.id, user.role === 1, limit, offset, filter), getJobCounts(user.id, user.role === 1, filter)]);
      return sendJSON(res, 200, { jobs: withUsers(jobs), total: counts.total, schemaCount: counts.schemaGen, sharedCount: sharedCounts.total, hasMore: offset + jobs.length < counts.filteredTotal });
    }
    const jobs = await getJobCards(user.id, user.role === 1, 0, 0, filter);
    return sendJSON(res, 200, withUsers(jobs));
  }

  if (url.pathname.match(/^\/api\/tasks\/[^/]+\/share$/) && req.method === 'POST') {
    const user = await authWithPerm(req, res, 'tasks.share');
    if (!user) return;
    const taskId = url.pathname.split('/')[3];
    const body = await readBodyText(req, 1024 * 1024);
    let userIds;
    try { userIds = (JSON.parse(body).userIds || []).filter(x => typeof x === 'string'); } catch { userIds = []; }
    if (!userIds.length) return sendJSON(res, 400, { error: 'No users selected' });
    const job = (await getJobs(user.id, user.role === 1, { includeShared: true, companyId: user.company_id || null })).find(j => j.id === taskId);
    if (!job) return sendJSON(res, 404, { error: 'Task not found' });
    if (job.userId !== user.id && user.role !== 1) return sendJSON(res, 403, { error: 'Only the task owner can share this task' });
    if (!user.company_id) return sendJSON(res, 400, { error: 'You must belong to a company to share tasks' });
    const all = await getUsers();
    const valid = [];
    const seen = new Set();
    for (const uid of userIds) {
      if (uid === user.id || seen.has(uid)) continue;
      const target = all.find(u => u.id === uid);
      if (!target || target.active === false || target.company_id !== user.company_id) continue;
      seen.add(uid);
      valid.push(uid);
    }
    if (!valid.length) return sendJSON(res, 400, { error: 'No valid users selected' });
    await shareJob(taskId, user.id, valid);
    return sendJSON(res, 200, { success: true, shared: await getJobShares(taskId) });
  }

  if (url.pathname.match(/^\/api\/tasks\/[^/]+\/shares$/) && req.method === 'GET') {
    const user = await authWithPerm(req, res, 'tasks.view');
    if (!user) return;
    const taskId = url.pathname.split('/')[3];
    const job = (await getJobs(user.id, user.role === 1, { includeShared: true, companyId: user.company_id || null })).find(j => j.id === taskId);
    if (!job) return sendJSON(res, 404, { error: 'Task not found' });
    const shares = await getJobShares(taskId);
    const isOwner = job.userId === user.id || user.role === 1;
    return sendJSON(res, 200, { shared: isOwner ? shares : shares.filter(s => s.userId === user.id) });
  }

  if (url.pathname.match(/^\/api\/tasks\/[^/]+\/report$/) && req.method === 'POST') {
    const user = await authWithPerm(req, res, 'tasks.report');
    if (!user) return;
    const taskId = url.pathname.split('/')[3];
    const body = await readBodyText(req, 1024 * 1024);
    let payload;
    try { payload = JSON.parse(body); } catch { payload = {}; }
    const job = (await getJobs(user.id, user.role === 1, { includeShared: true, companyId: user.company_id || null })).find(j => j.id === taskId);
    if (!job) return sendJSON(res, 404, { error: 'Task not found' });
    if (job.userId !== user.id && user.role !== 1) return sendJSON(res, 403, { error: 'Only the task owner can report this task' });
    if (job.status !== 'done' && job.status !== 'error') return sendJSON(res, 400, { error: 'Only completed or failed tasks can be reported' });
    const extractedAll = payload.extractedAll === true || payload.extractedAll === 'true';
    const accurate = payload.accurate === true || payload.accurate === 'true';
    const comment = (payload.comment || '').toString().trim();
    if (!comment) return sendJSON(res, 400, { error: 'Please describe the issue' });
    const inserted = await reportJob(taskId, { extractedAll, accurate, comment });
    if (!inserted) return sendJSON(res, 400, { error: 'This task has already been reported' });
    return sendJSON(res, 200, { success: true });
  }

  if (url.pathname.match(/^\/api\/tasks\/[^/]+\/file$/) && req.method === 'GET') {
    const headerAuth = await (async () => {
      const h = req.headers['authorization'] || '';
      if (h.startsWith('Bearer ')) { try { return verifyToken(h.slice(7)); } catch {} }
      const apiKey = req.headers['x-api-key'];
      if (apiKey) { try { return await getApiKeyUser(apiKey); } catch {} }
      return null;
    })();
    const user = headerAuth || authFromQuery(url, res);
    if (!user) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }
    if (user.id) {
      const fresh = await getUserAuth(user.id);
      if (!fresh || fresh.active === false) {
        res.writeHead(fresh ? 403 : 401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: fresh ? 'Account is disabled' : 'Unauthorized' }));
        return;
      }
      user.role = fresh.role;
      user.role_id = fresh.role_id;
      user.company_id = fresh.company_id;
      user.company_name = fresh.company_name;
    }
    if (!isAdmin(user)) {
      const perms = await getUserPermissions(user);
      if (!perms['tasks.view']) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Forbidden' }));
        return;
      }
    }
    const jobId = url.pathname.split('/')[3];
    const job = (await getJobs(user.id, user.role === 1, { includeShared: true, companyId: user.company_id || null })).find(j => j.id === jobId);
    if (!job) return sendJSON(res, 404, { error: 'Task not found' });
    const stored = job.storedFiles || [];
    const requested = url.searchParams.get('name');
    let entry = stored.find(f => f.name === requested);
    if (!entry) {
      if (requested) return sendJSON(res, 404, { error: 'File not found' });
      entry = stored.find(f => f.ext === 'pdf') || stored[0];
    }
    if (!entry) return sendJSON(res, 404, { error: 'No file stored for this task' });
    const connector = entry.storageId ? await getStorageConnector(entry.storageId) : null;
    const opened = await openJobFile(jobId, entry, connector);
    if (!opened) return sendJSON(res, 404, { error: 'File not found' });
    // Viewer asks for a PDF preview of an office file (xlsx/docx/csv): serve
    // the LibreOffice-converted PDF so the user sees exactly what extraction saw.
    if (url.searchParams.get('format') === 'pdf' && entry.ext !== 'pdf' && PDF_PREVIEW_EXT.has(entry.ext)) {
      try {
        const input = await streamToBuffer(opened.stream);
        const pdf = await fileToPreviewPdf(`${jobId}:${entry.name}`, input);
        res.writeHead(200, {
          'Content-Type': 'application/pdf',
          'Content-Length': pdf.length,
          'Content-Disposition': `inline; filename="${(entry.name.replace(/\.[^.]+$/, '') + '.pdf').replace(/"/g, '')}"`,
          'Cache-Control': 'private, max-age=3600',
        });
        res.end(pdf);
        return;
      } catch (e) {
        console.error('pdf preview conversion failed:', e.message);
        return sendJSON(res, 500, { error: 'Could not convert file to PDF' });
      }
    }
    res.writeHead(200, {
      'Content-Type': MIME[entry.ext] || 'application/octet-stream',
      'Content-Length': opened.size,
      'Content-Disposition': `inline; filename="${entry.name.replace(/"/g, '')}"`,
      'Cache-Control': 'private, max-age=3600',
    });
    opened.stream.pipe(res);
    return;
  }

  if (url.pathname.startsWith('/api/tasks/') && req.method === 'GET') {
    const user = await authWithPerm(req, res, 'tasks.view');
    if (!user) return;
    const parts = url.pathname.split('/');
    const last = parts[parts.length - 1];
    const isData = last === 'data';
    const isCsv = last === 'csv';
    const taskId = parts[parts.length - (isData || isCsv ? 2 : 1)];
    const job = (await getJobs(user.id, user.role === 1, { includeShared: true, companyId: user.company_id || null })).find(j => j.id === taskId);
    if (!job) return sendJSON(res, 404, { error: 'Task not found' });
    if (isData || isCsv) {
      let resultObj = null;
      const memJob = jobs.get(taskId);
      if (memJob && memJob.data) resultObj = memJob.data;
      const resultData = job.resultData ?? (await getJobResultData(taskId));
      if (!resultObj && resultData) {
        try { resultObj = JSON.parse(resultData); } catch {}
      }
      if (!resultObj) resultObj = job.data || {};
      if (isData) return sendJSON(res, 200, resultObj);
      const { fileName, charges, details, rowCount } = buildCsvExport(resultObj, job.fileName);
      return sendJSON(res, 200, { fileName: fileName || job.fileName || null, charges, details, rowCount });
    }
    let sharedToMe = null;
    if (user.role !== 1 && job.userId !== user.id) sharedToMe = await getShareForUser(taskId, user.id);
    return sendJSON(res, 200, { ...job, sharedToMe });
  }

  if (url.pathname.startsWith('/api/tasks/') && req.method === 'DELETE') {
    const user = await authWithPerm(req, res, 'tasks.delete');
    if (!user) return;
    const taskId = url.pathname.split('/').pop();
    if (!taskId) return sendJSON(res, 400, { error: 'Missing task id' });
    const job = (await getJobs(user.id, user.role === 1, { includeShared: true, companyId: user.company_id || null })).find(j => j.id === taskId);
    if (!job) return sendJSON(res, 404, { error: 'Task not found' });
    if (user.role !== 1 && job.userId !== user.id) return sendJSON(res, 403, { error: 'Only the task owner can delete this task' });
    jobs.delete(taskId);
    schemaJobs.delete(taskId);
    await deleteJobFiles(taskId, job.storedFiles).catch(() => {});
    const removed = await deleteJob(taskId);
    if (!removed) return sendJSON(res, 404, { error: 'Task not found' });
    return sendJSON(res, 200, { success: true });
  }

  if (url.pathname.startsWith('/api/tasks/') && req.method === 'DELETE' && url.pathname.endsWith('/cancel')) {
    const user = await authWithPerm(req, res, 'tasks.delete');
    if (!user) return;
    const taskId = url.pathname.split('/')[3];
    if (!taskId) return sendJSON(res, 400, { error: 'Missing task id' });
    const job = (await getJobs(user.id, user.role === 1, { includeShared: true, companyId: user.company_id || null })).find(j => j.id === taskId);
    if (!job) return sendJSON(res, 404, { error: 'Task not found' });
    if (user.role !== 1 && job.userId !== user.id) return sendJSON(res, 403, { error: 'Only the task owner can cancel this task' });
    if (job.status !== 'in-progress') return sendJSON(res, 400, { error: 'Task is not running' });
    const cancelled = await cancelJob(taskId);
    if (!cancelled) return sendJSON(res, 404, { error: 'Task not found or already completed' });
    jobs.delete(taskId);
    return sendJSON(res, 200, { success: true, message: 'Task cancelled' });
  }

  if (url.pathname.startsWith('/api/tasks/') && req.method === 'POST') {
    const rerunMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/rerun$/);
    if (!rerunMatch) return sendJSON(res, 404, { error: 'Not found' });
    const user = await authWithPerm(req, res, 'tasks.rerun');
    if (!user) return;
    const taskId = rerunMatch[1];
    const job = (await getJobs(user.id, user.role === 1, { includeShared: true, companyId: user.company_id || null })).find(j => j.id === taskId);
    if (!job) return sendJSON(res, 404, { error: 'Task not found' });
    if (user.role !== 1 && job.userId !== user.id) return sendJSON(res, 403, { error: 'Only the task owner can re-run this task' });
    if (job.templateName === 'schema-generation') return sendJSON(res, 400, { error: 'Schema generation tasks cannot be re-run' });
    if (!job.storedFiles || !job.storedFiles.length) return sendJSON(res, 400, { error: 'This task has no stored file to re-run' });
    const connector = job.storedFiles[0].storageId ? await getStorageConnector(job.storedFiles[0].storageId) : null;
    const rerunFiles = [];
    for (const storedFile of job.storedFiles) {
      const opened = await openJobFile(taskId, storedFile, connector);
      if (!opened) return sendJSON(res, 400, { error: 'The stored file could not be read for re-run' });
      const chunks = [];
      for await (const c of opened.stream) chunks.push(c);
      rerunFiles.push({ data: Buffer.concat(chunks), filename: storedFile.name });
    }

    const fields = {};
    let tplId = job.templateName || null;
    if (tplId) {
      const tpls = await getTemplates();
      if (!tpls.some(t => t.id === tplId || t.name === tplId)) tplId = null;
    }
    if (tplId) {
      // Template-based rerun: use the template's CURRENT schema, filter and domain
      // (parseSchema loads them from the template), not the job's stored snapshot.
      fields.template_id = tplId;
    } else {
      fields.filter = job.filter || '';
      if (job.schema) fields.schema = Array.isArray(job.schema) ? JSON.stringify(job.schema) : String(job.schema);
    }
    if (job.additionalPrompt) fields.additional_prompt = job.additionalPrompt;

    const model = getModel();
    // Reuse the previous conversion (markdown) so the rerun skips PDF→markdown.
    let reuseCore = null;
    try {
      // getJobs() doesn't select result_data, so fetch it directly.
      const raw = await getJobResultData(taskId);
      const prev = raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : null;
      if (prev && prev.core && Array.isArray(prev.core.pages) && prev.core.pages.length) reuseCore = prev.core;
    } catch (e) { reuseCore = null; }
    const newJobId = crypto.randomBytes(8).toString('hex');
    const started = await startAsyncPipeline(newJobId, rerunFiles, fields, user, model, { reuseCore, uploadStartTs: Date.now() });
    return sendJSON(res, 200, { jobId: newJobId, rerunOf: taskId, ...started });
  }

  if (url.pathname === '/api/reports' && req.method === 'GET') {
    const user = await authGuard(req, res);
    if (!user || user.role !== 1) return sendJSON(res, 403, { error: 'Admin only' });
    const filter = {
      status: url.searchParams.get('status') || undefined,
      priority: url.searchParams.get('priority') || undefined,
      q: url.searchParams.get('q')?.trim() || undefined,
    };
    return sendJSON(res, 200, await getReports(filter));
  }

  if (url.pathname.match(/^\/api\/reports\/[^/]+$/) && req.method === 'PUT') {
    const user = await authGuard(req, res);
    if (!user || user.role !== 1) return sendJSON(res, 403, { error: 'Admin only' });
    const jobId = url.pathname.split('/').pop();
    const body = await readBodyText(req, 1024 * 1024);
    let data;
    try { data = JSON.parse(body); } catch { data = {}; }
    if (data.status !== undefined && !['open', 'fixed'].includes(data.status)) return sendJSON(res, 400, { error: 'Invalid status' });
    if (data.priority !== undefined && !['High', 'Medium', 'Low', '', null].includes(data.priority)) return sendJSON(res, 400, { error: 'Invalid priority' });
    const updates = {};
    if (data.priority !== undefined) updates.priority = data.priority || null;
    if (data.status !== undefined) updates.status = data.status;
    if (data.proposedSolution !== undefined) updates.proposedSolution = data.proposedSolution || null;
    if (data.extractedAll !== undefined) updates.extractedAll = data.extractedAll === true || data.extractedAll === 'true';
    if (data.accurate !== undefined) updates.accurate = data.accurate === true || data.accurate === 'true';
    const updated = await updateReport(jobId, updates);
    if (!updated) return sendJSON(res, 404, { error: 'Report not found' });
    return sendJSON(res, 200, { success: true });
  }

  if (url.pathname === '/api/login' && req.method === 'POST') {
    const body = await readBodyText(req, 1024 * 1024);
    try {
      const { email, password } = JSON.parse(body);
      const user = await getUserByEmail(email);
      if (!user || !(await comparePassword(password, user.password_hash))) {
        return sendJSON(res, 401, { error: 'Invalid email or password' });
      }
      if (user.active === false) {
        return sendJSON(res, 403, { error: 'Account is disabled' });
      }
      const token = signToken(user);
      sendJSON(res, 200, { token, user: await publicUser(user) });
    } catch (e) {
      sendJSON(res, 400, { error: e.message });
    }
    return;
  }

  if (url.pathname === '/api/me' && req.method === 'GET') {
    const user = await authGuard(req, res);
    if (!user) return;
    return sendJSON(res, 200, await publicUser(user));
  }

  if (url.pathname === '/api/settings' && req.method === 'GET') {
    const authUser = await authGuard(req, res);
    if (!authUser || authUser.role !== 1) return sendJSON(res, 403, { error: 'Admin only' });
    const ai = getAiConfig();
    return sendJSON(res, 200, {
      model: getModel(),
      parser: getParser(),
      basePrompt: ai.basePrompt,
      classifyPrompt: ai.classifyPrompt,
      domains: ai.domains,
    });
  }

  if (url.pathname === '/api/settings' && req.method === 'POST') {
    const authUser = await authGuard(req, res);
    if (!authUser || authUser.role !== 1) return sendJSON(res, 403, { error: 'Admin only' });
    const body = await readBodyText(req, 5 * 1024 * 1024);
    try {
      const data = JSON.parse(body);
      if (data.model) {
        process.env.MODEL = data.model;
        await setSetting('ai.model', data.model);
      }
      if (data.parser && ['pymupdf', 'ocria', 'docling'].includes(data.parser)) {
        await setSetting('parser', data.parser);
      }
      if (typeof data.basePrompt === 'string') await setSetting('ai.base_prompt', data.basePrompt);
      if (typeof data.classifyPrompt === 'string') await setSetting('ai.classify_prompt', data.classifyPrompt);
      if (data.domains && typeof data.domains === 'object') await setSetting('domains', data.domains);
      await loadAiConfig();
      sendJSON(res, 200, { success: true });
    } catch (e) {
      sendJSON(res, 400, { error: e.message });
    }
    return;
  }

  if (url.pathname === '/api/email-settings' && req.method === 'GET') {
    const authUser = await authGuard(req, res);
    if (!authUser || authUser.role !== 1) return sendJSON(res, 403, { error: 'Admin only' });
    const conn = getEmailConnector();
    return sendJSON(res, 200, {
      connector: conn ? redactEmailConnector(conn) : null,
      notifications: getNotifications(),
    });
  }

  if (url.pathname === '/api/email-settings' && req.method === 'POST') {
    const authUser = await authGuard(req, res);
    if (!authUser || authUser.role !== 1) return sendJSON(res, 403, { error: 'Admin only' });
    const body = await readBodyText(req, 1024 * 1024);
    try {
      const data = JSON.parse(body);
      const existing = getEmailConnector() || {};
      const merged = mergeEmailConnector(existing, data.connector || {});
      await setSetting('email_connector', merged);
      if (data.notifications && typeof data.notifications === 'object') {
        await setSetting('notifications', data.notifications);
      }
      await loadAiConfig();
      return sendJSON(res, 200, { success: true });
    } catch (e) {
      return sendJSON(res, 400, { error: e.message });
    }
  }

  if (url.pathname === '/api/email-settings/test' && req.method === 'POST') {
    const authUser = await authGuard(req, res);
    if (!authUser || authUser.role !== 1) return sendJSON(res, 403, { error: 'Admin only' });
    const body = await readBodyText(req, 1024 * 1024);
    try {
      const data = JSON.parse(body);
      const existing = getEmailConnector() || {};
      const connector = mergeEmailConnector(existing, data.connector || {});
      await testEmailConnector(connector);
      return sendJSON(res, 200, { ok: true });
    } catch (e) {
      return sendJSON(res, 200, { ok: false, error: e.message || 'Connection failed' });
    }
  }

  if (url.pathname === '/api/storage' && req.method === 'GET') {
    const authUser = await authGuard(req, res);
    if (!authUser || authUser.role !== 1) return sendJSON(res, 403, { error: 'Admin only' });
    const list = await getStorageConnectors();
    return sendJSON(res, 200, {
      activeId: list.activeId,
      connectors: list.connectors.map(c => ({
        id: c.id, name: c.name, type: c.type, status: c.status, active: c.active,
        s3: c.type === 's3' ? { endpoint: c.s3?.endpoint || '', region: c.s3?.region || '', bucket: c.s3?.bucket || '', prefix: c.s3?.prefix || '', hasSecret: !!(c.s3?.secretAccessKey) } : null,
      })),
    });
  }

  if (url.pathname === '/api/storage/test' && req.method === 'POST') {
    const authUser = await authGuard(req, res);
    if (!authUser || authUser.role !== 1) return sendJSON(res, 403, { error: 'Admin only' });
    const body = await readBodyText(req, 1024 * 1024);
    try {
      const data = JSON.parse(body);
      if (data.type === 'local') return sendJSON(res, 200, { ok: true });
      const s = data.s3 || {};
      if (!s.bucket || !s.accessKeyId || !s.secretAccessKey) {
        return sendJSON(res, 400, { ok: false, error: 'S3 requires bucket, access key ID and secret access key' });
      }
      await testS3Connection({ provider: 's3', s3: {
        endpoint: (s.endpoint || '').trim(),
        region: (s.region || '').trim() || 'us-east-1',
        accessKeyId: (s.accessKeyId || '').trim(),
        secretAccessKey: s.secretAccessKey,
        bucket: (s.bucket || '').trim(),
        prefix: (s.prefix || '').trim(),
      } });
      return sendJSON(res, 200, { ok: true });
    } catch (e) {
      const code = e.Code || (e.name && e.name !== 'Unknown' ? e.name : '');
      const status = e.$metadata?.httpStatusCode ? `HTTP ${e.$metadata.httpStatusCode}` : '';
      const msg = [status, code, status && code ? '— check credentials and bucket access' : ''].filter(Boolean).join(' ');
      return sendJSON(res, 200, { ok: false, error: msg || (e.message || 'Connection failed') });
    }
  }

  if (url.pathname === '/api/storage' && req.method === 'POST') {
    const authUser = await authGuard(req, res);
    if (!authUser || authUser.role !== 1) return sendJSON(res, 403, { error: 'Admin only' });
    const body = await readBodyText(req, 1024 * 1024);
    try {
      const data = JSON.parse(body);
      if (!data.name || !data.name.trim()) return sendJSON(res, 400, { error: 'Connection name is required' });
      const s = data.s3 || {};
      const conn = {
        id: crypto.randomBytes(8).toString('hex'),
        name: data.name.trim(),
        type: data.type === 's3' ? 's3' : 'local',
        status: 'connected',
        s3: data.type === 's3' ? {
          endpoint: (s.endpoint || '').trim(),
          region: (s.region || '').trim() || 'us-east-1',
          accessKeyId: (s.accessKeyId || '').trim(),
          secretAccessKey: s.secretAccessKey,
          bucket: (s.bucket || '').trim(),
          prefix: (s.prefix || '').trim(),
        } : {},
      };
      const list = await addStorageConnector(conn);
      return sendJSON(res, 200, { success: true, activeId: list.activeId });
    } catch (e) {
      return sendJSON(res, 400, { error: e.message });
    }
  }

  if (url.pathname === '/api/storage/active' && req.method === 'POST') {
    const authUser = await authGuard(req, res);
    if (!authUser || authUser.role !== 1) return sendJSON(res, 403, { error: 'Admin only' });
    const body = await readBodyText(req, 1024 * 1024);
    try {
      const data = JSON.parse(body);
      const list = await setActiveStorageConnector(data.id);
      return sendJSON(res, 200, { success: true, activeId: list.activeId });
    } catch (e) {
      return sendJSON(res, 400, { error: e.message });
    }
  }

  if (url.pathname.startsWith('/api/storage/') && req.method === 'DELETE') {
    const authUser = await authGuard(req, res);
    if (!authUser || authUser.role !== 1) return sendJSON(res, 403, { error: 'Admin only' });
    const id = url.pathname.split('/')[3];
    if (!id) return sendJSON(res, 400, { error: 'Missing connector id' });
    const list = await deleteStorageConnector(id);
    return sendJSON(res, 200, { success: true, activeId: list.activeId });
  }

  if (url.pathname === '/api/users/shareable' && req.method === 'GET') {
    const user = await authWithPerm(req, res, 'tasks.view');
    if (!user) return;
    if (!user.company_id) return sendJSON(res, 200, []);
    const all = await getUsers();
    const shareable = all
      .filter(u => u.id !== user.id && u.active !== false && u.company_id === user.company_id)
      .map(u => ({ id: u.id, email: u.email, first_name: u.first_name || null, last_name: u.last_name || null }));
    return sendJSON(res, 200, shareable);
  }

  if (url.pathname === '/api/users' && req.method === 'GET') {
    const authUser = await authGuard(req, res);
    if (!authUser || authUser.role !== 1) return sendJSON(res, 403, { error: 'Admin only' });
    return sendJSON(res, 200, await getUsers());
  }
  if (url.pathname === '/api/users' && req.method === 'POST') {
    const authUser = await authGuard(req, res);
    if (!authUser || authUser.role !== 1) return sendJSON(res, 403, { error: 'Admin only' });
    const body = await readBodyText(req, 1024 * 1024);
    try {
      const { email, password, role, role_id, company_id, first_name, last_name } = JSON.parse(body);
      const company = (await getCompanies()).find(c => c.id === company_id);
      const hash = await hashPassword(password);
      const u = await addUser({ email, password_hash: hash, role: role || 2, role_id: role_id || null, first_name: first_name || null, last_name: last_name || null, company_id: company_id || null, company_name: company?.name || '' });
      if (!u) return sendJSON(res, 400, { error: 'Email already exists' });
      sendJSON(res, 200, { id: u.id, email: u.email, role: u.role, role_id: u.role_id, first_name: u.first_name, last_name: u.last_name, company_id: u.company_id, company_name: u.company_name });
    } catch (e) { sendJSON(res, 400, { error: e.message }); }
    return;
  }
  if (url.pathname.match(/^\/api\/users\/[^/]+\/(archive|activate)$/) && req.method === 'POST') {
    const authUser = await authGuard(req, res);
    if (!authUser || authUser.role !== 1) return sendJSON(res, 403, { error: 'Admin only' });
    const parts = url.pathname.split('/');
    const id = parts[parts.length - 2];
    const active = parts[parts.length - 1] === 'activate';
    if (active && id === authUser.id) return sendJSON(res, 400, { error: 'Cannot deactivate your own account' });
    const u = await setUserActive(id, active);
    return sendJSON(res, u ? 200 : 404, u ? { id: u.id, active: u.active } : { error: 'Not found' });
  }

  if (url.pathname.startsWith('/api/users/') && req.method === 'PUT') {
    const authUser = await authGuard(req, res);
    if (!authUser || authUser.role !== 1) return sendJSON(res, 403, { error: 'Admin only' });
    const id = url.pathname.split('/').pop();
    const body = await readBodyText(req, 1024 * 1024);
    try {
      const data = JSON.parse(body); const updates = {};
      if (data.email) updates.email = data.email;
      if (data.role) updates.role = data.role;
      if (data.role_id !== undefined) updates.role_id = data.role_id || null;
      if (data.first_name !== undefined) updates.first_name = data.first_name;
      if (data.last_name !== undefined) updates.last_name = data.last_name;
      if (data.password) updates.password_hash = await hashPassword(data.password);
      if (data.company_id !== undefined) { updates.company_id = data.company_id || null; const company = (await getCompanies()).find(c => c.id === data.company_id); updates.company_name = company?.name || ''; }
      const u = await updateUser(id, updates);
      sendJSON(res, u ? 200 : 404, u ? { id: u.id, email: u.email, role: u.role, first_name: u.first_name, last_name: u.last_name, company_id: u.company_id, company_name: u.company_name } : { error: 'Not found' });
    } catch (e) { sendJSON(res, 400, { error: e.message }); }
    return;
  }

  if (url.pathname === '/api/roles' && req.method === 'GET') {
    const authUser = await authGuard(req, res);
    if (!authUser || authUser.role !== 1) return sendJSON(res, 403, { error: 'Admin only' });
    return sendJSON(res, 200, { keys: PERMISSION_KEYS, roles: await getRoles() });
  }

  if (url.pathname === '/api/roles' && req.method === 'POST') {
    const authUser = await authGuard(req, res);
    if (!authUser || authUser.role !== 1) return sendJSON(res, 403, { error: 'Admin only' });
    const body = await readBodyText(req, 1024 * 1024);
    try {
      const data = JSON.parse(body);
      const role = await addRole({ name: data.name, permissions: data.permissions || {} });
      sendJSON(res, 200, role);
    } catch (e) { sendJSON(res, 400, { error: e.message }); }
    return;
  }

  if (url.pathname.startsWith('/api/roles/') && (req.method === 'PUT' || req.method === 'DELETE')) {
    const authUser = await authGuard(req, res);
    if (!authUser || authUser.role !== 1) return sendJSON(res, 403, { error: 'Admin only' });
    const id = url.pathname.split('/').pop();
    if (req.method === 'DELETE') {
      const ok = await deleteRole(id);
      return sendJSON(res, ok ? 200 : 404, ok ? { success: true } : { error: 'Not found' });
    }
    const body = await readBodyText(req, 1024 * 1024);
    try {
      const data = JSON.parse(body);
      const role = await updateRole(id, { name: data.name, permissions: data.permissions || {} });
      sendJSON(res, role ? 200 : 404, role || { error: 'Not found' });
    } catch (e) { sendJSON(res, 400, { error: e.message }); }
    return;
  }

  if (url.pathname === '/api/keys' && req.method === 'GET') {
    const user = await authGuard(req, res);
    if (!user) return;
    return sendJSON(res, 200, await getUserApiKeys(user.id));
  }

  if (url.pathname === '/api/keys' && req.method === 'POST') {
    const user = await authGuard(req, res);
    if (!user) return;
    const body = await readBodyText(req, 1024 * 1024);
    try {
      const { name } = JSON.parse(body);
      const k = await createApiKey(user.id, name);
      sendJSON(res, 200, k);
    } catch (e) { sendJSON(res, 400, { error: e.message }); }
    return;
  }

  if (url.pathname.startsWith('/api/keys/') && req.method === 'DELETE') {
    const user = await authGuard(req, res);
    if (!user) return;
    const id = url.pathname.split('/').pop();
    const ok = await revokeApiKey(id, user.id);
    sendJSON(res, ok ? 200 : 404, ok ? { success: true } : { error: 'Not found' });
    return;
  }

  if (url.pathname === '/api/companies' && req.method === 'GET') {
    const authUser = await authGuard(req, res);
    if (!authUser || authUser.role !== 1) return sendJSON(res, 403, { error: 'Admin only' });
    return sendJSON(res, 200, await getCompanies());
  }
  if (url.pathname === '/api/companies' && req.method === 'POST') {
    const authUser = await authGuard(req, res);
    if (!authUser || authUser.role !== 1) return sendJSON(res, 403, { error: 'Admin only' });
    const body = await readBodyText(req, 1024 * 1024);
    try { const { name } = JSON.parse(body); sendJSON(res, 200, await addCompany(name)); } catch (e) { sendJSON(res, 400, { error: e.message }); }
    return;
  }
  if (url.pathname.startsWith('/api/companies/') && (req.method === 'PUT' || req.method === 'DELETE')) {
    const authUser = await authGuard(req, res);
    if (!authUser || authUser.role !== 1) return sendJSON(res, 403, { error: 'Admin only' });
    const id = url.pathname.split('/').pop();
    if (req.method === 'DELETE') { const ok = await deleteCompany(id); return sendJSON(res, ok ? 200 : 404, ok ? { success: true } : { error: 'Not found' }); }
    const body = await readBodyText(req, 1024 * 1024);
    try { const { name } = JSON.parse(body); const c = await updateCompany(id, name); sendJSON(res, c ? 200 : 404, c || { error: 'Not found' }); } catch (e) { sendJSON(res, 400, { error: e.message }); }
    return;
  }

  if (url.pathname === '/extract' && req.method === 'POST') {
    const user = await authWithPerm(req, res, 'tasks.create');
    if (!user) return;
    try {
      const model = getModel();
      const boundary = getBoundary(req.headers['content-type']);
      if (!boundary) return sendJSON(res, 400, { error: 'No boundary' });

      const uploadStart = Date.now();
      const buf = await readBodyBuffer(req, MAX_BODY_SIZE);
      const { files, fields } = parseMultipartBuffer(buf, boundary);

      if (!files.length) {
        return sendJSON(res, 400, { error: 'No file uploaded' });
      }
      for (const file of files) {
        const ext = extname(file.filename).slice(1).toLowerCase();
        if (!ALLOWED.includes(ext)) {
          return sendJSON(res, 400, { error: `Unsupported: ${ext}. Allowed: ${ALLOWED.join(', ')}` });
        }
      }
      const uploads = uniqueFilenames(files);

      const jobId = crypto.randomBytes(8).toString('hex');
      const tplVal = (fields.template || '').trim();
      let tplName = tplVal && tplVal !== '__custom__' ? tplVal : null;
      if (tplName) {
        const tpls = await getTemplates();
        const tpl = tpls.find(t => t.id === tplName || t.name === tplName);
        if (tpl) tplName = tpl.name;
      }
      const wallStart = Date.now();
      jobs.set(jobId, { status: 'processing', page: 0, totalPages: 0, userId: user.id });
      await addJob(jobId, { fileName: joinFileNames(uploads), status: 'in-progress', schema: fields.schema || null, filter: fields.filter || null, additionalPrompt: (fields.additional_prompt || fields.additional_instructions || '').trim() || null, model, templateName: tplName, createdAt: wallStart }, user.id);
      try { await updateJob(jobId, { storedFiles: await persistJobFiles(jobId, uploads) }); } catch (e) { console.error('persist failed', e); }

      (async () => {
        let tmpDir;
        try {
          tmpDir = await mkdtemp(join(tmpdir(), 'neopxl-'));
          const filePaths = [];
          for (let i = 0; i < uploads.length; i++) {
            const safeFn = safeUploadFilename(uploads[i].filename);
            const tmpPath = join(tmpDir, `${i}_${safeFn}`);
            await writeFile(tmpPath, uploads[i].data);
            filePaths.push(tmpPath);
          }

          setStatusMessage(jobId, 'Parsing…');
          const coreResult0 = applyPageRange(await convertDocuments({ filePaths, fileNames: uploads.map(f => f.filename), model, concurrency: 6, jobId }), fields.pages);
          jobs.set(jobId, { ...jobs.get(jobId), totalPages: coreResult0.pages.length, userId: user.id });

          const { schemaUsed, filterUsed, verifyCoverage, verifyTotals, perPage, dateFormat, dateInputFormat, domain, mixedCharges, additionalPrompt, dropSummaryRows } = await parseSchema(fields);

          let coreResult = coreResult0;
          let markdown = null;

          if (schemaUsed) {
            const { data, reconciled, coverageAdjusted, coverageGap, usage: extractUsage, time: extractionTime, coreResult: usedCore } = await runExtractionWithFallback(coreResult0, schemaUsed, model, { verifyCoverage, verifyTotals, perPage, dateFormat, dateInputFormat, domain, mixedCharges, additionalPrompt, dropSummaryRows }, jobId);
            coreResult = usedCore || coreResult0;
            markdown = coreResult.pymupdfMarkdown || await generateMarkdownDocument(coreResult.pages);

            const conversionUsage = {
              inputTokens: coreResult.inputTokens || 0,
              outputTokens: coreResult.outputTokens || 0,
              timeMs: coreResult.completionTime || 0,
            };

            const filterConfig = (() => {
              try { const f = (fields.filter || filterUsed || '').trim(); return f ? parseFilterConfig(f) : null; } catch { return null; }
            })();
            let filterApplied = filterConfig ? applyFilter(data, filterConfig) : data;
            const summaryGuard = applySummaryRowGuard(filterApplied, schemaUsed, dropSummaryRows);
            filterApplied = summaryGuard.data;
            const summaryRowsDropped = summaryGuard.dropped;
            const validation = validateResult(filterApplied, schemaUsed);

            const totalInput = conversionUsage.inputTokens + (extractUsage.inputTokens || 0);
            const totalOutput = conversionUsage.outputTokens + (extractUsage.outputTokens || 0);

            const INPUT_PRICE = 0.15 / 1000000;
            const OUTPUT_PRICE = 0.60 / 1000000;
            const cost = totalInput * INPUT_PRICE + totalOutput * OUTPUT_PRICE;

            const meta = {
              pages: coreResult.pages.length,
              timing: { total: Date.now() - wallStart, upload: Math.max(0, wallStart - uploadStart), conversion: conversionUsage.timeMs, extraction: extractionTime },
              tokens: { conversion: { input: conversionUsage.inputTokens, output: conversionUsage.outputTokens }, extraction: { input: extractUsage.inputTokens || 0, output: extractUsage.outputTokens || 0 }, total: { input: totalInput, output: totalOutput } },
              cost: { total: +cost.toFixed(6), inputPricePerM: 0.15, outputPricePerM: 0.60, currency: 'USD' },
              ...(reconciled ? { reconciledTotals: true } : {}),
              ...(coverageAdjusted ? { coverageAdjusted: true } : {}),
              ...(coverageGap ? { coverageGap } : {}),
              ...(summaryRowsDropped ? { summaryRowsDropped } : {}),
            };

            const flags = { ...(reconciled ? { reconciledTotals: true } : {}), ...(coverageAdjusted ? { coverageAdjusted: true } : {}), ...(coverageGap ? { coverageGap } : {}), ...(summaryRowsDropped ? { summaryRowsDropped } : {}) };
            jobs.set(jobId, { status: 'done', meta, data: { success: true, data: filterApplied, markdown, fileName: coreResult.fileName, ...flags }, userId: user.id });
            await updateJob(jobId, { status: 'done', pages: coreResult.pages.length, timing: meta.timing, tokens: meta.tokens, cost: meta.cost, geminiCalls: coreResult.source === 'pymupdf' ? (extractUsage.calls || 0) : coreResult.pages.length + (extractUsage.calls || 1), resultData: { success: true, data: filterApplied, markdown, fileName: coreResult.fileName, validation, parser: coreResult.parser || null, core: { pages: coreResult.pages, source: coreResult.source, parser: coreResult.parser || null, pymupdfMarkdown: coreResult.pymupdfMarkdown, fileName: coreResult.fileName, filePaths: coreResult.filePaths || null, fileNames: coreResult.fileNames || null }, ...flags } });
          } else {
            markdown = coreResult.pymupdfMarkdown || await generateMarkdownDocument(coreResult.pages);
            const markdownData = { success: true, pages: coreResult.pages.length, markdown, fileName: coreResult.fileName, parser: coreResult.parser || null, core: { pages: coreResult.pages, source: coreResult.source, parser: coreResult.parser || null, pymupdfMarkdown: coreResult.pymupdfMarkdown, fileName: coreResult.fileName, filePaths: coreResult.filePaths || null, fileNames: coreResult.fileNames || null } };
            jobs.set(jobId, { status: 'done', meta: { pages: coreResult.pages.length }, data: markdownData, userId: user.id });
            await updateJob(jobId, { status: 'done', pages: coreResult.pages.length, geminiCalls: coreResult.source === 'pymupdf' ? 0 : coreResult.pages.length, timing: { total: Date.now() - wallStart }, cost: {}, resultData: markdownData });
          }
        } catch (err) {
          console.error(err);
          jobs.set(jobId, { status: 'error', meta: { error: err.message }, userId: user.id });
          await updateJob(jobId, { status: 'error', error: err.message });
          await notifyOnError(jobId, err.message);
        } finally {
          if (tmpDir) await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        }
      })();

      sendJSON(res, 200, { jobId, status: 'processing' });

    } catch (err) {
      console.error(err);
      sendJSON(res, 500, { error: err.message });
    }
    return;
  }

// Optional per-extraction "additional instructions" appended to the extraction
// system prompt as supplementary guidance. They must never be able to override
// or skip the system prompt, so obvious prompt-injection phrases are rejected
// (see promptGuard.mjs).
function applySummaryRowGuard(data, schemaUsed, enabled) {
  if (!enabled || !Array.isArray(schemaUsed)) return { data, dropped: 0 };
  const res = dropSummaryRowsFromResult(data, schemaUsed);
  if (res.dropped > 0) console.info(`[summaryRows] dropped ${res.dropped}: ${JSON.stringify(res.byField)}`);
  return res;
}

async function parseSchema(fields) {
  const templateId = (fields.template_id || fields.template || '').trim();
  let schemaUsed = null;
  let filterUsed = fields.filter == null ? null : typeof fields.filter === 'string' ? fields.filter : JSON.stringify(fields.filter);
  let verifyCoverage = fields.verify_coverage === '1' || fields.verify_coverage === 'true';
  let verifyTotals = fields.verify_totals !== '0' && fields.verify_totals !== 'false';
  let perPage = fields.per_page === '1' || fields.per_page === 'true';
  let dateFormat = fields.date_format ? String(fields.date_format).trim() : null;
  let dateInputFormat = fields.date_input_format ? String(fields.date_input_format).trim() : null;
  let mixedCharges = fields.mixed_charges === '1' || fields.mixed_charges === 'true' || fields.mixed_charges === true;
  let dropSummaryRows = fields.drop_summary_rows === '1' || fields.drop_summary_rows === 'true' || fields.drop_summary_rows === true;
  let additionalPrompt = buildAdditionalInstruction(fields.additional_prompt || fields.additional_instructions);
  let domain = null;

  if (fields.schema && fields.schema.trim()) {
    try {
      let parsed = JSON.parse(fields.schema.trim());
      if (!Array.isArray(parsed)) {
        if (parsed.fields && Array.isArray(parsed.fields)) parsed = parsed.fields;
        else if (parsed.name && parsed.type) parsed = [parsed];
        else {
          const converted = jsonSchemaToNeopxl(parsed);
          if (converted && converted.length > 0) parsed = converted;
        }
      }
      schemaUsed = parsed;
    } catch {}
  } else if (templateId) {
    const tpls = await getTemplates();
    const tpl = tpls.find(t => t.id === templateId || t.name === templateId);
    if (tpl && tpl.schema) {
      try {
        let parsed = JSON.parse(tpl.schema);
        if (!Array.isArray(parsed)) {
          if (parsed.fields && Array.isArray(parsed.fields)) parsed = parsed.fields;
          else if (parsed.name && parsed.type) parsed = [parsed];
          else {
            const converted = jsonSchemaToNeopxl(parsed);
            if (converted && converted.length > 0) parsed = converted;
          }
        }
        schemaUsed = parsed;
        if (tpl.filter && !filterUsed) filterUsed = tpl.filter;
        if (!verifyCoverage && tpl.verifyCoverage) verifyCoverage = true;
        if (verifyTotals && tpl.verifyTotals === false) verifyTotals = false;
        if (tpl.perPage) perPage = true;
        if (!dateFormat && tpl.dateFormat) dateFormat = tpl.dateFormat;
        if (!dateInputFormat && tpl.dateInputFormat) dateInputFormat = tpl.dateInputFormat;
        if (tpl.domain && !domain) domain = tpl.domain;
        if (tpl.dropSummaryRows) dropSummaryRows = true;
      } catch {}
    }
  }
  // Currency is a document property, not a field-name suffix. Normalizing here
  // gives every currency-suffixed amount group a neutral field (line_total) and
  // keeps the schema the model sees semantically consistent. No-op otherwise.
  if (schemaUsed) schemaUsed = normalizeCurrencyFields(schemaUsed);
  // Field names and descriptions are untrusted text that reaches the model, so
  // strip any prompt-injection attempt before the schema is converted.
  if (schemaUsed) schemaUsed = sanitizeSchema(schemaUsed);
  return { schemaUsed, filterUsed, verifyCoverage, verifyTotals, perPage, dateFormat, dateInputFormat, domain, mixedCharges, additionalPrompt, dropSummaryRows };
}

async function startAsyncPipeline(jobId, files, fields, apiUser, model, opts = {}) {
  const reuseCore = opts.reuseCore || null;
  const uploadStartTs = opts.uploadStartTs || null;
  const { schemaUsed, filterUsed, verifyCoverage, verifyTotals, perPage, dateFormat, dateInputFormat, domain, mixedCharges, additionalPrompt, dropSummaryRows } = await parseSchema(fields);
  const tplId = (fields.template_id || fields.template || '').trim();
  let tplName = tplId || null;
  if (tplId) {
    const tpls = await getTemplates();
    const tpl = tpls.find(t => t.id === tplId || t.name === tplId);
    if (tpl) tplName = tpl.name;
  }
  const uploads = uniqueFilenames(files);
  const filterStr = fields.filter == null ? '' : typeof fields.filter === 'string' ? fields.filter : JSON.stringify(fields.filter);
  const finalFilter = filterStr.trim() || filterUsed || null;

  const tDir = await mkdtemp(join(tmpdir(), 'neopxl-'));
  const filePaths = [];
  let totalPages = 0;
  for (let i = 0; i < uploads.length; i++) {
    const safeFn = safeUploadFilename(uploads[i].filename);
    const tPath = join(tDir, `${i}_${safeFn}`);
    await writeFile(tPath, uploads[i].data);
    filePaths.push(tPath);
    const ext = uploads[i].filename?.split('.').pop()?.toLowerCase() || '';
    if (ext === 'pdf') totalPages += await quickPageCount(tPath);
  }
  const estimate = estimateTime(files[0]?.filename?.split('.').pop()?.toLowerCase() || '', totalPages, !!schemaUsed);

  jobs.set(jobId, { status: 'processing', eta: estimate.text, userId: apiUser.id });
  const wallStart = Date.now();
  await addJob(jobId, { fileName: joinFileNames(uploads), status: 'in-progress', pages: totalPages, schema: fields.schema || null, filter: finalFilter, additionalPrompt: (fields.additional_prompt || fields.additional_instructions || '').trim() || null, model, templateName: tplName, apiKeyName: apiUser._apiKeyName || null, createdAt: wallStart }, apiUser.id);
  try { await updateJob(jobId, { storedFiles: await persistJobFiles(jobId, uploads) }); } catch (e) { console.error('persist failed', e); }

  (async () => {
    try {
      if (!reuseCore) setStatusMessage(jobId, 'Parsing…');
      const coreRes0 = reuseCore
        ? { ...reuseCore, filePath: filePaths?.[0] || null, filePaths, fileNames: uploads.map(f => f.filename) }
        : applyPageRange(await convertDocuments({ filePaths, fileNames: uploads.map(f => f.filename), model, concurrency: 6, jobId }), fields.pages);
      let coreRes = coreRes0;
      let md = coreRes.pymupdfMarkdown || await generateMarkdownDocument(coreRes.pages);
      // The actual PDF page count, for the UI. OCRia/Docling emit the whole
      // document as a single markdown "page", so coreRes.pages.length is 1 for
      // them — use quickPageCount's real count instead (fall back to the
      // markdown page count for non-PDF inputs where quickPageCount is 0).
      const pageCount = totalPages > 0 ? totalPages : coreRes.pages.length;

      // Persist the parsed markdown (and its core) immediately so the UI can
      // display it while extraction is still running, and so a rerun reuses it
      // instead of re-converting the PDF.
      try {
        await updateJob(jobId, { resultData: { success: true, markdown: md, fileName: coreRes.fileName, parser: coreRes.parser || null, core: { pages: coreRes.pages, source: coreRes.source, parser: coreRes.parser || null, pymupdfMarkdown: coreRes.pymupdfMarkdown, fileName: coreRes.fileName, filePaths: coreRes.filePaths || null, fileNames: coreRes.fileNames || null } } });
      } catch (e) { console.error('[markdown] early persist failed', e.message); }

      if (!schemaUsed) {
        const markdownData = { success: true, pages: pageCount, markdown: md, fileName: coreRes.fileName };
        jobs.set(jobId, { status: 'done', meta: { pages: pageCount }, data: markdownData, userId: apiUser.id });
        await updateJob(jobId, { status: 'done', pages: pageCount, geminiCalls: coreRes.source === 'pymupdf' ? 0 : coreRes.pages.length, timing: { total: Date.now() - wallStart }, resultData: markdownData });
      } else {
        const { data, reconciled, coverageAdjusted, coverageGap, usage: extUsage, time: extTime, coreResult: usedCore } = await runExtractionWithFallback(coreRes0, schemaUsed, model, { verifyCoverage, verifyTotals, perPage, dateFormat, dateInputFormat, domain, mixedCharges, additionalPrompt, dropSummaryRows }, jobId);
        coreRes = usedCore || coreRes0;
        md = coreRes.pymupdfMarkdown || await generateMarkdownDocument(coreRes.pages);

        let filterConfig = null;
        if (finalFilter) {
          filterConfig = parseFilterConfig(finalFilter);
        }
        let filtered = filterConfig ? applyFilter(data, filterConfig) : data;
        const summaryGuard = applySummaryRowGuard(filtered, schemaUsed, dropSummaryRows);
        filtered = summaryGuard.data;
        const summaryRowsDropped = summaryGuard.dropped;
        const validation = validateResult(filtered, schemaUsed);

        const convUsage = { inputTokens: coreRes.inputTokens || 0, outputTokens: coreRes.outputTokens || 0, timeMs: coreRes.completionTime || 0 };
        const tIn = convUsage.inputTokens + (extUsage.inputTokens || 0);
        const tOut = convUsage.outputTokens + (extUsage.outputTokens || 0);
        const INPUT_PRICE = 0.15 / 1000000;
        const OUTPUT_PRICE = 0.60 / 1000000;

        const meta = {
          pages: pageCount,
          timing: { total: Date.now() - wallStart, upload: uploadStartTs ? Math.max(0, wallStart - uploadStartTs) : 0, conversion: reuseCore ? 0 : convUsage.timeMs, extraction: extTime },
          tokens: { conversion: { input: convUsage.inputTokens, output: convUsage.outputTokens }, extraction: { input: extUsage.inputTokens || 0, output: extUsage.outputTokens || 0 }, total: { input: tIn, output: tOut } },
          cost: { total: +(tIn * INPUT_PRICE + tOut * OUTPUT_PRICE).toFixed(6), inputPricePerM: 0.15, outputPricePerM: 0.60, currency: 'USD' },
          ...(reconciled ? { reconciledTotals: true } : {}),
          ...(coverageAdjusted ? { coverageAdjusted: true } : {}),
          ...(coverageGap ? { coverageGap } : {}),
          ...(summaryRowsDropped ? { summaryRowsDropped } : {}),
        };
        const flags = { ...(reconciled ? { reconciledTotals: true } : {}), ...(coverageAdjusted ? { coverageAdjusted: true } : {}), ...(coverageGap ? { coverageGap } : {}), ...(summaryRowsDropped ? { summaryRowsDropped } : {}) };
        jobs.set(jobId, { status: 'done', meta, data: { success: true, data: filtered, markdown: md, fileName: coreRes.fileName, ...flags }, userId: apiUser.id });
        await updateJob(jobId, { status: 'done', pages: pageCount, timing: meta.timing, tokens: meta.tokens, cost: meta.cost, geminiCalls: coreRes.source === 'pymupdf' ? (extUsage.calls || 0) : coreRes.pages.length + (extUsage.calls || 1), resultData: { success: true, data: filtered, markdown: md, fileName: coreRes.fileName, validation, parser: coreRes.parser || null, core: { pages: coreRes.pages, source: coreRes.source, parser: coreRes.parser || null, pymupdfMarkdown: coreRes.pymupdfMarkdown, fileName: coreRes.fileName, filePaths: coreRes.filePaths || null, fileNames: coreRes.fileNames || null }, ...flags } });
      }
    } catch (err) {
      console.error(err);
      jobs.set(jobId, { status: 'error', meta: { error: err.message }, userId: apiUser.id });
      await updateJob(jobId, { status: 'error', error: err.message });
      await notifyOnError(jobId, err.message);
    } finally {
      await rm(tDir, { recursive: true, force: true }).catch(() => {});
    }
  })();

  return { status: 'processing', estimatedTime: estimate.text, estimatedTimeMs: estimate.ms, resultUrl: `/api/result/${jobId}` };
}

async function quickPageCount(filePath) {
  try {
    const { execFile } = await import('child_process');
    const { promisify } = await import('util');
    const execFileAsync = promisify(execFile);
    const psPath = filePath.replace(/\\/g, '/').replace(/[()\\]/g, '\\$&');
    const { stdout } = await execFileAsync('gs', [
      '-dNOPAUSE', '-dBATCH', '-q', '-dQUIET', '-dNODISPLAY', '-dNOSAFER',
      '-c', `(${psPath}) (r) file runpdfbegin pdfpagecount = quit`,
    ]);
    return parseInt(stdout.trim(), 10) || 0;
  } catch { return 0; }
}

async function runPymupdf(filePath) {
  const { execFile } = await import('child_process');
  const { promisify } = await import('util');
  const execFileAsync = promisify(execFile);
  const start = Date.now();
  const parser = getParser();

  // Clean-JSON parser scripts (emit {pages, usable, scannedShare} on stdout).
  const scripts = { ocria: './services/ocria_to_markdown.py', docling: './services/docling_to_markdown.py' };

  if (parser !== 'pymupdf' && scripts[parser]) {
    try {
      const { stdout } = await execFileAsync(PYTHON, [join(__dirname, scripts[parser]), filePath], { maxBuffer: 512 * 1024 * 1024 });
      const result = JSON.parse(stdout);
      if (result && Array.isArray(result.pages) && result.pages.length) {
        result.pages = repairPipeTablesPages(result.pages);
        return { result, elapsed: Date.now() - start, parser };
      }
      throw new Error(`${parser} produced no pages`);
    } catch (e) {
      let detail = e.message;
      if (e.stderr) {
        try { detail = JSON.parse(e.stderr).error || detail; } catch { detail = e.stderr || detail; }
      }
      console.warn(`[${parser}] unavailable, falling back to pymupdf:`, detail);
    }
  }

  // Fallback: pymupdf.
  const { stdout } = await execFileAsync(PYTHON, [join(__dirname, 'services', 'pymupdf_to_markdown.py'), filePath], { maxBuffer: 512 * 1024 * 1024 });
  const firstBrace = stdout.indexOf('{');
  const lastBrace = stdout.lastIndexOf('}');
  const jsonText = firstBrace === -1 || lastBrace === -1 ? stdout : stdout.slice(firstBrace, lastBrace + 1);
  const result = JSON.parse(jsonText);
  if (!result || !Array.isArray(result.pages) || result.pages.length === 0) {
    throw new Error('pymupdf produced no pages');
  }
  result.pages = repairPipeTablesPages(result.pages);
  return { result, elapsed: Date.now() - start, parser: 'pymupdf' };
}

function sanitizeFileName(filePath) {
  const endOfPath = filePath.split('/').pop() || '';
  const rawFileName = endOfPath.split('.')[0];
  return rawFileName.replace(/[^\w\s]/g, '').replace(/\s+/g, '_').toLowerCase().substring(0, 255);
}

async function convertDocument({ filePath, model, concurrency = 6, jobId }) {
  const ext = extname(filePath).slice(1).toLowerCase();
  let pymupdfMarkdown = null;
  let pymupdfPages = null;
  // Non-PDF office/text files (Excel, Word, CSV, HTML, TXT) are converted to
  // PDF locally FIRST, then go through the same configured parser as PDFs —
  // so every uploaded file is parsed locally (OCRia / Docling / PyMuPDF), not
  // only the PDFs, instead of the slower VLM image path.
  let pdfPath = filePath;
  if (ext !== 'pdf' && CONVERT_TO_PDF_EXT.has(ext)) {
    try {
      setStatusMessage(jobId, 'Converting…');
      pdfPath = await convertFileToPdfPath(filePath);
    } catch (e) {
      console.warn(`[convert] ${ext}→PDF conversion failed — using VLM fallback:`, e.message);
      pdfPath = filePath;
    }
  }
  const isPdf = pdfPath.toLowerCase().endsWith('.pdf');
  if (isPdf) {
    try {
      const { result, elapsed, parser } = await runPymupdf(pdfPath);
      if (result.usable && Array.isArray(result.pages) && result.pages.length) {
        const md = result.pages.join('\n\n');
        setStatusMessage(jobId, 'Parsing…');
        return {
          completionTime: elapsed,
          fileName: sanitizeFileName(filePath),
          inputTokens: 0,
          outputTokens: 0,
          pages: result.pages.map((content, i) => ({ content, page: i + 1, contentLength: content.length })),
          source: 'pymupdf',
          parser: parser || 'pymupdf',
          filePath,
          pymupdfMarkdown: md,
          pymupdfPages: result.pages,
        };
      }
      console.warn(`[pymupdf] usable=false (scannedShare=${result.scannedShare}); using enhanced VLM.`);
    } catch (e) {
      console.warn('[pymupdf] fast path unavailable; using enhanced VLM:', e.message);
    }
    setStatusMessage(jobId, 'Parsing…');
  }
  if (!isVisionCapableModel(model)) {
    throw new Error(`"${model}" is text-only and can't read this document (no extractable text). For scanned/image PDFs, use a vision-capable model (Gemini, or install llama3.2-vision).`);
  }
  const core = await neopxl({ filePath: pdfPath, model, concurrency });
  // VLM-produced markdown gets the same pipe-table repair as the text parsers.
  if (Array.isArray(core.pages)) {
    const repaired = repairPipeTablesPages(core.pages.map(p => p.content || ''));
    core.pages = core.pages.map((p, i) => ({ ...p, content: repaired[i], contentLength: repaired[i].length }));
  }
  return { ...core, source: 'gemini', filePath, pymupdfMarkdown, pymupdfPages };
}

// Combine the per-file conversion results into ONE merged document so the whole
// batch is extracted as a single result (e.g. a multi-page statement split
// across several files). Pages are renumbered continuously and their markdown
// is concatenated in upload order.
function mergeCoreResults(results, filePaths, fileNames) {
  const pages = [];
  const pymupdfMds = [];
  let pageNo = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let completionTime = 0;
  for (const r of results || []) {
    inputTokens += r.inputTokens || 0;
    outputTokens += r.outputTokens || 0;
    completionTime += r.completionTime || 0;
    for (const p of r.pages || []) {
      pages.push({ ...p, page: ++pageNo, contentLength: String(p.content || '').length });
    }
    if (r.pymupdfMarkdown) pymupdfMds.push(r.pymupdfMarkdown);
  }
  const allPymupdf = (results || []).length > 0 && (results || []).every(r => r.source === 'pymupdf');
  const parsers = [...new Set((results || []).map(r => r.parser).filter(Boolean))];
  return {
    pages,
    filePath: filePaths?.[0] || null,
    filePaths: filePaths || null,
    fileNames: fileNames || null,
    fileName: (fileNames && fileNames.length ? fileNames : filePaths || []).map(n => sanitizeFileName(n)).join(' + ') || 'document',
    source: allPymupdf ? 'pymupdf' : 'gemini',
    parser: parsers.join(' + ') || null,
    inputTokens,
    outputTokens,
    completionTime,
    // Only use the pymupdfMarkdown shortcut when EVERY file went through the
    // text parser. A mixed batch (e.g. PDF via OCRia + XLSX via VLM) has
    // pages from the VLM too, so the caller must build markdown from ALL pages
    // (generateMarkdownDocument) — otherwise the Markdown tab misses them.
    pymupdfMarkdown: allPymupdf && pymupdfMds.length ? pymupdfMds.join('\n\n') : null,
    pymupdfPages: null,
  };
}

// Convert each uploaded file independently, then merge them into a single
// coreResult for one merged extraction.
async function convertDocuments({ filePaths, fileNames, model, concurrency = 6, jobId }) {
  const results = [];
  for (const fp of filePaths) {
    results.push(await convertDocument({ filePath: fp, model, concurrency, jobId }));
  }
  const merged = mergeCoreResults(results, filePaths, fileNames);
  merged.perFile = results;
  return merged;
}

// VLM fallback used when the pymupdf fast path extracted nothing: re-convert
// every file through the enhanced VLM and merge the results.
async function convertFilesVLM({ filePaths, fileNames, model, concurrency = 6, jobId }) {
  const results = [];
  for (const fp of filePaths) {
    results.push(await neopxl({ filePath: fp, model, concurrency }));
  }
  return mergeCoreResults(results, filePaths, fileNames);
}

function parsePageRange(str) {
  if (!str || typeof str !== 'string') return null;
  const set = new Set();
  for (const part of str.split(',')) {
    const p = part.trim();
    if (!p) continue;
    const m = p.match(/^(\d+)\s*-\s*(\d+)$/);
    if (m) { const a = +m[1], b = +m[2]; for (let i = Math.min(a, b); i <= Math.max(a, b); i++) set.add(i); }
    else if (/^\d+$/.test(p)) set.add(+p);
  }
  return set.size ? set : null;
}

function applyPageRange(coreResult, pageStr) {
  const set = parsePageRange(pageStr);
  if (!set) return coreResult;
  const pages = coreResult.pages.filter(p => set.has(p.page));
  if (!pages.length) return coreResult;
  let pymupdfMarkdown = coreResult.pymupdfMarkdown;
  if (Array.isArray(coreResult.pymupdfPages) && coreResult.pymupdfPages.length) {
    pymupdfMarkdown = coreResult.pymupdfPages.filter((_, i) => set.has(i + 1)).join('\n\n');
  }
  return { ...coreResult, pages, pymupdfMarkdown };
}

function hasExtractedData(data) {
  if (!data || typeof data !== 'object') return false;
  const values = Object.values(data).filter(v => v !== null && v !== undefined);
  if (!values.length) return false;
  return values.some(v =>
    (Array.isArray(v) && v.length > 0) ||
    (typeof v === 'object' && Object.keys(v).length > 0) ||
    (typeof v === 'string' && v.trim() !== '') ||
    typeof v === 'number'
  );
}

// The enhanced-VLM (vision) fallback can only run on vision-capable models:
// Gemini (all), OpenAI vision models, the local llama3.2-vision, and the
// LFM2.5-VL-450M-Extract GGUF (vision extraction model). Text-only local
// models (phi4-mini, mistral, gemma4, qwen3-coder) would crash in the core
// module with "No provider found" — so skip it for them.
//
// NOTE: LFM2.5-VL-450M-Extract expects IMAGE input, not text/markdown. For
// text-based PDFs with extractable text, use a text model (Gemini, qwen3,
// etc.). For scanned/image PDFs, the vision fallback converts pages to images
// before sending them to this model.
function isVisionCapableModel(model) {
  return OpenAIModels.includes(model) || GoogleModels.includes(model) || model === 'llama3.2-vision' || model === 'hf.co/LiquidAI/LFM2.5-VL-450M-Extract-GGUF:Q4_K_M';
}

async function runExtractionWithFallback(coreResult, schemaUsed, model, opts = {}, jobId) {
  if (jobId) opts = { ...opts, jobId };
  if (coreResult.source === 'pymupdf') {
    try {
      setStatusMessage(jobId, 'Extracting…');
      const res = await runExtraction(coreResult, schemaUsed, model, opts);
      if (hasExtractedData(res.data)) return { ...res, source: 'pymupdf', coreResult };
      console.warn('[pymupdf] extraction returned no data; retrying with enhanced VLM.');
    } catch (e) {
      console.warn('[pymupdf] extraction failed; retrying with enhanced VLM:', e.message);
    }
    if (!isVisionCapableModel(model)) {
      throw new Error(`"${model}" extracted no data and is text-only, so the vision fallback can't run. If the document is a scanned/image PDF, switch to a vision-capable model (Gemini, or install llama3.2-vision).`);
    }
    setStatusMessage(jobId, 'Extracting…');
    const vlmCore = await convertFilesVLM({ filePaths: coreResult.filePaths || [coreResult.filePath], fileNames: coreResult.fileNames || null, model, concurrency: 6, jobId });
    const res = await runExtraction(vlmCore, schemaUsed, model, opts);
    return { ...res, source: 'gemini', coreResult: vlmCore };
  }
  setStatusMessage(jobId, 'Extracting…');
  const res = await runExtraction(coreResult, schemaUsed, model, opts);
  return { ...res, source: coreResult.source || 'gemini', coreResult };
}

function estimateTime(fileExt, pageCount, hasSchema) {
  const pages = pageCount || 1;
  const perPage = pages > 20 ? 8 : (hasSchema ? 12 : 6);
  const total = (5 + pages * perPage) * 1000;
  const ms = total;
  if (ms < 60000) return { ms, text: `${Math.round(ms/1000)}s` };
  return { ms, text: `~${Math.round(ms/60000)} min` };
}

function checkAuth(req, res) {
  if (!process.env.API_KEY) return true;
  const key = req.headers['x-api-key'] || req.headers['authorization']?.replace(/^Bearer\s+/i, '');
  if (key !== process.env.API_KEY) {
    sendJSON(res, 401, { error: 'Unauthorized' });
    return false;
  }
  return true;
}

  if ((url.pathname.startsWith('/api/result/') || url.pathname.startsWith('/api/data/')) && req.method === 'GET') {
    const apiUser = await authGuard(req, res);
    if (!apiUser) return;
    const isData = url.pathname.includes('/api/data/');
    const jobId = url.pathname.split('/').pop();
    const job = jobs.get(jobId);
    if (!job) return sendJSON(res, 404, { error: 'Job not found' });
    if (job.userId && job.userId !== apiUser.id && apiUser.role !== 1) return sendJSON(res, 403, { error: 'Forbidden' });
    sendJSON(res, 200, isData ? job.data : {
      status: job.status, eta: job.eta, meta: job.meta, data: job.data || null,
    });
    if (job.status === 'done' || job.status === 'error') {
      setTimeout(() => jobs.delete(jobId), 120000);
    }
    return;
  }

  if (url.pathname.startsWith('/result/') && req.method === 'GET') {
    const apiUser = await authGuard(req, res);
    if (!apiUser) return;
    const jobId = url.pathname.split('/').pop();
    const job = jobs.get(jobId);
    if (!job) return sendJSON(res, 404, { error: 'Job not found' });
    if (job.userId && job.userId !== apiUser.id && apiUser.role !== 1) return sendJSON(res, 403, { error: 'Forbidden' });
    sendJSON(res, 200, {
      status: job.status,
      eta: job.eta,
      meta: job.meta,
      data: job.data || null,
    });
    if (job.status === 'done' || job.status === 'error') {
      setTimeout(() => jobs.delete(jobId), 120000);
    }
    return;
  }

  if (url.pathname.startsWith('/data/') && req.method === 'GET') {
    const apiUser = await authGuard(req, res);
    if (!apiUser) return;
    const jobId = url.pathname.split('/').pop();
    const job = jobs.get(jobId);
    if (!job || job.status !== 'done') return sendJSON(res, 404, { error: 'Data not found' });
    if (job.userId && job.userId !== apiUser.id && apiUser.role !== 1) return sendJSON(res, 403, { error: 'Forbidden' });
    sendJSON(res, 200, job.data);
    return;
  }

  if (url.pathname === '/api/extract' && req.method === 'POST') {
    try {
      const apiUser = await authWithPerm(req, res, 'tasks.create');
      if (!apiUser) return;

      const isAsync = url.searchParams.get('mode') === 'async';

      const boundary = getBoundary(req.headers['content-type']);
      if (!boundary) return sendJSON(res, 400, { error: 'No boundary' });

      const uploadStart = Date.now();
      const buf = await readBodyBuffer(req, MAX_BODY_SIZE);
      const { files, fields } = parseMultipartBuffer(buf, boundary);

      if (!files.length) {
        return sendJSON(res, 400, { error: 'File is required' });
      }
      for (const file of files) {
        const ext = extname(file.filename).slice(1).toLowerCase();
        if (!ALLOWED.includes(ext)) {
          return sendJSON(res, 400, { error: `Unsupported file type: ${ext}. Allowed: ${ALLOWED.join(', ')}` });
        }
      }
      const uploads = uniqueFilenames(files);

      const model = getModel();

      if (isAsync) {
        const jobId = crypto.randomBytes(8).toString('hex');
        const started = await startAsyncPipeline(jobId, uploads, fields, apiUser, model, { uploadStartTs: uploadStart });
        return sendJSON(res, 200, { jobId, ...started });
      }

      const wallStart = Date.now();
      const tmpDir = await mkdtemp(join(tmpdir(), 'neopxl-'));
      const filePaths = [];
      for (let i = 0; i < uploads.length; i++) {
        const safeFn = safeUploadFilename(uploads[i].filename);
        const tmpPath = join(tmpDir, `${i}_${safeFn}`);
        await writeFile(tmpPath, uploads[i].data);
        filePaths.push(tmpPath);
      }
      const coreResult0 = applyPageRange(await convertDocuments({ filePaths, fileNames: uploads.map(f => f.filename), model, concurrency: 6 }), fields.pages);
      let coreResult = coreResult0;
      let markdown = null;

      const { schemaUsed, filterUsed, verifyCoverage, verifyTotals, perPage, dateFormat, dateInputFormat, domain, mixedCharges, additionalPrompt, dropSummaryRows } = await parseSchema(fields);

      let output;
      if (schemaUsed) {
        const { data, reconciled, coverageAdjusted, coverageGap, usage: extractUsage, time: extractionTime, coreResult: usedCore } = await runExtractionWithFallback(coreResult0, schemaUsed, model, { verifyCoverage, verifyTotals, perPage, dateFormat, dateInputFormat, domain, mixedCharges, additionalPrompt, dropSummaryRows });
        coreResult = usedCore || coreResult0;
        markdown = coreResult.pymupdfMarkdown || await generateMarkdownDocument(coreResult.pages);

        const conversionUsage = {
          inputTokens: coreResult.inputTokens || 0,
          outputTokens: coreResult.outputTokens || 0,
          timeMs: coreResult.completionTime || 0,
        };

        let filterConfig = null;
        if ((fields.filter || filterUsed || '').trim()) {
          try { filterConfig = JSON.parse(fields.filter || filterUsed); } catch {}
        }
        let filteredData = filterConfig ? applyFilter(data, filterConfig) : data;
        const summaryGuard = applySummaryRowGuard(filteredData, schemaUsed, dropSummaryRows);
        filteredData = summaryGuard.data;
        const summaryRowsDropped = summaryGuard.dropped;
        const validation = validateResult(filteredData, schemaUsed);

        const totalInput = conversionUsage.inputTokens + (extractUsage.inputTokens || 0);
        const totalOutput = conversionUsage.outputTokens + (extractUsage.outputTokens || 0);
        const INPUT_PRICE = 0.15 / 1000000;
        const OUTPUT_PRICE = 0.60 / 1000000;
        const cost = totalInput * INPUT_PRICE + totalOutput * OUTPUT_PRICE;

        output = {
          success: true, pages: coreResult.pages.length, data: filteredData, fileName: coreResult.fileName, validation,
          timing: { total: Date.now() - wallStart, upload: Math.max(0, wallStart - uploadStart), conversion: conversionUsage.timeMs, extraction: extractionTime },
          tokens: { conversion: { input: conversionUsage.inputTokens, output: conversionUsage.outputTokens }, extraction: { input: extractUsage.inputTokens || 0, output: extractUsage.outputTokens || 0 }, total: { input: totalInput, output: totalOutput } },
          cost: { total: +cost.toFixed(6), inputPricePerM: 0.15, outputPricePerM: 0.60, currency: 'USD' },
          ...(reconciled ? { reconciledTotals: true } : {}),
          ...(coverageAdjusted ? { coverageAdjusted: true } : {}),
          ...(coverageGap ? { coverageGap } : {}),
          ...(summaryRowsDropped ? { summaryRowsDropped } : {}),
        };
      } else {
        markdown = coreResult.pymupdfMarkdown || await generateMarkdownDocument(coreResult.pages);
        output = {
          success: true, pages: coreResult.pages.length, markdown, fileName: coreResult.fileName,
          timing: { total: Date.now() - wallStart, conversion: coreResult.completionTime },
          tokens: { conversion: { input: coreResult.inputTokens || 0, output: coreResult.outputTokens || 0 }, total: { input: coreResult.inputTokens || 0, output: coreResult.outputTokens || 0 } },
        };
      }

      await rm(tmpDir, { recursive: true, force: true });
      sendJSON(res, 200, output);

    } catch (err) {
      console.error(err);
      sendJSON(res, 500, { error: err.message });
    }
    return;
  }

  if (url.pathname === '/api/classify' && req.method === 'POST') {
    const apiUser = await authWithPerm(req, res, 'tasks.create');
    if (!apiUser) return;
    const boundary = getBoundary(req.headers['content-type']);
    if (!boundary) return sendJSON(res, 400, { error: 'No boundary' });

    const buf = await readBodyBuffer(req, MAX_BODY_SIZE);
    const raw = buf.toString('latin1');
    const parts = raw.split(`--${boundary}`).filter(p => p.includes('name='));
    let file = null;
    for (const part of parts) {
      const trimmed = part.trim();
      if (trimmed === '' || trimmed === '--') continue;
      const hEnd = part.indexOf('\r\n\r\n');
      if (hEnd === -1) continue;
      const header = part.slice(0, hEnd);
      const fn = header.match(/filename="([^"]*)"/)?.[1];
      const body = part.slice(hEnd + 4);
      if (fn !== undefined) {
        const dataStr = body.endsWith('\r\n') ? body.slice(0, -2) : body;
        file = { data: Buffer.from(dataStr, 'latin1'), filename: safeUploadFilename(fn) };
      }
    }
    if (!file) return sendJSON(res, 400, { error: 'File required' });

    const tDir = await mkdtemp(join(tmpdir(), 'neopxl-classify-'));
    const safeFn = safeUploadFilename(file.filename);
    const tPath = join(tDir, safeFn);
    await writeFile(tPath, file.data);

    try {
      const model = getModel();
      const classifyStart = Date.now();
      const coreResult = await convertDocument({ filePath: tPath, model, concurrency: 6 });
      const markdown = coreResult.pymupdfMarkdown || await generateMarkdownDocument(coreResult.pages);

      // Classification — dynamic prompt from templates
      // Hybrid classification: keywords first, Gemini fallback if ambiguous
      const tpls = (await getTemplates()).filter(t => t.name && t.keywords);
      const lowerMD = markdown.toLowerCase();

      // Step 1: Keyword matching
      const scored = tpls.map(tpl => {
        const keywords = tpl.keywords.split(',').map(k => k.trim().toLowerCase()).filter(k => k.length > 2);
        const hits = keywords.filter(k => lowerMD.includes(k));
        return { tpl, hits, matched: hits };
      }).sort((a, b) => b.hits.length - a.hits.length);

      const best = scored[0] || { tpl: null, hits: [] };
      const runnerUp = scored[1] || { hits: [] };
      let classification;

      const templateList = tpls.map(t => `${t.id} (${t.name}): ${t.keywords}`).join('\n');
      const runAiClassify = async extraCtx => {
        const base = getAiConfig().classifyPrompt.replace('{{TEMPLATES}}', templateList);
        const prompt = extraCtx ? `${base}\n\nKEYWORD ANALYSIS:\n${extraCtx}` : base;
        const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
        const clsModel = genAI.getGenerativeModel({ model, generationConfig: { maxOutputTokens: 16 } });
        const clsRes = await clsModel.generateContent(prompt + '\n\nDocument:\n' + markdown.slice(0, 6000));
        const clsText = clsRes.response.text().trim();
        const matched = tpls.find(t => clsText.includes(t.id));
        return matched
          ? { template_id: matched.id, template_name: matched.name, confidence: 'medium', method: 'ai' }
          : { template_id: 'Unknown', template_name: 'Unknown', confidence: 'low', method: 'ai' };
      };

      // Clear winner (3+ keyword hits, significant lead)
      if (best.hits.length >= 3 && (best.hits.length - runnerUp.hits.length) >= 1) {
        classification = { template_id: best.tpl.id, template_name: best.tpl.name, confidence: 'high', method: 'keywords' };
      } else if (best.hits.length >= 1) {
        // Ambiguous — ask Gemini with keyword context
        const allHits = scored.map(s => `${s.tpl.id} (${s.tpl.name}): matched ${s.hits.length} keywords [${s.hits.slice(0, 3).join(', ')}]`).join('\n');
        try {
          classification = await runAiClassify(allHits);
        } catch {
          classification = { template_id: 'Unknown', template_name: 'Unknown', confidence: 'low', method: 'ai-failed' };
        }
      } else {
        // No keyword hits — ask Gemini directly
        try {
          classification = await runAiClassify(null);
        } catch {
          classification = { template_id: 'Unknown', template_name: 'Unknown', confidence: 'low', method: 'ai-failed' };
        }
      }

      sendJSON(res, 200, {
        success: true,
        template_id: classification.template_id,
        template_name: classification.template_name,
        confidence: classification.confidence,
        method: classification.method,
        keywordHits: best.hits.length,
        matchedKeywords: best.hits,
        allScores: scored.map(s => ({ id: s.tpl.id, name: s.tpl.name, hits: s.hits.length, keywords: s.hits })),
        timing: { conversion: coreResult.completionTime },
        pages: coreResult.pages.length,
        fileName: file.filename,
      });
    } catch (e) {
      sendJSON(res, 500, { error: e.message });
    } finally {
      await rm(tDir, { recursive: true, force: true }).catch(() => {});
    }
    return;
  }

  if (url.pathname === '/api/groups' && req.method === 'GET') {
    if (!await authWithPerm(req, res, 'groups.read')) return;
    return sendJSON(res, 200, await getGroups());
  }

  if (url.pathname === '/api/groups' && req.method === 'POST') {
    if (!await authWithPerm(req, res, 'groups.create')) return;
    const body = await readBodyText(req, 1024 * 1024);
    try {
      const data = JSON.parse(body);
      const group = await addGroup(data.name);
      sendJSON(res, 200, group);
    } catch (e) {
      sendJSON(res, 400, { error: e.message });
    }
    return;
  }

  if (url.pathname.startsWith('/api/groups/') && (req.method === 'PUT' || req.method === 'DELETE')) {
    const perm = req.method === 'DELETE' ? 'groups.delete' : 'groups.update';
    if (!await authWithPerm(req, res, perm)) return;
    const id = url.pathname.split('/').pop();
    if (req.method === 'DELETE') {
      const result = await deleteGroup(id);
      if (result.blocked) return sendJSON(res, 409, { error: 'Move the templates first' });
      return sendJSON(res, result.deleted ? 200 : 404, result.deleted ? { success: true } : { error: 'Not found' });
    }
    const body = await readBodyText(req, 1024 * 1024);
    try {
      const data = JSON.parse(body);
      const group = await updateGroup(id, { name: data.name });
      sendJSON(res, group ? 200 : 404, group || { error: 'Not found' });
    } catch (e) {
      sendJSON(res, 400, { error: e.message });
    }
    return;
  }

  if (url.pathname === '/api/templates' && req.method === 'GET') {
    if (!await authWithPerm(req, res, 'templates.view')) return;
    return sendJSON(res, 200, await getTemplates());
  }

  if (url.pathname === '/api/templates' && req.method === 'POST') {
    if (!await authWithPerm(req, res, 'templates.create')) return;
    const body = await readBodyText(req, 5 * 1024 * 1024);
    try {
      const data = JSON.parse(body);
      const tpl = await addTemplate(data);
      sendJSON(res, 200, tpl);
    } catch (e) {
      sendJSON(res, 400, { error: e.message });
    }
    return;
  }

  if (url.pathname.match(/^\/api\/templates\/[^/]+\/clone$/) && req.method === 'POST') {
    if (!await authWithPerm(req, res, 'templates.create')) return;
    const id = url.pathname.split('/')[3];
    const tpl = await cloneTemplate(id);
    return sendJSON(res, tpl ? 200 : 404, tpl || { error: 'Not found' });
  }

  if (url.pathname.match(/^\/api\/templates\/[^/]+\/revisions$/) && req.method === 'GET') {
    if (!await authWithPerm(req, res, 'templates.view')) return;
    const id = url.pathname.split('/')[3];
    return sendJSON(res, 200, await getRevisions(id));
  }

  if (url.pathname.match(/^\/api\/templates\/[^/]+\/revisions\/[^/]+\/restore$/) && req.method === 'POST') {
    if (!await authWithPerm(req, res, 'templates.edit')) return;
    const parts = url.pathname.split('/');
    const templateId = parts[3];
    const revisionId = parts[5];
    const tpl = await restoreRevision(templateId, revisionId);
    return sendJSON(res, tpl ? 200 : 404, tpl || { error: 'Revision not found' });
  }

  if (url.pathname.startsWith('/api/templates/') && (req.method === 'PUT' || req.method === 'DELETE')) {
    const perm = req.method === 'DELETE' ? 'templates.delete' : 'templates.edit';
    if (!await authWithPerm(req, res, perm)) return;
    const id = url.pathname.split('/').pop();
    if (req.method === 'DELETE') {
      const ok = await deleteTemplate(id);
      return sendJSON(res, ok ? 200 : 404, ok ? { success: true } : { error: 'Not found' });
    }
    const body = await readBodyText(req, 5 * 1024 * 1024);
    try {
      const data = JSON.parse(body);
      const tpl = await updateTemplate(id, data);
      sendJSON(res, tpl ? 200 : 404, tpl || { error: 'Not found' });
    } catch (e) {
      sendJSON(res, 400, { error: e.message });
    }
    return;
  }

  if (url.pathname === '/api/schema/generate' && req.method === 'POST') {
    const apiUser = await authWithPerm(req, res, 'schemas');
    if (!apiUser) return;

    const boundary = getBoundary(req.headers['content-type']);
    if (!boundary) return sendJSON(res, 400, { error: 'No boundary' });

    let tmpDir;
    try {
      const buf = await readBodyBuffer(req, MAX_BODY_SIZE);
      const raw = buf.toString('latin1');
      const parts = raw.split(`--${boundary}`).filter(p => p.includes('name='));
      const files = [];
      const fields = {};

      for (const part of parts) {
        const trimmed = part.trim();
        if (trimmed === '' || trimmed === '--') continue;
        const hEnd = part.indexOf('\r\n\r\n');
        if (hEnd === -1) continue;
        const header = part.slice(0, hEnd);
        const body = part.slice(hEnd + 4);
        const name = header.match(/name="([^"]+)"/)?.[1];
        const fn = header.match(/filename="([^"]*)"/)?.[1];
        if (fn !== undefined) {
          const dataStr = body.endsWith('\r\n') ? body.slice(0, -2) : body;
          files.push({ data: Buffer.from(dataStr, 'latin1'), filename: safeUploadFilename(fn) });
        } else if (name) {
          fields[name] = body.replace(/\r?\n$/, '');
        }
      }

      if (!files.length) {
        return sendJSON(res, 400, { error: 'File is required' });
      }
      if (files.length > MAX_SCHEMA_FILES) {
        return sendJSON(res, 400, { error: `Rate limit for number of files: maximum ${MAX_SCHEMA_FILES} files` });
      }
      for (const f of files) {
        const ext = extname(f.filename).slice(1).toLowerCase();
        if (!SCHEMA_ALLOWED.includes(ext)) {
          return sendJSON(res, 400, { error: `Unsupported file type: ${ext}. Allowed: ${SCHEMA_ALLOWED.join(', ')}` });
        }
      }

      const model = fields.model || getModel();
      const instructions = (fields.instructions || '').trim() || undefined;

      tmpDir = await mkdtemp(join(tmpdir(), 'neopxl-schema-'));
      const docFiles = [];
      for (const f of files) {
        const uploadPath = join(tmpDir, safeUploadFilename(f.filename));
        await writeFile(uploadPath, f.data);
        docFiles.push({ name: f.filename, path: uploadPath });
      }

      const jobId = crypto.randomBytes(8).toString('hex');
      const estimatedMs = docFiles.length * 25000 + 15000;
      const eta = estimatedMs < 60000 ? `~${Math.round(estimatedMs / 1000)}s` : `~${Math.round(estimatedMs / 60000)} min`;

      schemaJobs.set(jobId, { status: 'processing', eta, fileCount: docFiles.length, userId: apiUser.id });
      await addJob(jobId, { fileName: files[0].filename, status: 'in-progress', schema: null, filter: null, model, templateName: 'schema-generation', apiKeyName: apiUser._apiKeyName || null, createdAt: Date.now() }, apiUser.id);
      try { await updateJob(jobId, { storedFiles: await persistJobFiles(jobId, files) }); } catch (e) { console.error('persist failed', e); }

      (async () => {
        try {
          const result = await generateSchema({ files: docFiles, model, instructions });
          const usage = result.usage || {};
          const totalInput = usage.total?.input || 0;
          const totalOutput = usage.total?.output || 0;
          const INPUT_PRICE = 0.15 / 1000000;
          const OUTPUT_PRICE = 0.60 / 1000000;
          const cost = { total: +(totalInput * INPUT_PRICE + totalOutput * OUTPUT_PRICE).toFixed(6), inputPricePerM: 0.15, outputPricePerM: 0.60, currency: 'USD' };
          schemaJobs.set(jobId, { status: 'done', ...result, cost, userId: apiUser.id });
          await updateJob(jobId, { status: 'done', pages: result.files.reduce((s, f) => s + (f.pages || 0), 0), timing: { total: result.timing }, tokens: usage, cost, geminiCalls: result.files.length * 2, schema: result.schema, resultData: { success: true, schema: result.schema }, fileName: files[0].filename });
        } catch (jobErr) {
          console.error(jobErr);
          schemaJobs.set(jobId, { status: 'error', meta: { error: jobErr.message }, userId: apiUser.id });
          await updateJob(jobId, { status: 'error', error: jobErr.message });
          await notifyOnError(jobId, jobErr.message);
        } finally {
          if (tmpDir) await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        }
      })();

      return sendJSON(res, 200, { jobId, status: 'processing', estimatedTime: eta, estimatedTimeMs: estimatedMs, resultUrl: `/api/schema/result/${jobId}` });
    } catch (err) {
      if (tmpDir) await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      console.error(err);
      return sendJSON(res, 500, { error: err.message });
    }
  }

  if (url.pathname.startsWith('/api/schema/result/') && req.method === 'GET') {
    const apiUser = await authWithPerm(req, res, 'schemas');
    if (!apiUser) return;
    const jobId = url.pathname.split('/').pop();
    const job = schemaJobs.get(jobId);
    if (!job) return sendJSON(res, 404, { error: 'Job not found' });
    if (job.userId && job.userId !== apiUser.id && apiUser.role !== 1) return sendJSON(res, 403, { error: 'Forbidden' });
    const { status, eta, schema, files, usage, timing, meta } = job;
    sendJSON(res, 200, { status, eta, schema, files, usage, timing, meta });
    if (status === 'done' || status === 'error') {
      setTimeout(() => schemaJobs.delete(jobId), 120000);
    }
    return;
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
    res.end();
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

const serverStartedAt = Date.now();
(async () => {
  await loadStore();
  await initDb();
  await loadStorageConfig();
  await loadAiConfig();
  // Mark any jobs left in-progress by a previous process BEFORE we start accepting
  // requests, so freshly-submitted jobs can't be mistaken for orphans.
  await markOrphanedJobsAsError(serverStartedAt);
  // Seed admin user if none exist
  if ((await getUsers()).length === 0) {
    const pw = crypto.randomBytes(8).toString('hex');
    const hash = await hashPassword(pw);
    const co = await addCompany('Neopxl');
    await addUser({ email: 'admin@neopxl.ai', password_hash: hash, role: 1, company_id: co?.id || '', company_name: 'Neopxl' });
    console.log('=== FIRST RUN ===');
    console.log('Admin login: admin@neopxl.ai');
    console.log('Admin password:', pw);
    console.log('================');
  }
  server.listen(PORT, () => {
    console.log(`Neopxl AI at http://localhost:${PORT}`);
  });
})();

function shutdown() {
  console.log('Shutting down...');
  closeDb().then(() => process.exit(0)).catch(() => process.exit(1));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('unhandledRejection', err => { console.error('UNHANDLED REJECTION:', err); });
process.on('uncaughtException', err => { console.error('UNCAUGHT EXCEPTION:', err); });
