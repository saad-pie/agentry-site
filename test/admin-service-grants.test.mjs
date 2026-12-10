import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import handler from "../api/admin/service-grants.js";

const firebase = JSON.parse(readFileSync(new URL("../firebase-applet-config.json", import.meta.url), "utf8"));
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const serviceAccount = {
  project_id: firebase.projectId,
  client_email: "agentry-admin-test@example.iam.gserviceaccount.com",
  private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
};

function idToken(uid, overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url");
  const claims = Buffer.from(JSON.stringify({
    aud: firebase.projectId,
    iss: "https://securetoken.google.com/" + firebase.projectId,
    sub: uid,
    iat: now,
    exp: now + 3600,
    auth_time: now - 10,
    email_verified: true,
    ...overrides,
  })).toString("base64url");
  return header + "." + claims + ".test-signature";
}

function request(body) {
  return {
    method: "POST",
    headers: { origin: "https://try-agentry.vercel.app" },
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)); },
  };
}

function response() {
  return {
    statusCode: 200,
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; return this; },
  };
}

async function withEnvironment(callback) {
  const oldAdmin = process.env.AGENTRY_ADMIN_UID;
  const oldAccount = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  const oldFetch = globalThis.fetch;
  process.env.AGENTRY_ADMIN_UID = "admin-uid";
  process.env.FIREBASE_SERVICE_ACCOUNT_JSON = JSON.stringify(serviceAccount);
  try { await callback(); }
  finally {
    if (oldAdmin === undefined) delete process.env.AGENTRY_ADMIN_UID;
    else process.env.AGENTRY_ADMIN_UID = oldAdmin;
    if (oldAccount === undefined) delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    else process.env.FIREBASE_SERVICE_ACCOUNT_JSON = oldAccount;
    globalThis.fetch = oldFetch;
  }
}

test("admin endpoint preserves existing custom claims and replaces exact service grants", async () => {
  await withEnvironment(async () => {
    let updatedClaims;
    const adminToken = idToken("admin-uid");
    globalThis.fetch = async (url, options = {}) => {
      const target = String(url);
      const body = options.body instanceof URLSearchParams ? Object.fromEntries(options.body) : JSON.parse(options.body || "{}");
      if (target.startsWith("https://identitytoolkit.googleapis.com/v1/accounts:lookup")
        && body.idToken === adminToken) {
        return { ok: true, json: async () => ({ users: [{ localId: "admin-uid", emailVerified: true, disabled: false, validSince: "0" }] }) };
      }
      if (target === "https://oauth2.googleapis.com/token") {
        return { ok: true, json: async () => ({ access_token: "service-access-token" }) };
      }
      if (target.startsWith("https://identitytoolkit.googleapis.com/v1/accounts:lookup")
        && options.headers?.authorization === "Bearer service-access-token") {
        assert.deepEqual(body.localId, ["target-user"]);
        return { ok: true, json: async () => ({ users: [{
          localId: "target-user",
          disabled: false,
          customAttributes: JSON.stringify({ tenant_id: "tenant-a", roles: ["member"], preserved: true }),
        }] }) };
      }
      if (target.startsWith("https://identitytoolkit.googleapis.com/v1/accounts:update")) {
        updatedClaims = JSON.parse(body.customAttributes);
        return { ok: true, json: async () => ({ localId: "target-user" }) };
      }
      throw new Error("unexpected fetch: " + target);
    };

    const res = response();
    await handler(request({
      id_token: adminToken,
      target_uid: "target-user",
      allowed_services: ["calendar.read", "email.send", "calendar.read"],
    }), res);

    assert.equal(res.statusCode, 200);
    assert.deepEqual(updatedClaims, {
      tenant_id: "tenant-a",
      roles: ["member"],
      preserved: true,
      allowed_services: ["calendar.read", "email.send"],
    });
    assert.deepEqual(res.body.allowed_services, ["calendar.read", "email.send"]);
  });
});

test("non-admin identities and wildcard grants are rejected", async () => {
  await withEnvironment(async () => {
    let oauthCalled = false;
    globalThis.fetch = async url => {
      if (String(url).startsWith("https://identitytoolkit.googleapis.com/v1/accounts:lookup")) {
        throw new Error("non-admin must be rejected before lookup");
      }
      if (String(url) === "https://oauth2.googleapis.com/token") oauthCalled = true;
      throw new Error("unexpected fetch");
    };

    const denied = response();
    await handler(request({
      id_token: idToken("not-admin"),
      target_uid: "target-user",
      allowed_services: ["calendar.read"],
    }), denied);
    assert.equal(denied.statusCode, 403);
    assert.equal(oauthCalled, false);

    const invalid = response();
    await handler(request({
      id_token: idToken("admin-uid"),
      target_uid: "target-user",
      allowed_services: ["*"],
    }), invalid);
    assert.equal(invalid.statusCode, 400);
    assert.equal(oauthCalled, false);
  });
});


test("service grants require a recently authenticated administrator", async () => {
  await withEnvironment(async () => {
    let lookupCalled = false;
    globalThis.fetch = async () => {
      lookupCalled = true;
      throw new Error("stale admin must be rejected before account lookup");
    };
    const staleToken = idToken("admin-uid", {
      auth_time: Math.floor(Date.now() / 1000) - 16 * 60,
    });
    const res = response();
    await handler(request({
      id_token: staleToken,
      target_uid: "target-user",
      allowed_services: ["calendar.read"],
    }), res);
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.error, "admin_reauthentication_required");
    assert.equal(lookupCalled, false);
  });
});
