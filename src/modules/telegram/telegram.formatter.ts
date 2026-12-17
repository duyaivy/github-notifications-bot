import { managedThreadKey } from "../agent-thread/agent-thread.types.js";
import { agentDisplayName } from "../notification/notification.formatter.js";
import type { NotificationPayload, WorkflowJobNotification, WorkflowRunNotification } from "../notification/notification.types.js";
import { formatDuration } from "../workflow/workflow.formatter.js";

const pushLabels = {
  created: "Tạo nhánh",
  deleted: "Xóa nhánh",
  forced: "Đẩy cưỡng bức",
  pushed: "Push"
};

const workflowResults: ReadonlyMap<string, readonly [icon: string, label: string]> = new Map([
  ["success", ["✅", "Thành công"]], ["failure", ["❌", "Thất bại"]], ["cancelled", ["⏹", "Đã hủy"]],
  ["timed_out", ["⏰", "Hết thời gian"]], ["skipped", ["⏭", "Đã bỏ qua"]], ["neutral", ["⚪", "Trung lập"]],
  ["action_required", ["⚠️", "Cần thao tác"]], ["stale", ["⚠️", "Đã quá hạn"]],
  ["startup_failure", ["❌", "Lỗi khởi chạy"]]
]);

const agentLabels = {
  completed: "✅ Đã hoàn thành",
  needs_approval: "🟠 Đang chờ phê duyệt",
  error: "❌ Lỗi hoặc bị chặn",
  info: "💬 Cập nhật tiến độ"
};

export interface TelegramEvent {
  sourceKey: string;
  text: string | null;
  url: string | null;
  parseMode?: "HTML";
  workflow?: { runId: number; attempt: number };
  workflowKey?: string;
}

export function limitText(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";
}

function html(text: string, max: number): string {
  return limitText(text, max).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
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

export function formatTelegramEvent(payload: NotificationPayload): TelegramEvent {
  if (payload.type === "agent.notification") {
    const sourceKey = payload.destination ? managedThreadKey(payload.destination.id) : `agent:${payload.agent}`;
    const name = payload.destination ? `Luồng ${payload.destination.threadName}` : agentDisplayName(payload.agent);
    const text = [
      `${agentLabels[payload.status]} · ${html(name, 140)}`,
      `<b>${html(payload.title, 440)}</b>`,
      payload.task && `<b>Công việc</b>  ${html(payload.task, 300)}`,
      payload.summary && `\n${html(payload.summary, 2000)}`,
      payload.actionNeeded && `\n<b>Cần thực hiện</b>\n${html(payload.actionNeeded, 650)}`
    ].filter(Boolean).join("\n");
    return { sourceKey, text, url: webLink(payload.url), parseMode: "HTML" };
  }

  const sourceKey = `github:${payload.repository.owner}/${payload.repository.name}`.toLowerCase();
  if (payload.type === "github.workflow_run" || payload.type === "github.workflow_job") {
    const workflow = payload.type === "github.workflow_run"
      ? { runId: payload.workflow.id, attempt: payload.workflow.runAttempt ?? 1 }
      : { runId: payload.job.runId, attempt: payload.job.runAttempt ?? 1 };
    return {
      sourceKey, workflow, text: null, url: null,
      ...(payload.type === "github.workflow_run" && payload.workflow.status === "completed"
        ? { workflowKey: JSON.stringify([sourceKey, workflow.runId, workflow.attempt]) } : {})
    };
  }

  const text = [
    `⬆️ <b>${pushLabels[payload.action]}</b> · ${payload.commits.length} commit`,
    `<b>${html(payload.repository.fullName, 180)}</b>`,
    `<code>${html(payload.branch, 220)}</code> · ${html(payload.pusher, 100)}`,
    ...payload.commits.slice(0, 5).map((commit, index) =>
      `${index === 0 ? "\n" : ""}<code>${html(commit.shortId, 12)}</code>  ${html(commit.message.split(/\r?\n/, 1)[0] ?? "", 180)}`),
    payload.commits.length > 5 && `<i>+ ${payload.commits.length - 5} commit khác</i>`
  ].filter(Boolean).join("\n");
  return { sourceKey, text, url: webLink(payload.compareUrl) ?? webLink(payload.commits.at(-1)?.url), parseMode: "HTML" };
}

export function formatTelegramWorkflow(
  runEvent: WorkflowRunNotification | undefined, jobEvents: WorkflowJobNotification[], attempt: number
) {
  const jobEvent = jobEvents[0];
  const repo = runEvent?.repository ?? jobEvent?.repository;
  if (!repo) return;
  const run = runEvent?.workflow;
  const fallback = jobEvent?.job;
  const runId = run?.id ?? fallback?.runId;
  const hasStarted = run?.status === "in_progress" || jobEvents.some(({ job }) =>
    job.status === "in_progress" || job.status === "completed");
  const state = run?.status === "completed" ? run.status : hasStarted ? "in_progress" : "queued";
  const [icon, status] = workflowStatus(state, run?.conclusion);
  const branch = run?.branch ?? fallback?.branch;
  const sha = run?.headSha ?? fallback?.headSha;
  const actor = run?.actor ?? jobEvent?.sender;
  const stages = jobEvents.slice(0, 14).map(({ job }) => {
    const [stageIcon, stageStatus] = workflowStatus(job.status, job.conclusion);
    const duration = job.status === "completed" && job.completedAt ? formatDuration(job.startedAt, job.completedAt) : "";
    return `${stageIcon} ${html(job.name, 130)} · ${stageStatus}${duration ? `  <code>${html(duration, 20)}</code>` : ""}`;
  });
  const text = [
    `⚙️ <b>${html(run?.name ?? fallback?.workflowName ?? "CI/CD", 260)} #${run?.runNumber ?? runId}</b>`,
    `<b>${html(repo.fullName, 180)}</b>`,
    `${icon} <b>${status}</b> · Lần thử ${attempt}`,
    [branch && `<code>${html(branch, 220)}</code>`, sha && `<code>${html(sha.slice(0, 7), 12)}</code>`,
      actor && html(actor, 100)].filter(Boolean).join(" · "),
    stages.length > 0 && `\n<b>Các bước CI/CD · ${jobEvents.length}</b>`,
    ...stages,
    jobEvents.length > stages.length && `<i>+ ${jobEvents.length - stages.length} bước khác trên GitHub</i>`
  ].filter(Boolean).join("\n");
  const runUrl = `https://github.com/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/actions/runs/${runId}`;
  return { text, url: webLink(run?.url) ?? runUrl, parseMode: "HTML" as const };
}

function workflowStatus(status: string, conclusion: string | null | undefined): readonly [string, string] {
  if (status === "completed") return workflowResults.get(conclusion ?? "") ?? ["◼️", "Đã hoàn thành"];
  if (status === "in_progress") return ["🔄", "Đang chạy"];
  return ["⏳", "Đang chờ"];
}
