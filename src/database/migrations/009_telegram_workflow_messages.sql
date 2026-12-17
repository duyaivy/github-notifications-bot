CREATE TABLE telegram_workflow_messages (
  chat_id INTEGER NOT NULL,
  source_id INTEGER NOT NULL,
  run_id INTEGER NOT NULL,
  run_attempt INTEGER NOT NULL,
  topic_id INTEGER NOT NULL,
  message_id INTEGER NOT NULL,
  rendered_text TEXT NOT NULL,
  rendered_url TEXT,
  PRIMARY KEY (chat_id, source_id, run_id, run_attempt)
);

CREATE INDEX notification_jobs_workflow_lookup ON notification_jobs (
  COALESCE(json_extract(payload_json, '$.workflow.id'), json_extract(payload_json, '$.job.runId')),
  COALESCE(json_extract(payload_json, '$.workflow.runAttempt'), json_extract(payload_json, '$.job.runAttempt'), 1)
) WHERE type IN ('github.workflow_run', 'github.workflow_job');
