# Owner dashboard and named Discord threads implementation plan

**Goal** — Give the bot owner a password-protected dashboard for assigning API keys to named Discord threads. Keep existing clients and their Discord bindings compatible.

**Architecture** — Serve the dashboard from the existing Express app, use SQLite/libSQL for credentials and sessions, and share Discord thread provisioning between the dashboard and the notification worker. REST and MCP resolve the same destination from an authenticated key.

**Stack** — Express, TypeScript, Zod, Node.js crypto, SQLite/libSQL, and same-origin HTML, CSS, and JavaScript.

## Approved design

- One key identifies one Discord notification thread. The owner chooses the thread name, such as `Bot notifications`, when issuing a key. **Create thread now** opens a Discord conversation below the bot's configured text channel. The worker can also create the thread on the first notification. Further notifications reuse its stored Discord thread ID. Use separate keys for conversations that need separate threads.
- The dashboard supports automatic generation, manual entry, and pasting an existing credential, including a single legacy `muse:<key>` entry. The full issued key is displayed once. The list shows the thread, key status, dates, and creation or revocation controls. A replacement credential can reuse a revoked key's named destination.
- The dashboard lists existing environment credentials by fingerprint and platform, if available. **Create dedicated thread** creates a Discord thread and assigns the same bearer to it. The existing route remains in use during setup and failed attempts. The binding becomes active after the Discord ID is saved. The owner confirms the routing change for all clients sharing the key. Already queued notifications retain their saved routing.
- Standard environment keys, prefixes, legacy thread IDs, OAuth/PKCE, GitHub webhooks, and the previous API shape for legacy calls remain compatible. On dashboard credentials, `agent` is optional platform metadata and does not control routing. Managed job lookups and idempotency are scoped to the assigned destination. An explicitly revoked adopted environment key stays blocked even when that key remains in the environment.
- The single-owner login follows the BMO model of password hashing, server-side session revocation, login throttling, and CSRF protection. Use Node's `scrypt`, random session handles stored as digests, `HttpOnly` and `SameSite=Strict` cookies, and the `Secure` flag on HTTPS. Rotate the session after login, invalidate older sessions when the owner hash changes, and enforce exact origin checks on writes. Render credentials only in the one-time issuance response with `Cache-Control: no-store`. Use a dark, responsive dashboard with muted borders and violet accents. [BMO owner authentication](https://github.com/duyaivy/BMO_QUOTA_PET/blob/main/src/server/auth/index.ts), [BMO dashboard shell](https://github.com/duyaivy/BMO_QUOTA_PET/blob/main/src/components/shell/app-shell.tsx), [OWASP CSRF guidance](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html), [OWASP scrypt guidance](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)

## Configuration and constraints

- Enable the dashboard with `DASHBOARD_OWNER_PASSWORD_HASH`, `DASHBOARD_KEY_PEPPER`, and the existing `PUBLIC_BASE_URL`. Use HTTPS in production. HTTP is allowed only on loopback in development or tests. The pepper is 32 random bytes stored as 64 hex digits. Changing it invalidates dashboard keys. `AGENT_API_TOKENS` and OAuth keep their existing configuration.
- Generate bearer keys from 32 random bytes with an `nb_` prefix. Require 32–512 printable ASCII characters for new manually entered keys and 24–512 for standalone imports. Current environment credentials may be assigned without changing their value. Store a keyed HMAC of each credential digest and keep plaintext out of database rows, listings, URLs, and logs.
- Store names as NFC-normalized Unicode, with 1–100 characters and case-insensitive uniqueness. Reserve canonical platform names. Reissue keys using the same managed destination ID after revocation. Failed provisioning is retryable by the owner using the same destination.

## 1. Persist keys and integrate authentication

**Files** — `src/database/migrations/006_dashboard.sql`, `src/config/env.ts`, `src/modules/auth/{managed-key.repository,managed-token.verifier,auth.types,auth.middleware,bearer-token.verifier}.ts`, `src/modules/oauth/oauth-token.verifier.ts`, `src/app.ts`, and `tests/dashboard.test.ts`.

- Add managed destinations, managed credential digests, and unique constraints. Create keys transactionally. Check conflicts with legacy and live OAuth credentials. Save an environment adoption before creating its Discord thread and activate it only after saving the binding.
- Resolve environment keys and their adoption state first. For MCP, check OAuth next. Look up remaining dashboard keys in the database. An adopted key's revocation is a terminal authentication rejection. Keep explicit verifier injection available in tests.
- Verify all three key modes, conflict handling, revocation, rotation, and unchanged legacy/OAuth behavior with `npm test`.

## 2. Route notifications and provision named threads

**Files** — `src/modules/agent-notify/`, `src/modules/agent-thread/`, `src/modules/mcp/mcp.server.ts`, `src/modules/notification/`, `src/modules/discord/`, and `tests/dashboard.test.ts`.

- Carry `AgentDestination` from authenticated REST and MCP calls into new queue payloads. Use the managed destination ID for idempotency and access to job status. Keep legacy canonical destination handling for older payloads.
- Share `AgentThreadService` between the dashboard and the worker. Bind each managed destination to a Discord thread ID. Serialize creation by destination, record attempts before calling Discord, and reconcile uncertain results using thread name, parent, bot owner, and creation time. Keep the previous retry path for a stale binding.
- Test cross-key isolation, both transports, process restart, stale thread recovery, concurrent provisioning, pre-creation, and lost Discord CREATE responses with `npm test`.

## 3. Protect and build the dashboard

**Files** — `src/modules/dashboard/`, `src/database/migrations/006_dashboard.sql`, `src/{app,main}.ts`, `src/common/logger.ts`, and `tests/dashboard.test.ts`.

- Add owner login, logout, session checks, exact origin and CSRF checks, and shared login rate limits. Enforce eight-hour sessions and server-side invalidation. Keep form and database errors free of credentials. Use CSP and escape dynamic HTML.
- Build Vietnamese and English desktop and mobile pages. Default to Vietnamese and retain each browser's language selection. Show current environment entries, a dedicated-thread assignment form, a key issuance form, one-time copy, Discord links, and revocation confirmation. Keep browser actions keyboard-accessible.
- Verify rejection of missing or foreign origin, invalid CSRF, failed passwords, expired and replayed sessions, and unauthorized key changes. Exercise sign-in and key creation in a desktop and mobile browser.

## 4. Document and verify the rollout

**Files** — `README.md`, `render.yaml`, `docker-compose.yml`, `src/modules/ai-docs/ai-docs.content.ts`, and `tests/dashboard.test.ts`.

- Document the owner password hash command, new env values, compatibility, Discord permissions, and startup migrations. Update the English AI guide, OpenAPI, and MCP tool descriptions for named destinations.
- Verify an existing database upgrades additively and still dispatches old queue jobs. Verify an environment key can create a named thread before any notification, retain its secret, and be revoked after a restart. Run `npm test`, `npm run typecheck`, and `npm run build`. Use a real Discord guild only when a test destination is available and authorized.
