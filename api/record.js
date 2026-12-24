'use strict';

const {
  cleanToken,
  getOrderByRawToken,
  claimNextCode,
  syncProviderCodes,
} = require('./_smscode');

function sendJson(res, statusCode, payload) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.end(JSON.stringify(payload));
}

module.exports = async function handler(req, res) {
  if (req.method !== 'GET') return sendJson(res, 405, { code: '', status: 'method_not_allowed' });

  try {
    const url = new URL(req.url || '/', 'https://vercel.invalid');
    const token = cleanToken(url.searchParams.get('token'));
    if (!token) return sendJson(res, 404, { code: '', status: 'not_found' });

    const order = await getOrderByRawToken(token);
    await syncProviderCodes(order);
    const claimed = await claimNextCode(order, token);
    if (!claimed) return sendJson(res, 200, { code: '', status: 'waiting' });

    return sendJson(res, 200, {
      code: claimed.code,
      status: 'claimed',
      claim_expires_at: claimed.claim_expires_at,
    });
  } catch (error) {
    if (error && error.message === 'order_not_found') return sendJson(res, 404, { code: '', status: 'not_found' });
    const errorCode = error && error.message ? String(error.message).replace(/[^a-z0-9_\-]/gi, '').slice(0, 80) : 'unknown';
    console.error('Record endpoint error:', errorCode);
    return sendJson(res, 502, { code: '', status: 'server_error', error: errorCode });
  }
};
