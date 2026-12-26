# GitHub to Discord Notify Bot

Backend for receiving GitHub App webhooks, persisting notification jobs in SQLite/libSQL, and sending formatted GitHub messages to Discord through the Discord Bot REST API.

## Architecture

The app runs the HTTP server and queue worker in one Node.js process. The HTTP server verifies GitHub webhook signatures, deduplicates delivery IDs, normalizes supported events, and persists jobs quickly. The in-process worker polls SQLite/libSQL, claims pending jobs in a transaction, creates or reuses a Discord thread for each GitHub repository inside the configured notification channel, sends messages to that thread, and records completion or retry state.

Folder layout:

```text
src/config            environment validation
src/database          SQLite/libSQL connection and migrations
src/common            logging, errors, request logging, shutdown helpers
src/modules/github
src/modules/queue
src/modules/repo-thread
src/modules/agent-thread
src/modules/agent-notify
src/modules/ai-docs
src/modules/auth
src/modules/mcp
src/modules/notification
src/modules/discord
src/modules/telegram
```

## Requirements

- Node.js 22+
- npm
- Docker and Docker Compose for containerized local deployment
- A GitHub App webhook secret
- A Discord bot token

## Environment

Copy `.env.example` to `.env` and set real local values:

```dotenv
NODE_ENV=development
HOST=0.0.0.0
PORT=3000
SQLITE_PATH=./data/app.db
TURSO_DATABASE_URL=
TURSO_AUTH_TOKEN=
GITHUB_WEBHOOK_SECRET=replace_me
DISCORD_BOT_TOKEN=replace_me
DISCORD_CHANNEL_ID=replace_me
DISCORD_GUILD_ID=
DISCORD_AGENT_CHANNEL_ID=
DISCORD_AGENT_CHANNEL_NAME=ai-notifications
AGENT_API_TOKENS=
PUBLIC_BASE_URL=
TELEGRAM_BOT_TOKEN=
TELEGRAM_WEBHOOK_SECRET=
TELEGRAM_ADMIN_USER_ID=
AGENT_RATE_LIMIT_MAX=60
AGENT_RATE_LIMIT_WINDOW_MS=60000
WORKER_POLL_INTERVAL_MS=2000
WORKER_BATCH_SIZE=10
WORKER_MAX_ATTEMPTS=5
WORKER_STALE_JOB_TIMEOUT_MS=300000
LOG_LEVEL=info
```

For local development, leave `TURSO_DATABASE_URL` empty and the app uses `SQLITE_PATH`. For Render Free, set `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` so data is stored in Turso instead of Render's ephemeral filesystem. Secrets are read only from environment variables and are not logged.

## Local Run

```bash
npm install
npm run dev
```

Health check:

```bash
curl http://localhost:3000/health
```

## Docker

Set `GITHUB_WEBHOOK_SECRET`, `DISCORD_BOT_TOKEN`, and `DISCORD_CHANNEL_ID` in your shell or a local `.env`, then run:

```bash
docker compose up --build
```

The container runs migrations on startup, then starts both the HTTP server and queue worker in the same process. Local Docker Compose stores SQLite in the named Docker volume at `/data/app.db`. Render Free should use Turso via `TURSO_DATABASE_URL` instead of a local database file.

## Discord Setup

1. Create an application in the Discord Developer Portal.
2. Add a bot to the application.
3. Copy the bot token into `DISCORD_BOT_TOKEN`.
4. Invite the bot to the target server.
5. Grant the bot permission to view the target channel, create public threads, and send messages.
6. Enable Discord Developer Mode.
7. Right-click the target channel and copy its channel ID.
8. Set `DISCORD_CHANNEL_ID` to that channel ID.

The service creates one public thread per GitHub repository inside `DISCORD_CHANNEL_ID`, then sends repository notifications to that thread. Message sends use `allowed_mentions.parse = []` to prevent accidental mentions.

## Telegram Setup

Telegram is optional. Set all three `TELEGRAM_*` values to enable it. Startup applies the additive migration to the existing SQLite/libSQL database. Before configuring production, use a separate test bot and database with two authorized test accounts. Topic bindings belong to the bot that created them.

1. Create the bot with [@BotFather](https://t.me/BotFather). Open the BotFather mini app, select the bot, and enable **Threaded Mode** under **Bot Settings → Threads Settings**. Use **Edit Commands** or `/setcommands` to register `start - Mở bảng thông báo`. [Telegram private chat topics](https://core.telegram.org/bots/features#topics-in-private-chats)
2. Export `TELEGRAM_BOT_TOKEN` in a shell on a trusted machine. Open the new bot as the owner, tap **Bắt đầu**, and send `/start`. Before registering a webhook, run the script below with `getUpdates` to read the numeric `message.from.id` from your own private message.

   ```bash
   node --input-type=module <<'NODE'
   const response = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/getUpdates`);
   const { ok, result } = await response.json();
   if (!ok) throw new Error("getUpdates failed");
   for (const { message } of result) {
     if (message?.chat?.type === "private" && message.text === "/start") {
       console.log(message.from.id, message.from.username ?? message.from.first_name);
     }
   }
   NODE
   ```

3. Set `TELEGRAM_BOT_TOKEN` to the token from BotFather, `TELEGRAM_ADMIN_USER_ID` to your numeric ID, `TELEGRAM_WEBHOOK_SECRET` to the output of `openssl rand -hex 32`, and `PUBLIC_BASE_URL` to the public HTTPS origin. Start the app, then export the same values in your shell and run the script to register the authenticated webhook. [Telegram webhook parameters](https://core.telegram.org/bots/api#setwebhook)

   ```bash
   node --input-type=module <<'NODE'
   const { PUBLIC_BASE_URL, TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET } = process.env;
   const url = new URL("/webhooks/telegram", PUBLIC_BASE_URL);
   if (url.protocol !== "https:") throw new Error("PUBLIC_BASE_URL must use HTTPS");
   const response = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/setWebhook`, {
     method: "POST",
     headers: { "content-type": "application/json" },
     body: JSON.stringify({
       url: url.href,
       secret_token: TELEGRAM_WEBHOOK_SECRET,
       allowed_updates: ["message", "callback_query"]
     })
   });
   if (!(await response.json()).ok) throw new Error("setWebhook failed");
   console.log("Webhook registered");
   NODE
   ```

4. Send `/start` as the owner, choose **Tạo link mời**, select sources, then choose **Tạo link**. Forward it privately. Each link expires after 24 hours and can be redeemed by one account. **Link mời đang mở** lists unused links you can cancel. **Người đã tham gia** lets you revoke a recipient's access.
5. Have the two test accounts open different invites, tap **Bắt đầu**, select sources, and tap **Xác nhận** to save. Send a push, GitHub Actions events, and canonical and named AI events for the selected sources. Use **Xem chủ đề** to open existing topics and `/start` to change subscriptions. Redeem a second invite to verify that previously saved subscriptions and topic links are preserved and new sources start unchecked. Check that disabled or revoked subscriptions stop receiving queued notifications.

Telegram displays one CI/CD card per workflow attempt in the repository topic. GitHub's `workflow_run` and `workflow_job` webhooks supply the workflow state and individual job results. Each update edits the card and the final update shows the outcome. A rerun gets a new card in the same topic. The card links to GitHub for the full job list and logs. [GitHub Actions webhook events](https://docs.github.com/en/webhooks/webhook-events-and-payloads#workflow_job)

Telegram uses its own per-recipient queue jobs. A successful send is recorded independently. If Telegram accepts a message and its response is lost, a retry can duplicate that message because `sendMessage` has no idempotency key. A notification already in flight may arrive after a subscription is turned off or revoked.

If Topics is disabled, enable it in BotFather and send another test event. If topic creation has an uncertain result, the worker pauses delivery for that chat and source to avoid creating a duplicate topic. With the recipient, inspect the chat and identify the topic by its label. With the worker stopped, repair the matching `telegram_subscriptions` row using `chat_id` and `source_id` from `telegram_sources`: set `topic_id` to the confirmed topic's numeric thread ID and `topic_state` to NULL. If you confirm that no topic was created, clear `topic_state` and leave `topic_id` NULL so the next delivery can create it. [Telegram private topic links](https://core.telegram.org/bots/api#createforumtopic)

## Repository Threads

Repository threads are stored in SQLite/libSQL and matched by `owner + repo`. The first notification for a repository creates a public thread in `DISCORD_CHANNEL_ID`, stores its `discord_thread_id`, and sends the notification there. Later notifications for the same repository reuse the stored thread.

Thread names use the GitHub repository full name, for example `example-owner/example-repo`. Branch names are included in the notification message body, not used to choose a destination.

Example table row:

```sql
INSERT INTO repo_threads (
  owner,
  repo,
  discord_thread_id,
  created_at,
  updated_at
)
VALUES (
  'example-owner',
  'example-repo',
  '123456789012345678',
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
);
```

## GitHub Webhooks

Expose the local app:

```bash
ngrok http 3000
```

Configure the GitHub App webhook URL:

```text
https://generated-domain.example/webhooks/github
```

Set the GitHub App webhook secret to the same value as `GITHUB_WEBHOOK_SECRET`. The app rejects missing or invalid `X-Hub-Signature-256` signatures and verifies the HMAC over the exact raw JSON bytes.

To manually sign a payload for local testing:

```bash
node -e "const c=require('crypto'); const body=process.argv[1]; const secret=process.argv[2]; console.log('sha256='+c.createHmac('sha256', secret).update(Buffer.from(body)).digest('hex'))" '{"ref":"refs/heads/main","compare":null,"repository":{"full_name":"example-owner/example-repo","name":"example-repo","owner":{"login":"example-owner"}},"pusher":{"name":"octocat"},"sender":{"login":"octocat"},"commits":[],"head_commit":null}' 'replace_me'
```

Use the resulting signature with `X-GitHub-Event: push` and a unique `X-GitHub-Delivery` value.

## Processing Behavior

`webhook_deliveries.processed_at` means the webhook was accepted and the corresponding local action was persisted. For supported `push` events, delivery insertion and notification job insertion happen atomically in one SQLite/libSQL transaction. Duplicate GitHub delivery IDs return success without creating another job.

Jobs are persisted in `notification_jobs`, so they survive process and container restarts as long as the SQLite file, Docker volume, or Turso database remains. The worker claims jobs by selecting pending rows and marking them `processing` inside a transaction, which prevents normal multi-worker double-claiming.

Retryable failures include network errors, Discord rate limits, and Discord 5xx responses. Discord 403 and 404 responses are treated as permanent destination failures. Retries use bounded exponential backoff with jitter and respect Discord retry delay data when available. Exhausted jobs are marked `failed`.

If a worker exits after claiming a job, stale `processing` jobs older than `WORKER_STALE_JOB_TIMEOUT_MS` are returned to `pending` on worker startup and during polling when attempts remain. Otherwise they are marked `failed`.

## Extending Events

The controller only extracts HTTP input and returns responses. Add future GitHub event support in the GitHub service by adding an event-specific payload parser and normalizer under `src/modules/github`, then enqueue a normalized notification type consumed by the notification module.

Only `push`, `workflow_run`, and `workflow_job` are implemented for GitHub webhooks.

## AI Agent Notifications & MCP

For the owner’s complete Vietnamese deployment and connection checklist, see [Deploy & connect Notify Bot](docs/DEPLOY_CONNECT_NOTIFY_BOT.md).

The backend also exposes public AI-readable docs, a Bearer-protected REST API, and a stateless MCP Streamable HTTP endpoint so AI agents (Muse AI, ChatGPT, Gemini, Claude, Codex, Cursor) can send task completion (`completed`) and approval-needed (`needs_approval`) notifications to Discord.

### Discord Channel & Thread Behavior

- AI notifications go to a separate Discord channel (configured via `DISCORD_AGENT_CHANNEL_ID`, or auto-discovered/created as `#ai-notifications` in the same guild and category as `DISCORD_CHANNEL_ID` when `Manage Channels` is granted).
- Legacy credentials continue sending to canonical threads such as `muse` and `chatgpt`. A dashboard key sends to the named thread assigned to that key. Allocate a separate key for each conversation that needs its own Discord thread.
- The bot stores Discord thread IDs in `agent_threads`. It can reconcile an interrupted setup using Discord's active and public archived threads. Grant `View Channel`, `Create Public Threads`, `Send Messages in Threads`, and `Read Message History` in the parent channel. Reopening a locked thread can also require `Manage Threads`.

### Endpoints

- Public Docs (no auth):
  - `GET /llms.txt` — AI-readable integration guide
  - `GET /openapi.json` — OpenAPI 3.1 schema
  - `GET /docs/ai` — Human-readable setup page
- Authenticated endpoints use `Authorization: Bearer <token>` with a dashboard key or an existing `AGENT_API_TOKENS` key:
  - `POST /api/v1/notifications` — Queue a notification (`202 Accepted`)
  - `GET /api/v1/notifications/:jobId` — Check queue delivery status
  - `GET /api/v1/threads` — Show the thread assigned to a dashboard key or list canonical bindings for legacy credentials
  - `POST /mcp` — Stateless MCP Streamable HTTP (`send_notification`, `list_agents`, `get_notification_status`)

`AGENT_API_TOKENS` supports comma-separated tokens and optional platform prefixes, for example `muse:tok_abc,tok_shared`. Legacy prefixed tokens supply the default `agent` when callers omit it, preserving explicit canonical-agent selection for existing legacy clients. Use a managed key or bound OAuth for enforced destination isolation. Shared legacy tokens without a prefix require an explicit agent. Dashboard keys can omit `agent`. For those requests the API returns `agent: null` and the assigned `threadName`. When no bearer credentials have been configured, the API returns `503`. MCP OAuth can be configured independently, but its audience is the MCP endpoint rather than the REST API. During OAuth approval, enter the OAuth owner secret and optionally an active Dashboard API key to link the OAuth grant to that key's destination. Only the key ID is stored in the grant; the raw key is not persisted. Leaving the key blank preserves the canonical ChatGPT route. A bound OAuth grant checks that the key remains active for access and refresh. Dashboard owners can revoke an individual OAuth connection without revoking the underlying key.

### Owner dashboard

Open `<PUBLIC_BASE_URL>/dashboard` and sign in with the owner password. The dashboard defaults to Vietnamese. Click **English** to switch and **Tiếng Việt** to return. Setup requires two new environment variables and the existing `PUBLIC_BASE_URL`.

| Environment variable | Dashboard setup |
| --- | --- |
| `DASHBOARD_OWNER_PASSWORD_HASH` | New. Paste the `scrypt:...` value printed by the password-hash command. Store the password itself in your password manager. |
| `DASHBOARD_KEY_PEPPER` | New. Set it to 64 hex characters from `openssl rand -hex 32`. Store it as a secret and keep it stable across deployments. Changing it invalidates dashboard keys. |
| `PUBLIC_BASE_URL` | Existing. Production requires the public HTTPS origin that serves `/dashboard`. Local development accepts loopback HTTP, for example `http://127.0.0.1:3000`. |
| `DISCORD_AGENT_CHANNEL_ID` | Existing and optional. Set it to a text channel ID if new threads should appear under a specific parent, such as `#bot-notifications`. Otherwise the bot uses its usual AI notification channel. |
| `AGENT_API_TOKENS`, `OAUTH_OWNER_SECRET` | Existing. Keep your current values to retain the existing bearer and OAuth integrations. Each new dashboard-issued key lives in the database; OAuth grant binding is likewise stored by key ID. |

Generate the owner password hash from the project root after installing dependencies. Use at least eight characters, including an uppercase letter, a lowercase letter, a number, and a special character. The prompt hides the password and passes it to the hash command through stdin.

```sh
python3 -c 'from getpass import getpass; import sys; sys.stdout.write(getpass("Dashboard owner password: "))' | npm run --silent dashboard:password-hash
openssl rand -hex 32
```

Save the printed values in `.env` for local development or Docker Compose, or in Render's service environment. The Compose service runs in production mode and requires an HTTPS public origin for the dashboard. Restart after changing configuration. The existing startup migration adds the dashboard tables to SQLite or Turso. Changing the owner password hash invalidates existing owner sessions. Removing the password hash closes the dashboard while API keys continue to work with the original pepper.

The dashboard offers **Generate automatically**, **Enter a key manually**, and **Paste an existing key**. Choose a Discord thread name and copy the key from the one-time issuance screen. Use **Create thread now** to open it before sending, or let the bot open it when the first notification arrives.

Keys already configured in the environment appear by fingerprint. To assign one to a named thread, choose **Create dedicated thread**, enter the name, and confirm the routing change. The existing bearer value continues to work. If Discord setup fails, retry from the dashboard. Until setup succeeds, that key sends through its previous route. Every client sharing the bearer moves together. Existing queued messages retain their original destination. Revoking a dashboard-managed key also blocks an adopted environment key from falling back to its previous route.

#### Dashboard tiếng Việt

- Mở `<PUBLIC_BASE_URL>/dashboard` và đăng nhập bằng mật khẩu quản trị. Giao diện mặc định tiếng Việt. Bấm **English** ở đầu trang khi cần, rồi bấm **Tiếng Việt** để đổi lại. Trình duyệt ghi nhớ lựa chọn này.
- Khi tạo mật khẩu quản trị mới, dùng ít nhất 8 ký tự và có đủ chữ hoa, chữ thường, số và ký tự đặc biệt.
- Dùng **Cấp khóa** để tự sinh khóa, nhập thủ công hoặc dán khóa đã có. Nhập tên thread Discord và sao chép khóa sau khi cấp. Bấm **Tạo thread ngay** nếu muốn mở thread trước thông báo đầu tiên.
- Với khóa đang nằm trong `AGENT_API_TOKENS`, bấm **Tạo thread riêng** và xác nhận việc chuyển luồng. Các app tiếp tục dùng cùng bearer token.
- Để bật dashboard, điền `DASHBOARD_OWNER_PASSWORD_HASH` và `DASHBOARD_KEY_PEPPER` theo lệnh ở trên rồi cấu hình `PUBLIC_BASE_URL`. Production dùng HTTPS. Giữ nguyên pepper giữa các lần triển khai để các khóa đã cấp tiếp tục hoạt động.

## CI/CD Deployment to Render

The repository includes a GitHub Actions workflow [deploy.yml](file:///.github/workflows/deploy.yml) that runs automatically when code is pushed to `main` (or triggered manually via `workflow_dispatch`):

1. **Validation**: Runs `npm run typecheck` and `npm run build` on Node.js 22 to ensure code integrity before deployment.
2. **Deploy Trigger**: Calls the Render Deploy Hook via POST request to trigger automatic redeployment.

### Setup Render Deploy Hook

1. Go to your **Render Dashboard** and select your Web Service (`github-discord-notify-bot`).
2. Navigate to **Settings** > scroll to **Deploy Hook**.
3. Click **Create Deploy Hook** (or copy your existing hook URL). It looks like:
   `https://api.render.com/deploy/srv-xxxxxx?key=yyyyyy`
4. In this GitHub repository, go to **Settings** > **Secrets and variables** > **Actions**.
5. Click **New repository secret**:
   - **Name**: `RENDER_DEPLOY_HOOK_URL`
   - **Value**: `<your-render-deploy-hook-url>`
6. *(Recommended)* In Render Service Settings > **Build & Deploy**, set **Auto-Deploy** to `No` so only passing GitHub Action builds trigger Render deployments.

