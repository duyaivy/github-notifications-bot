import { InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { HttpError } from "../../common/http-error.js";
import type { AgentTokenVerifier, AuthInfo } from "./auth.types.js";
import type { StaticBearerTokenVerifier } from "./bearer-token.verifier.js";
import type { ManagedKey, ManagedKeyRepository } from "./managed-key.repository.js";

export class ManagedBearerTokenVerifier implements AgentTokenVerifier {
  public constructor(
    private readonly legacy: StaticBearerTokenVerifier,
    private readonly keys: ManagedKeyRepository,
    private readonly findOAuthToken?: (token: string) => Promise<AuthInfo | null>
  ) {}

  public isConfigured(): boolean | Promise<boolean> {
    return this.legacy.isConfigured() || Boolean(this.findOAuthToken) || this.keys.hasAny();
  }

  public async verifyAccessToken(token: string): Promise<AuthInfo> {
    const legacy = this.legacy.match(token);
    if (legacy) {
      const claim = await this.keys.findLegacyClaim(legacy);
      if (claim?.key.revokedAt) throw new InvalidTokenError("Invalid bearer token");
      if (claim?.key.activatedAt) {
        if (!claim.matches) throw new HttpError(503, "Managed API key authentication is unavailable.");
        return managedAuth(claim.key);
      }
      return this.legacy.authInfo(legacy);
    }

    const oauth = await this.findOAuthToken?.(token);
    if (oauth) return oauth;
    const key = await this.keys.findActive(token);
    if (!key) throw new InvalidTokenError("Invalid bearer token");
    return managedAuth(key);
  }
}

function managedAuth(key: ManagedKey): AuthInfo {
  return {
    token: key.id,
    clientId: `managed:${key.id}`,
    scopes: ["notify:write", "notify:read"],
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    extra: { tokenId: key.id, destination: key.destination, principalId: `managed:${key.destination.id}`, authType: "api_key" }
  };
}
