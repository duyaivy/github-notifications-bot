import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import express from "express";

Object.assign(process.env, {
  NODE_ENV: "test",
  GITHUB_WEBHOOK_SECRET: "logger-test-webhook-secret",
  DISCORD_BOT_TOKEN: "logger-test-discord-token",
  DISCORD_CHANNEL_ID: "100000000000000001",
  LOG_LEVEL: "silent"
});
const { requestLogger } = await import("../src/common/request-logger.js");
const { logger } = await import("../src/common/logger.js");

test("request log retains the original mounted pathname and omits request credentials", async (t) => {
  const spy = t.mock.method(logger, "info", () => {});
  const app = express();
  app.use(requestLogger);
  const router = express.Router();
  router.use(express.json());
  router.post("/keys", (req, res) => {
    // Simulate authenticated route context without exposing any principal or credential.
    req.auth = { token: "secret-token", clientId: "private-client-id", scopes: [], extra: { authType: "oauth" } };
    res.sendStatus(403);
  });
  router.get("/issued/:id", (_req, res) => res.sendStatus(200));
  app.use("/dashboard", router);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert(address && typeof address !== "string");
    const response = await fetch(`http://127.0.0.1:${address.port}/dashboard/keys?code=query-secret`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer header-secret", "x-request-id": "request-test" },
      body: JSON.stringify({ owner_secret: "body-secret" })
    });
    assert.equal(response.status, 403);
    await response.text();
    const entry = spy.mock.calls[0]?.arguments[0] as Record<string, unknown> | undefined;
    assert(entry);
    assert.equal(entry.path, "/dashboard/keys");
    assert.equal(entry.method, "POST");
    assert.equal(entry.statusCode, 403);
    assert.equal(entry.requestId, "request-test");
    assert.equal(entry.authType, "oauth");
    assert.equal(entry.errorCategory, "request_error");
    const receipt = "receipt-sensitive-test";
    const shown = await fetch(`http://127.0.0.1:${address.port}/dashboard/issued/${receipt}?code=query-secret`);
    assert.equal(shown.status, 200);
    await shown.text();
    const receiptEntry = spy.mock.calls[1]?.arguments[0] as Record<string, unknown> | undefined;
    assert.equal(receiptEntry?.path, "/dashboard/issued/:receipt");
    assert(!JSON.stringify(receiptEntry).includes(receipt));
    for (const secret of ["query-secret", "header-secret", "body-secret", "secret-token", "private-client-id"]) {
      assert(!JSON.stringify(entry).includes(secret));
    }
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
