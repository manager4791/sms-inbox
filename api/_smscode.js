'use strict';

const crypto = require('crypto');

const SMSCODE_API_BASE = 'https://api.smscode.gg/v2';
const CLAIM_SECONDS = 120;

function requireEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing server setting: ${name}`);
  return value;
}

function parseRequestUrl(req) {
  return new URL(req.url || '/', 'https://vercel.invalid');
}

function getHeader(req, name) {
  const value = req.headers && req.headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

function isAuthorized(req) {
  const supplied = getHeader(req, 'x-smscode-token');
  const expected = process.env.SMSCODE_TOKEN;
  if (typeof supplied !== 'string' || !supplied || typeof expected !== 'string' || !expected) return false;
  const a = crypto.createHash('sha256').update(supplied, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

function hashToken(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function cleanToken(value) {
  const text = String(value || '').trim();
  return /^[a-f0-9]{64}$/i.test(text) ? text : '';
}

function supabaseUrl() {
  return requireEnv('SUPABASE_URL').replace(/\/+$/, '');
}

function supabaseHeaders(extra = {}) {
  const secret = requireEnv('SUPABASE_SECRET_KEY');
  return {
    apikey: secret,
    Authorization: `Bearer ${secret}`,
    Accept: 'application/json',
    ...extra,
  };
}

async function readJson(response) {
  const text = await response.text();
  if (!text) return null;
  try { return JSON.parse(text); } catch (_) { return null; }
}

async function fetchJson(url, options = {}) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(15000) });
  const payload = await readJson(response);
  if (!response.ok || (payload && payload.success === false)) throw new Error('upstream_request_failed');
  return payload;
}

async function smsCode(path, options = {}) {
  const token = requireEnv('SMSCODE_TOKEN');
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
    ...(options.headers || {}),
  };
  const payload = await fetchJson(`${SMSCODE_API_BASE}${path}`, { ...options, headers });
  return payload && Object.prototype.hasOwnProperty.call(payload, 'data') ? payload.data : payload;
}

async function supabaseRest(path, options = {}) {
  const response = await fetch(`${supabaseUrl()}/rest/v1/${path}`, {
    ...options,
    headers: supabaseHeaders(options.headers || {}),
    signal: AbortSignal.timeout(15000),
  });
  const payload = await readJson(response);
  if (!response.ok) {
    const detail = payload && typeof payload === 'object'
      ? (payload.code || payload.error || payload.message || '')
      : '';
    const safeDetail = String(detail).replace(/[^a-z0-9_\-]/gi, '').slice(0, 60);
    throw new Error(`database_request_failed_${response.status}${safeDetail ? `_${safeDetail}` : ''}`);
  }
  return payload;
}

function extractCodes(order) {
  const values = [order && order.otp_code, order && order.otp_message, order && order.message];
  const text = values.filter((value) => value !== null && value !== undefined).join(' ');
  const matches = text.match(/\b\d{4,8}\b/g) || [];
  return [...new Set(matches)];
}

async function getOrderByRawToken(rawToken) {
  const tokenHash = hashToken(rawToken);
  const rows = await supabaseRest(
    `sms_orders?access_token_hash=eq.${encodeURIComponent(tokenHash)}&select=id,smscode_order_id,phone_number,status,expires_at,current_attempt&limit=1`,
  );
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row) throw new Error('order_not_found');
  return { ...row, tokenHash };
}

async function getCodes(orderId) {
  return supabaseRest(
    `sms_order_codes?sms_order_id=eq.${encodeURIComponent(orderId)}&select=id,code,status,attempt_no,claim_key_hash,claim_expires_at,created_at&order=created_at.desc,id.desc`,
  );
}

async function syncProviderCodes(order) {
  const providerOrder = await smsCode(`/orders/${encodeURIComponent(order.smscode_order_id)}`);
  const codes = extractCodes(providerOrder);
  if (!codes.length) return { providerOrder, codes: [] };

  const existing = await getCodes(order.id);
  const known = new Set(existing.map((item) => String(item.code)));
  // The provider response is authoritative for the current poll. Only the
  // last code in that response is eligible; older codes in the same response
  // must not be queued as separate candidates for the current attempt.
  const latestCode = codes[codes.length - 1];
  const freshLatest = latestCode && !known.has(latestCode) ? latestCode : '';
  if (freshLatest) {
    const rows = [{
      sms_order_id: order.id,
      smscode_order_id: Number(order.smscode_order_id),
      code: freshLatest,
      status: 'new',
      attempt_no: Number(order.current_attempt || 1),
    }];
    await supabaseRest('sms_order_codes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Prefer: 'resolution=ignore-duplicates,return=minimal' },
      body: JSON.stringify(rows),
    });
  }
  return { providerOrder, codes, latestCode };
}

async function claimNextCode(order, claimKey) {
  const now = Date.now();
  const rows = await getCodes(order.id);
  const claimHash = hashToken(claimKey);
  const currentAttempt = Number(order.current_attempt || 1);
  const currentClaim = rows.find((item) =>
    Number(item.attempt_no || 1) === currentAttempt &&
    item.status === 'claimed' &&
    item.claim_key_hash === claimHash &&
    item.claim_expires_at &&
    Date.parse(item.claim_expires_at) > now
  );
  if (currentClaim) {
    return {
      code: String(currentClaim.code),
      attempt_no: currentAttempt,
      claim_expires_at: currentClaim.claim_expires_at,
    };
  }
  const candidate = rows.find((item) => {
    if (Number(item.attempt_no || 1) !== currentAttempt) return false;
    const activeClaim = item.status === 'claimed' && item.claim_expires_at && Date.parse(item.claim_expires_at) > now;
    return item.status === 'new' || (item.status === 'claimed' && !activeClaim);
  });
  if (!candidate) return null;

  const expires = new Date(now + CLAIM_SECONDS * 1000).toISOString();
  const updated = await supabaseRest(
    `sms_order_codes?id=eq.${encodeURIComponent(candidate.id)}&status=eq.${encodeURIComponent(candidate.status)}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify({ status: 'claimed', claim_key_hash: claimHash, claim_expires_at: expires }),
    },
  );
  return Array.isArray(updated) && updated[0]
    ? { code: String(updated[0].code), attempt_no: currentAttempt, claim_expires_at: expires }
    : null;
}

async function updateCodeByToken(order, code, claimKey, status) {
  const codeText = String(code || '').trim();
  if (!/^\d{4,8}$/.test(codeText)) throw new Error('invalid_code');
  const claimHash = hashToken(claimKey);
  const patch = status === 'used'
    ? { status: 'used', used_at: new Date().toISOString(), claim_expires_at: null }
    : { status: 'ignored', ignored_at: new Date().toISOString(), claim_expires_at: null };
  const rows = await supabaseRest(
    `sms_order_codes?sms_order_id=eq.${encodeURIComponent(order.id)}&code=eq.${encodeURIComponent(codeText)}&claim_key_hash=eq.${encodeURIComponent(claimHash)}&status=eq.claimed`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify(patch),
    },
  );
  return Array.isArray(rows) && rows.length > 0;
}

async function ignoreAllCodes(order) {
  await supabaseRest(
    `sms_order_codes?sms_order_id=eq.${encodeURIComponent(order.id)}&status=in.(new,claimed)`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify({ status: 'ignored', ignored_at: new Date().toISOString(), claim_expires_at: null }),
    },
  );
}

async function markAttempt(order) {
  const next = Number(order.current_attempt || 1) + 1;
  await supabaseRest(`sms_orders?id=eq.${encodeURIComponent(order.id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Prefer: 'return=minimal' },
    body: JSON.stringify({ current_attempt: next }),
  });
  order.current_attempt = next;
  return next;
}

module.exports = {
  CLAIM_SECONDS,
  cleanToken,
  getHeader,
  getOrderByRawToken,
  hashToken,
  ignoreAllCodes,
  isAuthorized,
  markAttempt,
  parseRequestUrl,
  claimNextCode,
  smsCode,
  supabaseRest,
  syncProviderCodes,
  updateCodeByToken,
};
