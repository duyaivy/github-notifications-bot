import { managedThreadKey } from "../agent-thread/agent-thread.types.js";
import { agentDisplayName } from "../notification/notification.formatter.js";
import type { NotificationPayload } from "../notification/notification.types.js";

const pushLabels = {
  created: "Đã tạo nhánh",
  deleted: "Đã xóa nhánh",
  forced: "Đã đẩy cưỡng bức",
  pushed: "Đã đẩy thay đổi"
};

const workflowLabels: ReadonlyMap<string, string> = new Map([
  ["success", "Thành công"], ["failure", "Thất bại"], ["cancelled", "Đã hủy"],
  ["timed_out", "Hết thời gian"], ["skipped", "Đã bỏ qua"], ["neutral", "Trung lập"],
  ["action_required", "Cần thao tác"], ["stale", "Đã quá hạn"], ["startup_failure", "Lỗi khởi chạy"]
]);

const agentLabels = {
  completed: "Đã hoàn thành",
  needs_approval: "Đang chờ phê duyệt",
  error: "Lỗi hoặc bị chặn",
  info: "Cập nhật tiến độ"
};

export interface TelegramEvent {
  sourceKey: string;
  text: string;
  url: string | null;
  workflowKey?: string;
}

export function limitText(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";
}

function webLink(raw: string | null | undefined): string | null {
  if (!raw || raw.length > 2048) return null;
  try {
    const url = new URL(raw);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && url.href.length <= 2048
      ? url.href : null;
  } catch {
    return null;
  }
}

export function formatTelegramEvent(payload: NotificationPayload): TelegramEvent | undefined {
  if (payload.type === "agent.notification") {
    const sourceKey = payload.destination ? managedThreadKey(payload.destination.id) : `agent:${payload.agent}`;
    const name = payload.destination ? `Luồng ${payload.destination.threadName}` : agentDisplayName(payload.agent);
    const text = [
      `AI · ${limitText(name, 150)}`, agentLabels[payload.status], limitText(payload.title, 500),
      payload.task && `Công việc: ${limitText(payload.task, 350)}`,
      payload.summary && limitText(payload.summary, 2200),
      payload.actionNeeded && `Cần thực hiện: ${limitText(payload.actionNeeded, 700)}`
    ].filter(Boolean).join("\n");
    return { sourceKey, text: limitText(text, 4096), url: webLink(payload.url) };
  }

  if (payload.type === "github.workflow_job") return;
  const sourceKey = `github:${payload.repository.owner}/${payload.repository.name}`.toLowerCase();
  const source = `GitHub · ${limitText(payload.repository.fullName, 200)}`;
  if (payload.type === "github.workflow_run") {
    const run = payload.workflow;
    if (run.status !== "completed") return;
    const attempt = run.runAttempt ?? 1;
    const text = [
      source, `Quy trình: ${limitText(run.name, 400)}`,
      `Kết quả: ${workflowLabels.get(run.conclusion ?? "") ?? "Đã hoàn thành"}`,
      `Lượt chạy #${run.runNumber} (ID ${run.id}) · Lần thử ${attempt}`,
      run.branch && `Nhánh: ${limitText(run.branch, 250)}`,
      `Commit: ${limitText(run.headSha, 100)}`, `Người chạy: ${limitText(run.actor, 150)}`
    ].filter(Boolean).join("\n");
    return { sourceKey, text, url: webLink(run.url), workflowKey: JSON.stringify([sourceKey, run.id, attempt]) };
  }

  const text = [
    source, pushLabels[payload.action], `Nhánh: ${limitText(payload.branch, 250)}`,
    `Người đẩy: ${limitText(payload.pusher, 150)} · ${payload.commits.length} commit`,
    ...payload.commits.slice(0, 5).map((commit) =>
      `• ${commit.shortId} ${limitText(commit.message.split(/\r?\n/, 1)[0] ?? "", 200)}`)
  ].join("\n");
  return { sourceKey, text, url: webLink(payload.compareUrl) ?? webLink(payload.commits.at(-1)?.url) };
}
