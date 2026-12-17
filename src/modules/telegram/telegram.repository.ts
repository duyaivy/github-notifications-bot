import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { InStatement } from "@libsql/client";
import type { DatabaseClient } from "../../database/connection.js";
import { CANONICAL_AGENTS } from "../agent-notify/agent-notify.types.js";
import { managedThreadKey } from "../agent-thread/agent-thread.types.js";
import { agentDisplayName } from "../notification/notification.formatter.js";

const dayMs = 24 * 60 * 60 * 1000;
const activeManaged = "activated_at IS NOT NULL AND revoked_at IS NULL";
const availableSource = `(s.source_key NOT LIKE 'managed:%' OR EXISTS (
  SELECT 1 FROM managed_agent_keys WHERE 'managed:' || destination_id = s.source_key AND ${activeManaged}
))`;

export class TelegramRepository {
  public constructor(private readonly db: DatabaseClient) {}

  public async refreshSources() {
    const [repos, managed] = await Promise.all([
      this.db.execute(`
        SELECT owner || '/' || repo AS name FROM repo_threads
        UNION SELECT owner || '/' || repo FROM repo_routes
        UNION SELECT owner || '/' || repo FROM workflow_runs
        UNION SELECT repository_full_name FROM webhook_deliveries
              WHERE repository_full_name LIKE '%_/_%'
      `),
      this.db.execute(`SELECT id, name FROM managed_destinations WHERE id IN (
        SELECT destination_id FROM managed_agent_keys WHERE ${activeManaged}
      )`)
    ]);
    const sources = new Map<string, string>();
    for (const row of repos.rows) {
      const name = String(row.name);
      sources.set(`github:${name.toLowerCase()}`, `GitHub · ${name}`);
    }
    for (const key of CANONICAL_AGENTS) sources.set(`agent:${key}`, `AI · ${agentDisplayName(key)}`);
    for (const row of managed.rows) sources.set(managedThreadKey(String(row.id)), `AI · Luồng ${row.name}`);
    await this.db.batch([...sources].map(([key, label]) => ({
      sql: `INSERT INTO telegram_sources (source_key, label) VALUES (?, ?)
            ON CONFLICT (source_key) DO UPDATE SET label = excluded.label WHERE label <> excluded.label`,
      args: [key, label]
    })), "write");
  }

  public async createDraft(ownerId: number) {
    const now = Date.now();
    const [, draft] = await this.db.batch([
      { sql: "DELETE FROM telegram_invites WHERE token_hash IS NULL AND expires_at <= ?", args: [now] },
      { sql: "INSERT INTO telegram_invites (owner_id, expires_at) VALUES (?, ?) RETURNING id", args: [ownerId, now + dayMs] }
    ], "write");
    return Number(draft?.rows[0]?.id);
  }

  public async draftSources(ownerId: number, id: number) {
    const { rows } = await this.db.execute({
      sql: `SELECT s.id, s.label, EXISTS (SELECT 1 FROM json_each(i.source_ids) WHERE value = s.id) AS selected
            FROM telegram_invites i CROSS JOIN telegram_sources s
            WHERE i.owner_id = ? AND i.id = ? AND i.token_hash IS NULL AND i.expires_at > ? AND ${availableSource}
            ORDER BY (s.source_key LIKE 'github:%') DESC, s.id`,
      args: [ownerId, id, Date.now()]
    });
    return rows.map((row) => ({ id: Number(row.id), label: String(row.label), selected: Number(row.selected) === 1 }));
  }

  public async selectSource(ownerId: number, id: number, sourceId: number, enabled: boolean, callbackId: string) {
    await this.applyCallback(callbackId, {
      sql: `UPDATE telegram_invites SET source_ids = (
              SELECT json_group_array(value) FROM (
                SELECT value FROM json_each(source_ids) WHERE value <> ?
                UNION ALL SELECT ? WHERE ?
              )
            ) WHERE owner_id = ? AND id = ? AND token_hash IS NULL AND expires_at > ? AND changes() = 1
                AND EXISTS (SELECT 1 FROM telegram_sources s WHERE s.id = ? AND ${availableSource})`,
      args: [sourceId, sourceId, enabled ? 1 : 0, ownerId, id, Date.now(), sourceId]
    });
  }

  public async issueInvite(ownerId: number, id: number): Promise<string | null> {
    const token = randomBytes(24).toString("base64url");
    const now = Date.now();
    const result = await this.db.execute({
      sql: `UPDATE telegram_invites SET token_hash = ?, expires_at = ?
            WHERE owner_id = ? AND id = ? AND token_hash IS NULL AND expires_at > ?
              AND json_array_length(source_ids) > 0
              AND NOT EXISTS (
                SELECT 1 FROM json_each(source_ids) j JOIN telegram_sources s ON s.id = j.value
                WHERE NOT ${availableSource}
              )`,
      args: [digest(token), now + dayMs, ownerId, id, now]
    });
    return result.rowsAffected === 1 ? token : null;
  }

  public async redeem(token: string, chatId: number, displayName: string): Promise<boolean> {
    const tokenHash = digest(token);
    const redemptionId = randomUUID();
    const [, , , invite] = await this.db.batch([
      {
        sql: `UPDATE telegram_invites SET redeemed_by = ?, redemption_id = ?
              WHERE token_hash = ? AND redeemed_by IS NULL AND canceled = 0 AND expires_at > ?`,
        args: [chatId, redemptionId, tokenHash, Date.now()]
      },
      {
        sql: `INSERT INTO telegram_chats (chat_id, display_name)
              SELECT ?, ? FROM telegram_invites WHERE token_hash = ? AND redeemed_by = ?
              ON CONFLICT (chat_id) DO UPDATE SET display_name = excluded.display_name, blocked = 0`,
        args: [chatId, displayName, tokenHash, chatId]
      },
      {
        sql: `INSERT INTO telegram_subscriptions (chat_id, source_id)
              SELECT ?, j.value FROM telegram_invites i, json_each(i.source_ids) j
              WHERE i.token_hash = ? AND i.redemption_id = ?
              ON CONFLICT (chat_id, source_id) DO UPDATE SET granted = 1 WHERE granted = 0`,
        args: [chatId, tokenHash, redemptionId]
      },
      {
        sql: "SELECT 1 FROM telegram_invites WHERE token_hash = ? AND redeemed_by = ?",
        args: [tokenHash, chatId]
      }
    ], "write");
    return Boolean(invite?.rows.length);
  }

  public async openInvites(ownerId: number) {
    const { rows } = await this.db.execute({
      sql: `SELECT i.id, i.expires_at, group_concat(s.label, ', ') AS labels FROM telegram_invites i
            JOIN json_each(i.source_ids) j JOIN telegram_sources s ON s.id = j.value
            WHERE i.owner_id = ? AND i.token_hash IS NOT NULL AND i.canceled = 0 AND i.redeemed_by IS NULL
              AND i.expires_at > ?
            GROUP BY i.id ORDER BY i.id DESC`,
      args: [ownerId, Date.now()]
    });
    return rows.map((row) => ({ id: Number(row.id), labels: String(row.labels) }));
  }

  public async cancelInvite(ownerId: number, id: number, callbackId: string) {
    return this.applyCallback(callbackId, {
      sql: `UPDATE telegram_invites SET canceled = 1 WHERE owner_id = ? AND id = ? AND token_hash IS NOT NULL
            AND redeemed_by IS NULL AND canceled = 0 AND expires_at > ? AND changes() = 1`,
      args: [ownerId, id, Date.now()]
    });
  }

  public async participants() {
    const { rows } = await this.db.execute(`
      SELECT chat_id, display_name FROM telegram_chats c
      WHERE EXISTS (SELECT 1 FROM telegram_subscriptions WHERE chat_id = c.chat_id AND granted = 1)
      ORDER BY chat_id
    `);
    return rows.map((row) => ({ id: Number(row.chat_id), name: String(row.display_name) }));
  }

  public async revoke(chatId: number, callbackId: string) {
    return this.applyCallback(callbackId, {
      sql: `UPDATE telegram_subscriptions SET granted = 0, enabled = 0, version = version + 1
            WHERE chat_id = ? AND granted = 1 AND changes() = 1`,
      args: [chatId]
    }, {
      sql: `UPDATE telegram_chats SET subscription_draft = '{}', subscription_revision = subscription_revision + 1
            WHERE chat_id = ? AND changes() > 0`,
      args: [chatId]
    });
  }

  public async subscriptions(chatId: number) {
    const { rows } = await this.db.execute({
      sql: `SELECT p.source_id, p.enabled, p.topic_id, p.version, c.subscription_revision,
                   COALESCE(json_extract(c.subscription_draft, '$."' || p.source_id || '"'), p.enabled) AS selected,
                   COALESCE('AI · Luồng ' || d.name, s.label) AS label
            FROM telegram_subscriptions p JOIN telegram_sources s ON s.id = p.source_id
            JOIN telegram_chats c ON c.chat_id = p.chat_id
            LEFT JOIN managed_destinations d ON s.source_key = 'managed:' || d.id
            WHERE p.chat_id = ? AND p.granted = 1 ORDER BY label, p.source_id`,
      args: [chatId]
    });
    return rows.map((row) => ({
      id: Number(row.source_id), label: String(row.label), enabled: Number(row.enabled) === 1,
      selected: Number(row.selected) === 1, revision: Number(row.subscription_revision), version: Number(row.version),
      topicId: row.topic_id === null ? null : Number(row.topic_id)
    }));
  }

  public async unblock(chatId: number) {
    await this.db.execute({ sql: "UPDATE telegram_chats SET blocked = 0 WHERE chat_id = ? AND blocked = 1", args: [chatId] });
  }

  public async stageSubscription(chatId: number, sourceId: number, version: number, enabled: boolean, callbackId: string) {
    const path = `$."${sourceId}"`;
    const choice = enabled ? 1 : 0;
    await this.applyCallback(callbackId, {
      sql: `UPDATE telegram_chats SET subscription_draft = json_set(subscription_draft, ?, ?),
              subscription_revision = subscription_revision + 1
            WHERE chat_id = ? AND changes() = 1 AND EXISTS (
              SELECT 1 FROM telegram_subscriptions p
              WHERE p.chat_id = telegram_chats.chat_id AND p.source_id = ? AND p.granted = 1
                AND p.version = ? AND COALESCE(json_extract(telegram_chats.subscription_draft, ?), p.enabled) <> ?
            )`,
      args: [path, choice, chatId, sourceId, version, path, choice]
    });
  }

  public async stageAllOff(chatId: number, revision: number) {
    await this.db.execute({
      sql: `UPDATE telegram_chats SET subscription_draft = (
              SELECT json_group_object(source_id, 0) FROM telegram_subscriptions
              WHERE chat_id = telegram_chats.chat_id AND granted = 1 AND enabled = 1
            ), subscription_revision = subscription_revision + 1
            WHERE chat_id = ? AND subscription_revision = ?`,
      args: [chatId, revision]
    });
  }

  public async confirmSubscriptions(chatId: number, revision: number) {
    const [, saved] = await this.db.batch([
      {
        sql: `UPDATE telegram_subscriptions AS p SET enabled = choice.value, version = version + 1
              FROM telegram_chats AS c, json_each(c.subscription_draft) AS choice
              WHERE c.chat_id = ? AND c.subscription_revision = ? AND p.chat_id = c.chat_id
                AND p.source_id = CAST(choice.key AS INTEGER) AND p.granted = 1 AND p.enabled <> choice.value`,
        args: [chatId, revision]
      },
      {
        sql: `UPDATE telegram_chats SET subscription_draft = '{}', subscription_revision = subscription_revision + 1
              WHERE chat_id = ? AND subscription_revision = ? AND EXISTS (
                SELECT 1 FROM telegram_subscriptions p WHERE p.chat_id = telegram_chats.chat_id AND p.granted = 1
              )`,
        args: [chatId, revision]
      }
    ], "write");
    return Boolean(saved?.rowsAffected);
  }

  public async setupProblems() {
    const { rows } = await this.db.execute({
      sql: `SELECT DISTINCT p.topic_state FROM telegram_subscriptions p JOIN telegram_chats c ON c.chat_id = p.chat_id
            WHERE p.granted = 1 AND p.topic_state IS NOT NULL AND (p.topic_state <> 'creating' OR c.send_after <= ?)`,
      args: [Date.now()]
    });
    return new Set(rows.map((row) => String(row.topic_state)));
  }

  private async applyCallback(id: string, ...statements: InStatement[]) {
    const now = Date.now();
    const [, , update] = await this.db.batch([
      { sql: "DELETE FROM telegram_callbacks WHERE expires_at <= ?", args: [now] },
      // changes() in the mutation counts this receipt insert in the same transaction.
      { sql: "INSERT OR IGNORE INTO telegram_callbacks (id, expires_at) VALUES (?, ?)", args: [id, now + 2 * dayMs] },
      ...statements
    ], "write");
    return Boolean(update?.rowsAffected);
  }
}

function digest(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}
