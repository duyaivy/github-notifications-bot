import type { InStatement, ResultSet } from "@libsql/client";
import type { DatabaseClient } from "../../database/connection.js";
import type { EnqueueNotificationJobInput, QueueJob, QueueJobStatus, QueuePayload } from "./queue.types.js";
import type { TelegramEvent } from "../telegram/telegram.formatter.js";

export interface DatabaseExecutor {
  execute(stmt: InStatement): Promise<ResultSet>;
}

interface QueueJobRow {
  id: number;
  type: QueuePayload["type"];
  payload_json: string;
  status: QueueJobStatus;
  attempts: number;
  max_attempts: number;
  last_error: string | null;
  available_at: string;
  locked_at: string | null;
  locked_by: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

function nowIso(): string {
  return new Date().toISOString();
}

function mapJob(row: QueueJobRow): QueueJob {
  return {
    id: row.id,
    type: row.type,
    payload: JSON.parse(row.payload_json) as QueuePayload,
    status: row.status,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    lastError: row.last_error,
    availableAt: row.available_at,
    lockedAt: row.locked_at,
    lockedBy: row.locked_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at
  };
}

export class QueueRepository {
  public constructor(private readonly db: DatabaseClient) {}

  public async enqueue(input: EnqueueNotificationJobInput, executor?: DatabaseExecutor, telegram?: TelegramEvent): Promise<number> {
    const now = nowIso();
    const discord = {
      sql: `
        INSERT INTO notification_jobs (type, payload_json, status, attempts, max_attempts, available_at, created_at, updated_at)
        VALUES (?, ?, 'pending', 0, ?, ?, ?, ?)
      `,
      args: [input.type, JSON.stringify(input.payload), input.maxAttempts, input.availableAt, now, now]
    };
    if (!telegram) return Number((await (executor ?? this.db).execute(discord)).lastInsertRowid);

    const fanout = {
      sql: `
        INSERT INTO notification_jobs (type, payload_json, status, attempts, max_attempts, available_at,
                                       created_at, updated_at, telegram_dedupe_key)
        SELECT 'telegram.notification', json_object(
          'type', 'telegram.notification', 'chatId', p.chat_id, 'sourceId', p.source_id, 'version', p.version,
          'text', ?, 'url', ?, 'parseMode', ?, 'workflow', json(?)
        ), 'pending', 0, ?, ?, ?, ?, CASE WHEN ? IS NOT NULL THEN json_array(?, p.chat_id) END
        FROM telegram_sources s JOIN telegram_subscriptions p ON p.source_id = s.id
        JOIN telegram_chats c ON c.chat_id = p.chat_id
        WHERE s.source_key = ? AND p.granted = 1 AND p.enabled = 1 AND c.blocked = 0
        ON CONFLICT DO NOTHING
      `,
      args: [telegram.text, telegram.url, telegram.parseMode ?? null, telegram.workflow ? JSON.stringify(telegram.workflow) : null,
        input.maxAttempts, input.availableAt, now, now,
        telegram.workflowKey ?? null, telegram.workflowKey ?? null, telegram.sourceKey]
    };
    if (!executor) {
      const [result] = await this.db.batch([discord, fanout], "write");
      return Number(result?.lastInsertRowid);
    }
    const result = await executor.execute(discord);
    await executor.execute(fanout);
    return Number(result.lastInsertRowid);
  }

  public async claimAvailable(limit: number, workerId: string, now = nowIso(), telegramEnabled = false): Promise<QueueJob[]> {
    const transaction = await this.db.transaction("write");
    try {
      const rows = await transaction.execute({
        sql: `
          SELECT id
          FROM notification_jobs
          WHERE status = 'pending' AND available_at <= ? AND (? OR type <> 'telegram.notification')
          ORDER BY available_at ASC, created_at ASC
          LIMIT ?
        `,
        args: [now, telegramEnabled ? 1 : 0, limit]
      });

      if (rows.rows.length === 0) {
        await transaction.commit();
        return [];
      }

      const ids = rows.rows.map((row) => Number(row.id));
      const placeholders = ids.map(() => "?").join(",");
      await transaction.execute({
        sql: `
          UPDATE notification_jobs
          SET status = 'processing', locked_at = ?, locked_by = ?, updated_at = ?
          WHERE status = 'pending' AND id IN (${placeholders})
        `,
        args: [now, workerId, now, ...ids]
      });

      const claimedRows = await transaction.execute({
        sql: `
          SELECT id, type, payload_json, status, attempts, max_attempts, last_error, available_at,
                 locked_at, locked_by, created_at, updated_at, completed_at
          FROM notification_jobs
          WHERE locked_by = ? AND locked_at = ? AND status = 'processing'
          ORDER BY available_at ASC, created_at ASC
        `,
        args: [workerId, now]
      });

      await transaction.commit();
      return claimedRows.rows.map((row) => mapJob(toQueueJobRow(row)));
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
  }

  public async markCompleted(job: QueueJob): Promise<void> {
    const now = nowIso();
    await this.db.execute({
      sql: `
        UPDATE notification_jobs
        SET status = 'completed', completed_at = ?, locked_at = NULL, locked_by = NULL, updated_at = ?
        WHERE id = ? AND status = 'processing' AND locked_by = ? AND locked_at = ?
      `,
      args: [now, now, job.id, job.lockedBy, job.lockedAt]
    });
  }

  public async markRetry(job: QueueJob, errorMessage: string, availableAt: string): Promise<void> {
    const now = nowIso();
    await this.db.execute({
      sql: `
        UPDATE notification_jobs
        SET status = 'pending',
            attempts = attempts + 1,
            last_error = ?,
            available_at = ?,
            locked_at = NULL,
            locked_by = NULL,
            updated_at = ?
        WHERE id = ? AND status = 'processing' AND locked_by = ? AND locked_at = ?
      `,
      args: [errorMessage, availableAt, now, job.id, job.lockedBy, job.lockedAt]
    });
  }

  public async markDeferred(job: QueueJob, availableAt: string): Promise<void> {
    await this.db.execute({
      sql: `UPDATE notification_jobs SET status = 'pending', available_at = ?, updated_at = ?, locked_at = NULL, locked_by = NULL
            WHERE id = ? AND status = 'processing' AND locked_by = ? AND locked_at = ?`,
      args: [availableAt, nowIso(), job.id, job.lockedBy, job.lockedAt]
    });
  }

  public async markFailed(job: QueueJob, errorMessage: string): Promise<void> {
    const now = nowIso();
    await this.db.execute({
      sql: `
        UPDATE notification_jobs
        SET status = 'failed',
            attempts = attempts + 1,
            last_error = ?,
            locked_at = NULL,
            locked_by = NULL,
            updated_at = ?
        WHERE id = ? AND status = 'processing' AND locked_by = ? AND locked_at = ?
      `,
      args: [errorMessage, now, job.id, job.lockedBy, job.lockedAt]
    });
  }

  public async recoverStaleProcessing(staleBefore: string, availableAt: string): Promise<number> {
    const now = nowIso();
    const result = await this.db.execute({
      sql: `
        UPDATE notification_jobs
        SET status = CASE WHEN attempts < max_attempts THEN 'pending' ELSE 'failed' END,
            available_at = CASE WHEN attempts < max_attempts THEN ? ELSE available_at END,
            last_error = COALESCE(last_error, 'Recovered stale processing job'),
            locked_at = NULL,
            locked_by = NULL,
            updated_at = ?
        WHERE status = 'processing' AND locked_at IS NOT NULL AND locked_at <= ?
      `,
      args: [availableAt, now, staleBefore]
    });

    return result.rowsAffected;
  }
}

function toQueueJobRow(row: ResultSet["rows"][number]): QueueJobRow {
  return {
    id: Number(row.id),
    type: String(row.type) as QueuePayload["type"],
    payload_json: String(row.payload_json),
    status: String(row.status) as QueueJobStatus,
    attempts: Number(row.attempts),
    max_attempts: Number(row.max_attempts),
    last_error: row.last_error === null ? null : String(row.last_error),
    available_at: String(row.available_at),
    locked_at: row.locked_at === null ? null : String(row.locked_at),
    locked_by: row.locked_by === null ? null : String(row.locked_by),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    completed_at: row.completed_at === null ? null : String(row.completed_at)
  };
}
