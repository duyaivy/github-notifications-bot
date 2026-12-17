import type { DatabaseClient } from "../../database/connection.js";
import type { WorkflowJobNotification, WorkflowRunNotification } from "../notification/notification.types.js";
import type { TelegramNotificationJob } from "../queue/queue.types.js";
import { formatTelegramWorkflow } from "./telegram.formatter.js";

type Workflow = NonNullable<TelegramNotificationJob["workflow"]>;

export async function loadTelegramWorkflow(
  db: DatabaseClient, { chatId, sourceId }: TelegramNotificationJob, workflow: Workflow, sourceKey: string
) {
  const { runId, attempt } = workflow;
  const [binding, events, legacy] = await Promise.all([
    db.execute({
      sql: `SELECT topic_id, message_id, rendered_text, rendered_url FROM telegram_workflow_messages
            WHERE chat_id = ? AND source_id = ? AND run_id = ? AND run_attempt = ?`,
      args: [chatId, sourceId, runId, attempt]
    }),
    db.execute({
      sql: `SELECT type, payload_json FROM (
              SELECT type, payload_json, json_extract(payload_json, '$.job.id') AS job_id,
                ROW_NUMBER() OVER (
                  PARTITION BY type, json_extract(payload_json, '$.job.id')
                  ORDER BY CASE COALESCE(json_extract(payload_json, '$.workflow.status'), json_extract(payload_json, '$.job.status'))
                    WHEN 'completed' THEN 2 WHEN 'in_progress' THEN 1 ELSE 0 END DESC, id DESC
                ) AS latest
              FROM notification_jobs
              WHERE type IN ('github.workflow_run', 'github.workflow_job')
                AND COALESCE(json_extract(payload_json, '$.workflow.id'), json_extract(payload_json, '$.job.runId')) = ?
                AND COALESCE(json_extract(payload_json, '$.workflow.runAttempt'), json_extract(payload_json, '$.job.runAttempt'), 1) = ?
                AND lower('github:' || json_extract(payload_json, '$.repository.owner') || '/' ||
                  json_extract(payload_json, '$.repository.name')) = ?
            ) WHERE latest = 1 ORDER BY job_id`,
      args: [runId, attempt, sourceKey]
    }),
    db.execute({
      // Older completion messages have no editable message ID.
      sql: `SELECT 1 FROM notification_jobs WHERE telegram_dedupe_key = ? AND status <> 'failed'
              AND json_extract(payload_json, '$.workflow') IS NULL`,
      args: [JSON.stringify([JSON.stringify([sourceKey, runId, attempt]), chatId])]
    })
  ]);

  if (legacy.rows.length) return;
  let run: WorkflowRunNotification | undefined;
  const jobs: WorkflowJobNotification[] = [];
  for (const row of events.rows) {
    if (row.type === "github.workflow_run") run = JSON.parse(String(row.payload_json)) as WorkflowRunNotification;
    else jobs.push(JSON.parse(String(row.payload_json)) as WorkflowJobNotification);
  }

  const message = formatTelegramWorkflow(run, jobs, attempt);
  if (!message) return;
  const previous = binding.rows[0];
  return {
    ...message,
    previous: previous ? {
      topicId: Number(previous.topic_id), messageId: Number(previous.message_id),
      text: String(previous.rendered_text), url: previous.rendered_url === null ? null : String(previous.rendered_url)
    } : undefined
  };
}

export async function saveTelegramWorkflow(
  db: DatabaseClient, { chatId, sourceId }: TelegramNotificationJob, workflow: Workflow,
  topicId: number, messageId: number, text: string, url: string | null
) {
  await db.execute({
    sql: `INSERT INTO telegram_workflow_messages
            (chat_id, source_id, run_id, run_attempt, topic_id, message_id, rendered_text, rendered_url)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (chat_id, source_id, run_id, run_attempt) DO UPDATE SET topic_id = excluded.topic_id,
            message_id = excluded.message_id, rendered_text = excluded.rendered_text, rendered_url = excluded.rendered_url`,
    args: [chatId, sourceId, workflow.runId, workflow.attempt, topicId, messageId, text, url]
  });
}
