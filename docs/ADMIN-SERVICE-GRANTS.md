# Agentry service-grant administration

The Site is the only Firebase application. DSH does not receive Firebase ID tokens or Firebase credentials.

## Vercel environment configuration

Set these on the Vercel project for the Site:

- `AGENTRY_DSH_ASSERTION_SECRET`: Base64-encoded 32-byte secret shared only with the Hugging Face Space. Keep it server-side; never use a `VITE_` prefix.
- `AGENTRY_ADMIN_UID`: the UID already configured as `AGENTRY_ADMIN_UID` in the Hugging Face Space. This preserves the existing DSH `admin` identity; do not create a second administrator.
- `FIREBASE_SERVICE_ACCOUNT_JSON`: the JSON contents of a service-account key with the Identity Toolkit user-read and user-update permissions needed to manage custom claims. Store the entire JSON as a Vercel secret. Never commit it or paste it into chat.

The Firebase Web API key and project ID are read from the existing Site Firebase app configuration unless server-side overrides are supplied.

## Grant endpoint

`POST /api/admin/service-grants`

The request must originate from the exact Site origin and include a current Firebase ID token for the UID configured in `AGENTRY_ADMIN_UID`.

Example body:

```json
{
  "id_token": "<current Firebase ID token>",
  "target_uid": "<Firebase UID of the user>",
  "allowed_services": ["calendar.read", "email.send"]
}
```

- The endpoint verifies the admin's ID token against Firebase, including disabled-account, email-verification, and token-revocation checks. It also requires the administrator to have authenticated within the previous 15 minutes before changing grants.
- It updates only the target user's `allowed_services` custom claim and preserves other custom claims.
- Grants are exact capability IDs; wildcards are rejected. An empty array revokes all service grants.
- Each successful change writes an audit entry containing actor UID, target UID, granted capability IDs, and timestamp to the Vercel function log.
- The target user must refresh their Firebase ID token before new grants take effect.
- Missing configuration or any verification/update failure fails closed.

The Agentry authorization boundary remains the final enforcement point. DSH RemoteAccess remains deny-all for ordinary users until its own per-service policy bindings are explicitly wired and tested; this endpoint does not widen DSH RemoteAccess.
