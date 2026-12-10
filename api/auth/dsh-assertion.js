import { createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SITE_ORIGIN = "https://try-agentry.vercel.app";
const DSH_AUDIENCE = "agentry-dsh";
const ASSERTION_TTL_SECONDS = 60;
const MAX_BODY_BYTES = 16 * 1024;

function firebaseConfig() {
  let fileConfig = {};
  try {
    fileConfig = JSON.parse(readFileSync(join(process.cwd(), "firebase-applet-config.json"), "utf8"));
  } catch {}
  return {
    apiKey: process.env.FIREBASE_API_KEY || process.env.VITE_FIREBASE_API_KEY || fileConfig.apiKey || "",
    projectId: process.env.FIREBASE_PROJECT_ID || process.env.VITE_FIREBASE_PROJECT_ID || fileConfig.projectId || "",
  };
}

function send(res, status, body) {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  return res.status(status).json(body);
}

async function readBody(req) {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (Buffer.byteLength(raw) > MAX_BODY_BYTES) throw new Error("request_too_large");
  }
  const value = JSON.parse(raw || "{}");
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid_request");
  return value;
}

function decodeClaims(token, projectId) {
  if (typeof token !== "string" || token.length < 100 || token.length > 16_384) throw new Error("invalid_token");
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("invalid_token");
  const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
  const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  const now = Math.floor(Date.now() / 1000);
  if (header?.alg !== "RS256" || claims?.aud !== projectId
    || claims?.iss !== "https://securetoken.google.com/" + projectId
    || typeof claims?.sub !== "string" || !claims.sub || claims.sub.length > 128
    || /[\u0000-\u001f\u007f]/.test(claims.sub)
    || !Number.isSafeInteger(claims.exp) || claims.exp <= now || claims.exp <= claims.iat
    || !Number.isSafeInteger(claims.iat) || claims.iat <= 0 || claims.iat > now + 60
    || !Number.isSafeInteger(claims.auth_time) || claims.auth_time <= 0
    || claims.auth_time > claims.iat || claims.auth_time > now + 60
    || claims.exp - claims.iat > 3900) throw new Error("invalid_token");
  return claims;
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return send(res, 405, { error: "method_not_allowed" });
  }
  if (req.headers.origin !== SITE_ORIGIN) return send(res, 403, { error: "origin_not_allowed" });

  const secretText = process.env.AGENTRY_DSH_ASSERTION_SECRET || "";
  const secret = Buffer.from(secretText, "base64");
  if (secret.length !== 32 || secret.toString("base64") !== secretText) {
    return send(res, 503, { error: "handoff_not_configured" });
  }

  try {
    const { id_token: idToken } = await readBody(req);
    const { apiKey, projectId } = firebaseConfig();
    if (!apiKey || !projectId) return send(res, 503, { error: "identity_provider_not_configured" });

    const claims = decodeClaims(idToken, projectId);
    const lookup = await fetch("https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" + encodeURIComponent(apiKey), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ idToken }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!lookup.ok) return send(res, 401, { error: "invalid_identity" });
    const record = await lookup.json();
    const user = Array.isArray(record.users) ? record.users[0] : null;
    const validSince = Number(user?.validSince);
    if (!user || user.localId !== claims.sub || user.disabled === true
      || user.emailVerified !== true || claims.email_verified !== true
      || !Number.isFinite(validSince) || claims.auth_time < validSince) {
      return send(res, 401, { error: "identity_not_eligible" });
    }

    const allowedServices = claims.allowed_services === undefined ? [] : claims.allowed_services;
    if (!Array.isArray(allowedServices) || allowedServices.length > 64
      || allowedServices.some(service => typeof service !== "string" || !service.trim()
        || service.length > 128 || /[\\u0000-\\u001f\\u007f]/.test(service) || service.trim() !== service || service === "*")) {
      return send(res, 401, { error: "identity_not_eligible" });
    }
    const normalizedAllowedServices = [...new Set(allowedServices)];

    const now = Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
    const payload = Buffer.from(JSON.stringify({
      iss: SITE_ORIGIN,
      aud: DSH_AUDIENCE,
      sub: claims.sub,
      allowed_services: normalizedAllowedServices,
      iat: now,
      exp: now + ASSERTION_TTL_SECONDS,
      jti: randomBytes(24).toString("base64url"),
    })).toString("base64url");
    const unsigned = header + "." + payload;
    const signature = createHmac("sha256", secret).update(unsigned).digest("base64url");
    return send(res, 200, { assertion: unsigned + "." + signature, expires_in: ASSERTION_TTL_SECONDS });
  } catch (error) {
    const status = error?.message === "request_too_large" ? 413 : 400;
    return send(res, status, { error: status === 413 ? "request_too_large" : "invalid_request" });
  }
}
