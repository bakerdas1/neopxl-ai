import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { getApiKeyUser, getUserAuth } from '../models/store.mjs';

const JWT_SECRET = process.env.JWT_SECRET || (process.env.NODE_ENV === 'production' ? null : 'neopxl-dev-jwt-secret-key-32-chars-minimum!!');
if (!process.env.JWT_SECRET && process.env.NODE_ENV === 'production') {
  throw new Error('FATAL: JWT_SECRET environment variable is required in production.');
}
if (!process.env.JWT_SECRET) {
  console.warn('WARNING: JWT_SECRET is not set in environment. Using development secret.');
}
const JWT_EXPIRY = '4h';

export async function hashPassword(password) {
  return bcrypt.hash(password, 10);
}

export async function comparePassword(password, hash) {
  return bcrypt.compare(password, hash);
}

export function signToken(user) {
  if (!JWT_SECRET) throw new Error('JWT_SECRET is not configured');
  return jwt.sign(
    { id: user.id, email: user.email, role: user.role, role_id: user.role_id || null, company_id: user.company_id, company_name: user.company_name, first_name: user.first_name || null, last_name: user.last_name || null },
    JWT_SECRET,
    { expiresIn: JWT_EXPIRY }
  );
}

export function verifyToken(token) {
  if (!JWT_SECRET) throw new Error('JWT_SECRET is not configured');
  return jwt.verify(token, JWT_SECRET);
}

export async function authGuard(req, res) {
  const header = req.headers['authorization'] || '';
  let candidate = null;
  if (header.startsWith('Bearer ')) {
    try { candidate = verifyToken(header.slice(7)); } catch { candidate = null; }
  }
  if (!candidate) {
    const apiKey = req.headers['x-api-key'];
    if (apiKey) { try { candidate = await getApiKeyUser(apiKey); } catch { candidate = null; } }
  }
  if (!candidate || !candidate.id) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unauthorized' }));
    return null;
  }
  // Re-read the account so archiving takes effect immediately and the current
  // role is authoritative (rather than the role in a 4h-old token).
  const fresh = await getUserAuth(candidate.id);
  if (!fresh) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unauthorized' }));
    return null;
  }
  if (fresh.active === false) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Account is disabled' }));
    return null;
  }
  return { ...candidate, role: fresh.role, role_id: fresh.role_id, company_id: fresh.company_id, company_name: fresh.company_name, active: true };
}
