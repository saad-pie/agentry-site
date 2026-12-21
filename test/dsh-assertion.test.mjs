import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import handler from "../api/auth/dsh-assertion.js";
import { readFileSync } from "node:fs";

const firebase = JSON.parse(readFileSync(new URL("../firebase-applet-config.json", import.meta.url), "utf8"));
const secret = randomBytes(32).toString("base64");

function idToken(uid = "user-123", overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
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

function request(body, origin = "https://agentry.web.app") {
  return {
    method: "POST",
    headers: { origin },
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
    end(value) { this.ended = value; return this; },
  };
}

async function withEnvironment(callback) {
  const names = ["AGENTRY_DSH_ASSERTION_SECRET", "FIREBASE_API_KEY", "FIREBASE_PROJECT_ID", "AGENTRY_SITE_ORIGIN"];
  const previous = Object.fromEntries(names.map(name => [name, process.env[name]]));
  const previousFetch = globalThis.fetch;
  process.env.AGENTRY_DSH_ASSERTION_SECRET = secret;
  process.env.FIREBASE_API_KEY = "test-api-key";
  process.env.FIREBASE_PROJECT_ID = firebase.projectId;
  process.env.AGENTRY_SITE_ORIGIN = "https://agentry.web.app";
  try { await callback(); }
  finally {
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
    globalThis.fetch = previousFetch;
  }
}

test("Site issues a short-lived signed DSH assertion only after Firebase account lookup", async () => {
  await withEnvironment(async () => {
    const token = idToken();
    let lookupBody;
    globalThis.fetch = async (url, options) => {
      assert.match(String(url), /^https:\/\/identitytoolkit\.googleapis\.com\/v1\/accounts:lookup/);
      lookupBody = JSON.parse(options.body);
      return {
        ok: true,
        json: async () => ({ users: [{
          localId: "user-123",
          emailVerified: true,
          disabled: false,
          validSince: "0",
        }] }),
      };
    };

    const res = response();
    await handler(request({ id_token: token }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(lookupBody.idToken, token);
    assert.equal(res.headers["Cache-Control"], "no-store, max-age=0");
    assert.equal(res.headers["Access-Control-Allow-Origin"], "https://agentry.web.app");

    const [headerPart, payloadPart, signature] = res.body.assertion.split(".");
    const header = JSON.parse(Buffer.from(headerPart, "base64url").toString("utf8"));
    const claims = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8"));
    const expected = createHmac("sha256", Buffer.from(secret, "base64"))
      .update(headerPart + "." + payloadPart).digest("base64url");
    assert.deepEqual(header, { alg: "HS256", typ: "JWT" });
    assert.equal(signature, expected);
    assert.equal(claims.iss, "https://agentry.web.app");
    assert.equal(claims.aud, "agentry-dsh");
    assert.equal(claims.sub, "user-123");
    assert.equal(claims.exp - claims.iat, 60);
    assert.match(claims.jti, /^[A-Za-z0-9_-]{32}$/);
  });
});

test("Site rejects a non-Site origin before issuing an assertion", async () => {
  await withEnvironment(async () => {
    let fetchCalled = false;
    globalThis.fetch = async () => { fetchCalled = true; throw new Error("must not call Firebase"); };
    const res = response();
    await handler(request({ id_token: idToken() }, "https://attacker.example"), res);
    assert.equal(res.statusCode, 403);
    assert.equal(fetchCalled, false);
  });
});

test("Site rejects disabled, unverified, and revoked Firebase identities", async () => {
  await withEnvironment(async () => {
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({ users: [{
        localId: "user-123",
        emailVerified: false,
        disabled: true,
        validSince: String(Math.floor(Date.now() / 1000)),
      }] }),
    });
    const res = response();
    await handler(request({ id_token: idToken() }), res);
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.error, "IDENTITY_NOT_ELIGIBLE");
  });
});

test("Site rejects malformed Firebase subjects containing control characters", async () => {
  await withEnvironment(async () => {
    let fetchCalled = false;
    globalThis.fetch = async () => { fetchCalled = true; throw new Error("must not call Firebase"); };
    const res = response();
    await handler(request({ id_token: idToken("bad\u0000uid") }), res);
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.error, "IDENTITY_TOKEN_INVALID");
    assert.equal(fetchCalled, false);
  });
});


test("Site rejects a Firebase ID token revoked after its authentication time", async () => {
  await withEnvironment(async () => {
    const now = Math.floor(Date.now() / 1000);
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({ users: [{
        localId: "user-123",
        emailVerified: true,
        disabled: false,
        validSince: String(now - 5),
      }] }),
    });
    const res = response();
    await handler(request({
      id_token: idToken("user-123", { auth_time: now - 10 }),
    }), res);
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.error, "IDENTITY_NOT_ELIGIBLE");
  });
});


test("Site carries only validated exact service grants into its signed DSH assertion", async () => {
  await withEnvironment(async () => {
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({ users: [{ localId: "user-123", emailVerified: true, disabled: false, validSince: "0" }] }),
    });
    const res = response();
    await handler(request({ id_token: idToken("user-123", { allowed_services: ["calendar.read", "user.read", "email.send", "calendar.read"] }) }), res);
    assert.equal(res.statusCode, 200);
    const payload = JSON.parse(Buffer.from(res.body.assertion.split(".")[1], "base64url").toString("utf8"));
    assert.deepEqual(payload.allowed_services, ["calendar.read", "user.read", "email.send"]);
  });
});


test("Site reports Firebase upstream configuration errors with a request ID", async () => {
  await withEnvironment(async () => {
    globalThis.fetch = async () => ({
      ok: false,
      status: 403,
      json: async () => ({ error: { message: "API_KEY_INVALID" } }),
    });
    const res = response();
    await handler(request({ id_token: idToken() }), res);
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.error, "IDENTITY_PROVIDER_CONFIG_INVALID");
    assert.equal(res.body.stage, "firebase_account_lookup");
    assert.equal(res.body.upstream_status, 403);
    assert.equal(res.body.upstream_code, "API_KEY_INVALID");
    assert.ok(res.body.request_id);
  });
});

test("Site distinguishes Firebase lookup timeouts from rejected identities", async () => {
  await withEnvironment(async () => {
    const timeout = new Error("timeout");
    timeout.name = "TimeoutError";
    globalThis.fetch = async () => { throw timeout; };
    const res = response();
    await handler(request({ id_token: idToken() }), res);
    assert.equal(res.statusCode, 504);
    assert.equal(res.body.error, "IDENTITY_PROVIDER_TIMEOUT");
    assert.equal(res.body.stage, "firebase_account_lookup");
    assert.ok(res.body.request_id);
  });
});


test("Site rejects a password identity whose Firebase account email is unverified", async () => {
  await withEnvironment(async () => {
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({ users: [{
        localId: "user-123",
        emailVerified: false,
        disabled: false,
        validSince: "0",
      }] }),
    });
    const res = response();
    await handler(request({ id_token: idToken() }), res);
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.error, "IDENTITY_NOT_ELIGIBLE");
    assert.equal(res.body.stage, "identity_eligibility");
  });
});

test("Site rejects an ID token without the verified-email claim", async () => {
  await withEnvironment(async () => {
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({ users: [{
        localId: "user-123",
        emailVerified: true,
        disabled: false,
        validSince: "0",
      }] }),
    });
    const res = response();
    await handler(request({ id_token: idToken("user-123", { email_verified: false }) }), res);
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.error, "IDENTITY_NOT_ELIGIBLE");
    assert.equal(res.body.stage, "identity_eligibility");
  });
});

test("Site answers CORS preflight only for the production Agentry origin", async () => {
  await withEnvironment(async () => {
    const allowed = response();
    await handler({ method: "OPTIONS", headers: { origin: "https://agentry.web.app" } }, allowed);
    assert.equal(allowed.statusCode, 204);
    assert.equal(allowed.headers["Access-Control-Allow-Origin"], "https://agentry.web.app");
    assert.equal(allowed.headers["Access-Control-Allow-Methods"], "POST, OPTIONS");
    assert.equal(allowed.headers["Access-Control-Allow-Headers"], "Content-Type");

    const rejected = response();
    await handler({ method: "OPTIONS", headers: { origin: "https://attacker.example" } }, rejected);
    assert.equal(rejected.statusCode, 403);
    assert.equal(rejected.headers["Access-Control-Allow-Origin"], undefined);
  });
});

