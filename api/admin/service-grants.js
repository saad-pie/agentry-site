import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SITE_ORIGIN = "https://try-agentry.vercel.app";
const MAX_BODY_BYTES = 16 * 1024;
const MAX_SERVICES = 64;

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
    || /[\\u0000-\\u001f\\u007f]/.test(claims.sub)
    || !Number.isSafeInteger(claims.exp) || claims.exp <= now || claims.exp <= claims.iat
    || !Number.isSafeInteger(claims.iat) || claims.iat <= 0 || claims.iat > now + 60
    || !Number.isSafeInteger(claims.auth_time) || claims.auth_time <= 0
    || claims.auth_time > claims.iat || claims.auth_time > now + 60
    || claims.exp - claims.iat > 3900) throw new Error("invalid_token");
  return claims;
}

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

async function verifyAdmin(idToken, apiKey, projectId, adminUid) {
  const claims = decodeClaims(idToken, projectId);
  if (claims.sub !== adminUid) throw new Error("not_admin");
  if (Math.floor(Date.now() / 1000) - claims.auth_time > 15 * 60) {
    throw new Error("admin_reauthentication_required");
  }
  const response = await fetch("https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" + encodeURIComponent(apiKey), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ idToken }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error("invalid_admin_identity");
  const data = await response.json();
  const user = Array.isArray(data.users) ? data.users[0] : null;
  const validSince = Number(user?.validSince);
  if (!user || user.localId !== adminUid || user.disabled === true
    || user.emailVerified !== true || claims.email_verified !== true
    || !Number.isFinite(validSince) || claims.auth_time < validSince) {
    throw new Error("invalid_admin_identity");
  }
}

function base64url(value) {
  return Buffer.from(value).toString("base64url");
}

async function getGoogleAccessToken(serviceAccount) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64url(JSON.stringify({
    iss: serviceAccount.client_email,
    scope: "https://www.googleapis.com/auth/identitytoolkit",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  }));
  const unsigned = header + "." + payload;
  const signer = createSign("RSA-SHA256");
  signer.update(unsigned);
  signer.end();
  const assertion = unsigned + "." + signer.sign(serviceAccount.private_key, "base64url");
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error("service_account_auth_failed");
  const result = await response.json();
  if (typeof result.access_token !== "string" || !result.access_token) throw new Error("service_account_auth_failed");
  return result.access_token;
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return send(res, 405, { error: "method_not_allowed" });
  }
  if (req.headers.origin !== SITE_ORIGIN) return send(res, 403, { error: "origin_not_allowed" });

  const adminUid = process.env.AGENTRY_ADMIN_UID || "";
  const serviceAccountText = process.env.FIREBASE_SERVICE_ACCOUNT_JSON || "";
  const { apiKey, projectId } = firebaseConfig();
  if (!adminUid || !serviceAccountText || !apiKey || !projectId) {
    return send(res, 503, { error: "admin_grant_service_not_configured" });
  }

  try {
    const { id_token: idToken, target_uid: targetUid, allowed_services: requestedServices } = await readBody(req);
    if (typeof targetUid !== "string" || !/^[A-Za-z0-9:_-]{1,128}$/.test(targetUid)
      || !Array.isArray(requestedServices) || requestedServices.length > MAX_SERVICES
      || requestedServices.some(value => typeof value !== "string" || !value.trim()
        || value.trim() !== value || value.length > 128 || /[\u0000-\u001f\u007f]/.test(value) || value === "*")) {
      return send(res, 400, { error: "invalid_grant_request" });
    }
    await verifyAdmin(idToken, apiKey, projectId, adminUid);

    let serviceAccount;
    try { serviceAccount = JSON.parse(serviceAccountText); }
    catch { return send(res, 503, { error: "admin_grant_service_not_configured" }); }
    if (serviceAccount.project_id !== projectId || typeof serviceAccount.client_email !== "string"
      || typeof serviceAccount.private_key !== "string" || !serviceAccount.private_key.includes("PRIVATE KEY")) {
      return send(res, 503, { error: "admin_grant_service_not_configured" });
    }

    const accessToken = await getGoogleAccessToken(serviceAccount);
    const lookup = await fetch("https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" + encodeURIComponent(apiKey), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + accessToken },
      body: JSON.stringify({ localId: [targetUid], targetProjectId: projectId }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!lookup.ok) return send(res, 404, { error: "target_user_not_found" });
    const lookupData = await lookup.json();
    const target = Array.isArray(lookupData.users) ? lookupData.users[0] : null;
    if (!target || target.localId !== targetUid || target.disabled === true) {
      return send(res, 404, { error: "target_user_not_found" });
    }

    let customClaims = {};
    if (typeof target.customAttributes === "string" && target.customAttributes) {
      customClaims = JSON.parse(target.customAttributes);
      if (!customClaims || typeof customClaims !== "object" || Array.isArray(customClaims)) {
        return send(res, 409, { error: "target_claims_invalid" });
      }
    }
    customClaims.allowed_services = [...new Set(requestedServices)];
    const serializedClaims = JSON.stringify(customClaims);
    if (Buffer.byteLength(serializedClaims) > 1000) return send(res, 400, { error: "custom_claims_too_large" });

    const update = await fetch("https://identitytoolkit.googleapis.com/v1/accounts:update?key=" + encodeURIComponent(apiKey), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + accessToken },
      body: JSON.stringify({
        localId: targetUid,
        targetProjectId: projectId,
        customAttributes: serializedClaims,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!update.ok) return send(res, 502, { error: "grant_update_failed" });
    console.info("[agentry-authz] service grants updated", JSON.stringify({
      actor_uid: adminUid,
      target_uid: targetUid,
      allowed_services: [...new Set(requestedServices)],
      timestamp: new Date().toISOString(),
    }));
    return send(res, 200, {
      ok: true,
      target_uid: targetUid,
      allowed_services: [...new Set(requestedServices)],
      note: "The user must refresh their Firebase ID token before new grants take effect.",
    });
  } catch (error) {
    if (error?.message === "not_admin") return send(res, 403, { error: "admin_required" });
    if (error?.message === "request_too_large") return send(res, 413, { error: "request_too_large" });
    if (error?.message === "invalid_admin_identity") return send(res, 401, { error: "invalid_admin_identity" });
    if (error?.message === "admin_reauthentication_required") return send(res, 401, { error: "admin_reauthentication_required" });
    if (error?.message === "service_account_auth_failed") return send(res, 503, { error: "admin_grant_service_unavailable" });
    console.error("[agentry-authz] service grant operation failed", error?.name || "Error", error?.message || "unknown");
    return send(res, 500, { error: "admin_grant_operation_failed" });
  }
}
