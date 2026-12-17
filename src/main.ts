import { env } from "./config/env.js";
import { createApp } from "./app.js";
import { logger } from "./common/logger.js";
import { toSafeError } from "./common/errors.js";
import { configureDatabase, createDatabaseConnection } from "./database/connection.js";
import { runMigrations } from "./database/migrate.js";
import { AgentThreadRepository } from "./modules/agent-thread/agent-thread.repository.js";
import { AgentThreadService } from "./modules/agent-thread/agent-thread.service.js";
import { DiscordService } from "./modules/discord/discord.service.js";
import { NotificationService } from "./modules/notification/notification.service.js";
import { QueueRepository } from "./modules/queue/queue.repository.js";
import { QueueService } from "./modules/queue/queue.service.js";
import { QueueWorker } from "./modules/queue/queue.worker.js";
import { RepoThreadRepository } from "./modules/repo-thread/repo-thread.repository.js";
import { RepoThreadService } from "./modules/repo-thread/repo-thread.service.js";
import { WorkflowRepository } from "./modules/workflow/workflow.repository.js";
import { WorkflowService } from "./modules/workflow/workflow.service.js";
import { createTelegramClient, telegramConfig } from "./modules/telegram/telegram.api.js";
import { TelegramDelivery } from "./modules/telegram/telegram.delivery.js";

await runMigrations();

const db = createDatabaseConnection();
await configureDatabase(db);
const telegram = telegramConfig();
const telegramClient = telegram ? createTelegramClient(telegram.token) : undefined;
const queue = new QueueService(new QueueRepository(db), Boolean(telegram));
const discord = new DiscordService();
const threads = new RepoThreadService(new RepoThreadRepository(db), discord);
const agentThreads = new AgentThreadService(new AgentThreadRepository(db), discord);
const app = createApp(db, { agentThreadService: agentThreads, ...(telegramClient ? { telegramClient } : {}) });
const workflowRepository = new WorkflowRepository(db);
const workflows = new WorkflowService(workflowRepository, discord);
const notifications = new NotificationService(threads, discord, workflows, agentThreads);
const worker = new QueueWorker(queue, notifications, telegramClient ? new TelegramDelivery(db, telegramClient) : undefined);

let shuttingDown = false;
let closeServerPromise: Promise<void> | null = null;

const server = app.listen(env.PORT, env.HOST, () => {
  logger.info({ host: env.HOST, port: env.PORT }, "http server listening");
});

const workerRun = worker.run().catch((error) => {
  logger.error({ error: toSafeError(error) }, "queue worker crashed");
  process.exitCode = 1;
  shutdown("SIGTERM");
});

function shutdown(signal: NodeJS.Signals): void {
  if (shuttingDown) {
    return;
  }

  shuttingDown = true;
  logger.info({ signal }, "application shutdown requested");
  worker.requestStop();
  void closeServer();
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);

await workerRun;
await closeServer();

db.close();
logger.info("application shutdown complete");

function closeServer(): Promise<void> {
  if (closeServerPromise) {
    return closeServerPromise;
  }

  closeServerPromise = new Promise((resolve) => {
    if (!server.listening) {
      resolve();
      return;
    }

    server.close((error) => {
      if (error) {
        logger.error({ error: toSafeError(error) }, "error while closing http server");
        process.exitCode = 1;
      }
      resolve();
    });
  });

  return closeServerPromise;
}
