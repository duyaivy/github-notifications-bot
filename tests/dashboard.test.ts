import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes, scryptSync } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const directory = await mkdtemp(path.join(os.tmpdir(), "notify-dashboard-"));
const password = "test owner password with enough characters";
const salt = randomBytes(16);
const digest = scryptSync(password, salt, 32, { N: 65536, r: 8, p: 2, maxmem: 80 * 1024 * 1024 });
const legacyToken = "legacy-test-key-for-an-unbound-chat";
const origin = "https://notify.example.test";

Object.assign(process.env, {
  NODE_ENV: "test",
  PUBLIC_BASE_URL: origin,
  DASHBOARD_OWNER_PASSWORD_HASH: `scrypt:${salt.toString("hex")}:${digest.toString("hex")}`,
  DASHBOARD_KEY_PEPPER: randomBytes(32).toString("hex"),
  GITHUB_WEBHOOK_SECRET: "dashboard-test-webhook-secret",
  DISCORD_BOT_TOKEN: "dashboard-test-bot-token",
  DISCORD_CHANNEL_ID: "100000000000000001",
  DISCORD_AGENT_CHANNEL_ID: "100000000000000002",
  DISCORD_GUILD_ID: "100000000000000003",
  AGENT_API_TOKENS: `muse:${legacyToken},other-shared-legacy-test-key`,
  OAUTH_OWNER_SECRET: "test-only-dashboard-oauth-owner-secret",
  TURSO_DATABASE_URL: "",
  TURSO_AUTH_TOKEN: "",
  SQLITE_PATH: path.join(directory, "app.db"),
  LOG_LEVEL: "silent"
});

const { createApp } = await import("../src/app.js");
const { runMigrations } = await import("../src/database/migrate.js");
const { createDatabaseConnection } = await import("../src/database/connection.js");
const { AgentThreadRepository } = await import("../src/modules/agent-thread/agent-thread.repository.js");
const { AgentThreadService } = await import("../src/modules/agent-thread/agent-thread.service.js");
const { DiscordService } = await import("../src/modules/discord/discord.service.js");
const { DiscordApiError } = await import("../src/modules/discord/discord.errors.js");
const { NotificationService } = await import("../src/modules/notification/notification.service.js");
const { QueueRepository } = await import("../src/modules/queue/queue.repository.js");
const { QueueService } = await import("../src/modules/queue/queue.service.js");
const { RepoThreadRepository } = await import("../src/modules/repo-thread/repo-thread.repository.js");
const { RepoThreadService } = await import("../src/modules/repo-thread/repo-thread.service.js");
const { WorkflowRepository } = await import("../src/modules/workflow/workflow.repository.js");
const { WorkflowService } = await import("../src/modules/workflow/workflow.service.js");
const db = createDatabaseConnection();
const discord = new DiscordService();
const created: { id: string; name: string; parentId: string; ownerId: string }[] = [];
const sent: string[] = [];
const deletedThreads = new Set<string>();
let denyCreate = false;
let loseCreateResponse = false;
discord.getBotUserId = async () => "100000000000000004";
discord.listActiveGuildThreads = async () => created;
discord.listPublicArchivedThreads = async () => [];
discord.createThread = async ({ name, channelId }) => {
  if (denyCreate) throw new DiscordApiError("Discord permission denied", { status: 403, retryable: false });
  const discordTime = Date.now() - (loseCreateResponse ? 400 : 0);
  const id = (((BigInt(discordTime) - 1420070400000n) << 22n) + BigInt(created.length)).toString();
  const thread = { id, name, parentId: channelId, ownerId: await discord.getBotUserId() };
  created.push(thread);
  if (loseCreateResponse) throw new DiscordApiError("Discord network request failed", { retryable: true });
  return thread;
};
discord.sendMessage = async ({ channelId }) => {
  if (deletedThreads.has(channelId)) throw new DiscordApiError("Missing thread", { status: 404, retryable: false });
  sent.push(channelId);
  return { id: "test-message", channelId };
};
const threadRepository = new AgentThreadRepository(db);
const agentThreads = new AgentThreadService(threadRepository, discord);
const queue = new QueueService(new QueueRepository(db));
const notifications = new NotificationService(
  new RepoThreadService(new RepoThreadRepository(db), discord), discord,
  new WorkflowService(new WorkflowRepository(db), discord), agentThreads
);
let server: Server;
let baseUrl: string;
let oldJobId: number;

before(async () => {
  const migrations = new URL("../src/database/migrations/", import.meta.url);
  await db.execute(`CREATE TABLE schema_migrations (id TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')))`);
  for (const name of (await readdir(migrations)).filter((name) => /^00[1-5]_.*\.sql$/.test(name)).sort()) {
    await db.executeMultiple(await readFile(new URL(name, migrations), "utf8"));
    await db.execute({ sql: "INSERT INTO schema_migrations (id) VALUES (?)", args: [name] });
  }
  await threadRepository.upsert("claude", process.env.DISCORD_AGENT_CHANNEL_ID!, "100000000000000005");
  oldJobId = await queue.enqueue({
    type: "agent.notification", agent: "claude", deliveryId: "old-queue-entry", status: "info",
    title: "Queued on migration 005", occurredAt: new Date().toISOString()
  });
  await runMigrations();
  ({ server, baseUrl } = await startApp());
});

async function startApp() {
  const appServer = createApp(db, { agentThreadService: agentThreads }).listen(0, "127.0.0.1");
  await once(appServer, "listening");
  const address = appServer.address();
  assert(address && typeof address !== "string");
  return { server: appServer, baseUrl: `http://127.0.0.1:${address.port}` };
}

after(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()) ?? resolve());
  db.close();
  await rm(directory, { recursive: true, force: true });
});

test("dashboard requires an owner password and isolates the session from bearer tokens", async () => {
  const page = await fetch(`${baseUrl}/dashboard`, { headers: { Authorization: `Bearer ${legacyToken}` } });
  assert.equal(page.status, 200);
  assert.match(page.headers.get("cache-control") ?? "", /no-store/);
  assert.equal(page.headers.get("referrer-policy"), "same-origin");
  const html = await page.text();
  assert.match(html, /<h1>Đăng nhập quản trị Notify Bot<\/h1>/);
  assert.match(html, /name="password"[^>]+aria-describedby="password-hint"/);
  assert.match(html, /Dùng mật khẩu quản trị do chủ bot cấu hình/);
  assert.match(html, /href="\/favicon\.ico\?v=notify-bot"/);
  const denied = await fetch(`${baseUrl}/dashboard/keys`, { method: "POST", redirect: "manual" });
  assert.equal(denied.status, 403);
});

test("password hash command requires eight characters and all four character categories", () => {
  const cli = fileURLToPath(new URL("../src/modules/dashboard/password-hash.ts", import.meta.url));
  const run = (input: string) => spawnSync(process.execPath, ["--import", "tsx", cli], { input, encoding: "utf8" });

  const accepted = run("Aa1!bcde");
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.match(accepted.stdout, /^DASHBOARD_OWNER_PASSWORD_HASH=scrypt:[a-f0-9]{32}:[a-f0-9]{64}\n$/);

  for (const rejected of [
    "Aa1!bcd", "lowercaseonly1!abcd", "UPPERCASEONLY1!ABCD", "NoDigitsHere!abcde", "OnlySpace1 abcdef",
    "Aa1!" + "é".repeat(511)
  ]) {
    const result = run(rejected);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /8 ký tự.*chữ hoa.*chữ thường.*số.*ký tự đặc biệt/u);
  }
});

test("dashboard defaults to Vietnamese and keeps the selected language through sign-in and form errors", async () => {
  const vietnamese = await fetch(`${baseUrl}/dashboard`, { headers: { "accept-language": "en-US" } });
  const vietnamesePage = await vietnamese.text();
  assert.match(vietnamesePage, /<html lang="vi">/);
  assert.match(vietnamesePage, /Đăng nhập quản trị/);
  assert.match(vietnamesePage, /<button type="submit" name="lang" value="en" lang="en">English<\/button>/);
  const login = cookieNamed(vietnamese, "__Host-notify_login_csrf").cookie;
  const invalid = await form("/login", { csrf: extractCsrf(vietnamesePage), password: "wrong" }, login);
  assert.equal(invalid.status, 401);
  assert.match(await invalid.text(), /Mật khẩu không đúng/);

  const english = await fetch(`${baseUrl}/dashboard?lang=en`, { headers: { cookie: login } });
  const language = cookieNamed(english, "notify_dashboard_lang").cookie;
  assert.equal(language, "notify_dashboard_lang=en");
  const englishPage = await english.text();
  assert.match(englishPage, /<html lang="en">/);
  assert.match(englishPage, /<h1>Notify Bot admin sign-in<\/h1>/);
  assert.match(englishPage, /Use the admin password configured by the bot owner/);
  assert.match(englishPage, /<button type="submit" name="lang" value="vi" lang="vi">Tiếng Việt<\/button>/);
  const loginResult = await form("/login", { csrf: extractCsrf(englishPage), password }, `${login}; ${language}`);
  assert.equal(loginResult.status, 303);
  const session = cookieNamed(loginResult, "__Host-notify_owner").cookie;
  const dashboardPage = await (await fetch(`${baseUrl}/dashboard`, { headers: { cookie: `${session}; ${language}` } })).text();
  assert.match(dashboardPage, /Create an API key/);

  const switched = await fetch(`${baseUrl}/dashboard?lang=vi`, { headers: { cookie: `${session}; ${language}` } });
  const viCookie = cookieNamed(switched, "notify_dashboard_lang").cookie;
  const viPage = await switched.text();
  assert.match(viPage, /Tạo khóa API/);
  const invalidKey = await form("/keys", {
    csrf: extractCsrf(viPage), mode: "manual", threadName: "Bản thử tiếng Việt", token: "short"
  }, `${session}; ${viCookie}`);
  assert.equal(invalidKey.status, 400);
  assert.match(await invalidKey.text(), /Nhập khóa dài 32–512 ký tự/);
});

test("migration 006 preserves a queue job and its existing thread from schema 005", async () => {
  await processQueued();
  assert(sent.includes("100000000000000005"));
  assert(!created.some((thread) => thread.name === "claude"));
  const response = await fetch(`${baseUrl}/api/v1/notifications/${oldJobId}`, { headers: bearer(legacyToken) });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).status, "completed");
});

test("dashboard session enforces origin, CSRF, expiration and server-side logout", async () => {
  const login = await loginForm();
  const foreign = await form("/login", { password, csrf: login.csrf }, login.cookie, "https://other.example.test");
  assert.equal(foreign.status, 403);
  assert.equal((await form("/login", { password, csrf: "invalid" }, login.cookie)).status, 403);
  assert.equal((await form("/login", { password: "incorrect", csrf: login.csrf }, login.cookie)).status, 401);

  const session = await signIn(login);
  const formData = { mode: "generate", threadName: "CSRF test" };
  assert.equal((await form("/keys", { ...formData, csrf: "invalid" }, session.cookie)).status, 403);
  assert.equal((await form("/keys", { ...formData, csrf: session.csrf }, session.cookie, "https://other.example.test")).status, 403);
  assert.equal((await form("/logout", { csrf: session.csrf }, session.cookie)).status, 303);
  assert.match(await (await dashboard(session.cookie)).text(), /Notify Bot admin sign-in/);

  const expired = await signIn();
  await db.execute("UPDATE dashboard_sessions SET expires_at = 0");
  assert.equal((await form("/keys", { ...formData, csrf: expired.csrf }, expired.cookie)).status, 401);
});

test("all key modes work, Discord threads are scoped, and a retry reconciles a lost create response", async () => {
  const session = await signIn();
  const generated = await issue(session, "generate", "Bot notifications");
  assert.match(generated, /^nb_[A-Za-z0-9_-]{43}$/);
  const manual = await issue(session, "manual", "Deployment review", "an-example-manual-key-with-40-characters");
  const imported = await issue(session, "import", "<Backup project>", "muse:existing-test-token-to-import-verbatim");
  assert.equal(imported, "existing-test-token-to-import-verbatim");
  const page = await (await dashboard(session.cookie)).text();
  assert.match(page, /&lt;Backup project&gt;/);
  for (const key of [generated, manual, imported]) assert(!page.includes(key));
  const { rows } = await db.execute("SELECT * FROM managed_agent_keys");
  for (const key of [generated, manual, imported]) assert(!JSON.stringify(rows).includes(key));
  const manualId = await keyId("Deployment review");
  const generatedId = await keyId("Bot notifications");

  loseCreateResponse = true;
  assert.equal((await form(`/keys/${manualId}/thread`, { csrf: session.csrf }, session.cookie)).status, 502);
  loseCreateResponse = false;
  const concurrent = await Promise.all([
    form(`/keys/${manualId}/thread`, { csrf: session.csrf }, session.cookie),
    form(`/keys/${manualId}/thread`, { csrf: session.csrf }, session.cookie)
  ]);
  assert.deepEqual(concurrent.map((response) => response.status), [303, 303]);
  assert.equal(created.filter((thread) => thread.name === "Deployment review").length, 1);

  const a = await send(generated, { title: "A", idempotencyKey: "same" });
  const b = await mcp(manual, "send_notification", { agent: "muse", title: "B", idempotencyKey: "same" });
  assert.equal(a.agent, null);
  assert.equal(a.threadName, "Bot notifications");
  assert.equal(b.threadName, "Deployment review");
  assert.notEqual(a.jobId, b.jobId);
  assert.equal((await send(generated, { title: "A again", idempotencyKey: "same" })).jobId, a.jobId);
  assert.equal((await fetch(`${baseUrl}/api/v1/notifications/${a.jobId}`, { headers: bearer(manual) })).status, 404);
  assert.equal((await fetch(`${baseUrl}/api/v1/notifications/${a.jobId}`, { headers: bearer(generated) })).status, 200);
  assert.equal((await fetch(`${baseUrl}/api/v1/notifications/${a.jobId}`, { headers: bearer(legacyToken) })).status, 404);
  const ownList = await mcp(manual, "list_agents", {});
  assert.deepEqual(ownList.agents.map((entry: { threadName: string }) => entry.threadName), ["Deployment review"]);
  assert.equal(created.filter((thread) => thread.name === "Bot notifications").length, 0);
  await processQueued();
  for (const name of ["Bot notifications", "Deployment review"]) {
    const thread = created.find((item) => item.name === name);
    assert(thread && sent.includes(thread.id));
  }

  assert.equal((await form(`/keys/${generatedId}/revoke`, { csrf: session.csrf }, session.cookie)).status, 303);
  assert.equal((await fetch(`${baseUrl}/api/v1/threads`, { headers: bearer(generated) })).status, 401);
  const replacement = await issue(session, "generate", "Bot notifications");
  assert.notEqual(replacement, generated);
  const thread = created.find((entry) => entry.name === "Bot notifications");
  assert(thread);
  const replacementList = await mcp(replacement, "list_agents", {});
  assert.equal(replacementList.agents[0]?.discordThreadId, thread.id);
  deletedThreads.add(thread.id);
  await send(replacement, { title: "Recreate a deleted thread" });
  await processQueued();
  const recovered = await mcp(replacement, "list_agents", {});
  assert.notEqual(recovered.agents[0]?.discordThreadId, thread.id);
  assert(sent.includes(recovered.agents[0]?.discordThreadId));

  const attempts = await Promise.all(["a", "b"].map((suffix) => form("/keys", {
    csrf: session.csrf, mode: "manual", threadName: "Concurrent assignment", token: `example-concurrent-key-${suffix}-long-enough-to-register`
  }, session.cookie)));
  assert.deepEqual(attempts.map((response) => response.status).sort(), [201, 409]);
});

test("an unbound environment key can get a named thread before any new message", async () => {
  const session = await signIn();
  const old = await send(legacyToken, { title: "Before assignment" });
  assert.equal(old.threadName, "muse");
  const confirmation = await form("/keys", {
    csrf: session.csrf, mode: "import", threadName: "Environment alerts", token: `muse:${legacyToken}`
  }, session.cookie);
  assert.equal(confirmation.status, 200);
  const confirmationPage = await confirmation.text();
  assert(!confirmationPage.includes(legacyToken));
  const action = confirmationPage.match(/action="\/dashboard(\/legacy-keys\/[a-f0-9]+\/thread)"/)?.[1];
  assert(action);
  const input = { csrf: session.csrf, threadName: "Environment alerts", confirm: "yes" };

  denyCreate = true;
  const denied = await form(action, input, session.cookie);
  denyCreate = false;
  assert.equal(denied.status, 502);
  assert.match(await denied.text(), /Check the bot/);
  assert.equal((await send(legacyToken, { title: "During setup" })).threadName, "muse");

  const id = await keyId("Environment alerts");
  assert.equal((await form(`/keys/${id}/thread`, { csrf: session.csrf }, session.cookie)).status, 303);
  assert.equal(created.filter((thread) => thread.name === "Environment alerts").length, 1);
  const updated = await mcp(legacyToken, "send_notification", { title: "After assignment", agent: "muse" });
  assert.equal(updated.threadName, "Environment alerts");
  await processQueued();
  for (const name of ["muse", "Environment alerts"]) {
    assert(sent.includes(created.find((thread) => thread.name === name)?.id ?? ""));
  }

  assert.equal((await form(`/keys/${id}/revoke`, { csrf: session.csrf }, session.cookie)).status, 303);
  const restarted = await startApp();
  try {
    assert.equal((await fetch(`${restarted.baseUrl}/api/v1/threads`, { headers: bearer(legacyToken) })).status, 401);
    assert.equal((await fetch(`${restarted.baseUrl}/mcp`, {
      method: "POST", headers: { ...bearer(legacyToken), accept: "application/json, text/event-stream", "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
    })).status, 401);
  } finally {
    await new Promise<void>((resolve) => restarted.server.close(() => resolve()));
  }
});

test("excess owner password attempts are throttled before another verification", async () => {
  const login = await loginForm();
  for (let attempt = 0; attempt < 5; attempt++) {
    assert.equal((await form("/login", { password: "wrong", csrf: login.csrf }, login.cookie, origin, "192.0.2.40")).status, 401);
  }
  const limited = await form("/login", { password, csrf: login.csrf }, login.cookie, origin, "192.0.2.40");
  assert.equal(limited.status, 429);
  assert(limited.headers.has("retry-after"));
});

async function signIn(login?: { csrf: string; cookie: string }) {
  const input = login ?? await loginForm();
  const response = await form("/login", { password, csrf: input.csrf }, input.cookie, origin, "192.0.2.30");
  assert.equal(response.status, 303);
  const session = cookieNamed(response, "__Host-notify_owner");
  assert.match(session.attributes, /HttpOnly/);
  assert.match(session.attributes, /Secure/);
  assert.match(session.attributes, /SameSite=Strict/);
  const cookie = `${session.cookie}; notify_dashboard_lang=en`;
  const page = await dashboard(cookie);
  return { cookie, csrf: extractCsrf(await page.text()) };
}

async function loginForm() {
  const page = await dashboard();
  return { csrf: extractCsrf(await page.text()), cookie: cookieNamed(page, "__Host-notify_login_csrf").cookie };
}

function dashboard(cookie = "") {
  return fetch(`${baseUrl}/dashboard`, { headers: { cookie } });
}

function extractCsrf(page: string): string {
  const value = page.match(/name="csrf" value="([a-f0-9]{64})"/)?.[1];
  assert(value);
  return value;
}

function cookieNamed(response: Response, name: string): { cookie: string; attributes: string } {
  const attributes = response.headers.getSetCookie().find((cookie) => cookie.startsWith(`${name}=`));
  assert(attributes);
  return { cookie: attributes.split(";")[0]!, attributes };
}

function form(route: string, fields: Record<string, string>, cookie: string, formOrigin = origin, ip = "192.0.2.31") {
  return fetch(`${baseUrl}/dashboard${route}`, {
    method: "POST", redirect: "manual", headers: { cookie, origin: formOrigin, "x-forwarded-for": ip },
    body: new URLSearchParams(fields)
  });
}

async function issue(session: { csrf: string; cookie: string }, mode: string, threadName: string, token = ""): Promise<string> {
  const response = await form("/keys", { csrf: session.csrf, mode, threadName, token }, session.cookie);
  const body = await response.text();
  assert.equal(response.status, 201, body.match(/role="alert">([^<]+)/)?.[1]);
  const key = body.match(/id="issued-key" type="text" value="([^"<>]+)"/)?.[1];
  assert(key);
  return key;
}

async function keyId(threadName: string): Promise<string> {
  const { rows } = await db.execute({
    sql: "SELECT k.id FROM managed_agent_keys k JOIN managed_destinations d ON d.id = k.destination_id WHERE d.name = ? AND k.revoked_at IS NULL",
    args: [threadName]
  });
  assert.equal(rows.length, 1);
  return String(rows[0]?.id);
}

function bearer(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function send(token: string, payload: object) {
  const response = await fetch(`${baseUrl}/api/v1/notifications`, {
    method: "POST", headers: { ...bearer(token), "content-type": "application/json" }, body: JSON.stringify(payload)
  });
  assert.equal(response.status, 202);
  return response.json();
}

async function mcp(token: string, name: string, args: object) {
  const response = await fetch(`${baseUrl}/mcp`, {
    method: "POST", headers: { ...bearer(token), "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
  });
  assert.equal(response.status, 200);
  const { result } = await response.json();
  assert(!result.isError);
  return JSON.parse(result.content[0].text);
}

async function processQueued() {
  for (const job of await queue.claimAvailable()) {
    await notifications.process(job);
    await queue.complete(job);
  }
}
