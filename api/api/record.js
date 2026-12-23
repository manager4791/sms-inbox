const crypto = require("crypto");

function setTextHeaders(res) {
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  res.setHeader("Pragma", "no-cache");
}

function emptyResponse(res, status) {
  setTextHeaders(res);
  return res.status(status).end();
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
  setTextHeaders(res);

  if (req.method !== "GET") {
    return emptyResponse(res, 405);
  }

  try {
    const url = new URL(req.url, "https://example.invalid");
    const token = url.searchParams.get("token") || "";

    if (!/^[a-f0-9]{64}$/i.test(token)) {
      return emptyResponse(res, 404);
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
      return emptyResponse(res, 502);
    }

    const rows = await dbResponse.json().catch(() => []);
    const orderId = rows?.[0]?.smscode_order_id;

    if (!orderId) {
      return emptyResponse(res, 404);
    }

    const order = await getSmsData(`/orders/${encodeURIComponent(orderId)}`);
    let code = order?.otp_code;

    if (code === null || code === undefined || code === "") {
      const activeOrders = await getSmsData("/orders/active").catch(() => []);
      const matchingOrder = (activeOrders || []).find(
        (item) => Number(item.id) === Number(orderId)
      );
      code = matchingOrder?.otp_code;
    }

    if (code === null || code === undefined || code === "") {
      return emptyResponse(res, 204);
    }

    setTextHeaders(res);
    return res.status(200).send(String(code).trim());
  } catch (error) {
    console.error("Record endpoint error:", error.message);
    return emptyResponse(res, 500);
  }
};
