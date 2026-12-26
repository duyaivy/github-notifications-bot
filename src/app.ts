import { fileURLToPath } from "node:url";
import express, { type ErrorRequestHandler, type Request, type Response } from "express";
import { checkDatabaseReady, type DatabaseClient } from "./database/connection.js";
import { HttpError } from "./common/http-error.js";
import { asyncHandler } from "./common/async-handler.js";
import { requestLogger } from "./common/request-logger.js";
import { logger } from "./common/logger.js";
import { toSafeError } from "./common/errors.js";
import { QueueRepository } from "./modules/queue/queue.repository.js";
import { QueueService } from "./modules/queue/queue.service.js";
import { GitHubService } from "./modules/github/github.service.js";
import { GitHubController } from "./modules/github/github.controller.js";
import { createGitHubRoutes } from "./modules/github/github.routes.js";
import { AgentThreadRepository } from "./modules/agent-thread/agent-thread.repository.js";
import { AgentThreadService } from "./modules/agent-thread/agent-thread.service.js";
import { DiscordService } from "./modules/discord/discord.service.js";
import { AgentNotifyRepository } from "./modules/agent-notify/agent-notify.repository.js";
import { AgentNotifyService } from "./modules/agent-notify/agent-notify.service.js";
import { AgentNotifyController } from "./modules/agent-notify/agent-notify.controller.js";
import { createAgentNotifyRoutes } from "./modules/agent-notify/agent-notify.routes.js";
import { createAiDocsRoutes } from "./modules/ai-docs/ai-docs.routes.js";
import { createMcpRoutes } from "./modules/mcp/mcp.routes.js";
import { createOAuthRoutes, mcpMetadataPath } from "./modules/oauth/oauth.routes.js";
import { OAuthRepository } from "./modules/oauth/oauth.repository.js";
import { OAuthAccessTokenVerifier } from "./modules/oauth/oauth-token.verifier.js";
import { StaticBearerTokenVerifier } from "./modules/auth/bearer-token.verifier.js";
import { ManagedBearerTokenVerifier } from "./modules/auth/managed-token.verifier.js";
import { ManagedKeyRepository } from "./modules/auth/managed-key.repository.js";
import { createDashboardRoutes } from "./modules/dashboard/dashboard.routes.js";
import { createAgentAuthMiddleware } from "./modules/auth/auth.middleware.js";
import { createRateLimitMiddleware } from "./modules/auth/rate-limit.middleware.js";
import type { AgentTokenVerifier } from "./modules/auth/auth.types.js";
import { createTelegramClient, telegramConfig, type TelegramClient } from "./modules/telegram/telegram.api.js";
import { TelegramRepository } from "./modules/telegram/telegram.repository.js";
import { createTelegramRoutes } from "./modules/telegram/telegram.routes.js";
import { env } from "./config/env.js";

export interface CreateAppOptions {
  tokenVerifier?: AgentTokenVerifier;
  rateLimitMax?: number;
  rateLimitWindowMs?: number;
  agentThreadService?: AgentThreadService;
  telegramClient?: TelegramClient;
}

export function createApp(db: DatabaseClient, options: CreateAppOptions = {}): express.Express {
  const app = express();

  const telegram = telegramConfig();
  const queue = new QueueService(new QueueRepository(db), Boolean(telegram));
  const github = new GitHubService(db, queue);
  const githubController = new GitHubController(github);
  const agentThreads = new AgentThreadRepository(db);

  const agentNotify = new AgentNotifyService(
    db,
    queue,
    new AgentNotifyRepository(db),
    agentThreads
  );
  const agentNotifyController = new AgentNotifyController(agentNotify);

  const legacy = new StaticBearerTokenVerifier(env.AGENT_API_TOKENS);
  const managedKeys = new ManagedKeyRepository(db, env.DASHBOARD_KEY_PEPPER);
  const tokenVerifier = options.tokenVerifier ?? new ManagedBearerTokenVerifier(legacy, managedKeys);
  const agentReadAuth = createAgentAuthMiddleware({ verifier: tokenVerifier, requiredScopes: ["notify:read"] });
  const agentWriteAuth = createAgentAuthMiddleware({ verifier: tokenVerifier, requiredScopes: ["notify:write"] });
  const agentAuth = createAgentAuthMiddleware({ verifier: tokenVerifier, scopeAlternatives: [["notify:read", "notify:write"]] });
  const rateLimit = createRateLimitMiddleware({
    maxRequests: options.rateLimitMax ?? env.AGENT_RATE_LIMIT_MAX,
    windowMs: options.rateLimitWindowMs ?? env.AGENT_RATE_LIMIT_WINDOW_MS
  });

  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  app.use(requestLogger);
  app.use(createGitHubRoutes(githubController));
  if (telegram) {
    app.use(createTelegramRoutes(new TelegramRepository(db), options.telegramClient ?? createTelegramClient(telegram.token), telegram));
  }
  app.use(createAiDocsRoutes());
  const dashboard = createDashboardRoutes(db, managedKeys, legacy, agentThreads,
    options.agentThreadService ?? new AgentThreadService(agentThreads, new DiscordService()));
  if (dashboard) app.use("/dashboard", dashboard);
  else if (env.DASHBOARD_OWNER_PASSWORD_HASH) logger.warn("Dashboard is disabled because its password hash, key pepper, or public URL is invalid or missing");
  let mcpAuth = agentAuth;
  if (env.PUBLIC_BASE_URL && env.OAUTH_OWNER_SECRET) {
    const base = new URL(env.PUBLIC_BASE_URL);
    if (env.NODE_ENV !== "production" || base.protocol === "https:") {
      const resource = new URL("/mcp", base.origin);
      const repository = new OAuthRepository(db, resource.href);
      app.use(createOAuthRoutes(repository, base.origin, resource.href, env.OAUTH_OWNER_SECRET, managedKeys));
      const oauth = new OAuthAccessTokenVerifier(repository, tokenVerifier, resource, managedKeys);
      mcpAuth = createAgentAuthMiddleware({
        verifier: options.tokenVerifier ? oauth : new ManagedBearerTokenVerifier(legacy, managedKeys, (token) => oauth.findAccessToken(token)),
        resourceMetadataUrl: base.origin + mcpMetadataPath,
        scopeAlternatives: [["mcp"], ["notify:read", "notify:write"]]
      });
    }
  }
  app.use("/api/v1", (req, res, next) => (req.method === "GET" ? agentReadAuth : agentWriteAuth)(req, res, next), rateLimit);
  app.use("/mcp", mcpAuth, rateLimit);
  app.use(express.json({ limit: "1mb" }));

  app.use(createAgentNotifyRoutes(agentNotifyController));
  app.use(createMcpRoutes(agentNotify));

  app.get("/health", asyncHandler(async (_req: Request, res: Response) => {
    res.json({
      status: "ok",
      database: (await checkDatabaseReady(db)) ? "ready" : "unready"
    });
  }));

  app.get("/favicon.ico", (_req: Request, res: Response) => {
    res.sendFile(fileURLToPath(new URL("./assets/favicon.ico", import.meta.url)));
  });

  app.use((_req, _res, next) => {
    next(new HttpError(404, "Not found"));
  });

  app.use(errorHandler);

  return app;
}

const errorHandler: ErrorRequestHandler = (error, req, res, _next) => {
  const isInvalidJson =
    error instanceof SyntaxError &&
    typeof (error as { status?: unknown }).status === "number" &&
    (error as { status?: number }).status === 400;

  const httpError = error instanceof HttpError ? error : isInvalidJson ? new HttpError(400, "Invalid JSON body") : null;
  const statusCode = httpError?.statusCode ?? 500;
  const message = httpError?.expose ? httpError.message : "Internal server error";

  if (statusCode >= 500) {
    logger.error({ error: toSafeError(error), statusCode }, "request failed");
  } else if (statusCode === 404) {
    logger.info({ method: req.method, path: req.path, statusCode }, "request not found");
  } else {
    logger.warn({ error: toSafeError(error), statusCode }, "request rejected");
  }

  res.status(statusCode).json({
    error: {
      message,
      ...(env.NODE_ENV !== "production" && error instanceof Error ? { detail: error.message } : {})
    }
  });
};
