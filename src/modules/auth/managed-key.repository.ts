import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { Row } from "@libsql/client";
import { HttpError } from "../../common/http-error.js";
import type { DatabaseClient } from "../../database/connection.js";
import { CANONICAL_AGENTS } from "../agent-notify/agent-notify.types.js";
import type { AgentDestination } from "../agent-thread/agent-thread.types.js";
import type { DatabaseExecutor } from "../queue/queue.repository.js";
import { sha256Digest, type ConfiguredBearerToken } from "./bearer-token.verifier.js";

export interface ManagedKey {
  id: string;
  destination: AgentDestination;
  legacyId: string | null;
  createdAt: string;
  activatedAt: string | null;
  revokedAt: string | null;
}

export type KeyMode = "generate" | "manual" | "import";

const selectKey = `SELECT k.id, k.destination_id, k.legacy_key_id, k.created_at, k.activated_at, k.revoked_at,
                          d.name, k.digest
                   FROM managed_agent_keys k JOIN managed_destinations d ON d.id = k.destination_id`;

export class ManagedKeyRepository {
  private readonly pepper: Buffer | undefined;

  public constructor(private readonly db: DatabaseClient, pepper: string | undefined) {
    this.pepper = pepper && /^[a-fA-F0-9]{64}$/.test(pepper) ? Buffer.from(pepper, "hex") : undefined;
  }

  public get enabled(): boolean {
    return this.pepper !== undefined;
  }

  /** Non-secret binding version; changing the configured digest pepper invalidates linked OAuth grants. */
  public get bindingTag(): string | null {
    return this.pepper ? createHmac("sha256", this.pepper).update("notify-bot:oauth-binding:v1").digest("hex") : null;
  }

  public async hasAny(): Promise<boolean> {
    const result = await this.db.execute("SELECT 1 FROM managed_agent_keys LIMIT 1");
    return result.rows.length > 0;
  }

  public async list(): Promise<ManagedKey[]> {
    const { rows } = await this.db.execute(`${selectKey} ORDER BY k.created_at DESC, k.id`);
    return rows.map(mapKey);
  }

  public async findById(id: string): Promise<ManagedKey | null> {
    const { rows } = await this.db.execute({ sql: `${selectKey} WHERE k.id = ?`, args: [id] });
    return rows[0] ? mapKey(rows[0]) : null;
  }

  public async findActive(token: string): Promise<ManagedKey | null> {
    if (!this.pepper) return null;
    const { rows } = await this.db.execute({
      sql: `${selectKey} WHERE k.digest = ? AND k.activated_at IS NOT NULL AND k.revoked_at IS NULL`,
      args: [this.digest(sha256Digest(token))]
    });
    return rows[0] ? mapKey(rows[0]) : null;
  }

  public async findLegacyClaim(entry: ConfiguredBearerToken): Promise<{ key: ManagedKey; matches: boolean } | null> {
    const { rows } = await this.db.execute({ sql: `${selectKey} WHERE k.legacy_key_id = ?`, args: [entry.tokenId] });
    const row = rows[0];
    if (!row) return null;
    return { key: mapKey(row), matches: this.enabled && row.digest === this.digest(entry.digest) };
  }

  public async issue(mode: KeyMode, rawName: string, suppliedKey: string): Promise<string> {
    const token = mode === "generate" ? `nb_${randomBytes(32).toString("base64url")}` : suppliedKey;
    const minimumLength = mode === "import" ? 24 : 32;
    if (token.length < minimumLength || token.length > 512 || !/^[!-~]+$/.test(token) || token.includes(",")) {
      throw new HttpError(400, `Enter a key with ${minimumLength}–512 printable characters, without spaces or commas.`);
    }
    await this.insert(rawName, sha256Digest(token), null);
    return token;
  }

  public async prepareLegacyAssignment(entry: ConfiguredBearerToken, rawName: string): Promise<ManagedKey> {
    return this.insert(rawName, entry.digest, entry.tokenId);
  }

  public async activateLegacyAssignment(id: string): Promise<boolean> {
    const result = await this.db.execute({
      sql: `UPDATE managed_agent_keys SET activated_at = COALESCE(activated_at, ?) WHERE id = ?
            AND legacy_key_id IS NOT NULL AND revoked_at IS NULL AND EXISTS (
              SELECT 1 FROM agent_threads WHERE agent_key = 'managed:' || managed_agent_keys.destination_id
            )`,
      args: [new Date().toISOString(), id]
    });
    return result.rowsAffected === 1;
  }

  public async revoke(id: string): Promise<void> {
    const result = await this.db.execute({
      sql: "UPDATE managed_agent_keys SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?",
      args: [new Date().toISOString(), id]
    });
    if (result.rowsAffected === 0) throw new HttpError(404, "Key not found.");
  }

  private async insert(rawName: string, sha256: Buffer, legacyId: string | null): Promise<ManagedKey> {
    const threadName = validateName(rawName);
    const nameKey = threadName.toLowerCase().normalize("NFC");
    const digest = this.digest(sha256);
    const transaction = await this.db.transaction("write");
    try {
      const conflicts = await transaction.execute({
        sql: `${selectKey} WHERE k.digest = ? OR k.legacy_key_id = ?`, args: [digest, legacyId]
      });
      const existing = conflicts.rows[0];
      if (existing) {
        if (legacyId && existing.legacy_key_id === legacyId && existing.digest === digest &&
            existing.name === threadName && existing.revoked_at === null && conflicts.rows.length === 1) {
          await transaction.commit();
          return mapKey(existing);
        }
        throw new HttpError(409, "This key is already registered or was previously revoked.");
      }
      await rejectOAuthCredential(transaction, sha256);

      const destination = await transaction.execute({
        sql: "SELECT id, name FROM managed_destinations WHERE name_key = ?", args: [nameKey]
      });
      const existingDestination = destination.rows[0];
      const destinationId = existingDestination ? String(existingDestination.id) : randomUUID();
      if (existingDestination) {
        const active = await transaction.execute({
          sql: "SELECT 1 FROM managed_agent_keys WHERE destination_id = ? AND revoked_at IS NULL", args: [destinationId]
        });
        if (active.rows.length) throw new HttpError(409, "This thread already has a key. Revoke it before issuing a replacement.");
      } else {
        await transaction.execute({
          sql: "INSERT INTO managed_destinations (id, name, name_key) VALUES (?, ?, ?)", args: [destinationId, threadName, nameKey]
        });
      }

      const id = randomUUID();
      const createdAt = new Date().toISOString();
      const activatedAt = legacyId ? null : createdAt;
      await transaction.execute({
        sql: `INSERT INTO managed_agent_keys (id, digest, destination_id, legacy_key_id, created_at, activated_at)
              VALUES (?, ?, ?, ?, ?, ?)`,
        args: [id, digest, destinationId, legacyId, createdAt, activatedAt]
      });
      await transaction.commit();
      return {
        id, destination: { id: destinationId, threadName: existingDestination ? String(existingDestination.name) : threadName },
        legacyId, createdAt, activatedAt, revokedAt: null
      };
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
  }

  private digest(sha256: Buffer): string {
    if (!this.pepper) throw new HttpError(503, "Managed API key authentication is unavailable.");
    return createHmac("sha256", this.pepper).update(sha256).digest("hex");
  }
}

function validateName(raw: string): string {
  const name = raw.trim().normalize("NFC");
  if (!name || Array.from(name).length > 100 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name)) {
    throw new HttpError(400, "Enter a thread name with 1–100 visible characters.");
  }
  if ((CANONICAL_AGENTS as readonly string[]).includes(name.toLowerCase())) {
    throw new HttpError(409, "This thread name is reserved for the existing platform notifications.");
  }
  return name;
}

async function rejectOAuthCredential(executor: DatabaseExecutor, sha256: Buffer): Promise<void> {
  const digest = sha256.toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const { rows } = await executor.execute({
    sql: `SELECT 1 FROM oauth_grants WHERE (access_hash = ? AND access_expires_at > ?)
          OR ((refresh_hash = ? OR code_hash = ?) AND expires_at > ?) LIMIT 1`,
    args: [digest, now, digest, digest, now]
  });
  if (rows.length) throw new HttpError(409, "This credential is already used by OAuth.");
}

function mapKey(row: Row): ManagedKey {
  return {
    id: String(row.id),
    destination: { id: String(row.destination_id), threadName: String(row.name) },
    legacyId: row.legacy_key_id === null ? null : String(row.legacy_key_id),
    createdAt: String(row.created_at),
    activatedAt: row.activated_at === null ? null : String(row.activated_at),
    revokedAt: row.revoked_at === null ? null : String(row.revoked_at)
  };
}
