'use strict';

const crypto = require('crypto');

const SMSCODE_API_BASE = 'https://api.smscode.gg/v1';
const SHARE_SITE_URL = (process.env.SITE_URL || 'https://sms-inbox-azure.vercel.app').replace(/\/+$/, '');

function sendJson(res, statusCode, payload) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.end(JSON.stringify(payload));
}

function getHeader(req, name) {
  const value = req.headers && req.headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

function isAuthorized(req) {
  const supplied = getHeader(req, 'x-smscode-token');
  const expected = process.env.SMSCODE_TOKEN;
  if (typeof supplied !== 'string' || !supplied || typeof expected !== 'string' || !expected) {
    return false;
  }
  const suppliedHash = crypto.createHash('sha256').update(supplied, 'utf8').digest();
  const expectedHash = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(suppliedHash, expectedHash);
}

function requireEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing server setting: ${name}`);
  return value;
}

function requestUrl(req) {
  return new URL(req.url || '/', 'https://vercel.invalid');
}

async function readJson(response) {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (_) {
    return null;
  }
}

async function fetchJson(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(15000),
  });
  const payload = await readJson(response);
  if (!response.ok || (payload && payload.success === false)) {
    throw new Error('upstream_request_failed');
  }
  return payload;
}

async function smsCode(path, options = {}) {
  const token = requireEnv('SMSCODE_TOKEN');
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
    ...(options.headers || {}),
  };
  const response = await fetchJson(`${SMSCODE_API_BASE}${path}`, { ...options, headers });
  return response && Object.prototype.hasOwnProperty.call(response, 'data')
    ? response.data
    : response;
}

function supabaseBaseUrl() {
  const value = requireEnv('SUPABASE_URL').replace(/\/+$/, '');
  const parsed = new URL(value);
  if (!['https:', 'http:'].includes(parsed.protocol)) throw new Error('invalid_supabase_url');
  return parsed.origin;
}

function supabaseSecret() {
  return requireEnv('SUPABASE_SECRET_KEY');
}

function supabaseHeaders() {
  const secret = supabaseSecret();
  return {
    apikey: secret,
    Authorization: `Bearer ${secret}`,
    Accept: 'application/json',
  };
}

async function supabaseRest(path, options = {}) {
  const headers = {
    ...supabaseHeaders(),
    ...(options.headers || {}),
  };
  const response = await fetch(`${supabaseBaseUrl()}/rest/v1/${path}`, {
    ...options,
    headers,
    signal: AbortSignal.timeout(15000),
  });
  const payload = await readJson(response);
  if (!response.ok) throw new Error('database_request_failed');
  return payload;
}

async function adminUserId() {
  const targetEmail = requireEnv('ADMIN_EMAIL').trim().toLowerCase();
  const params = new URLSearchParams({ page: '1', per_page: '1000' });
  const usersResponse = await fetchJson(
    `${supabaseBaseUrl()}/auth/v1/admin/users?${params.toString()}`,
    { method: 'GET', headers: supabaseHeaders() }
  );
  const users = Array.isArray(usersResponse)
    ? usersResponse
    : (usersResponse && Array.isArray(usersResponse.users) ? usersResponse.users : []);
  const user = users.find((item) =>
    item && typeof item.email === 'string' && item.email.trim().toLowerCase() === targetEmail
  );
  if (!user || typeof user.id !== 'string') throw new Error('admin_user_not_found');
  return user.id;
}

function buildShareUrl(rawToken) {
  const url = new URL(`${SHARE_SITE_URL}/api/record`);
  url.searchParams.set('token', rawToken);
  return url.toString();
}

function parseBody(req) {
  if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) return req.body;
  if (typeof req.body === 'string') {
    try {
      const parsed = JSON.parse(req.body);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (_) {
      return {};
    }
  }
  return {};
}

function validId(value) {
  if (value === null || value === undefined) return '';
  const text = String(value).trim();
  if (!text || text.length > 100 || /[\u0000-\u001f]/.test(text)) return '';
  return text;
}

async function createOrder(productId, ownerId) {
  const created = await smsCode('/orders/create', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Idempotency-Key': crypto.randomUUID(),
    },
    body: JSON.stringify({ product_id: productId, quantity: 1 }),
  });

  const order = created && Array.isArray(created.orders) ? created.orders[0] : null;
  const orderId = Number(order && order.id);
  const phoneNumber = order && (order.phone_number || order.phone || order.number);
  if (!Number.isSafeInteger(orderId) || orderId <= 0 || typeof phoneNumber !== 'string' || !phoneNumber.trim()) {
    throw new Error('invalid_provider_order');
  }

  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
  const status = typeof order.status === 'string' && order.status.trim() ? order.status.trim() : 'ACTIVE';
  const expiresAt = typeof order.expires_at === 'string' && !Number.isNaN(Date.parse(order.expires_at))
    ? new Date(order.expires_at).toISOString()
    : null;

  await supabaseRest('sms_orders', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Prefer: 'return=minimal',
    },
    body: JSON.stringify({
      owner_id: ownerId,
      smscode_order_id: orderId,
      phone_number: phoneNumber.trim(),
      status,
      access_token_hash: tokenHash,
      expires_at: expiresAt,
    }),
  });

  return {
    phone_number: phoneNumber.trim(),
    status,
    shareUrl: buildShareUrl(rawToken),
  };
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');

  if (!isAuthorized(req)) {
    return sendJson(res, 401, { ok: false, error: 'مفتاح SMSCode في apismscode.txt غير صحيح.' });
  }

  if (req.method !== 'GET' && req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return sendJson(res, 405, { ok: false, error: 'الطلب غير مدعوم.' });
  }

  try {
    const url = requestUrl(req);
    const action = url.searchParams.get('action');

    if (req.method === 'GET' && action === 'countries') {
      const data = await smsCode('/catalog/countries');
      return sendJson(res, 200, { ok: true, data });
    }

    if (req.method === 'GET' && action === 'services') {
      const countryId = validId(url.searchParams.get('country_id'));
      if (!countryId) return sendJson(res, 400, { ok: false, error: 'اختار الدولة أولًا.' });
      const data = await smsCode(`/catalog/services?country_id=${encodeURIComponent(countryId)}`);
      return sendJson(res, 200, { ok: true, data });
    }

    if (req.method === 'GET' && action === 'products') {
      const countryId = validId(url.searchParams.get('country_id'));
      const platformId = validId(url.searchParams.get('platform_id'));
      if (!countryId || !platformId) {
        return sendJson(res, 400, { ok: false, error: 'اختار الدولة والخدمة أولًا.' });
      }
      const params = new URLSearchParams({
        country_id: countryId,
        platform_id: platformId,
        limit: '100',
        page: '1',
      });
      const data = await smsCode(`/catalog/products?${params.toString()}`);
      return sendJson(res, 200, { ok: true, data });
    }

    if (req.method === 'POST' && action === 'buy') {
      const body = parseBody(req);
      const productId = Number(body.product_id);
      if (!Number.isSafeInteger(productId) || productId <= 0) {
        return sendJson(res, 400, { ok: false, error: 'المنتج المختار غير صالح.' });
      }

      // Check Supabase/admin access before spending the provider balance.
      const ownerId = await adminUserId();
      const order = await createOrder(productId, ownerId);
      return sendJson(res, 200, {
        ok: true,
        order: { phone_number: order.phone_number, status: order.status },
        shareUrl: order.shareUrl,
      });
    }

    return sendJson(res, 404, { ok: false, error: 'الطلب غير معروف.' });
  } catch (error) {
    // Do not return or log tokens, service credentials, provider bodies, or OTP data.
    const message = error && error.message === 'admin_user_not_found'
      ? 'تعذر العثور على مستخدم Supabase المسؤول.'
      : 'تعذر إكمال الطلب. راجع إعدادات السيرفر أو حاول مرة أخرى.';
    return sendJson(res, 502, { ok: false, error: message });
  }
};
