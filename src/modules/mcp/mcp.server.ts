import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { safeErrorMessage } from "../../common/errors.js";
import {
  AGENT_STATUSES,
  agentFieldSchema,
  CANONICAL_AGENTS
} from "../agent-notify/agent-notify.types.js";
import type { AgentNotifyService } from "../agent-notify/agent-notify.service.js";
import { extractDefaultAgent, extractDestination, extractPrincipal, extractRestrictedAgent } from "../auth/auth.types.js";

export function createNotifyMcpServer(agentNotify: AgentNotifyService): McpServer {
  const server = new McpServer({
    name: "discord-notify-bot",
    version: "0.1.0"
  });

  server.registerTool(
    "send_notification",
    {
      title: "Send Discord Notification",
      description:
        "Queue a Discord notification. A dashboard API key sends to its assigned thread. Legacy keys and OAuth use the canonical AI platform supplied as agent or set by the credential.",
      inputSchema: {
        agent: z
          .enum(CANONICAL_AGENTS)
          .optional()
          .describe("Canonical AI platform name. Optional for dashboard keys and credentials with a default platform."),
        status: z
          .enum(AGENT_STATUSES)
          .default("completed")
          .describe("Use 'completed' when finished, 'needs_approval' when paused awaiting user action/approval, 'error' when blocked/failed, 'info' for updates."),
        title: z.string().trim().min(1).max(200).describe("Short headline for the Discord embed."),
        task: z.string().trim().min(1).max(150).optional().describe("Optional task label shown inside the embed."),
        actionNeeded: z
          .string()
          .trim()
          .min(1)
          .max(500)
          .optional()
          .describe("Exact action the user should take right now (especially for needs_approval)."),
        summary: z.string().trim().min(1).max(3000).optional().describe("Detailed findings, prices, or result summary."),
        url: z.string().trim().url().max(1000).optional().describe("Optional http(s) reference URL."),
        fields: z.array(agentFieldSchema).max(10).optional().describe("Optional structured key-value fields."),
        accountHint: z.string().trim().min(1).max(80).optional().describe("Optional display label for embed footer only."),
        idempotencyKey: z.string().trim().min(1).max(160).optional().describe("Optional deduplication key for retries.")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true
      }
    },
    async (args, extra) => {
      try {
        const result = await agentNotify.enqueueNotification(args, {
          defaultAgent: extractDefaultAgent(extra.authInfo),
          destination: extractDestination(extra.authInfo),
          principalId: extractPrincipal(extra.authInfo),
          restrictedAgent: extractRestrictedAgent(extra.authInfo)
        });
        return {
          content: [{ type: "text", text: JSON.stringify(result) }]
        };
      } catch (error) {
        return {
          isError: true,
          content: [{ type: "text", text: JSON.stringify({ error: safeErrorMessage(error) }) }]
        };
      }
    }
  );

  server.registerTool(
    "list_agents",
    {
      title: "List Discord Notification Threads",
      description: "List the thread assigned to your dashboard key, or canonical platform threads for legacy credentials.",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (_args, extra) => {
      const result = await agentNotify.listAgents(extractDestination(extra.authInfo), extractRestrictedAgent(extra.authInfo));
      return {
        content: [{ type: "text", text: JSON.stringify(result) }]
      };
    }
  );

  server.registerTool(
    "get_notification_status",
    {
      title: "Get Notification Delivery Status",
      description: "Check queue delivery status ('pending', 'processing', 'completed', 'failed') for an enqueued jobId.",
      inputSchema: {
        jobId: z.number().int().positive().describe("Numeric jobId returned by send_notification.")
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async ({ jobId }, extra) => {
      const status = await agentNotify.getJobStatus(jobId, extractDestination(extra.authInfo), extractPrincipal(extra.authInfo));
      if (!status) {
        return {
          isError: true,
          content: [{ type: "text", text: JSON.stringify({ error: "Notification job not found", jobId }) }]
        };
      }
      return {
        content: [{ type: "text", text: JSON.stringify(status) }]
      };
    }
  );

  return server;
}
