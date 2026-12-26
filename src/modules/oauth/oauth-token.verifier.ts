import { InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { AgentTokenVerifier, AuthInfo } from "../auth/auth.types.js";
import type { ManagedKeyRepository } from "../auth/managed-key.repository.js";
import { OAuthRepository, oauthScope } from "./oauth.repository.js";

export class OAuthAccessTokenVerifier implements AgentTokenVerifier {
  constructor(
    private readonly repository: OAuthRepository,
    private readonly fallback: AgentTokenVerifier,
    private readonly resource: URL,
    private readonly keys: ManagedKeyRepository
  ) {}

  isConfigured(): boolean {
    return true;
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    if (await this.fallback.isConfigured()) {
      try {
        return await this.fallback.verifyAccessToken(token);
      } catch (error) {
        if (!(error instanceof InvalidTokenError)) throw error;
      }
    }
    const auth = await this.findAccessToken(token);
    if (!auth) throw new InvalidTokenError("Invalid bearer token");
    return auth;
  }

  async findAccessToken(token: string): Promise<AuthInfo | null> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const grant = await this.repository.findAccessToken(token, this.keys.bindingTag).catch(() => {
      throw new Error("OAuth access token lookup failed");
    });
    if (!grant) return null;

    const clientId = String(grant.client_id);
    const keyId = grant.managed_key_id === null ? null : String(grant.managed_key_id);
    const key = keyId && this.keys.enabled ? await this.keys.findById(keyId) : null;
    if (keyId && (!key || !key.activatedAt || key.revokedAt)) return null;
    return {
      token,
      clientId,
      scopes: [oauthScope],
      resource: this.resource,
      expiresAt: Number(grant.access_expires_at),
      extra: key ? { tokenId: key.id, principalId: `managed:${key.destination.id}`, authType: "oauth", destination: key.destination }
        : { defaultAgent: "chatgpt", tokenId: `oauth:${clientId}`, principalId: `oauth:${String(grant.id)}`, restrictAgent: true, authType: "oauth" }
    };
  }
}
