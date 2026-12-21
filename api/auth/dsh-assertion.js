import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SITE_ORIGIN = process.env.AGENTRY_SITE_ORIGIN || "https://agentry.web.app";
const DSH_AUDIENCE = "agentry-dsh";
const ASSERTION_TTL_SECONDS = 60;
const MAX_BODY_BYTES = 16 * 1024;

class DiagnosticError extends Error {
  constructor(status, code, stage, details = {}) {
    super(code);
    this.status = status;
    this.code = code;
    this.stage = stage;
    this.upstreamStatus = details.upstreamStatus;
    this.upstreamCode = details.upstreamCode;
  }
}

function firebaseConfig() {
  let fileConfig = {};
  try {
    fileConfig = JSON.parse(readFileSync(join(process.cwd(), "firebase-applet-config.json"), "utf8"));
  } catch (error) {
    if (error?.code !== "ENOENT") {
      throw new DiagnosticError(503, "FIREBASE_CONFIG_INVALID", "firebase_config");
    }
  }
  return {
    apiKey: process.env.FIREBASE_API_KEY || process.env.VITE_FIREBASE_API_KEY || fileConfig.apiKey || "",
    projectId: process.env.FIREBASE_PROJECT_ID || process.env.VITE_FIREBASE_PROJECT_ID || fileConfig.projectId || "",
  };
}

function send(res, status, body, origin) {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Vary", "Origin");
  if (origin === SITE_ORIGIN) {
    res.setHeader("Access-Control-Allow-Origin", origin);
  }
  return res.status(status).json(body);
}

function handlePreflight(res, origin) {
  if (origin !== SITE_ORIGIN) {
    return send(res, 403, { error: "ORIGIN_NOT_ALLOWED", stage: "origin_check" }, origin);
  }
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Max-Age", "600");
  return res.status(204).end();
}

async function readBody(req) {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (Buffer.byteLength(raw) > MAX_BODY_BYTES) {
      throw new DiagnosticError(413, "REQUEST_TOO_LARGE", "request_body");
    }
  }
  let value;
  try { value = JSON.parse(raw || "{}"); }
  catch {
    throw new DiagnosticError(400, "REQUEST_BODY_INVALID_JSON", "request_body");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new DiagnosticError(400, "REQUEST_BODY_INVALID", "request_body");
  }
  return value;
}

function decodeClaims(token, projectId) {
  if (typeof token !== "string" || token.length < 100 || token.length > 16_384) throw new Error("invalid_token");
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("invalid_token");
  let header, claims;
  try {
    header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    throw new Error("invalid_token");
  }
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

function safeFirebaseErrorCode(payload) {
  const value = payload?.error?.message;
  const allowed = new Set([
    "INVALID_ID_TOKEN", "USER_DISABLED", "USER_NOT_FOUND", "TOKEN_EXPIRED",
    "INVALID_IDP_RESPONSE", "PROJECT_NUMBER_MISMATCH", "API_KEY_INVALID",
    "INVALID_IDENTIFIER", "TOO_MANY_ATTEMPTS_TRY_LATER",
  ]);
  return typeof value === "string" && allowed.has(value) ? value : undefined;
}

export default async function handler(req, res) {
  const requestId = randomUUID();
  res.setHeader("X-Request-Id", requestId);
  const origin = req.headers.origin;
  if (req.method === "OPTIONS") {
    return handlePreflight(res, origin);
  }
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST, OPTIONS");
    return send(res, 405, { error: "METHOD_NOT_ALLOWED", stage: "request", request_id: requestId }, origin);
  }
  if (origin !== SITE_ORIGIN) {
    return send(res, 403, { error: "ORIGIN_NOT_ALLOWED", stage: "origin_check", request_id: requestId }, origin);
  }

  const secretText = process.env.AGENTRY_DSH_ASSERTION_SECRET || "";
  const secret = Buffer.from(secretText, "base64");
  if (secret.length !== 32 || secret.toString("base64") !== secretText) {
    return send(res, 503, { error: "ASSERTION_SIGNING_NOT_CONFIGURED", stage: "signing_config", request_id: requestId }, origin);
  }

  let stage = "request_body";
  try {
    const { id_token: idToken } = await readBody(req);
    if (typeof idToken !== "string" || !idToken) {
      throw new DiagnosticError(400, "IDENTITY_TOKEN_REQUIRED", "request_validation");
    }

    stage = "firebase_config";
    const { apiKey, projectId } = firebaseConfig();
    if (!apiKey || !projectId) {
      throw new DiagnosticError(503, "IDENTITY_PROVIDER_NOT_CONFIGURED", "firebase_config");
    }

    stage = "identity_token_validation";
    let claims;
    try { claims = decodeClaims(idToken, projectId); }
    catch {
      throw new DiagnosticError(401, "IDENTITY_TOKEN_INVALID", stage);
    }

    stage = "firebase_account_lookup";
    let lookup;
    try {
      lookup = await fetch("https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" + encodeURIComponent(apiKey), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ idToken }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (error) {
      if (error?.name === "TimeoutError" || error?.name === "AbortError") {
        throw new DiagnosticError(504, "IDENTITY_PROVIDER_TIMEOUT", stage);
      }
      throw new DiagnosticError(502, "IDENTITY_PROVIDER_NETWORK_ERROR", stage);
    }

    let record;
    try { record = await lookup.json(); }
    catch {
      throw new DiagnosticError(502, "IDENTITY_PROVIDER_INVALID_RESPONSE", stage, { upstreamStatus: lookup.status });
    }
    if (!lookup.ok) {
      const upstreamCode = safeFirebaseErrorCode(record);
      if (upstreamCode === "API_KEY_INVALID" || upstreamCode === "PROJECT_NUMBER_MISMATCH") {
        throw new DiagnosticError(503, "IDENTITY_PROVIDER_CONFIG_INVALID", stage, {
          upstreamStatus: lookup.status, upstreamCode,
        });
      }
      throw new DiagnosticError(401, "IDENTITY_PROVIDER_REJECTED", stage, {
        upstreamStatus: lookup.status, upstreamCode,
      });
    }

    stage = "identity_eligibility";
    const user = Array.isArray(record.users) ? record.users[0] : null;
    const validSince = Number(user?.validSince);
    if (!user || user.localId !== claims.sub || user.disabled === true
      || user.emailVerified !== true || claims.email_verified !== true
      || !Number.isFinite(validSince) || claims.auth_time < validSince) {
      throw new DiagnosticError(401, "IDENTITY_NOT_ELIGIBLE", stage);
    }

    stage = "service_grants_validation";
    const allowedServices = claims.allowed_services === undefined ? [] : claims.allowed_services;
    if (!Array.isArray(allowedServices) || allowedServices.length > 64
      || allowedServices.some(service => typeof service !== "string" || !service.trim()
        || service.length > 128 || /[\u0000-\u001f\u007f]/.test(service) || service.trim() !== service || service === "*")) {
      throw new DiagnosticError(401, "IDENTITY_SERVICE_GRANTS_INVALID", stage);
    }
    const normalizedAllowedServices = [...new Set(allowedServices)];

    stage = "assertion_signing";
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
    return send(res, 200, { assertion: unsigned + "." + signature, expires_in: ASSERTION_TTL_SECONDS }, origin);
  } catch (error) {
    const known = error instanceof DiagnosticError;
    const status = known ? error.status : 500;
    const code = known ? error.code : "INTERNAL_ERROR";
    const errorStage = known ? error.stage : stage;
    const details = {
      error: code,
      stage: errorStage,
      request_id: requestId,
      ...(known && Number.isInteger(error.upstreamStatus) ? { upstream_status: error.upstreamStatus } : {}),
      ...(known && error.upstreamCode ? { upstream_code: error.upstreamCode } : {}),
    };
    console.error("[dsh-assertion] request failed", {
      request_id: requestId, stage: errorStage, code,
      ...(known && Number.isInteger(error.upstreamStatus) ? { upstream_status: error.upstreamStatus } : {}),
      ...(known && error.upstreamCode ? { upstream_code: error.upstreamCode } : {}),
      error_name: error?.name || "Error",
    });
    return send(res, status, details, origin);
  }
}
