const crypto = require("crypto");

function sendCode(res, code = "", status = 200) {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  res.setHeader("Pragma", "no-cache");

  const cleanCode =
    code === null || code === undefined ? "" : String(code).trim();

  return res.status(status).json({ code: cleanCode });
}

function requireEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable: ${name}`);
  return value;
}

async function getSmsData(path) {
  const token = requireEnv("SMSCODE_TOKEN");
  const response = await fetch(`https://api.smscode.gg/v1${path}`, {
    headers: { Authorization: `Bearer ${token}` }
  });

  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.success === false) {
    throw new Error("SMSCode request failed");
  }

  return result.data;
}

module.exports = async function handler(req, res) {
  if (req.method !== "GET") {
    return sendCode(res, "", 405);
  }

  try {
    const url = new URL(req.url, "https://example.invalid");
    const token = url.searchParams.get("token") || "";

    if (!/^[a-f0-9]{64}$/i.test(token)) {
      return sendCode(res, "", 404);
    }

    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const supabaseUrl = requireEnv("SUPABASE_URL").replace(/\/+$/, "");
    const supabaseSecret = requireEnv("SUPABASE_SECRET_KEY");

    const dbResponse = await fetch(
      `${supabaseUrl}/rest/v1/sms_orders?access_token_hash=eq.${tokenHash}&select=smscode_order_id&limit=1`,
      {
        headers: {
          apikey: supabaseSecret,
          Authorization: `Bearer ${supabaseSecret}`
        }
      }
    );

    if (!dbResponse.ok) {
      return sendCode(res, "", 502);
    }

    const rows = await dbResponse.json().catch(() => []);
    const orderId = rows?.[0]?.smscode_order_id;

    if (!orderId) {
      return sendCode(res, "", 404);
    }

    const order = await getSmsData(
      `/orders/${encodeURIComponent(orderId)}`
    );
    let code = order?.otp_code;

    if (code === null || code === undefined || code === "") {
      const activeOrders = await getSmsData("/orders/active").catch(() => []);
      const matchingOrder = Array.isArray(activeOrders)
        ? activeOrders.find(
            (item) => Number(item.id) === Number(orderId)
          )
        : null;

      code = matchingOrder?.otp_code;
    }

    return sendCode(res, code || "");
  } catch (error) {
    console.error("Record endpoint error:", error.message);
    return sendCode(res, "", 500);
  }
};
