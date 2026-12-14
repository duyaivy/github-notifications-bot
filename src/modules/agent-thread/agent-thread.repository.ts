import type { ResultSet } from "@libsql/client";
import type { DatabaseClient } from "../../database/connection.js";
import type { AgentThread } from "./agent-thread.types.js";
import { managedThreadKey } from "./agent-thread.types.js";

interface AgentThreadRow {
  id: number;
  agent_key: string;
  discord_channel_id: string;
  discord_thread_id: string;
  created_at: string;
  updated_at: string;
}

function mapThread(row: AgentThreadRow): AgentThread {
  return {
    id: row.id,
    agentKey: row.agent_key,
    discordChannelId: row.discord_channel_id,
    discordThreadId: row.discord_thread_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export class AgentThreadRepository {
  public constructor(private readonly db: DatabaseClient) {}

  public async getSetting(key: string): Promise<string | null> {
    const result = await this.db.execute({
      sql: "SELECT value FROM app_settings WHERE key = ? LIMIT 1",
      args: [key]
    });

    const row = result.rows[0];
    return row ? String(row.value) : null;
  }

  public async setSetting(key: string, value: string): Promise<void> {
    const now = new Date().toISOString();
    await this.db.execute({
      sql: `
        INSERT INTO app_settings (key, value, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `,
      args: [key, value, now]
    });
  }

  public async deleteSetting(key: string): Promise<void> {
    await this.db.execute({
      sql: "DELETE FROM app_settings WHERE key = ?",
      args: [key]
    });
  }

  public async findByAgent(agentKey: string): Promise<AgentThread | null> {
    const result = await this.db.execute({
      sql: `
        SELECT id, agent_key, discord_channel_id, discord_thread_id, created_at, updated_at
        FROM agent_threads
        WHERE agent_key = ?
        LIMIT 1
      `,
      args: [agentKey]
    });

    const row = result.rows[0];
    return row ? mapThread(toAgentThreadRow(row)) : null;
  }

  public async listAll(): Promise<AgentThread[]> {
    const result = await this.db.execute(`
      SELECT id, agent_key, discord_channel_id, discord_thread_id, created_at, updated_at
      FROM agent_threads
      ORDER BY agent_key ASC
    `);

    return result.rows.map((row) => mapThread(toAgentThreadRow(row)));
  }

  public async upsert(agentKey: string, discordChannelId: string, discordThreadId: string): Promise<AgentThread> {
    const now = new Date().toISOString();
    await this.db.execute({
      sql: `
        INSERT INTO agent_threads (agent_key, discord_channel_id, discord_thread_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(agent_key) DO UPDATE SET
          discord_channel_id = excluded.discord_channel_id,
          discord_thread_id = excluded.discord_thread_id,
          updated_at = excluded.updated_at
      `,
      args: [agentKey, discordChannelId, discordThreadId, now, now]
    });

    const thread = await this.findByAgent(agentKey);
    if (!thread) {
      throw new Error("Failed to store agent thread mapping");
    }

    return thread;
  }

  public async deleteByAgent(agentKey: string, expectedThreadId?: string): Promise<void> {
    await this.db.execute({
      sql: "DELETE FROM agent_threads WHERE agent_key = ? AND (? IS NULL OR discord_thread_id = ?)",
      args: [agentKey, expectedThreadId ?? null, expectedThreadId ?? null]
    });
  }

  public async acquireManagedLease(id: string, leaseId: string, now: number): Promise<{
    startedAt: number | null; channelId: string | null;
  } | null> {
    const { rows } = await this.db.execute({
      sql: `UPDATE managed_destinations SET provision_lease_id = ?, provision_lease_until = ?
            WHERE id = ? AND (provision_lease_until IS NULL OR provision_lease_until <= ?)
            RETURNING provision_started_at, provision_channel_id`,
      args: [leaseId, now + 180_000, id, now]
    });
    const row = rows[0];
    return row ? {
      startedAt: row.provision_started_at === null ? null : Number(row.provision_started_at),
      channelId: row.provision_channel_id === null ? null : String(row.provision_channel_id)
    } : null;
  }

  public async markManagedAttempt(id: string, leaseId: string, channelId: string): Promise<boolean> {
    const result = await this.db.execute({
      sql: `UPDATE managed_destinations SET provision_started_at = ?, provision_channel_id = ?
            WHERE id = ? AND provision_lease_id = ?`,
      args: [Date.now(), channelId, id, leaseId]
    });
    return result.rowsAffected === 1;
  }

  public async bindManagedThread(id: string, leaseId: string, channelId: string, threadId: string): Promise<boolean> {
    const now = new Date().toISOString();
    const [binding] = await this.db.batch([
      {
        sql: `INSERT INTO agent_threads (agent_key, discord_channel_id, discord_thread_id, created_at, updated_at)
              SELECT ?, ?, ?, ?, ? FROM managed_destinations WHERE id = ? AND provision_lease_id = ?
              ON CONFLICT(agent_key) DO UPDATE SET discord_channel_id = excluded.discord_channel_id,
                discord_thread_id = excluded.discord_thread_id, updated_at = excluded.updated_at`,
        args: [managedThreadKey(id), channelId, threadId, now, now, id, leaseId]
      },
      {
        sql: `UPDATE managed_destinations SET provision_started_at = NULL, provision_channel_id = NULL
              WHERE id = ? AND provision_lease_id = ?`,
        args: [id, leaseId]
      }
    ], "write");
    return binding?.rowsAffected === 1;
  }

  public async releaseManagedLease(id: string, leaseId: string, resetAttempt: boolean): Promise<void> {
    await this.db.execute({
      sql: `UPDATE managed_destinations SET provision_lease_id = NULL, provision_lease_until = NULL,
              provision_started_at = CASE WHEN ? THEN NULL ELSE provision_started_at END,
              provision_channel_id = CASE WHEN ? THEN NULL ELSE provision_channel_id END
            WHERE id = ? AND provision_lease_id = ?`,
      args: [resetAttempt ? 1 : 0, resetAttempt ? 1 : 0, id, leaseId]
    });
  }
}

function toAgentThreadRow(row: ResultSet["rows"][number]): AgentThreadRow {
  return {
    id: Number(row.id),
    agent_key: String(row.agent_key),
    discord_channel_id: String(row.discord_channel_id),
    discord_thread_id: String(row.discord_thread_id),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at)
  };
}
