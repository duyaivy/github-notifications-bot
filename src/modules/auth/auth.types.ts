import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { OAuthTokenVerifier } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AgentKey } from "../notification/notification.types.js";
import type { AgentDestination } from "../agent-thread/agent-thread.types.js";

export type { AuthInfo, OAuthTokenVerifier };

declare module "express-serve-static-core" {
  interface Request {
    auth?: AuthInfo;
  }
}

export interface AgentTokenVerifier extends OAuthTokenVerifier {
  isConfigured(): boolean | Promise<boolean>;
}

export function extractDefaultAgent(authInfo: AuthInfo | undefined): AgentKey | undefined {
  const candidate = authInfo?.extra?.defaultAgent;
  return typeof candidate === "string" ? (candidate as AgentKey) : undefined;
}

export function extractDestination(authInfo: AuthInfo | undefined): AgentDestination | undefined {
  const destination = authInfo?.extra?.destination;
  if (typeof destination === "object" && destination !== null &&
      "id" in destination && typeof destination.id === "string" &&
      "threadName" in destination && typeof destination.threadName === "string") {
    return { id: destination.id, threadName: destination.threadName };
  }
  return undefined;
}

export function extractPrincipal(authInfo: AuthInfo | undefined): string | undefined {
  const id = authInfo?.extra?.principalId;
  return typeof id === "string" ? id : undefined;
}

export function extractRestrictedAgent(authInfo: AuthInfo | undefined): AgentKey | undefined {
  return authInfo?.extra?.restrictAgent === true ? extractDefaultAgent(authInfo) : undefined;
}
