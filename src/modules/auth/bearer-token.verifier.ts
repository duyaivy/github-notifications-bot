import crypto from "node:crypto";
import { InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { normalizeAgentKey } from "../agent-notify/agent-notify.types.js";
import type { AgentKey } from "../notification/notification.types.js";
import type { AgentTokenVerifier, AuthInfo } from "./auth.types.js";

export interface ConfiguredBearerToken {
  digest: Buffer;
  tokenId: string;
  clientId: string;
  defaultAgent?: AgentKey;
}

export function parseAgentApiTokens(rawTokens: string | undefined): ConfiguredBearerToken[] {
  if (!rawTokens) {
    return [];
  }

  const parsed: ConfiguredBearerToken[] = [];
  for (const item of rawTokens.split(",")) {
    const trimmed = item.trim();
    if (!trimmed) {
      continue;
    }

    const { token, defaultAgent } = parseAgentApiTokenItem(trimmed);

    const digest = sha256Digest(token);
    const tokenId = digest.subarray(0, 8).toString("hex");
    parsed.push({
      digest,
      tokenId,
      clientId: defaultAgent ? `agent:${defaultAgent}` : "bearer-client",
      ...(defaultAgent ? { defaultAgent } : {})
    });
  }

  return parsed;
}

export function parseAgentApiTokenItem(value: string): { token: string; defaultAgent?: AgentKey } {
  const token = value.trim();
  const colonIndex = token.indexOf(":");
  if (colonIndex > 0 && colonIndex < token.length - 1) {
    const prefix = token.slice(0, colonIndex).trim();
    const remainder = token.slice(colonIndex + 1).trim();
    const defaultAgent = /^[a-zA-Z0-9._-]+$/.test(prefix) ? normalizeAgentKey(prefix) : null;
    if (defaultAgent && remainder) return { token: remainder, defaultAgent };
  }
  return { token };
}

export class StaticBearerTokenVerifier implements AgentTokenVerifier {
  private readonly tokens: ConfiguredBearerToken[];

  public constructor(rawTokens: string | undefined) {
    this.tokens = parseAgentApiTokens(rawTokens);
  }

  public isConfigured(): boolean {
    return this.tokens.length > 0;
  }

  public entries(): ConfiguredBearerToken[] {
    return Array.from(new Map(this.tokens.map((entry) => [entry.digest.toString("hex"), entry])).values());
  }

  public findById(id: string): ConfiguredBearerToken | undefined {
    const matches = this.entries().filter((entry) => entry.tokenId === id);
    return matches.length === 1 ? matches[0] : undefined;
  }

  public match(token: string): ConfiguredBearerToken | null {
    let matched: ConfiguredBearerToken | null = null;
    const candidateDigest = sha256Digest(token);
    for (const entry of this.tokens) {
      if (crypto.timingSafeEqual(candidateDigest, entry.digest)) matched = entry;
    }
    return matched;
  }

  public async verifyAccessToken(token: string): Promise<AuthInfo> {
    if (!this.isConfigured()) throw new InvalidTokenError("Agent API authentication is not configured");
    const matched = this.match(token);
    if (!matched) {
      throw new InvalidTokenError("Invalid bearer token");
    }
    return this.authInfo(matched);
  }

  public authInfo(matched: ConfiguredBearerToken): AuthInfo {
    return {
      token: matched.tokenId,
      clientId: matched.clientId,
      scopes: ["notify:write", "notify:read"],
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      extra: {
        tokenId: matched.tokenId,
        principalId: `legacy:${matched.tokenId}`, authType: "legacy",
        ...(matched.defaultAgent ? { defaultAgent: matched.defaultAgent } : {})
      }
    };
  }
}

export function sha256Digest(value: string): Buffer {
  return crypto.createHash("sha256").update(value, "utf8").digest();
}
