# Agentry DSH Cloud Run Proxy

This service reverse-proxies the public DeepSeek Harness Hugging Face Space so the
Agentry Site can embed the real DSH workspace while keeping the browser's top-level
URL at `https://agentry.web.app/workspace`.

## Why the iframe targets Cloud Run directly

Firebase Hosting serves the Agentry application. The workspace iframe targets the
Cloud Run proxy URL injected into the Site build as `VITE_DSH_PROXY_ORIGIN`.
The proxy then forwards requests to the fixed Hugging Face Space origin.

Do not route DSH streaming or WebSocket traffic through Firebase Hosting rewrites:
Firebase Hosting has a 60-second request timeout, while Cloud Run supports WebSocket
connections. Keeping the live DSH transport directly between the iframe and Cloud Run
avoids the Hosting CDN request path for long-lived traffic.

## Request flow

1. The signed-in Agentry page requests a short-lived DSH assertion from the existing
   Agentry assertion endpoint.
2. The page posts that assertion to the Cloud Run proxy's `/api/auth/bridge` endpoint
   with credentials enabled.
3. The proxy forwards the request to the DSH auth bridge while preserving the exact
   Agentry Site Origin. The DSH bridge validates the assertion and issues its
   Secure, SameSite=None, Partitioned session cookie.
4. The browser stores the cookie in the Cloud Run iframe's partition and sends it on
   subsequent DSH requests.
5. The proxy rewrites normal DSH request Origins to the fixed Hugging Face Space
   origin, forwards the cookie, and tunnels WebSocket upgrades.

## Security properties

- The upstream origin is configured server-side and cannot be selected by a request.
- The proxy is not an open proxy and rejects malformed paths and untrusted browser
  Origins.
- The auth bridge and deprovision routes accept only the configured Agentry Site Origin.
- The DSH-signed session cookie is preserved, including its Partitioned attribute.
- DSH remains responsible for validating sessions and enforcing per-user/session
  ownership and service grants. The proxy does not create or elevate identities.
- The Cloud Run service is publicly invokable so browsers can reach the iframe. An
  unauthenticated request still reaches DSH's own authentication boundary and does
  not receive a DSH session.

## Local verification

From this directory:

```sh
node --test server.test.mjs
PORT=8080 node server.mjs
```

The tests cover HTTP forwarding, auth-bridge CORS and cookie propagation, origin
rejection, redirect rewriting, health checks, and WebSocket upgrade forwarding.

## Deployment

The Agentry Site GitHub Actions workflow deploys this directory to Cloud Run in
`us-central1`, reads the resulting `.run.app` URL, injects it into the Vite build,
and then deploys Firebase Hosting.

The `FIREBASE_SERVICE_ACCOUNT_STEVEAI_F4A56` GitHub secret must contain a service
account with permissions to deploy Cloud Run from source, use Cloud Build and
Artifact Registry, and deploy Firebase Hosting. The workflow enables the Cloud Run,
Cloud Build, and Artifact Registry APIs before deployment.

Cloud Run settings:
- Service: `agentry-dsh-proxy`
- Region: `us-central1`
- Request timeout: 3600 seconds
- Maximum instances: 20
- Concurrency: 80
- Upstream: `https://saadpie1-qwen-0-8.hf.space`
- Health endpoint: `/healthz`

The health endpoint is a liveness check for the proxy process; it does not claim that
the Hugging Face upstream is healthy.
