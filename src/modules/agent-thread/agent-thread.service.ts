import { randomUUID } from "node:crypto";
import { AppError, toSafeError } from "../../common/errors.js";
import { logger } from "../../common/logger.js";
import { env } from "../../config/env.js";
import { DiscordApiError } from "../discord/discord.errors.js";
import type { DiscordService } from "../discord/discord.service.js";
import type { DiscordThread } from "../discord/discord.types.js";
import type { AgentThreadRepository } from "./agent-thread.repository.js";
import { managedThreadKey, type AgentDestination, type AgentThread, type AgentThreadConfig } from "./agent-thread.types.js";

const agentChannelSettingKey = "agent_channel_id";
const guildSettingKey = "discord_guild_id";
const discordClockSkewMs = 2000;

export class AgentThreadService {
  private cachedChannelId: string | null = null;
  private cachedGuildId: string | null = null;
  private channelResolutionPromise: Promise<string> | null = null;
  private readonly pendingThreads = new Map<string, Promise<AgentThread>>();

  public constructor(
    private readonly threads: AgentThreadRepository,
    private readonly discord: DiscordService,
    private readonly config: AgentThreadConfig = {
      githubChannelId: env.DISCORD_CHANNEL_ID,
      guildId: env.DISCORD_GUILD_ID,
      agentChannelId: env.DISCORD_AGENT_CHANNEL_ID,
      agentChannelName: env.DISCORD_AGENT_CHANNEL_NAME
    }
  ) {}

  public async resolveAgentChannelId(): Promise<string> {
    if (this.config.agentChannelId) {
      return this.config.agentChannelId;
    }

    if (this.cachedChannelId) {
      return this.cachedChannelId;
    }

    if (!this.channelResolutionPromise) {
      this.channelResolutionPromise = this.doResolveAgentChannelId().finally(() => {
        this.channelResolutionPromise = null;
      });
    }

    return this.channelResolutionPromise;
  }

  public async findOrCreateThread(agentKey: string): Promise<AgentThread> {
    return this.withPendingThread(agentKey, () => this.doFindOrCreateThread(agentKey));
  }

  public async findOrCreateManagedThread(destination: AgentDestination): Promise<AgentThread> {
    return this.withPendingThread(managedThreadKey(destination.id), () => this.provisionManagedThread(destination));
  }

  private withPendingThread(key: string, create: () => Promise<AgentThread>): Promise<AgentThread> {
    const existingPending = this.pendingThreads.get(key);
    if (existingPending) {
      return existingPending;
    }

    const promise = create().finally(() => {
      this.pendingThreads.delete(key);
    });
    this.pendingThreads.set(key, promise);
    return promise;
  }

  public async invalidateThread(agentKey: string, expectedThreadId?: string): Promise<void> {
    await this.threads.deleteByAgent(agentKey, expectedThreadId);
  }

  private async provisionManagedThread(destination: AgentDestination, recoverChannel = true): Promise<AgentThread> {
    const key = managedThreadKey(destination.id);
    const existing = await this.threads.findByAgent(key);
    if (existing) return existing;

    const configuredChannelId = await this.resolveAgentChannelId();
    const leaseId = randomUUID();
    const lease = await this.threads.acquireManagedLease(destination.id, leaseId, Date.now());
    if (!lease) throw new AppError("Discord thread setup is already in progress. Try again shortly.", { retryable: true });

    let resetAttempt = false;
    try {
      const bound = await this.threads.findByAgent(key);
      if (bound) return bound;
      const channelId = lease.channelId ?? configuredChannelId;
      const signal = AbortSignal.timeout(90_000);
      const guildId = await this.resolveGuildId(channelId, signal);
      const recovered = lease.startedAt === null ? null : await this.recoverManagedThread(guildId, channelId, destination.threadName, lease.startedAt, signal);
      let thread = recovered;
      if (!thread) {
        if (!await this.threads.markManagedAttempt(destination.id, leaseId, channelId)) {
          throw new AppError("Discord thread setup lease expired", { retryable: true });
        }
        try {
          thread = await this.discord.createThread({ channelId, name: destination.threadName }, signal);
        } catch (error) {
          resetAttempt = error instanceof DiscordApiError && error.status !== null && error.status >= 400 && error.status < 500;
          throw error;
        }
      }
      if (!await this.threads.bindManagedThread(destination.id, leaseId, channelId, thread.id)) {
        throw new AppError("Discord thread setup lease expired", { retryable: true });
      }
      const stored = await this.threads.findByAgent(key);
      if (!stored) throw new AppError("Discord thread binding could not be read", { retryable: true });
      return stored;
    } catch (error) {
      if (!recoverChannel || this.config.agentChannelId || !(error instanceof DiscordApiError) || error.status !== 404) throw error;
      resetAttempt = true;
    } finally {
      await this.threads.releaseManagedLease(destination.id, leaseId, resetAttempt);
    }
    await this.invalidateAutoChannel();
    return this.provisionManagedThread(destination, false);
  }

  private async recoverManagedThread(guildId: string, channelId: string, name: string, startedAt: number, signal: AbortSignal): Promise<DiscordThread | null> {
    const botUserId = await this.discord.getBotUserId(signal);
    const active = await this.discord.listActiveGuildThreads(guildId, signal);
    const archived = await this.discord.listPublicArchivedThreads(channelId, signal);
    const matches = new Map<string, DiscordThread>();
    for (const thread of [...active, ...archived]) {
      if (thread.parentId !== channelId || thread.ownerId !== botUserId || thread.name !== name || !/^\d{17,20}$/.test(thread.id)) continue;
      const createdAt = Number(BigInt(thread.id) >> 22n) + 1420070400000;
      if (createdAt >= startedAt - discordClockSkewMs) matches.set(thread.id, thread);
    }
    if (matches.size > 1) throw new AppError("Several Discord threads match an incomplete setup. Check the destination channel.");
    const thread = matches.values().next().value;
    if (thread) return thread;
    if (Date.now() - startedAt < 15_000) {
      throw new AppError("Waiting for Discord to confirm thread creation. Try again shortly.", { retryable: true });
    }
    return null;
  }

  private async doResolveAgentChannelId(): Promise<string> {
    const storedChannelId = await this.threads.getSetting(agentChannelSettingKey);
    if (storedChannelId) {
      this.cachedChannelId = storedChannelId;
      return storedChannelId;
    }

    const baseChannel = await this.discord.getChannel(this.config.githubChannelId);
    const guildId = baseChannel.guildId ?? this.config.guildId ?? (await this.threads.getSetting(guildSettingKey));
    if (!guildId) {
      throw new AppError("Unable to determine Discord guild ID; set DISCORD_GUILD_ID", { retryable: false });
    }

    this.cachedGuildId = guildId;
    await this.threads.setSetting(guildSettingKey, guildId);

    const targetName = normalizeDiscordChannelName(this.config.agentChannelName);
    const channels = await this.discord.listGuildChannels(guildId);
    const textChannels = channels.filter((ch) => (ch.type === 0 || ch.type === 5) && ch.name.toLowerCase() === targetName);

    const matchedChannel =
      textChannels.find((ch) => (ch.parentId ?? null) === (baseChannel.parentId ?? null)) ?? textChannels[0];

    if (matchedChannel) {
      await this.threads.setSetting(agentChannelSettingKey, matchedChannel.id);
      this.cachedChannelId = matchedChannel.id;
      logger.info(
        { agentChannelId: matchedChannel.id, agentChannelName: matchedChannel.name, guildId },
        "reused existing Discord channel for AI notifications"
      );
      return matchedChannel.id;
    }

    let created;
    try {
      created = await this.discord.createGuildTextChannel({
        guildId,
        name: targetName,
        ...(baseChannel.parentId ? { parentId: baseChannel.parentId } : {}),
        topic: "AI agent notifications (one fixed thread per AI platform)"
      });
    } catch (error) {
      if (error instanceof DiscordApiError && error.status === 403) {
        // Fallback in-memory when bot lacks Manage Channels; omit app_settings so dedicated channel resolves once created/permitted
        logger.warn(
          { guildId, targetName, fallbackChannelId: this.config.githubChannelId, error: toSafeError(error) },
          "bot lacks Manage Channels to create agent channel; falling back to DISCORD_CHANNEL_ID"
        );
        this.cachedChannelId = this.config.githubChannelId;
        return this.config.githubChannelId;
      }
      throw error;
    }

    await this.threads.setSetting(agentChannelSettingKey, created.id);
    this.cachedChannelId = created.id;
    logger.info(
      { agentChannelId: created.id, agentChannelName: created.name, parentId: baseChannel.parentId ?? null, guildId },
      "created Discord channel for AI notifications"
    );
    return created.id;
  }

  private async doFindOrCreateThread(agentKey: string, allowChannelRecovery = true): Promise<AgentThread> {
    const channelId = await this.resolveAgentChannelId();
    const existingRow = await this.threads.findByAgent(agentKey);
    if (existingRow && existingRow.discordChannelId === channelId) {
      return existingRow;
    }

    try {
      const existingDiscordThread = await this.findExistingDiscordThread(channelId, agentKey);
      if (existingDiscordThread) {
        if (existingDiscordThread.archived && existingDiscordThread.locked) {
          await this.discord.unarchiveThread(existingDiscordThread.id);
        }
        return this.threads.upsert(agentKey, channelId, existingDiscordThread.id);
      }

      const created = await this.discord.createThread({
        channelId,
        name: agentKey
      });

      return this.threads.upsert(agentKey, channelId, created.id);
    } catch (error) {
      // Recover if a cached auto-resolved channel was deleted on Discord
      if (allowChannelRecovery && !this.config.agentChannelId && error instanceof DiscordApiError && error.status === 404) {
        await this.invalidateAutoChannel();
        return this.doFindOrCreateThread(agentKey, false);
      }
      throw error;
    }
  }

  private async findExistingDiscordThread(channelId: string, agentKey: string): Promise<DiscordThread | null> {
    const guildId = await this.resolveGuildId(channelId);
    const activeThreads = await this.discord.listActiveGuildThreads(guildId);
    const activeMatch = activeThreads.find(
      (thread) => thread.parentId === channelId && normalizeThreadName(thread.name) === agentKey
    );
    if (activeMatch) {
      return activeMatch;
    }

    try {
      const archivedThreads = await this.discord.listPublicArchivedThreads(channelId);
      return archivedThreads.find((thread) => normalizeThreadName(thread.name) === agentKey) ?? null;
    } catch (error) {
      if (error instanceof DiscordApiError && error.status === 403) {
        logger.warn({ channelId, agentKey }, "bot lacks Read Message History to scan archived Discord threads");
        return null;
      }
      throw error;
    }
  }

  private async resolveGuildId(channelId: string, signal?: AbortSignal): Promise<string> {
    if (this.cachedGuildId) {
      return this.cachedGuildId;
    }

    if (this.config.guildId) {
      this.cachedGuildId = this.config.guildId;
      return this.config.guildId;
    }

    const storedGuildId = await this.threads.getSetting(guildSettingKey);
    if (storedGuildId) {
      this.cachedGuildId = storedGuildId;
      return storedGuildId;
    }

    const channel = await this.discord.getChannel(channelId, signal);
    if (!channel.guildId) {
      throw new AppError("Unable to determine Discord guild ID; set DISCORD_GUILD_ID", { retryable: false });
    }

    this.cachedGuildId = channel.guildId;
    await this.threads.setSetting(guildSettingKey, channel.guildId);
    return channel.guildId;
  }

  private async invalidateAutoChannel(): Promise<void> {
    this.cachedChannelId = null;
    await this.threads.deleteSetting(agentChannelSettingKey);
  }
}

export function normalizeDiscordChannelName(rawName: string): string {
  const slug = rawName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 100);

  return slug || "ai-notifications";
}

function normalizeThreadName(name: string): string {
  return name.trim().toLowerCase();
}
