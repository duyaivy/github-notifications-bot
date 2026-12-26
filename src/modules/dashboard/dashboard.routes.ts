import { randomBytes } from "node:crypto";
import express, { type ErrorRequestHandler, type Request, type Response } from "express";
import { z } from "zod";
import { asyncHandler } from "../../common/async-handler.js";
import { HttpError } from "../../common/http-error.js";
import { logger } from "../../common/logger.js";
import { env } from "../../config/env.js";
import type { DatabaseClient } from "../../database/connection.js";
import type { AgentThreadRepository } from "../agent-thread/agent-thread.repository.js";
import type { AgentThreadService } from "../agent-thread/agent-thread.service.js";
import { managedThreadKey, type AgentThread } from "../agent-thread/agent-thread.types.js";
import { parseAgentApiTokenItem, type StaticBearerTokenVerifier } from "../auth/bearer-token.verifier.js";
import type { ManagedKeyRepository } from "../auth/managed-key.repository.js";
import { DiscordApiError } from "../discord/discord.errors.js";
import { DashboardAuth } from "./dashboard-auth.js";
import { dashboardLanguageCookie, dashboardText, isDashboardLanguage, type DashboardLanguage } from "./dashboard-language.js";
import { dashboardPage, loginPage, type DashboardPageData } from "./dashboard.view.js";
import { OAuthRepository } from "../oauth/oauth.repository.js";
import { isOwnerPasswordHash } from "./password-hash.js";

const keyInput = z.object({
  mode: z.enum(["generate", "manual", "import"]),
  threadName: z.string().max(300),
  token: z.string().max(550).optional().default("")
});

export function createDashboardRoutes(
  db: DatabaseClient,
  keys: ManagedKeyRepository,
  legacy: StaticBearerTokenVerifier,
  threads: AgentThreadRepository,
  service: AgentThreadService
): express.Router | null {
  const origin = env.PUBLIC_BASE_URL ? new URL(env.PUBLIC_BASE_URL) : null;
  if (!origin || origin.username || origin.password || !keys.enabled || !isOwnerPasswordHash(env.DASHBOARD_OWNER_PASSWORD_HASH)) return null;
  if (origin.protocol !== "https:" && (env.NODE_ENV === "production" || !["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname))) return null;

  const router = express.Router();
  const auth = new DashboardAuth(db, origin, env.DASHBOARD_OWNER_PASSWORD_HASH);
  const mcpUrl = new URL("/mcp", origin.origin).href;
  const oauth = new OAuthRepository(db, mcpUrl);
  const issuedKeys = new Map<string, { sessionId: string; token: string }>();
  const flashTtlMs = 60_000;

  router.use((req, res, next) => {
    const nonce = randomBytes(18).toString("base64");
    res.locals.nonce = nonce;
    const requested = req.method === "GET" && req.path === "/" ? req.query.lang : undefined;
    const preference = req.headers.cookie?.match(/(?:^|;\s*)notify_dashboard_lang=(vi|en)(?:;|$)/)?.[1];
    res.locals.language = isDashboardLanguage(requested) ? requested : isDashboardLanguage(preference) ? preference : "vi";
    if (isDashboardLanguage(requested)) {
      res.cookie(dashboardLanguageCookie, requested, {
        path: "/dashboard", httpOnly: true, sameSite: "lax", secure: origin.protocol === "https:", maxAge: 365 * 24 * 60 * 60 * 1000
      });
    }
    res.set({
      "Cache-Control": "no-store",
      "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
      // Native form posts need the same-origin Origin header for CSRF validation.
      "Referrer-Policy": "same-origin",
      "X-Content-Type-Options": "nosniff"
    });
    if (req.method === "POST") auth.checkOrigin(req);
    next();
  });
  router.use(express.urlencoded({ extended: false, limit: "8kb", parameterLimit: 8 }));

  router.get("/", asyncHandler(async (req, res) => {
    const session = await auth.session(req);
    if (session) await renderDashboard(res, session.csrf);
    else res.send(loginPage(nonceFor(res), languageFor(res), auth.loginCsrf(req, res)));
  }));

  router.get(["/keys", "/keys/:id/thread", "/legacy-keys/:id/thread", "/keys/:id/revoke", "/oauth/:id/revoke"], (_req, res) => {
    res.redirect(303, "/dashboard");
  });

  router.get("/issued/:id", asyncHandler(async (req, res) => {
    const session = await auth.session(req);
    const id = routeId(req);
    const flash = issuedKeys.get(id);
    if (!session || !flash || flash.sessionId !== session.idHash) {
      res.redirect(303, "/dashboard");
      return;
    }
    issuedKeys.delete(id);
    res.send(dashboardPage(nonceFor(res), languageFor(res), session.csrf, { issuedKey: flash.token, keys: [], legacyKeys: [], mcpUrl }));
  }));

  router.post("/oauth/:id/revoke", asyncHandler(async (req, res) => {
    await auth.requireWriteSession(req);
    await oauth.revokeConnection(routeId(req));
    res.redirect(303, "/dashboard");
  }));

  router.post("/login", asyncHandler(async (req, res) => {
    const input = z.object({ password: z.string().max(1024), csrf: z.string() }).safeParse(req.body);
    if (!input.success) throw new HttpError(400, "Enter your owner password and try again.");
    try {
      await auth.login(req, res, input.data.password, input.data.csrf);
      res.redirect(303, "/dashboard");
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      if (error.statusCode === 429) res.setHeader("Retry-After", "900");
      res.status(error.statusCode).send(loginPage(nonceFor(res), languageFor(res), auth.loginCsrf(req, res), error.message));
    }
  }));

  router.post("/logout", asyncHandler(async (req, res) => {
    const session = await auth.requireWriteSession(req);
    for (const [id, flash] of issuedKeys) if (flash.sessionId === session.idHash) issuedKeys.delete(id);
    await auth.logout(res, session);
    res.redirect(303, "/dashboard");
  }));

  router.post("/keys", asyncHandler(async (req, res) => {
    const session = await auth.requireWriteSession(req);
    const parsed = keyInput.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, "Enter a valid thread name and key mode.");
    const { mode, threadName } = parsed.data;
    const rawToken = mode === "import" ? parsed.data.token.trim() : parsed.data.token;
    const supplied = mode === "import" && !legacy.match(rawToken) ? parseAgentApiTokenItem(rawToken).token : rawToken;
    const match = mode === "generate" ? null : legacy.match(supplied);
    if (match) {
      if (mode !== "import" || !legacy.findById(match.tokenId)) throw new HttpError(409, "This key is already configured in the environment.");
      await renderDashboard(res, session.csrf, { legacyConfirmation: { id: match.tokenId, threadName } });
      return;
    }
    if (issuedKeys.size >= 100) throw new HttpError(503, "Too many pending key receipts. Try again shortly.");
    const issuedKey = await keys.issue(mode, threadName, supplied);
    // PRG: opaque one-time receipt, scoped to authenticated session. Never persist plaintext.
    const receipt = randomBytes(24).toString("hex");
    issuedKeys.set(receipt, { sessionId: session.idHash, token: issuedKey });
    setTimeout(() => issuedKeys.delete(receipt), flashTtlMs).unref();
    res.redirect(303, `/dashboard/issued/${receipt}`);
  }));

  router.post("/keys/:id/revoke", asyncHandler(async (req, res) => {
    await auth.requireWriteSession(req);
    await keys.revoke(routeId(req));
    res.redirect(303, "/dashboard");
  }));

  router.post("/keys/:id/thread", asyncHandler(async (req, res) => {
    await auth.requireWriteSession(req);
    const key = await keys.findById(routeId(req));
    if (!key || key.revokedAt) throw new HttpError(404, "Active key not found.");
    await service.findOrCreateManagedThread(key.destination);
    if (key.legacyId && !await keys.activateLegacyAssignment(key.id)) throw new HttpError(409, "This key was revoked during setup.");
    res.redirect(303, "/dashboard");
  }));

  router.post("/legacy-keys/:id/thread", asyncHandler(async (req, res) => {
    await auth.requireWriteSession(req);
    const entry = legacy.findById(routeId(req));
    if (!entry) throw new HttpError(404, "Environment key not found.");
    if (req.body?.confirm !== "yes" || typeof req.body.threadName !== "string") {
      throw new HttpError(400, "Confirm that applications using this key will share the new thread.");
    }
    const key = await keys.prepareLegacyAssignment(entry, req.body.threadName);
    await service.findOrCreateManagedThread(key.destination);
    if (!await keys.activateLegacyAssignment(key.id)) throw new HttpError(409, "This key was revoked during setup.");
    res.redirect(303, "/dashboard");
  }));

  const handleDashboardError: ErrorRequestHandler = (error, req, res, next) => {
    if (res.headersSent) return next(error);
    void (async () => {
      const failure = dashboardFailure(error);
      const session = await auth.session(req);
      res.status(failure.status);
      if (session) await renderDashboard(res, session.csrf, { error: failure.message });
      else res.send(loginPage(nonceFor(res), languageFor(res), auth.loginCsrf(req, res), failure.message));
    })().catch(() => {
      logger.error("Dashboard error page could not be loaded");
      res.status(500).type("text").send(dashboardText(languageFor(res), "The dashboard is temporarily unavailable."));
    });
  };
  router.use(handleDashboardError);
  return router;

  async function renderDashboard(res: Response, csrf: string, extra: Partial<DashboardPageData> = {}): Promise<void> {
    const [registered, bindings, guildId, oauthConnections] = await Promise.all([
      keys.list(), threads.listAll(), env.DISCORD_GUILD_ID ?? threads.getSetting("discord_guild_id"), oauth.listConnections()
    ]);
    const boundByKey = new Map(bindings.map((thread) => [thread.agentKey, thread]));
    const assigned = new Set(registered.flatMap((key) => key.legacyId ? [key.legacyId] : []));
    const registeredRows = registered.map((key) => ({
      id: key.id,
      name: key.destination.threadName,
      issued: key.createdAt.slice(0, 10),
      legacy: Boolean(key.legacyId),
      pending: !key.activatedAt,
      revoked: Boolean(key.revokedAt),
      hasThread: boundByKey.has(managedThreadKey(key.destination.id)),
      threadUrl: discordLink(guildId, boundByKey.get(managedThreadKey(key.destination.id)))
    }));
    const environmentRows = legacy.entries().filter((entry) => !assigned.has(entry.tokenId) && legacy.findById(entry.tokenId)).map((entry) => ({
      id: entry.tokenId, agent: entry.defaultAgent,
      threadUrl: discordLink(guildId, entry.defaultAgent ? boundByKey.get(entry.defaultAgent) : undefined)
    }));
    res.send(dashboardPage(nonceFor(res), languageFor(res), csrf, { keys: registeredRows, legacyKeys: environmentRows, mcpUrl, oauthConnections: oauthConnections.map(connection => ({
      ...connection, name: connection.keyId ? registered.find(key => key.id === connection.keyId)?.destination.threadName ?? "Unknown key" : "ChatGPT (default)",
      keyRevoked: Boolean(connection.keyId && registered.find(key => key.id === connection.keyId)?.revokedAt)
    })), ...extra }));
  }
}

function dashboardFailure(error: unknown): { status: number; message: string } {
  if (error instanceof HttpError && error.expose) return { status: error.statusCode, message: error.message };
  if (error instanceof DiscordApiError && error.status === 403) {
    return { status: 502, message: "Discord denied access. Check the bot's permissions in the notification channel and try again." };
  }
  if (error instanceof DiscordApiError) return { status: 502, message: "Discord could not create the thread. Your setup can be retried." };
  if (typeof error === "object" && error && "status" in error && [400, 413, 415].includes(Number(error.status))) {
    return { status: Number(error.status), message: "The form could not be read. Reload the dashboard and try again." };
  }
  if (error instanceof Error && "retryable" in error && error.retryable === true) {
    return { status: 503, message: "Thread setup is temporarily unavailable. Try again shortly." };
  }
  logger.error("Dashboard request failed");
  return { status: 500, message: "The request could not be completed. Try again shortly." };
}

function routeId(req: Request): string {
  const id = req.params.id;
  return typeof id === "string" ? id : "";
}

function nonceFor(res: Response): string {
  return typeof res.locals.nonce === "string" ? res.locals.nonce : "";
}

function languageFor(res: Response): DashboardLanguage {
  return isDashboardLanguage(res.locals.language) ? res.locals.language : "vi";
}

function discordLink(guildId: string | null, binding: AgentThread | undefined): string | null {
  if (!guildId || !binding) return null;
  return `https://discord.com/channels/${encodeURIComponent(guildId)}/${encodeURIComponent(binding.discordThreadId)}`;
}
