import { z } from "zod";
import { AppError } from "../../common/errors.js";
import { logger } from "../../common/logger.js";
import type { DatabaseClient } from "../../database/connection.js";
import type { QueueJob, TelegramNotificationJob } from "../queue/queue.types.js";
import { botInfo, TelegramApiError, type TelegramClient } from "./telegram.api.js";
import { limitText } from "./telegram.formatter.js";

const topicResult = z.object({ message_thread_id: z.number().int().safe().positive() });
const uncertainTopic = "Chưa xác nhận được chủ đề Telegram. Hãy kiểm tra liên kết chủ đề trước khi gửi lại.";

export class TelegramDeferred extends Error {
  public constructor(public readonly availableAt: number) {
    super("Telegram sẽ gửi sau để giữ giới hạn nhắn tin.");
  }
}

export class TelegramDelivery {
  public constructor(private readonly db: DatabaseClient, private readonly client: TelegramClient) {}

  public async process(job: QueueJob, payload: TelegramNotificationJob, complete: () => Promise<void>) {
    const { chatId, sourceId } = payload;
    if (!await this.eligible(job, payload)) return complete();

    const now = Date.now();
    const leaseUntil = now + 45_000;
    const lock = await this.db.execute({
      sql: "UPDATE telegram_chats SET send_after = ? WHERE chat_id = ? AND blocked = 0 AND send_after <= ?",
      args: [leaseUntil, chatId, now]
    });
    if (!lock.rowsAffected) {
      const current = await this.eligible(job, payload);
      if (!current) return complete();
      throw new TelegramDeferred(Math.max(Date.now() + 100, Number(current.send_after)));
    }

    let delay = 1100;
    try {
      await this.deliver(job, payload);
      await complete();
    } catch (error) {
      if (error instanceof TelegramApiError) {
        if (error.status === 429) delay = Math.max(delay, error.retryAfterMs ?? 1000);
        if (error.status === 403) {
          await this.db.batch([
            { sql: "UPDATE telegram_chats SET blocked = 1 WHERE chat_id = ?", args: [chatId] },
            { sql: "UPDATE telegram_subscriptions SET version = version + 1 WHERE chat_id = ? AND enabled = 1", args: [chatId] }
          ], "write");
        }
        if (error.kind === "topics_disabled") await this.topicState(chatId, sourceId, "disabled");
      }
      throw error;
    } finally {
      await this.db.execute({
        sql: "UPDATE telegram_chats SET send_after = ? WHERE chat_id = ? AND send_after = ?",
        args: [Date.now() + delay, chatId, leaseUntil]
      }).catch(() => logger.warn("telegram chat rate lease could not be released"));
    }
  }

  private async deliver(job: QueueJob, payload: TelegramNotificationJob) {
    const { chatId, sourceId, version, text, url } = payload;
    const initial = await this.eligible(job, payload);
    if (!initial) return;
    let topicId = Number(initial.topic_id);
    if (!topicId) {
      if (initial.topic_state === "creating" || initial.topic_state === "uncertain") {
        throw new AppError(uncertainTopic);
      }
      const provisioning = await this.db.execute({
        sql: `UPDATE telegram_subscriptions SET topic_state = 'creating'
              WHERE chat_id = ? AND source_id = ? AND version = ? AND granted = 1 AND enabled = 1
                AND topic_id IS NULL AND (topic_state IS NULL OR topic_state = 'disabled')`,
        args: [chatId, sourceId, version]
      });
      if (!provisioning.rowsAffected) return;

      try {
        const result = topicResult.safeParse(await this.client.call("createForumTopic", {
          chat_id: chatId, name: limitText(String(initial.label).replace(/[\r\n\t]/g, " "), 128)
        }));
        if (!result.success) throw new TelegramApiError(0, "uncertain");
        topicId = result.data.message_thread_id;
      } catch (error) {
        if (error instanceof TelegramApiError && error.kind !== "uncertain") {
          if (error.kind !== "topics_disabled") await this.topicState(chatId, sourceId, null);
          throw error;
        }
        await this.topicState(chatId, sourceId, "uncertain");
        throw new AppError(uncertainTopic);
      }
      await this.db.execute({
        sql: `UPDATE telegram_subscriptions SET topic_id = ?, topic_state = NULL
              WHERE chat_id = ? AND source_id = ? AND topic_state = 'creating'`,
        args: [topicId, chatId, sourceId]
      });
    }

    const binding = await this.eligible(job, payload);
    if (!binding || Number(binding.topic_id) !== topicId) return;
    try {
      await this.client.call("sendMessage", {
        chat_id: chatId, message_thread_id: topicId, text, link_preview_options: { is_disabled: true },
        ...(url ? { reply_markup: { inline_keyboard: [[{ text: "Xem chi tiết", url }]] } } : {})
      });
    } catch (error) {
      if (error instanceof TelegramApiError && error.kind === "missing_topic") {
        const bot = botInfo.safeParse(await this.client.call("getMe", {}));
        if (!bot.success) throw new TelegramApiError(0, "uncertain");
        if (!bot.data.has_topics_enabled) throw new TelegramApiError(400, "topics_disabled");
        await this.db.execute({
          sql: `UPDATE telegram_subscriptions SET topic_id = NULL, topic_state = NULL
                WHERE chat_id = ? AND source_id = ? AND topic_id = ?`,
          args: [chatId, sourceId, topicId]
        });
      }
      throw error;
    }
  }

  private async eligible(job: QueueJob, { chatId, sourceId, version }: TelegramNotificationJob) {
    const { rows } = await this.db.execute({
      sql: `SELECT p.topic_id, p.topic_state, COALESCE('AI · Luồng ' || d.name, s.label) AS label, c.send_after
            FROM telegram_subscriptions p JOIN telegram_sources s ON s.id = p.source_id
            JOIN telegram_chats c ON c.chat_id = p.chat_id
            LEFT JOIN managed_destinations d ON s.source_key = 'managed:' || d.id
            WHERE p.chat_id = ? AND p.source_id = ? AND p.version = ? AND p.granted = 1 AND p.enabled = 1 AND c.blocked = 0
              AND EXISTS (SELECT 1 FROM notification_jobs WHERE id = ? AND status = 'processing'
                          AND locked_by = ? AND locked_at = ?)`,
      args: [chatId, sourceId, version, job.id, job.lockedBy, job.lockedAt]
    });
    return rows[0];
  }

  private async topicState(chatId: number, sourceId: number, state: "disabled" | "uncertain" | null) {
    await this.db.execute({
      sql: "UPDATE telegram_subscriptions SET topic_state = ? WHERE chat_id = ? AND source_id = ?",
      args: [state, chatId, sourceId]
    });
  }
}
