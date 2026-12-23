const crypto = require("crypto");

const SUPABASE_URL = (process.env.SUPABASE_URL || "").replace(/\/+$/, "");

function send(res, status, body) {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  return res.status(status).json(body);
}

function requireEnv(name) {
  const value = process.env[name];
  if (!value) {
    const error = new Error(`إعداد الخادم ناقص: ${name}`);
    error.status = 500;
    throw error;
  }
  return value;
}

function requestBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string") {
    try { return JSON.parse(req.body); } catch { return {}; }
  }
  return {};
}

function getQuery(req) {
  const url = new URL(req.url, "https://example.invalid");
  return url.searchParams;
}

async function smsCode(path, options = {}) {
  const token = requireEnv("SMSCODE_TOKEN");
  const response = await fetch(`https://api.smscode.gg/v1${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(options.headers || {})
    }
  });

  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.success === false) {
    const message = result.error?.message || "فشل الاتصال بـSMSCode.";
    const error = new Error(message);
    error.status = response.status || 502;
    throw error;
  }
  return result.data;
}

async function supabaseRest(path, options = {}) {
  const secret = requireEnv("SUPABASE_SECRET_KEY");
  const response = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...options,
    headers: {
      apikey: secret,
      Authorization: `Bearer ${secret}`,
      "Content-Type": "application/json",
      ...(options.headers || {})
    }
  });

  const text = await response.text();
  let result = null;
  try { result = text ? JSON.parse(text) : null; } catch {}
  if (!response.ok) {
    const error = new Error(result?.message || "فشل الوصول إلى قاعدة البيانات.");
    error.status = response.status || 500;
    throw error;
  }
  return result;
}

async function requireOwner(req) {
  const authorization = req.headers.authorization || "";
  const accessToken = authorization.replace(/^Bearer\s+/i, "");
  if (!accessToken) {
    const error = new Error("سجّل الدخول أولًا.");
    error.status = 401;
    throw error;
  }

  const publishableKey = requireEnv("SUPABASE_PUBLISHABLE_KEY");
  const response = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: {
      apikey: publishableKey,
      Authorization: `Bearer ${accessToken}`
    }
  });

  const user = await response.json().catch(() => ({}));
  if (!response.ok || !user.id) {
    const error = new Error("جلسة الدخول انتهت؛ سجّل الدخول مرة أخرى.");
    error.status = 401;
    throw error;
  }

  const adminEmail = requireEnv("ADMIN_EMAIL").toLowerCase();
  if ((user.email || "").toLowerCase() !== adminEmail) {
    const error = new Error("هذا الحساب غير مصرح له باستخدام لوحة الأرقام.");
    error.status = 403;
    throw error;
  }
  return user;
}

function buildShareUrl(req, token) {
  const host = req.headers["x-forwarded-host"] || req.headers.host;
  const protocol = req.headers["x-forwarded-proto"] || "https";
  const base = (process.env.SITE_URL || `${protocol}://${host}`).replace(/\/+$/, "");
  return `${base}/api/record?token=${encodeURIComponent(token)}`;
}

async function handler(req, res) {
  try {
    const query = getQuery(req);
    const action = query.get("action");

    if (action === "config" && req.method === "GET") {
      return send(res, 200, {
        ok: true,
        data: {
          supabaseUrl: requireEnv("SUPABASE_URL"),
          publishableKey: requireEnv("SUPABASE_PUBLISHABLE_KEY")
        }
      });
    }

    if (action === "receive" && req.method === "GET") {
      const token = query.get("token") || "";
      if (token.length < 32) {
        return send(res, 400, { ok: false, error: "الرابط غير صالح." });
      }

      const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
      const rows = await supabaseRest(
        `sms_orders?access_token_hash=eq.${tokenHash}&select=id,smscode_order_id,phone_number,status,expires_at&limit=1`
      );
      const savedOrder = rows?.[0];
      if (!savedOrder) {
        return send(res, 404, { ok: false, error: "الرابط غير موجود أو لم يعد صالحًا." });
      }

      const order = await smsCode(`/orders/${savedOrder.smscode_order_id}`);
      let activeOrder = null;

      if (!order.otp_code) {
        const activeOrders = await smsCode("/orders/active").catch(() => []);
        activeOrder = (activeOrders || []).find(
          (item) => Number(item.id) === Number(savedOrder.smscode_order_id)
        );
      }

      const latest = activeOrder || order;
      const status = latest.status || order.status || savedOrder.status;

      if (status && status !== savedOrder.status) {
        await supabaseRest(`sms_orders?id=eq.${savedOrder.id}`, {
          method: "PATCH",
          headers: { Prefer: "return=minimal" },
          body: JSON.stringify({ status })
        }).catch(() => {});
      }

      return send(res, 200, {
        ok: true,
        order: {
          phone_number: order.phone_number || savedOrder.phone_number,
          status,
          otp_code: order.otp_code || latest.otp_code || null,
          otp_message: latest.otp_message || order.otp_message || null,
          otp_received_at: order.otp_received_at || latest.otp_received_at || null,
          expires_at: order.expires_at || savedOrder.expires_at
        }
      });
    }

    if (action === "countries" && req.method === "GET") {
      await requireOwner(req);
      return send(res, 200, { ok: true, data: await smsCode("/catalog/countries") });
    }

    if (action === "services" && req.method === "GET") {
      await requireOwner(req);
      const countryId = query.get("country_id");
      if (!countryId) return send(res, 400, { ok: false, error: "اختار الدولة أولًا." });
      return send(res, 200, {
        ok: true,
        data: await smsCode(`/catalog/services?country_id=${encodeURIComponent(countryId)}`)
      });
    }

    if (action === "products" && req.method === "GET") {
      await requireOwner(req);
      const countryId = query.get("country_id");
      const platformId = query.get("platform_id");
      if (!countryId || !platformId) {
        return send(res, 400, { ok: false, error: "اختار الدولة والخدمة أولًا." });
      }
      const params = new URLSearchParams({
        country_id: countryId,
        platform_id: platformId,
        limit: "100",
        page: "1"
      });
      return send(res, 200, {
        ok: true,
        data: await smsCode(`/catalog/products?${params.toString()}`)
      });
    }

    if (action === "buy" && req.method === "POST") {
      const user = await requireOwner(req);
      const body = requestBody(req);
      const productId = Number(body.product_id);
      if (!Number.isInteger(productId) || productId <= 0) {
        return send(res, 400, { ok: false, error: "المنتج المختار غير صالح." });
      }

      const created = await smsCode("/orders/create", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": crypto.randomUUID()
        },
        body: JSON.stringify({ product_id: productId, quantity: 1 })
      });

      const order = created?.orders?.[0];
      if (!order?.id || !order?.phone_number) {
        return send(res, 502, { ok: false, error: "لم يرجع SMSCode بيانات الرقم المطلوبة." });
      }

      const rawToken = crypto.randomBytes(32).toString("hex");
      const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");

      await supabaseRest("sms_orders", {
        method: "POST",
        headers: { Prefer: "return=minimal" },
        body: JSON.stringify({
          owner_id: user.id,
          smscode_order_id: order.id,
          phone_number: order.phone_number,
          status: order.status || "ACTIVE",
          access_token_hash: tokenHash,
          expires_at: order.expires_at || null
        })
      });

      return send(res, 200, {
        ok: true,
        order: {
          phone_number: order.phone_number,
          status: order.status || "ACTIVE"
        },
        shareUrl: buildShareUrl(req, rawToken)
      });
    }

    return send(res, 404, { ok: false, error: "الطلب غير معروف." });
  } catch (error) {
    console.error("API error:", error.message);
    return send(res, error.status || 500, {
      ok: false,
      error: error.message || "حصل خطأ غير متوقع."
    });
  }
}

module.exports = handler;
