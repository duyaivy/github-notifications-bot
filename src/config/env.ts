import "dotenv/config";
import { z } from "zod";

const optionalNonEmptyString = z.preprocess(
  (value) => (value === "" ? undefined : value),
  z.string().min(1).optional()
);

const optionalHttpUrl = z.preprocess(
  (value) => (value === "" ? undefined : value),
  z
    .string()
    .url()
    .refine((value) => value.startsWith("http://") || value.startsWith("https://"), "Must be an http(s) URL")
    .optional()
);

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  HOST: z.string().min(1).default("0.0.0.0"),
  PORT: z.coerce.number().int().positive().default(3000),
  SQLITE_PATH: z.string().min(1).default("./data/app.db"),
  TURSO_DATABASE_URL: optionalNonEmptyString,
  TURSO_AUTH_TOKEN: optionalNonEmptyString,
  GITHUB_WEBHOOK_SECRET: z.string().min(1, "GITHUB_WEBHOOK_SECRET is required"),
  DISCORD_BOT_TOKEN: z.string().min(1, "DISCORD_BOT_TOKEN is required"),
  DISCORD_CHANNEL_ID: z.string().min(1, "DISCORD_CHANNEL_ID is required"),
  DISCORD_GUILD_ID: optionalNonEmptyString,
  DISCORD_AGENT_CHANNEL_ID: optionalNonEmptyString,
  DISCORD_AGENT_CHANNEL_NAME: z.string().min(1).default("ai-notifications"),
  AGENT_API_TOKENS: optionalNonEmptyString,
  PUBLIC_BASE_URL: optionalHttpUrl,
  TELEGRAM_BOT_TOKEN: optionalNonEmptyString,
  TELEGRAM_WEBHOOK_SECRET: optionalNonEmptyString,
  TELEGRAM_ADMIN_USER_ID: optionalNonEmptyString,
  DASHBOARD_OWNER_PASSWORD_HASH: optionalNonEmptyString,
  DASHBOARD_KEY_PEPPER: optionalNonEmptyString,
  OAUTH_OWNER_SECRET: z.preprocess(value => typeof value === "string" ? value.trim() : value, optionalNonEmptyString),
  AGENT_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(60),
  AGENT_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60000),
  WORKER_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(2000),
  WORKER_BATCH_SIZE: z.coerce.number().int().positive().max(100).default(10),
  WORKER_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
  WORKER_STALE_JOB_TIMEOUT_MS: z.coerce.number().int().positive().default(300000),
  GITHUB_TOKEN: optionalNonEmptyString,
  LOG_LEVEL: z.string().min(1).default("info")
}).superRefine((values, context) => {
  const { TELEGRAM_BOT_TOKEN: token, TELEGRAM_WEBHOOK_SECRET: secret, TELEGRAM_ADMIN_USER_ID: adminId } = values;
  if (!token && !secret && !adminId) return;
  if (!token || !/^\d+:[A-Za-z0-9_-]+$/.test(token)) {
    context.addIssue({ code: "custom", path: ["TELEGRAM_BOT_TOKEN"], message: "A valid bot token is required when Telegram is configured" });
  }
  if (!secret || !/^[A-Za-z0-9_-]{1,256}$/.test(secret)) {
    context.addIssue({ code: "custom", path: ["TELEGRAM_WEBHOOK_SECRET"], message: "Use 1–256 characters from A–Z, a–z, 0–9, _ and -" });
  }
  if (!adminId || !/^[1-9]\d*$/.test(adminId) || !Number.isSafeInteger(Number(adminId))) {
    context.addIssue({ code: "custom", path: ["TELEGRAM_ADMIN_USER_ID"], message: "A positive numeric Telegram user ID is required" });
  }
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  const messages = parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
  throw new Error(`Invalid environment configuration: ${messages.join("; ")}`);
}

export const env = parsed.data;
export type Env = typeof env;
