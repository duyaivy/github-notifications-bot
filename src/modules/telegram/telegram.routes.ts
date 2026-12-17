import { createHash, timingSafeEqual } from "node:crypto";
import express from "express";
import { z } from "zod";
import { logger } from "../../common/logger.js";
import { botInfo, TelegramApiError, topicsDisabled, type TelegramClient } from "./telegram.api.js";
import { limitText } from "./telegram.formatter.js";
import type { TelegramRepository } from "./telegram.repository.js";

const positiveId = z.number().int().safe().positive();
const user = z.object({
  id: positiveId,
  is_bot: z.boolean().optional(),
  first_name: z.string().optional(),
  username: z.string().optional()
});
const message = z.object({ message_id: positiveId, chat: z.object({ id: z.number().int().safe(), type: z.string() }) });
const update = z.object({
  update_id: z.number().int().safe().nonnegative(),
  message: message.extend({ from: user.optional(), text: z.string().optional() }).optional(),
  callback_query: z.object({
    id: z.string().min(1).max(128), from: user, message: message.optional(), data: z.string().max(64).optional()
  }).optional()
});

const inviteRequired = "Bạn cần link mời từ quản trị viên để nhận thông báo.";
const inviteInvalid = "Link mời đã hết hiệu lực. Hãy nhờ quản trị viên gửi link mới nhé.";
const adminBack = ["⬅️ Quản trị", "a:home"] as const;
const pageSize = 12;
const subscriberPageSize = 8;
type Button = readonly [label: string, target: string | URL];

export function createTelegramRoutes(
  repository: TelegramRepository, client: TelegramClient, config: { adminId: number; secret: string }
) {
  const router = express.Router();
  const expectedSecret = hash(config.secret);
  const parseJson = express.json({ limit: "256kb" });
  let recentBot: { data: z.infer<typeof botInfo>; expiresAt: number } | undefined;

  router.post("/webhooks/telegram", (req, res) => {
    const secret = req.get("X-Telegram-Bot-Api-Secret-Token");
    if (!secret || !timingSafeEqual(hash(secret), expectedSecret)) {
      res.status(401).json({ error: "Không thể xác thực yêu cầu Telegram." });
      return;
    }
    parseJson(req, res, (error?: unknown) => {
      const parsed = error ? null : update.safeParse(req.body);
      if (!parsed?.success) {
        res.status(400).json({ error: "Cập nhật Telegram không hợp lệ." });
        return;
      }
      void handleUpdate(parsed.data).then(
        () => res.sendStatus(200),
        (failure: unknown) => {
          logger.warn({ status: failure instanceof TelegramApiError ? failure.status : undefined }, "telegram update failed");
          if (failure instanceof TelegramApiError && !failure.retryable) res.sendStatus(200);
          else res.status(503).json({ error: "Tạm thời chưa xử lý được cập nhật Telegram." });
        }
      );
    });
  });

  async function handleUpdate(input: z.infer<typeof update>) {
    const callback = input.callback_query;
    const msg = callback ? callback.message : input.message;
    const from = callback ? callback.from : input.message?.from;
    if (!from || from.is_bot || msg?.chat.type !== "private" || msg.chat.id !== from.id) return;
    const chatId = from.id;
    const isAdmin = chatId === config.adminId;
    const displayName = limitText(from.username ? `@${from.username}` : from.first_name ?? "", 100);

    if (callback) {
      const adminAction = callback.data?.startsWith("a:");
      const forbidden = adminAction && !isAdmin;
      try {
        await client.call("answerCallbackQuery", {
          callback_query_id: callback.id,
          ...(forbidden ? { text: "Chỉ quản trị viên mới có quyền thực hiện thao tác này.", show_alert: true } : {})
        });
      } catch (error) {
        // A callback can expire before Telegram redelivers the update.
        if (!(error instanceof TelegramApiError && error.status === 400)) throw error;
      }
      if (forbidden || !callback.data) return;
      const [area, action, id, value, version] = callback.data.split(":");
      if (area === "a" && isAdmin) {
        await adminActionMenu(chatId, msg.message_id, callback.id, action, id, value, version);
      } else if (area === "s") {
        await repository.unblock(chatId);
        await subscriberAction(chatId, msg.message_id, callback.id, action, id, value, version);
      }
      return;
    }

    const start = input.message?.text?.trim().match(/^\/start(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]+))?$/);
    if (!start) return;
    const token = start[1];
    if (token !== undefined) {
      const redeemed = /^[A-Za-z0-9_-]{32}$/.test(token) && await repository.redeem(token, chatId, displayName);
      if (!redeemed) await menu(chatId, undefined, inviteInvalid);
      else await subscriberMenu(chatId, undefined, 0, inviteInvalid);
    } else if (isAdmin) {
      await adminHome(chatId);
    } else {
      await repository.unblock(chatId);
      await subscriberMenu(chatId, undefined, 0);
    }
  }

  async function adminActionMenu(
    chatId: number, messageId: number, callbackId: string, action?: string, id?: string, value?: string, state?: string
  ) {
    switch (action) {
      case "new":
        await repository.refreshSources();
        await picker(chatId, messageId, await repository.createDraft(chatId), 0);
        return;
      case "pick":
        await picker(chatId, messageId, number(id), number(value));
        return;
      case "select":
        if (state !== "0" && state !== "1") return;
        await picker(chatId, messageId, number(id), 0, { id: number(value), enabled: state === "1", callbackId });
        return;
      case "issue": {
        const bot = await getBotInfo();
        if (!bot) throw new TelegramApiError(0, "uncertain");
        const token = await repository.issueInvite(chatId, number(id));
        if (!token) {
          await picker(chatId, messageId, number(id), 0, undefined, "Không thể tạo link. Hãy kiểm tra lại các nguồn đã chọn.");
          return;
        }
        const warning = bot.has_topics_enabled === true ? "" : `\n\n${topicsDisabled}`;
        await menu(chatId, messageId,
          `Gửi link riêng này cho người bạn muốn mời:\nhttps://t.me/${bot.username}?start=${token}\n\nLink có hiệu lực 24 giờ và chỉ một tài khoản có thể dùng.${warning}`,
          [adminBack]);
        return;
      }
      case "cancel": {
        const canceled = await repository.cancelInvite(chatId, number(id), callbackId);
        await inviteList(chatId, messageId, 0, canceled ? "Đã hủy link mời." : "Link mời không còn mở.");
        return;
      }
      case "invites":
        await inviteList(chatId, messageId, number(id));
        return;
      case "revoke": {
        const revoked = await repository.revoke(number(id), callbackId);
        await participantList(chatId, messageId, 0, revoked ? "Đã thu hồi quyền nhận thông báo." : "Người này hiện không có quyền nhận thông báo.");
        return;
      }
      case "people":
        await participantList(chatId, messageId, number(id));
        return;
      case "home":
        await adminHome(chatId, messageId);
    }
  }

  async function fetchBotInfo() {
    const bot = botInfo.safeParse(await client.call("getMe", {}));
    if (!bot.success) return;
    recentBot = { data: bot.data, expiresAt: Date.now() + 30_000 };
    return bot.data;
  }

  async function getBotInfo() {
    return recentBot && recentBot.expiresAt > Date.now() ? recentBot.data : fetchBotInfo();
  }

  async function adminHome(chatId: number, messageId?: number) {
    const [issues, bot] = await Promise.all([repository.setupProblems(), fetchBotInfo()]);
    const showSetup = bot ? !bot.has_topics_enabled : issues.has("disabled");
    const warnings = [
      showSetup && topicsDisabled,
      (issues.has("uncertain") || issues.has("creating")) &&
        "Có chủ đề chưa xác nhận tạo thành công. Hãy kiểm tra chat của người nhận trước khi khôi phục liên kết chủ đề."
    ].filter(Boolean);
    await menu(chatId, messageId, ["Quản trị thông báo", ...warnings].join("\n\n"), [
      ["Tạo link mời", "a:new"], ["Link mời đang mở", "a:invites:0"], ["Người đã tham gia", "a:people:0"],
      ["Đăng ký của tôi", "s:page:0"]
    ]);
  }

  async function picker(
    chatId: number, messageId: number, draft: number, page: number,
    change?: { id: number; enabled: boolean; callbackId: string }, status?: string
  ) {
    if (change) {
      await repository.selectSource(chatId, draft, change.id, change.enabled, change.callbackId);
    }
    const sources = await repository.draftSources(chatId, draft);
    if (!sources.length) {
      await menu(chatId, messageId, "Phiên chọn nguồn đã kết thúc. Mở mục quản trị để tạo link mới.", [adminBack]);
      return;
    }
    const changedIndex = change ? sources.findIndex((source) => source.id === change.id) : -1;
    if (changedIndex >= 0) page = Math.floor(changedIndex / pageSize);
    const buttons = paginate(sources.map(({ id, label, selected }): Button => [
      `${selected ? "✅" : "⬜"} ${label}`, `a:select:${draft}:${id}:${selected ? 0 : 1}`
    ]), page, `a:pick:${draft}`);
    const visibleSelected = sources.filter(({ selected }) => selected).length;
    await menu(chatId, messageId, `${status ? status + "\n\n" : ""}Chọn nguồn cho link mời. Đã chọn: ${visibleSelected}.`, [
      ...buttons, ...(visibleSelected ? [["Tạo link", `a:issue:${draft}`] as const] : []), adminBack
    ]);
  }

  async function inviteList(chatId: number, messageId: number, page: number, status?: string) {
    const invites = await repository.openInvites(chatId);
    const buttons = paginate(invites.map(({ id, labels }) => [`Hủy #${id} · ${labels}`, `a:cancel:${id}`]), page, "a:invites");
    await menu(chatId, messageId, [status, invites.length ? "Link mời đang mở" : "Hiện không có link mời đang mở."]
      .filter(Boolean).join("\n\n"), [...buttons, adminBack]);
  }

  async function participantList(chatId: number, messageId: number, page: number, status?: string) {
    const people = await repository.participants();
    const buttons = paginate(people.map(({ id, name }) => [
      `Thu hồi · ${name ? `${name} (${id})` : id}`, `a:revoke:${id}`
    ]), page, "a:people");
    await menu(chatId, messageId, [status, people.length ? "Người đã tham gia" : "Hiện chưa có người được cấp quyền."]
      .filter(Boolean).join("\n\n"), [...buttons, adminBack]);
  }

  async function subscriberAction(
    chatId: number, messageId: number, callbackId: string, action?: string, id?: string, value?: string, version?: string
  ) {
    switch (action) {
      case "topics":
        await topicMenu(chatId, messageId, number(id));
        return;
      case "save": {
        const saved = await repository.confirmSubscriptions(chatId, number(id));
        await subscriberMenu(chatId, messageId, 0, inviteRequired, {
          status: saved ? "Đã lưu lựa chọn." : "Lựa chọn đã thay đổi. Hãy xem lại và xác nhận."
        });
        return;
      }
      case "choose":
        if (value !== "0" && value !== "1") return;
        await repository.stageSubscription(chatId, number(id), number(version), value === "1", callbackId);
        await subscriberMenu(chatId, messageId, 0, inviteRequired, { changedSource: number(id) });
        return;
      case "clear":
        await repository.stageAllOff(chatId, number(id));
        break;
    }
    await subscriberMenu(chatId, messageId, action === "page" ? number(id) : 0);
  }

  async function subscriberMenu(
    chatId: number, messageId: number | undefined, page: number, empty = inviteRequired,
    feedback?: { changedSource?: number; status?: string }
  ) {
    const sources = await repository.subscriptions(chatId);
    const changedIndex = feedback?.changedSource === undefined ? -1 : sources.findIndex(({ id }) => id === feedback.changedSource);
    if (changedIndex >= 0) page = Math.floor(changedIndex / subscriberPageSize);
    const buttons = paginate(sources.map(({ id, label, selected, version }) => [
      `${selected ? "✅" : "⬜"} ${label}`, `s:choose:${id}:${selected ? 0 : 1}:${version}`
    ]), page, "s:page", subscriberPageSize);
    const revision = sources[0]?.revision;
    if (revision !== undefined) buttons.push(
      ["💾 Xác nhận", `s:save:${revision}`], ["📂 Xem chủ đề", "s:topics:0"], ["🔕 Tắt tất cả", `s:clear:${revision}`]
    );
    if (chatId === config.adminId) buttons.push(adminBack);
    const pending = sources.some(({ selected, enabled }) => selected !== enabled);
    const text = [
      "🔔 Chọn nguồn thông báo",
      feedback?.status ?? (pending ? "Bạn có thay đổi chưa lưu." : ""),
      "Bấm Xác nhận để lưu. Gõ /start để đổi lựa chọn sau này."
    ].filter(Boolean).join("\n\n");
    await menu(chatId, messageId, sources.length ? text : empty, buttons);
  }

  async function topicMenu(chatId: number, messageId: number, page: number) {
    const sources = await repository.subscriptions(chatId);
    if (!sources.length) {
      await menu(chatId, messageId, inviteRequired, chatId === config.adminId ? [adminBack] : []);
      return;
    }
    const topics = sources.filter(({ topicId }) => topicId !== null);
    const back = ["⬅️ Đổi lựa chọn", "s:page:0"] as const;
    if (!topics.length) {
      await menu(chatId, messageId, "Chủ đề sẽ xuất hiện sau khi bạn nhận thông báo đầu tiên từ nguồn đã bật.", [back]);
      return;
    }
    const bot = await getBotInfo();
    if (!bot) throw new TelegramApiError(0, "uncertain");
    const buttons = paginate(topics.map(({ label, topicId }): Button => [
      label, new URL(`https://t.me/${bot.username}/${topicId}`)
    ]), page, "s:topics", subscriberPageSize);
    await menu(chatId, messageId, "📂 Chủ đề của bạn\n\nBấm vào một nguồn để mở chủ đề đã có.", [...buttons, back]);
  }

  async function menu(chatId: number, messageId: number | undefined, text: string, buttons: Button[] = []) {
    const body = {
      chat_id: chatId, text, link_preview_options: { is_disabled: true },
      reply_markup: { inline_keyboard: buttons.map(([label, target]) => [{
        text: limitText(label, 100), ...(target instanceof URL ? { url: target.href } : { callback_data: target })
      }]) }
    };
    if (messageId !== undefined) {
      try {
        await client.call("editMessageText", { ...body, message_id: messageId });
        return;
      } catch (error) {
        if (!(error instanceof TelegramApiError)) throw error;
        if (error.kind === "unchanged") return;
        if (error.kind !== "edit_unavailable") throw error;
      }
    }
    await client.call("sendMessage", body);
  }

  return router;
}

function hash(value: string) {
  return createHash("sha256").update(value).digest();
}

function number(value: string | undefined) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

function paginate(buttons: Button[], requested: number, prefix: string, size = pageSize) {
  const last = Math.max(0, Math.ceil(buttons.length / size) - 1);
  const page = Math.min(requested, last);
  const visible = buttons.slice(page * size, (page + 1) * size);
  if (page > 0) visible.push(["◀️ Trang trước", `${prefix}:${page - 1}`]);
  if (page < last) visible.push(["Trang sau ▶️", `${prefix}:${page + 1}`]);
  return visible;
}
