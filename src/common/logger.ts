import pino from "pino";
import { env } from "../config/env.js";

const loggerOptions: pino.LoggerOptions = {
  level: env.LOG_LEVEL,
  redact: {
    paths: ["authorization", "headers.authorization", "headers.cookie", "DISCORD_BOT_TOKEN", "GITHUB_WEBHOOK_SECRET",
      "TELEGRAM_BOT_TOKEN", "TELEGRAM_WEBHOOK_SECRET", "headers[\"x-telegram-bot-api-secret-token\"]",
      "AGENT_API_TOKENS", "DASHBOARD_OWNER_PASSWORD_HASH", "DASHBOARD_KEY_PEPPER", "password", "body.password", "body.token"],
    censor: "[redacted]"
  }
};

if (env.NODE_ENV === "development") {
  loggerOptions.transport = {
    target: "pino-pretty",
    options: {
      colorize: true,
      singleLine: true
    }
  };
}

export const logger = pino(loggerOptions);
