'use strict';

const crypto = require('crypto');
const {
  getHeader,
  isAuthorized,
  parseRequestUrl,
  smsCode,
  supabaseRest,
  hashToken,
  ignoreAllCodes,
  markAttempt,
} = require('./_smscode');

const SHARE_SITE_URL = (process.env.SITE_URL || 'https://sms-inbox-azure.vercel.app').replace(/\/+$/, '');

function sendJson(res, statusCode, payload) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.end(JSON.stringify(payload));
}

function requireEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing server setting: ${name}`);
  return value;
}

async function readAdminUserId() {
  const targetEmail = requireEnv('ADMIN_EMAIL').trim().toLowerCase();
  const response = await fetch(`${requireEnv('SUPABASE_URL').replace(/\/+$/, '')}/auth/v1/admin/users?page=1&per_page=1000`, {
    headers: {
      apikey: requireEnv('SUPABASE_SECRET_KEY'),
      Authorization: `Bearer ${requireEnv('SUPABASE_SECRET_KEY')}`,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(15000),
  });
  const payload = await response.json().catch(() => ({}));
  const users = Array.isArray(payload) ? payload : payload.users;
  const user = Array.isArray(users) && users.find((item) => item && String(item.email || '').toLowerCase() === targetEmail);
  if (!user || typeof user.id !== 'string') throw new Error('admin_user_not_found');
  return user.id;
}

function parseBody(req) {
  if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) return req.body;
  if (typeof req.body === 'string') {
    try {
      const parsed = JSON.parse(req.body);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (_) { return {}; }
  }
  return {};
}

function validId(value) {
  const text = String(value ?? '').trim();
  return text && text.length <= 100 && !/[\u0000-\u001f]/.test(text) ? text : '';
}

function buildShareUrl(rawToken) {
  const url = new URL(`${SHARE_SITE_URL}/api/record`);
  url.searchParams.set('token', rawToken);
  return url.toString();
}

async function createOrder(productId, ownerId) {
  const created = await smsCode('/orders/create', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
    body: JSON.stringify({ product_id: productId, quantity: 1 }),
  });
  const order = created && Array.isArray(created.orders) ? created.orders[0] : null;
  const providerId = Number(order && order.id);
  const phone = String(order && (order.phone_number || order.phone || order.number) || '').trim();
  if (!Number.isSafeInteger(providerId) || providerId <= 0 || !phone) throw new Error('invalid_provider_order');

  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashToken(rawToken);
  const status = String(order.status || 'ACTIVE').trim() || 'ACTIVE';
  const expiresAt = order.expires_at && !Number.isNaN(Date.parse(order.expires_at))
    ? new Date(order.expires_at).toISOString() : null;

  const rows = await supabaseRest('sms_orders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
    body: JSON.stringify({
      owner_id: ownerId,
      smscode_order_id: providerId,
      phone_number: phone,
      status,
      access_token_hash: tokenHash,
      expires_at: expiresAt,
      current_attempt: 1,
    }),
  });
  const saved = Array.isArray(rows) ? rows[0] : null;
  if (!saved || !saved.id) throw new Error('database_request_failed');
  return {
    internal_id: saved.id,
    provider_order_id: providerId,
    phone_number: phone,
    status,
    shareUrl: buildShareUrl(rawToken),
  };
}

async function findOrderByToken(token) {
  const rows = await supabaseRest(`sms_orders?access_token_hash=eq.${encodeURIComponent(hashToken(token))}&select=id,smscode_order_id,status,current_attempt&limit=1`);
  const order = Array.isArray(rows) ? rows[0] : null;
  if (!order) throw new Error('order_not_found');
  return order;
}

module.exports = async function handler(req, res) {
  if (!isAuthorized(req)) return sendJson(res, 401, { ok: false, error: 'مفتاح السيرفر غير صحيح.' });
  if (!['GET', 'POST'].includes(req.method)) return sendJson(res, 405, { ok: false, error: 'الطلب غير مدعوم.' });

  try {
    const url = parseRequestUrl(req);
    const action = url.searchParams.get('action');

    if (req.method === 'GET' && action === 'countries') return sendJson(res, 200, { ok: true, data: await smsCode('/catalog/countries') });
    if (req.method === 'GET' && action === 'services') {
      const id = validId(url.searchParams.get('country_id'));
      if (!id) return sendJson(res, 400, { ok: false, error: 'اختار الدولة أولًا.' });
      return sendJson(res, 200, { ok: true, data: await smsCode(`/catalog/services?country_id=${encodeURIComponent(id)}`) });
    }
    if (req.method === 'GET' && action === 'products') {
      const countryId = validId(url.searchParams.get('country_id'));
      const platformId = validId(url.searchParams.get('platform_id'));
      if (!countryId || !platformId) return sendJson(res, 400, { ok: false, error: 'اختار الدولة والخدمة أولًا.' });
      const query = new URLSearchParams({ country_id: countryId, platform_id: platformId, limit: '1000', page: '1', sort: 'price_asc' });
      return sendJson(res, 200, { ok: true, data: await smsCode(`/catalog/products?${query}`) });
    }

    if (req.method === 'POST' && action === 'buy') {
      const body = parseBody(req);
      const productId = Number(body.product_id);
      if (!Number.isSafeInteger(productId) || productId <= 0) return sendJson(res, 400, { ok: false, error: 'المنتج المختار غير صالح.' });
      const order = await createOrder(productId, await readAdminUserId());
      return sendJson(res, 200, { ok: true, order, shareUrl: order.shareUrl });
    }

    if (req.method === 'POST' && ['resend', 'cancel', 'finish', 'code_used', 'code_release'].includes(action)) {
      const body = parseBody(req);
      const token = validId(body.share_token || body.token);
      if (!token || !/^[a-f0-9]{64}$/i.test(token)) return sendJson(res, 400, { ok: false, error: 'رابط المشاركة غير صالح.' });
      const order = await findOrderByToken(token);

      if (action === 'resend') {
        await ignoreAllCodes(order);
        const data = await smsCode('/orders/resend', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: Number(order.smscode_order_id) }) });
        await markAttempt(order);
        return sendJson(res, 200, { ok: true, data });
      }
      if (action === 'cancel') {
        const data = await smsCode('/orders/cancel', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: Number(order.smscode_order_id) }) });
        return sendJson(res, 200, { ok: true, data });
      }
      if (action === 'finish') {
        const data = await smsCode('/orders/finish', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: Number(order.smscode_order_id) }) });
        return sendJson(res, 200, { ok: true, data });
      }
      const code = validId(body.code);
      if (!/^\d{4,8}$/.test(code)) return sendJson(res, 400, { ok: false, error: 'الكود غير صالح.' });
      const claimHash = hashToken(token);
      const rows = await supabaseRest(`sms_order_codes?sms_order_id=eq.${encodeURIComponent(order.id)}&code=eq.${encodeURIComponent(code)}&claim_key_hash=eq.${encodeURIComponent(claimHash)}&status=eq.claimed`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
        body: JSON.stringify(action === 'code_used'
          ? { status: 'used', used_at: new Date().toISOString(), claim_expires_at: null }
          : { status: 'ignored', ignored_at: new Date().toISOString(), claim_expires_at: null }),
      });
      return sendJson(res, 200, { ok: true, updated: Array.isArray(rows) && rows.length > 0 });
    }

    return sendJson(res, 404, { ok: false, error: 'الطلب غير معروف.' });
  } catch (error) {
    const message = error && error.message === 'admin_user_not_found'
      ? 'تعذر العثور على مستخدم Supabase المسؤول.'
      : 'تعذر إكمال الطلب. راجع إعدادات السيرفر أو حاول مرة أخرى.';
    return sendJson(res, 502, { ok: false, error: message });
  }
};
