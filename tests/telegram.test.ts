import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { NotificationService } from "../src/modules/notification/notification.service.js";
import type { QueueJob } from "../src/modules/queue/queue.types.js";

const directory = await mkdtemp(join(tmpdir(), "notify-telegram-"));
const secret = "test-telegram-webhook";
const owner = 1;
Object.assign(process.env, {
  NODE_ENV: "test",
  LOG_LEVEL: "silent",
  SQLITE_PATH: join(directory, "app.db"),
  TURSO_DATABASE_URL: "",
  TURSO_AUTH_TOKEN: "",
  GITHUB_WEBHOOK_SECRET: "test-github-secret",
  DISCORD_BOT_TOKEN: "test-discord-token",
  DISCORD_CHANNEL_ID: "100000000000000001",
  AGENT_API_TOKENS: "codex:test-codex-key",
  DASHBOARD_KEY_PEPPER: "a1".repeat(32),
  TELEGRAM_BOT_TOKEN: "123:test-telegram-token",
  TELEGRAM_WEBHOOK_SECRET: secret,
  TELEGRAM_ADMIN_USER_ID: String(owner),
  WORKER_POLL_INTERVAL_MS: "1",
  WORKER_MAX_ATTEMPTS: "5",
  WORKER_BATCH_SIZE: "20"
});

const { createApp } = await import("../src/app.js");
const { env } = await import("../src/config/env.js");
const { configureDatabase, createDatabaseConnection } = await import("../src/database/connection.js");
const { runMigrations } = await import("../src/database/migrate.js");
const { ManagedKeyRepository } = await import("../src/modules/auth/managed-key.repository.js");
const { QueueRepository } = await import("../src/modules/queue/queue.repository.js");
const { QueueService } = await import("../src/modules/queue/queue.service.js");
const { QueueWorker } = await import("../src/modules/queue/queue.worker.js");
const { TelegramApiError } = await import("../src/modules/telegram/telegram.api.js");
const { TelegramDeferred, TelegramDelivery } = await import("../src/modules/telegram/telegram.delivery.js");
const { TelegramRepository } = await import("../src/modules/telegram/telegram.repository.js");
const { formatTelegramEvent } = await import("../src/modules/telegram/telegram.formatter.js");

const db = createDatabaseConnection();
const repository = new TelegramRepository(db);
let server: Server;
let baseUrl: string;
let namedToken: string;
let sequence = 0;
let topicSequence = 100;
let messageSequence = 700;
const menus = new Map<number, {
  text: string;
  reply_markup: { inline_keyboard: { text: string; callback_data?: string; url?: string }[][] };
}>();
const calls: { method: string; body: Record<string, unknown> }[] = [];
const telegramSent: Record<string, unknown>[] = [];
const telegramEdits: Record<string, unknown>[] = [];
const discordSent: QueueJob[] = [];
const errors = new Map<string, InstanceType<typeof TelegramApiError>>();
let topicsEnabled = true;
const client = {
  async call(method: string, body: Record<string, unknown>) {
    calls.push({ method, body });
    const chatId = Number(body.chat_id);
    const key = `${method}:${chatId}`;
    const error = errors.get(key);
    if (error) {
      errors.delete(key);
      throw error;
    }
    if (method === "getMe") return { username: "notify_test_bot", has_topics_enabled: topicsEnabled };
    if (method === "createForumTopic") return { message_thread_id: ++topicSequence };
    if (method === "sendMessage" && body.message_thread_id) {
      const message_id = ++messageSequence;
      telegramSent.push({ ...body, message_id });
      return { message_id };
    }
    if (method === "editMessageText" && body.parse_mode === "HTML") telegramEdits.push(body);
    else if (method === "sendMessage" || method === "editMessageText") menus.set(chatId, body as NonNullable<ReturnType<typeof menus.get>>);
    return true;
  }
};

before(async () => {
  await configureDatabase(db);
  const migrations = new URL("../src/database/migrations/", import.meta.url);
  await db.execute("CREATE TABLE schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT DEFAULT CURRENT_TIMESTAMP)");
  for (const name of (await readdir(migrations)).filter((name) => /^00[1-7]_.*\.sql$/.test(name)).sort()) {
    await db.executeMultiple(await readFile(new URL(name, migrations), "utf8"));
    await db.execute({ sql: "INSERT INTO schema_migrations (id) VALUES (?)", args: [name] });
  }
  await db.execute("INSERT INTO repo_threads (owner, repo, discord_thread_id) VALUES ('team', 'backend', 'thread1')");
  await db.execute("INSERT INTO telegram_sources (id, source_key, label) VALUES (1, 'agent:cursor', 'AI · Cursor')");
  await db.execute("INSERT INTO telegram_chats (chat_id, display_name) VALUES (80, 'Người dùng cũ')");
  await db.execute("INSERT INTO telegram_subscriptions (chat_id, source_id, enabled, topic_id) VALUES (80, 1, 1, 711)");
  namedToken = await new ManagedKeyRepository(db, env.DASHBOARD_KEY_PEPPER).issue("generate", "Client A", "");
  const existing = new QueueService(new QueueRepository(db));
  await existing.enqueue({ type: "agent.notification", deliveryId: "legacy-job", agent: "gemini", status: "completed",
    title: "Existing notification", occurredAt: new Date().toISOString() });
  await runMigrations();
  await runMigrations();

  server = createApp(db, { telegramClient: client }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  db.close();
  await rm(directory, { recursive: true, force: true });
});

function postUpdate(body: Record<string, unknown>, webhookSecret = secret) {
  return fetch(`${baseUrl}/webhooks/telegram`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": webhookSecret },
    body: JSON.stringify({ update_id: ++sequence, ...body })
  });
}

async function say(chatId: number, text: string, chatType = "private") {
  const response = await postUpdate({
    message: { message_id: 1, from: { id: chatId, first_name: `Bạn ${chatId}` }, chat: { id: chatId, type: chatType }, text }
  });
  assert.equal(response.status, 200);
  return menus.get(chatId);
}

async function press(chatId: number, data: string, callbackId = `cb-${++sequence}`, messageChatId = chatId) {
  const response = await postUpdate({
    callback_query: { id: callbackId, from: { id: chatId }, data, message: { message_id: 2, chat: { id: messageChatId, type: "private" } } }
  });
  assert.equal(response.status, 200);
}

function buttonTexts(chatId: number) {
  return menus.get(chatId)?.reply_markup.inline_keyboard.flat().map(({ text }) => text) ?? [];
}

function button(chatId: number, label: string | RegExp) {
  const found = menus.get(chatId)?.reply_markup.inline_keyboard.flat().find(({ text }) =>
    typeof label === "string" ? text === label : label.test(text));
  assert.ok(found?.callback_data, `Missing callback button ${label} in ${JSON.stringify(buttonTexts(chatId))}`);
  return found.callback_data;
}

function sourceButtons(chatId: number) {
  return buttonTexts(chatId).filter((label) => /^(✅|⬜) /.test(label));
}

async function invite(...labels: string[]) {
  await say(owner, "/start");
  await press(owner, button(owner, "Tạo link mời"));
  for (const label of labels) await press(owner, button(owner, `⬜ ${label}`));
  await press(owner, button(owner, "Tạo link"));
  const text = menus.get(owner)?.text ?? "";
  assert.match(text, /24 giờ.*một tài khoản/);
  const token = text.match(/\?start=([A-Za-z0-9_-]+)/)?.[1];
  assert.ok(token);
  return token;
}

async function joinAndEnable(chatId: number, ...labels: string[]) {
  const token = await invite(...labels);
  await say(chatId, `/start ${token}`);
  for (const label of labels) await press(chatId, button(chatId, `⬜ ${label}`));
  await press(chatId, button(chatId, "💾 Xác nhận"));
  return token;
}

function sendGitHub(event: string, deliveryId: string, payload: object) {
  const body = JSON.stringify(payload);
  const signature = createHmac("sha256", process.env.GITHUB_WEBHOOK_SECRET!).update(body).digest("hex");
  return fetch(`${baseUrl}/webhooks/github`, { method: "POST", body, headers: {
    "content-type": "application/json", "x-github-event": event, "x-github-delivery": deliveryId,
    "x-hub-signature-256": `sha256=${signature}`
  } }).then(async (response) => {
    assert.equal(response.status, 202);
    return response.json();
  });
}

const githubRepo = { owner: { login: "team" }, name: "backend", full_name: "team/backend" };
async function push(deliveryId: string) {
  return sendGitHub("push", deliveryId, {
    ref: "refs/heads/main", compare: "https://github.example/compare", repository: githubRepo,
    pusher: { name: "Dev" }, sender: { login: "dev" },
    head_commit: { id: "abcdef123" },
    commits: [{ id: "abcdef123", message: "<Fix> & ship", author: { name: "Dev" }, url: "https://github.example/commit" }]
  });
}

function workflow(deliveryId: string, runAttempt: number, conclusion: string | null, status = "completed", runId = 111) {
  return sendGitHub("workflow_run", deliveryId, {
    action: status, repository: githubRepo, sender: { login: "dev" },
    workflow_run: {
      id: runId, name: "Kiểm thử <CI>", html_url: "https://github.example/run", status, conclusion,
      head_branch: "main", head_sha: "abcdef123", run_number: 9, run_attempt: runAttempt, event: "push", actor: null
    }
  });
}

function workflowJob(
  deliveryId: string, runId: number, runAttempt: number, jobId: number, status: string, conclusion: string | null, name: string
) {
  return sendGitHub("workflow_job", deliveryId, {
    action: status, repository: githubRepo, sender: { login: "dev" },
    workflow_job: {
      id: jobId, run_id: runId, run_attempt: runAttempt, workflow_name: "Kiểm thử <CI>",
      name, status, conclusion, head_branch: "main", head_sha: "abcdef123",
      started_at: status === "queued" ? null : "2026-12-17T10:00:00Z",
      completed_at: status === "completed" ? "2026-12-17T10:00:12Z" : null,
      html_url: "https://github.example/job"
    }
  });
}

async function agent(id: string | null, title: string, token = "test-codex-key") {
  const response = await fetch(`${baseUrl}/api/v1/notifications`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...(id ? { "idempotency-key": id } : {}) },
    body: JSON.stringify({ agent: "codex", status: "needs_approval", title, summary: "Tóm tắt & chi tiết", actionNeeded: "Duyệt thay đổi" })
  });
  assert.equal(response.status, 202);
  return response.json();
}

async function runWorker() {
  const queue = new QueueService(new QueueRepository(db), true);
  const notifications = { async process(job: QueueJob) { discordSent.push(job); } } as NotificationService;
  const worker = new QueueWorker(queue, notifications, new TelegramDelivery(db, client));
  const claim = queue.claimAvailable.bind(queue);
  queue.claimAvailable = async () => {
    const jobs = await claim();
    if (!jobs.length) worker.requestStop();
    return jobs;
  };
  await worker.run();
}

async function advanceQueue() {
  await db.execute("UPDATE telegram_chats SET send_after = 0");
  await db.execute("UPDATE notification_jobs SET available_at = '2020-01-01' WHERE status = 'pending'");
}

test("webhook authenticates private updates and authorizes every owner action", async () => {
  assert.equal((await postUpdate({}, "wrong")).status, 401);
  assert.equal((await postUpdate({ message: { text: "/start" } })).status, 400);
  await say(owner, "/start", "group");
  assert.equal(menus.has(owner), false);
  await say(owner, "/start");
  await press(owner, "a:new", "mismatched-chat", 99);
  assert.equal((await db.execute("SELECT id FROM telegram_invites")).rows.length, 0);
  await say(99, "/start");
  assert.equal(menus.get(99)?.text, "Bạn cần link mời từ quản trị viên để nhận thông báo.");
  for (const data of ["a:new", "a:pick:1:0", "a:issue:1", "a:invites:0", "a:people:0", "a:cancel:1", "a:revoke:99"]) {
    await press(99, data);
    assert.equal(calls.at(-1)?.body.show_alert, true);
  }
  assert.equal((await db.execute("SELECT id FROM telegram_invites")).rows.length, 0);
  assert.deepEqual(buttonTexts(99), []);

  const oldToken = env.TELEGRAM_BOT_TOKEN;
  const oldSecret = env.TELEGRAM_WEBHOOK_SECRET;
  const oldAdmin = env.TELEGRAM_ADMIN_USER_ID;
  env.TELEGRAM_BOT_TOKEN = env.TELEGRAM_WEBHOOK_SECRET = env.TELEGRAM_ADMIN_USER_ID = undefined;
  const disabled = createApp(db, { telegramClient: client }).listen(0, "127.0.0.1");
  try {
    await once(disabled, "listening");
    const address = disabled.address();
    assert.ok(address && typeof address === "object");
    assert.equal((await fetch(`http://127.0.0.1:${address.port}/webhooks/telegram`, { method: "POST" })).status, 404);
  } finally {
    await new Promise<void>((resolve) => disabled.close(() => resolve()));
    Object.assign(env, { TELEGRAM_BOT_TOKEN: oldToken, TELEGRAM_WEBHOOK_SECRET: oldSecret, TELEGRAM_ADMIN_USER_ID: oldAdmin });
  }
});

test("invitations are single-use under concurrent redemption and preserve only current permissions on replay", async () => {
  const token = await invite("GitHub · team/backend");
  const updateText = `/start ${token}`;
  await Promise.all([say(10, updateText), say(11, updateText)]);
  const winner = buttonTexts(10).length ? 10 : 11;
  const loser = winner === 10 ? 11 : 10;
  assert.deepEqual(sourceButtons(winner), ["⬜ GitHub · team/backend"]);
  assert.match(menus.get(winner)?.text ?? "", /\/start.*đổi lựa chọn/);
  assert.match(menus.get(loser)?.text ?? "", /hết hiệu lực/);
  await press(loser, button(winner, "⬜ GitHub · team/backend"));
  assert.deepEqual(buttonTexts(loser), []);

  const enable = button(winner, "⬜ GitHub · team/backend");
  await press(winner, enable, "once");
  await press(winner, enable, "once");
  assert.equal(sourceButtons(winner)[0], "✅ GitHub · team/backend");
  assert.equal((await repository.subscriptions(winner))[0]?.enabled, false);
  assert.match(menus.get(winner)?.text ?? "", /chưa lưu/);
  const save = button(winner, "💾 Xác nhận");
  await press(winner, save);
  assert.match(menus.get(winner)?.text ?? "", /Đã lưu lựa chọn/);
  await say(winner, `/start ${await invite("AI · Codex", "GitHub · team/backend")}`);
  assert.deepEqual(sourceButtons(winner), ["⬜ AI · Codex", "✅ GitHub · team/backend"]);
  const restarted = createDatabaseConnection();
  try {
    const readBack = await new TelegramRepository(restarted).subscriptions(winner);
    assert.deepEqual(readBack.map(({ enabled }) => enabled), [false, true]);
  } finally {
    restarted.close();
  }
  await press(winner, button(winner, "🔕 Tắt tất cả"), "off-once");
  await press(winner, enable, "once");
  await press(winner, save, "stale-save");
  assert.deepEqual(sourceButtons(winner), ["⬜ AI · Codex", "⬜ GitHub · team/backend"]);
  assert.equal((await repository.subscriptions(winner)).find((source) => source.label.includes("GitHub"))?.enabled, true);
  await press(winner, button(winner, "💾 Xác nhận"));
  assert.ok((await repository.subscriptions(winner)).every(({ enabled }) => !enabled));

  await press(winner, button(winner, "⬜ AI · Codex"));
  const preRevokeSave = button(winner, "💾 Xác nhận");

  await say(owner, "/start");
  await press(owner, button(owner, "Người đã tham gia"));
  await press(owner, button(owner, new RegExp(`Thu hồi.*${winner}`)));
  assert.match(menus.get(owner)?.text ?? "", /Đã thu hồi/);
  await say(winner, updateText);
  assert.deepEqual(buttonTexts(winner), []);
  assert.match(menus.get(winner)?.text ?? "", /hết hiệu lực/);
  await press(winner, enable, "stale");
  await press(winner, preRevokeSave);
  assert.deepEqual(await repository.subscriptions(winner), []);

  const canceled = await invite("AI · Codex");
  await press(owner, button(owner, "⬅️ Quản trị"));
  await press(owner, button(owner, "Link mời đang mở"));
  await press(owner, button(owner, /^Hủy.*AI · Codex/));
  assert.match(menus.get(owner)?.text ?? "", /Đã hủy link mời/);
  await say(loser, `/start ${canceled}`);
  assert.match(menus.get(loser)?.text ?? "", /hết hiệu lực/);

  const expired = await invite("AI · Codex");
  await db.execute("UPDATE telegram_invites SET expires_at = 0 WHERE redeemed_by IS NULL");
  await say(loser, `/start ${expired}`);
  assert.match(menus.get(loser)?.text ?? "", /hết hiệu lực/);
  assert.equal((await db.execute({ sql: "SELECT id FROM telegram_invites WHERE token_hash = ?", args: [token] })).rows.length, 0);
});

test("queue preserves Discord status and isolates Telegram by chat and source through retries", async () => {
  await joinAndEnable(20, "GitHub · team/backend", "AI · Codex");
  await joinAndEnable(21, "AI · Codex", "AI · Luồng Client A");
  assert.ok(!buttonTexts(21).some((text) => text.includes("GitHub")));
  assert.ok(!buttonTexts(20).some((text) => text.includes("Client A")));

  const pushResult = await push("push-notification");
  assert.equal((await push("push-notification")).duplicate, true);
  const agentResult = await agent("first-agent", "<Test> first AI");
  await agent(null, "Only Client A", namedToken);
  assert.equal((await agent("first-agent", "replayed")).jobId, agentResult.jobId);
  errors.set("sendMessage:20", new TelegramApiError(429, "api", 30_000));
  const beforeRun = Date.now();
  await runWorker();
  assert.ok(discordSent.some((job) => job.payload.type === "agent.notification" && job.payload.deliveryId === "legacy-job"));
  assert.equal(discordSent.filter((job) => job.id === pushResult.jobId).length, 1);
  assert.equal(discordSent.filter((job) => job.id === agentResult.jobId).length, 1);
  assert.equal(telegramSent.filter((msg) => msg.chat_id === 21).length, 1);
  assert.equal(telegramSent.filter((msg) => msg.chat_id === 20).length, 0);
  const retry = (await db.execute(`SELECT status, attempts, available_at FROM notification_jobs
    WHERE type = 'telegram.notification' AND last_error LIKE '%429%'`)).rows[0];
  assert.equal(retry?.status, "pending");
  assert.equal(retry?.attempts, 1);
  assert.ok(Date.parse(String(retry?.available_at)) >= beforeRun + 30_000);
  const status = await fetch(`${baseUrl}/api/v1/notifications/${agentResult.jobId}`, { headers: { authorization: "Bearer test-codex-key" } });
  assert.equal(status.status, 200);
  assert.equal((await status.json()).status, "completed");
  const hidden = await fetch(`${baseUrl}/api/v1/notifications/${agentResult.jobId + 1}`, {
    headers: { authorization: "Bearer test-codex-key" }
  });
  assert.equal(hidden.status, 404);

  await advanceQueue();
  await runWorker();
  await advanceQueue();
  await runWorker();
  assert.equal(telegramSent.filter((msg) => msg.chat_id === 21).length, 2);
  assert.equal(telegramSent.filter((msg) => msg.chat_id === 20).length, 2);
  const pushMessage = telegramSent.find((msg) => String(msg.text).includes("<b>Push</b>"));
  assert.equal(pushMessage?.chat_id, 20);
  assert.equal(pushMessage?.parse_mode, "HTML");
  assert.match(String(pushMessage?.text), /<code>abcdef1<\/code>.*&lt;Fix&gt; &amp; ship/);
  assert.deepEqual(pushMessage?.reply_markup, { inline_keyboard: [[{ text: "Xem chi tiết", url: "https://github.example/compare" }]] });
  const managedMessage = telegramSent.find((msg) => String(msg.text).includes("Only Client A"));
  assert.equal(managedMessage?.chat_id, 21);
  assert.ok(telegramSent.some(({ text, chat_id }) => chat_id === 20 && String(text).includes("Đang chờ phê duyệt")));
  assert.equal(discordSent.filter((job) => job.id === pushResult.jobId).length, 1);

  const existingTopics = telegramSent.filter((msg) => msg.chat_id === 20).map((msg) => msg.message_thread_id);
  const extra = await invite("AI · Gemini", "AI · Luồng Client A", "GitHub · team/backend");
  await say(20, `/start ${extra}`);
  assert.deepEqual(sourceButtons(20), [
    "✅ AI · Codex", "⬜ AI · Gemini", "⬜ AI · Luồng Client A", "✅ GitHub · team/backend"
  ]);
  await press(20, button(20, "📂 Xem chủ đề"));
  const urls = menus.get(20)?.reply_markup.inline_keyboard.flat().flatMap(({ url }) => url ? [url] : []);
  assert.deepEqual(new Set(urls), new Set(existingTopics.map((id) => `https://t.me/notify_test_bot/${id}`)));
  await press(20, button(20, "⬅️ Đổi lựa chọn"));
  const chooseGemini = button(20, "⬜ AI · Gemini");
  const chooseClientA = button(20, "⬜ AI · Luồng Client A");
  await Promise.all([press(20, chooseGemini), press(20, chooseClientA)]);
  await say(20, "/start");
  assert.ok(sourceButtons(20).includes("✅ AI · Gemini"));
  assert.ok(sourceButtons(20).includes("✅ AI · Luồng Client A"));
  await press(20, button(20, "✅ AI · Luồng Client A"));
  assert.deepEqual((await repository.subscriptions(20)).filter(({ enabled }) => enabled).map(({ label }) => label),
    ["AI · Codex", "GitHub · team/backend"]);
  await press(20, button(20, "💾 Xác nhận"));
  assert.deepEqual((await repository.subscriptions(20)).filter(({ enabled }) => enabled).map(({ label }) => label),
    ["AI · Codex", "AI · Gemini", "GitHub · team/backend"]);

  await workflow("run-in-progress", 1, null, "in_progress");
  await workflow("run-first", 1, "failure");
  await workflow("run-first-repeat", 1, "failure");
  await workflow("run-second", 2, "cancelled");
  await workflow("run-third", 3, "success");
  for (let i = 0; i < 3; i++) {
    await advanceQueue();
    await runWorker();
  }
  const results = telegramSent.filter((msg) => String(msg.text).includes("⚙️"));
  assert.equal(results.length, 3);
  assert.ok(results.every((msg) => msg.chat_id === 20 && msg.message_thread_id === pushMessage?.message_thread_id));
  for (const label of ["Thất bại", "Đã hủy", "Thành công"]) {
    assert.equal(results.filter((msg) => String(msg.text).includes(label)).length, 1);
  }

  const sent = telegramSent.length;
  await push("suppressed-push");
  await press(20, button(20, "✅ GitHub · team/backend"));
  await press(20, button(20, "💾 Xác nhận"));
  await press(20, button(20, "📂 Xem chủ đề"));
  assert.ok(menus.get(20)?.reply_markup.inline_keyboard.flat().some(({ url }) =>
    url === `https://t.me/notify_test_bot/${pushMessage?.message_thread_id}`));
  await press(20, button(20, "⬅️ Đổi lựa chọn"));
  await press(20, button(20, "⬜ GitHub · team/backend"));
  await press(20, button(20, "💾 Xác nhận"));
  await agent("suppressed-agent", "Only for 21 after revoke");
  await say(owner, "/start");
  await press(owner, button(owner, "Người đã tham gia"));
  await press(owner, button(owner, /Thu hồi.*20/));
  await press(20, "s:topics:0");
  assert.deepEqual(buttonTexts(20), []);
  await advanceQueue();
  await runWorker();
  assert.equal(telegramSent.length, sent + 1);
  assert.equal(telegramSent.at(-1)?.chat_id, 21);

  await db.execute("UPDATE managed_destinations SET name = 'Client A (đã đổi tên)'");
  await say(21, "/start");
  assert.ok(buttonTexts(21).includes("✅ AI · Luồng Client A (đã đổi tên)"));

  await agent("blocked-agent", "Before block");
  errors.set("sendMessage:21", new TelegramApiError(403));
  await advanceQueue();
  await runWorker();
  const blocked = await db.execute("SELECT blocked FROM telegram_chats WHERE chat_id = 21");
  assert.equal(blocked.rows[0]?.blocked, 1);
  await agent("after-block", "After block");
  await advanceQueue();
  await runWorker();
  assert.equal(telegramSent.length, sent + 1);
});

test("migration preserves previous subscriptions and private topic links", async () => {
  await say(80, "/start");
  assert.deepEqual(sourceButtons(80), ["✅ AI · Cursor"]);
  await press(80, button(80, "📂 Xem chủ đề"));
  assert.ok(menus.get(80)?.reply_markup.inline_keyboard.flat().some(({ url }) =>
    url === "https://t.me/notify_test_bot/711"));
});

test("Telegram edits one CI/CD card per attempt and keeps final status when older events arrive", async () => {
  const chatId = 40;
  const runId = 220;
  await joinAndEnable(chatId, "GitHub · team/backend");
  await workflow("live-run", 1, null, "queued", runId);
  await runWorker();
  const initial = telegramSent.find((msg) => msg.chat_id === chatId);
  assert.ok(initial?.message_id);
  assert.match(String(initial.text), /<b>Kiểm thử &lt;CI&gt; #9<\/b>/);
  assert.match(String(initial.text), /Đang chờ/);

  await workflowJob("live-checks", runId, 1, 1001, "completed", "success", "Detect Changes");
  await workflowJob("live-build", runId, 1, 1002, "in_progress", null, "Build & test");
  await advanceQueue();
  await runWorker();
  const editing = telegramEdits.filter((msg) => msg.chat_id === chatId).at(-1);
  assert.equal(editing?.message_id, initial.message_id);
  assert.match(String(editing?.text), /<b>Đang chạy<\/b>/);
  assert.match(String(editing?.text), /Detect Changes · Thành công  <code>12s<\/code>/);
  assert.match(String(editing?.text), /Build &amp; test · Đang chạy/);

  await workflowJob("live-failed", runId, 1, 1002, "completed", "failure", "Build & test");
  await workflow("live-completed", 1, "failure", "completed", runId);
  await advanceQueue();
  await runWorker();
  const completed = telegramEdits.filter((msg) => msg.chat_id === chatId).at(-1);
  assert.equal(completed?.message_id, initial.message_id);
  assert.match(String(completed?.text), /❌ <b>Thất bại<\/b>/);
  assert.match(String(completed?.text), /Build &amp; test · Thất bại/);
  assert.equal(telegramSent.filter((msg) => msg.chat_id === chatId).length, 1);

  await workflowJob("late-build", runId, 1, 1002, "queued", null, "Build & test");
  await workflow("late-run", 1, null, "in_progress", runId);
  await workflow("duplicate-completed", 1, "failure", "completed", runId);
  await advanceQueue();
  await runWorker();
  assert.equal(telegramEdits.filter((msg) => msg.chat_id === chatId).at(-1), completed);

  await workflowJob("live-rerun", runId, 2, 1101, "in_progress", null, "Rebuild");
  await advanceQueue();
  await runWorker();
  const rerun = telegramSent.filter((msg) => msg.chat_id === chatId).at(-1);
  assert.notEqual(rerun?.message_id, initial.message_id);
  assert.equal(rerun?.message_thread_id, initial.message_thread_id);
  assert.match(String(rerun?.text), /Lần thử 2/);
  assert.match(String(rerun?.text), /Rebuild · Đang chạy/);
  assert.doesNotMatch(String(rerun?.text), /Detect Changes|Build &amp; test/);

  const legacyRun = 221;
  const legacyKey = JSON.stringify([JSON.stringify(["github:team/backend", legacyRun, 1]), chatId]);
  await db.execute({
    sql: `INSERT INTO notification_jobs (type, payload_json, status, max_attempts, available_at, telegram_dedupe_key)
          VALUES ('telegram.notification', '{}', 'completed', 5, '2020-01-01', ?)`,
    args: [legacyKey]
  });
  const sentCount = telegramSent.length;
  await workflowJob("legacy-completed-job", legacyRun, 1, 1201, "completed", "success", "Existing summary");
  await advanceQueue();
  await runWorker();
  assert.equal(telegramSent.length, sentCount);
});

test("delivery provisions a topic once, recreates confirmed missing bindings, and parks uncertain creates", async () => {
  await joinAndEnable(30, "AI · Codex");
  await agent("topic-1", "First topic event");
  await agent("topic-2", "Second topic event");
  const queue = new QueueService(new QueueRepository(db), true);
  const delivery = new TelegramDelivery(db, client);
  const claimed = await queue.claimAvailable();
  const results = await Promise.allSettled(claimed.map(async (job) => {
    if (job.payload.type === "telegram.notification") {
      assert.equal(job.payload.chatId, 30);
      await delivery.process(job, job.payload, () => queue.complete(job)).catch(async (error) => {
        assert.ok(error instanceof TelegramDeferred);
        await queue.defer(job, error.availableAt);
        throw error;
      });
    } else await queue.complete(job);
  }));
  assert.equal(results.filter((result) => result.status === "rejected").length, 1);
  await advanceQueue();
  await runWorker();
  assert.equal(calls.filter(({ method, body }) => method === "createForumTopic" && body.chat_id === 30).length, 1);
  const initial = telegramSent.at(-1)?.message_thread_id;
  assert.ok(initial);

  topicsEnabled = false;
  errors.set("sendMessage:30", new TelegramApiError(400, "missing_topic"));
  await agent("topic-mode-off", "Topics switched off");
  await advanceQueue();
  await runWorker();
  assert.equal((await db.execute("SELECT topic_id FROM telegram_subscriptions WHERE chat_id = 30")).rows[0]?.topic_id, initial);
  topicsEnabled = true;

  errors.set("sendMessage:30", new TelegramApiError(400, "missing_topic"));
  await agent("topic-deleted", "After deletion");
  await advanceQueue();
  await runWorker();
  await advanceQueue();
  await runWorker();
  assert.equal(calls.filter(({ method, body }) => method === "createForumTopic" && body.chat_id === 30).length, 2);
  assert.notEqual(telegramSent.at(-1)?.message_thread_id, initial);

  await joinAndEnable(31, "AI · Codex");
  errors.set("createForumTopic:31", new TelegramApiError(0, "uncertain"));
  await agent("topic-uncertain", "Lost create response");
  await advanceQueue();
  await runWorker();
  await agent("topic-still-uncertain", "Cannot create again");
  await advanceQueue();
  await runWorker();
  assert.equal(calls.filter(({ method, body }) => method === "createForumTopic" && body.chat_id === 31).length, 1);
  assert.ok(!telegramSent.some((msg) => msg.chat_id === 31));

  await joinAndEnable(32, "AI · Codex");
  topicsEnabled = false;
  errors.set("createForumTopic:32", new TelegramApiError(400, "topics_disabled"));
  await agent("topic-disabled", "Feature disabled");
  await advanceQueue();
  await runWorker();
  assert.equal((await db.execute("SELECT topic_state FROM telegram_subscriptions WHERE chat_id = 32")).rows[0]?.topic_state, "disabled");
  await say(owner, "/start");
  assert.match(menus.get(owner)?.text ?? "", /@BotFather/);
  topicsEnabled = true;
  await agent("topic-reenabled", "After enabling Topics");
  await advanceQueue();
  await runWorker();
  assert.ok(telegramSent.some((msg) => msg.chat_id === 32));

  errors.set("sendMessage:32", new TelegramApiError(503, "uncertain"));
  const transient = await agent("transient", "Retry this recipient");
  await advanceQueue();
  await runWorker();
  const successful = telegramSent.filter((msg) => String(msg.text).includes("Retry this recipient"));
  assert.deepEqual(successful.map((msg) => msg.chat_id), [30]);
  await advanceQueue();
  await runWorker();
  assert.deepEqual(telegramSent.filter((msg) => String(msg.text).includes("Retry this recipient")).map((msg) => msg.chat_id), [30, 32]);
  assert.equal(discordSent.filter((job) => job.id === transient.jobId).length, 1);

  const formatted = formatTelegramEvent({
    type: "agent.notification", deliveryId: "plain", agent: "codex", status: "info",
    title: "<b>Title</b>", summary: "😀".repeat(3000), url: "javascript:alert(1)", occurredAt: ""
  });
  assert.ok(formatted && formatted.text.length <= 4096);
  assert.match(formatted.text, /&lt;b&gt;Title&lt;\/b&gt;/);
  assert.equal(formatted.url, null);
});

test("invite creation reuses fresh bot details and checks permissions on stale source buttons", async () => {
  const managed = new ManagedKeyRepository(db, env.DASHBOARD_KEY_PEPPER);
  const token = await managed.issue("generate", "Nguồn thử thu hồi", "");
  const key = await managed.findActive(token);
  assert.ok(key);
  await say(owner, "/start");
  const getMeCalls = calls.filter(({ method }) => method === "getMe").length;
  await press(owner, button(owner, "Tạo link mời"));
  const stale = button(owner, "⬜ AI · Luồng Nguồn thử thu hồi");
  await managed.revoke(key.id);
  await press(owner, stale);
  assert.ok(!buttonTexts(owner).some((label) => label.includes("Nguồn thử thu hồi")));
  assert.ok(!buttonTexts(owner).includes("Tạo link"));

  await press(owner, button(owner, "⬜ AI · Codex"));
  await press(owner, button(owner, "Tạo link"));
  assert.match(menus.get(owner)?.text ?? "", /https:\/\/t\.me\/notify_test_bot\?start=/);
  assert.equal(calls.filter(({ method }) => method === "getMe").length, getMeCalls);
});
