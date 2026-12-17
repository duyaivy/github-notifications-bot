import { z } from "zod";
import { AppError } from "../../common/errors.js";
import { env } from "../../config/env.js";

export interface TelegramClient {
  call(method: string, body: Record<string, unknown>): Promise<unknown>;
}

export const botInfo = z.object({
  username: z.string().regex(/^[A-Za-z0-9_]{5,32}$/),
  has_topics_enabled: z.boolean().optional()
});

export function telegramConfig() {
  const { TELEGRAM_BOT_TOKEN: token, TELEGRAM_WEBHOOK_SECRET: secret, TELEGRAM_ADMIN_USER_ID: adminId } = env;
  return token && secret && adminId ? { token, secret, adminId: Number(adminId) } : undefined;
}

export const topicsDisabled = "Chưa bật chủ đề trong chat riêng. Hãy mở @BotFather, chọn bot và bật Topics trong Bot Settings.";

type TelegramErrorKind = "api" | "uncertain" | "missing_topic" | "topics_disabled" | "unchanged" | "edit_unavailable";

export class TelegramApiError extends AppError {
  public constructor(
    public readonly status: number,
    public readonly kind: TelegramErrorKind = "api",
    public readonly retryAfterMs?: number
  ) {
    super(kind === "topics_disabled" ? topicsDisabled : kind === "uncertain" ? "Kết quả yêu cầu Telegram chưa xác định."
      : status === 403 ? "Người nhận đã chặn bot hoặc bot không thể nhắn tin." : `Telegram từ chối yêu cầu (HTTP ${status}).`,
    { retryable: kind === "uncertain" || kind === "missing_topic" || status === 429 || status >= 500 });
  }
}

const responseSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), result: z.unknown() }),
  z.object({
    ok: z.literal(false),
    error_code: z.number().int(),
    description: z.string().optional(),
    parameters: z.object({ retry_after: z.number().int().positive().max(2_147_483_647).optional() }).optional()
  })
]);

export function createTelegramClient(token: string): TelegramClient {
  return {
    async call(method, body) {
      let response: Response;
      let data: unknown;
      try {
        response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(10_000),
          redirect: "error"
        });
        data = await response.json();
      } catch {
        throw new TelegramApiError(0, "uncertain");
      }

      const parsed = responseSchema.safeParse(data);
      if (!parsed.success) throw new TelegramApiError(response.status, "uncertain");
      if (parsed.data.ok && response.ok) return parsed.data.result;
      if (parsed.data.ok) throw new TelegramApiError(response.status, "uncertain");

      const { error_code: status, description = "", parameters } = parsed.data;
      throw new TelegramApiError(status, classifyError(status, description), parameters?.retry_after
        ? parameters.retry_after * 1000 : undefined);
    }
  };
}

function classifyError(status: number, description: string): TelegramErrorKind {
  if (status >= 500) return "uncertain";
  if (status !== 400) return "api";
  if (/message thread not found|forum topic not found|\bTOPIC_(DELETED|NOT_FOUND)\b/i.test(description)) return "missing_topic";
  if (/not a forum|topics? (mode )?(is |are )?(disabled|not enabled)|\bTOPICS?(?:_MODE)?_DISABLED\b/i.test(description)) {
    return "topics_disabled";
  }
  if (/message is not modified/i.test(description)) return "unchanged";
  if (/message to edit not found|message can't be edited/i.test(description)) return "edit_unavailable";
  return "api";
}
