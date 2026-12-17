import type { NotificationPayload } from "../notification/notification.types.js";

export interface TelegramNotificationJob {
  type: "telegram.notification";
  chatId: number;
  sourceId: number;
  version: number;
  text: string | null;
  url: string | null;
  parseMode?: "HTML" | null;
  workflow?: { runId: number; attempt: number } | null;
}

export type QueuePayload = NotificationPayload | TelegramNotificationJob;

export type QueueJobStatus = "pending" | "processing" | "completed" | "failed";

export interface QueueJob {
  id: number;
  type: QueuePayload["type"];
  payload: QueuePayload;
  status: QueueJobStatus;
  attempts: number;
  maxAttempts: number;
  lastError: string | null;
  availableAt: string;
  lockedAt: string | null;
  lockedBy: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface EnqueueNotificationJobInput {
  type: NotificationPayload["type"];
  payload: NotificationPayload;
  maxAttempts: number;
  availableAt: string;
}
