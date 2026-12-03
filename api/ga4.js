const crypto = require("crypto");

const OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GA4_SCOPE = "https://www.googleapis.com/auth/analytics.readonly";
const GA4_API_BASE = "https://analyticsdata.googleapis.com/v1beta/properties";

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input, "utf8");
  return buf
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function safeTokenEquals(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const hashA = crypto.createHash("sha256").update(a).digest();
  const hashB = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

async function getGoogleAccessToken(clientEmail, privateKeyPem) {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64UrlEncode(
    JSON.stringify({
      iss: clientEmail,
      scope: GA4_SCOPE,
      aud: OAUTH_TOKEN_URL,
      iat: nowSec,
      exp: nowSec + 3600,
    })
  );

  const signingInput = `${header}.${payload}`;
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(signingInput);
  signer.end();
  const signature = base64UrlEncode(signer.sign(privateKeyPem));
  const assertion = `${signingInput}.${signature}`;

  const body = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion,
  });

  const tokenRes = await fetch(OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });

  const tokenJson = await tokenRes.json().catch(() => ({}));
  if (!tokenRes.ok || !tokenJson.access_token) {
    const errMsg = tokenJson.error_description || tokenJson.error || `HTTP ${tokenRes.status}`;
    throw new Error(`Google OAuth 토큰 발급 실패: ${errMsg}`);
  }
  return tokenJson.access_token;
}

async function callGa4(propertyId, endpoint, accessToken, payload) {
  const res = await fetch(`${GA4_API_BASE}/${encodeURIComponent(propertyId)}:${endpoint}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = json?.error?.message || `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return json;
}

function parseIntMetric(row, index) {
  const raw = row?.metricValues?.[index]?.value;
  const num = Number(raw);
  return Number.isFinite(num) ? num : 0;
}

function formatGaDate(yyyymmdd) {
  if (!yyyymmdd || yyyymmdd.length !== 8) return yyyymmdd || "-";
  return `${yyyymmdd.slice(4, 6)}/${yyyymmdd.slice(6, 8)}`;
}

async function fetchProjectStats({ key, name, propertyId, days, accessToken }) {
  const cleanId = (propertyId || "").trim();
  if (!cleanId) {
    return {
      key,
      name,
      configured: false,
      error: "GA4 속성 ID가 설정되지 않았습니다.",
      realtimeActiveUsers: 0,
      totals: { activeUsers: 0, screenPageViews: 0, sessions: 0 },
      daily: [],
      topPages: [],
    };
  }

  try {
    const startDate = `${days}daysAgo`;
    const [dailyRes, topPagesRes, realtimeRes] = await Promise.all([
      callGa4(cleanId, "runReport", accessToken, {
        dateRanges: [{ startDate, endDate: "today" }],
        dimensions: [{ name: "date" }],
        metrics: [
          { name: "activeUsers" },
          { name: "screenPageViews" },
          { name: "sessions" },
        ],
        metricAggregations: ["TOTAL"],
        orderBys: [{ dimension: { dimensionName: "date" } }],
      }),
      callGa4(cleanId, "runReport", accessToken, {
        dateRanges: [{ startDate, endDate: "today" }],
        dimensions: [{ name: "pagePath" }, { name: "pageTitle" }],
        metrics: [{ name: "screenPageViews" }, { name: "activeUsers" }],
        orderBys: [{ metric: { metricName: "screenPageViews" }, desc: true }],
        limit: 5,
      }),
      callGa4(cleanId, "runRealtimeReport", accessToken, {
        metrics: [{ name: "activeUsers" }],
      }).catch(() => null),
    ]);

    const dailyRows = Array.isArray(dailyRes.rows) ? dailyRes.rows : [];
    const daily = dailyRows.map((row) => {
      const dateRaw = row?.dimensionValues?.[0]?.value || "";
      return {
        date: dateRaw,
        label: formatGaDate(dateRaw),
        activeUsers: parseIntMetric(row, 0),
        screenPageViews: parseIntMetric(row, 1),
        sessions: parseIntMetric(row, 2),
      };
    });

    const totalRow = Array.isArray(dailyRes.totals) ? dailyRes.totals[0] : null;
    const totals = totalRow
      ? {
          activeUsers: parseIntMetric(totalRow, 0),
          screenPageViews: parseIntMetric(totalRow, 1),
          sessions: parseIntMetric(totalRow, 2),
        }
      : daily.reduce(
          (acc, d) => {
            acc.activeUsers += d.activeUsers;
            acc.screenPageViews += d.screenPageViews;
            acc.sessions += d.sessions;
            return acc;
          },
          { activeUsers: 0, screenPageViews: 0, sessions: 0 }
        );

    const topPageRows = Array.isArray(topPagesRes.rows) ? topPagesRes.rows : [];
    const topPages = topPageRows.map((row) => ({
      path: row?.dimensionValues?.[0]?.value || "/",
      title: row?.dimensionValues?.[1]?.value || "(제목 없음)",
      screenPageViews: parseIntMetric(row, 0),
      activeUsers: parseIntMetric(row, 1),
    }));

    const realtimeActiveUsers =
      realtimeRes && Array.isArray(realtimeRes.rows) && realtimeRes.rows.length > 0
        ? parseIntMetric(realtimeRes.rows[0], 0)
        : 0;

    return {
      key,
      name,
      configured: true,
      error: null,
      realtimeActiveUsers,
      totals,
      daily,
      topPages,
    };
  } catch (err) {
    return {
      key,
      name,
      configured: true,
      error: err instanceof Error ? err.message : "GA4 데이터 조회 중 오류가 발생했습니다.",
      realtimeActiveUsers: 0,
      totals: { activeUsers: 0, screenPageViews: 0, sessions: 0 },
      daily: [],
      topPages: [],
    };
  }
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store, max-age=0");

  if (req.method !== "GET") {
    return res.status(405).json({ error: "Method Not Allowed" });
  }

  const adminPassword = (process.env.ADMIN_DASHBOARD_PASSWORD || "").trim();
  if (!adminPassword) {
    return res.status(503).json({
      error: "ADMIN_DASHBOARD_PASSWORD 환경변수가 설정되지 않았습니다.",
    });
  }

  const authHeader = req.headers.authorization || "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  if (!token || !safeTokenEquals(token, adminPassword)) {
    return res.status(401).json({ error: "관리자 비밀번호가 올바르지 않습니다." });
  }

  const clientEmail = (process.env.GA_CLIENT_EMAIL || "").trim();
  const privateKey = (process.env.GA_PRIVATE_KEY || "").replace(/\\n/g, "\n").trim();

  if (!clientEmail || !privateKey) {
    return res.status(503).json({
      error: "GA_CLIENT_EMAIL 또는 GA_PRIVATE_KEY 환경변수가 설정되지 않았습니다.",
    });
  }

  const rawDays = Number(req.query?.days);
  const days = rawDays === 30 ? 30 : 7;

  try {
    const accessToken = await getGoogleAccessToken(clientEmail, privateKey);

    const projects = await Promise.all([
      fetchProjectStats({
        key: "aptapt",
        name: "Aptapt",
        propertyId: process.env.GA_PROPERTY_ID_APTAPT,
        days,
        accessToken,
      }),
      fetchProjectStats({
        key: "soundscanner",
        name: "SoundScanner",
        propertyId: process.env.GA_PROPERTY_ID_SOUNDSCANNER,
        days,
        accessToken,
      }),
    ]);

    return res.status(200).json({
      days,
      generatedAt: new Date().toISOString(),
      projects,
    });
  } catch (err) {
    return res.status(500).json({
      error: err instanceof Error ? err.message : "GA4 인증 또는 조회에 실패했습니다.",
    });
  }
};
