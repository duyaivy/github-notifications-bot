import type { Request } from "express";
import { env } from "../../config/env.js";
import { AGENT_STATUSES, CANONICAL_AGENTS } from "../agent-notify/agent-notify.types.js";

export function resolvePublicBaseUrl(req: Request): string {
  if (env.PUBLIC_BASE_URL) {
    return env.PUBLIC_BASE_URL.replace(/\/$/, "");
  }

  const hostHeader = req.get("host")?.trim();
  if (hostHeader && /^[a-zA-Z0-9.-]+(?::\d{1,5})?$/.test(hostHeader)) {
    const protocol = req.protocol === "https" ? "https" : "http";
    return `${protocol}://${hostHeader}`;
  }

  return `http://localhost:${env.PORT}`;
}

export function buildLlmsTxt(baseUrl: string): string {
  return `# Discord Notify Bot — AI Agent API

> Send task completion, approval-needed, and status notifications from AI agents (Muse, ChatGPT, Gemini, Claude, Codex, Cursor) to dedicated Discord threads.

## Discord routing
- A dashboard API key is bound to one named Discord thread. Omit \`agent\` unless you want to include your canonical platform as metadata. The key selects the destination.
- Legacy credentials use canonical platform threads: ${CANONICAL_AGENTS.map((a) => `\`${a}\``).join(", ")}. Pass the platform in \`agent\` when your credential does not supply a default. A platform-prefixed legacy key provides a default and may still explicitly select another canonical agent for compatibility; use a managed key or bound OAuth for enforced destination isolation.
- Put task details in \`task\`, \`title\`, \`summary\`, \`actionNeeded\`, and \`fields\`.

- OAuth can be linked to an active Dashboard API key during owner approval; an unbound OAuth grant is restricted to the ChatGPT thread. Bound OAuth and its direct key select the same managed destination.

## Authentication
All notification and MCP endpoints require a Bearer token:
\`\`\`
Authorization: Bearer <YOUR_AGENT_TOKEN>
\`\`\`
The owner can issue a named-thread key at \`/dashboard\`. A legacy token bound to a platform such as \`muse\` supplies a fixed default \`agent\`.

For a ChatGPT custom MCP connector, connect to the MCP URL using OAuth. Enter the configured OAuth owner secret, not the Dashboard login password, and optionally enter an active Dashboard API key in the approval form for its managed thread. The OAuth access token applies only to MCP; use direct API/legacy keys for REST. Do not send both credentials with the same request. Revoking the linked API key prevents further OAuth access and refresh; a separate OAuth revocation leaves the key itself intact.

## Base URL
\`${baseUrl}\`

## REST Endpoints

### 1. Send Notification
\`POST ${baseUrl}/api/v1/notifications\`
Headers:
- \`Authorization: Bearer <YOUR_AGENT_TOKEN>\`
- \`Content-Type: application/json\`
- Optional \`Idempotency-Key: <unique-key>\`

Request Body Fields:
- \`agent\` (string, optional for dashboard keys or credentials with a default platform): One of ${CANONICAL_AGENTS.join(", ")}
- \`status\` (string, optional, default \`"completed"\`):
  - \`"completed"\`: Task finished
  - \`"needs_approval"\`: Paused waiting for user approval, confirmation, login, or payment
  - \`"error"\`: Failed or blocked (e.g. CAPTCHA, timeout)
  - \`"info"\`: Progress update
- \`title\` (string, required, max 200): Short headline shown in Discord
- \`task\` (string, optional, max 150): Task name (shown inside embed, never creates a new thread)
- \`actionNeeded\` (string, optional, max 500): What the user needs to click/approve right now
- \`summary\` (string, optional, max 3000): Detailed findings, prices, links, or next steps
- \`url\` (string, optional): Relevant http/https link
- \`fields\` (array, optional, max 10): \`[{ "name": "Price", "value": "7.820.000 VND", "inline": true }]\`
- \`idempotencyKey\` (string, optional, max 160): Prevents duplicate Discord messages on retries

Example (Task Completed):
\`\`\`json
{
  "agent": "muse",
  "status": "completed",
  "task": "Flight search SGN -> NRT (Dec 12-18)",
  "title": "Found cheapest round-trip fare: 7.82M VND",
  "summary": "Zipair ZG52 is cheapest including 20kg baggage.",
  "fields": [
    { "name": "Airline", "value": "Zipair ZG52", "inline": true },
    { "name": "Total", "value": "7,820,000 VND", "inline": true }
  ],
  "idempotencyKey": "flight-20261125-done"
}
\`\`\`

Example (Needs Approval):
\`\`\`json
{
  "agent": "muse",
  "status": "needs_approval",
  "task": "Flight booking SGN -> NRT",
  "title": "Waiting for approval before checkout",
  "actionNeeded": "Open Muse and click Allow on checkout confirmation",
  "summary": "Selected ZG52, 7.82M VND total. Paused before payment.",
  "idempotencyKey": "flight-20261125-approve"
}
\`\`\`

Response (\`202 Accepted\`):
\`\`\`json
{
  "accepted": true,
  "duplicate": false,
  "jobId": 42,
  "agent": "muse",
  "threadName": "muse",
  "status": "completed",
  "queueStatus": "pending"
}
\`\`\`

For a dashboard key, \`threadName\` is the assigned Discord thread name. The response returns \`agent: null\` when the request omits a platform.

### 2. Check Delivery Status
\`GET ${baseUrl}/api/v1/notifications/{jobId}\`

### 3. List Discord notification threads
\`GET ${baseUrl}/api/v1/threads\`

## MCP Endpoint (Streamable HTTP)
- Endpoint: \`POST ${baseUrl}/mcp\`
- Auth: \`Authorization: Bearer <YOUR_AGENT_TOKEN>\`
- Tools:
  - \`send_notification\`: Queue a notification to Discord
  - \`list_agents\`: Show the assigned Discord thread or permitted canonical bindings
  - \`get_notification_status\`: Check authorized delivery status for a queued \`jobId\`

## Machine-Readable Schema
- OpenAPI 3.1: \`${baseUrl}/openapi.json\`
- Human Docs: \`${baseUrl}/docs/ai\`
`;
}

export function buildOpenApiSpec(baseUrl: string): Record<string, unknown> {
  return {
    openapi: "3.1.0",
    info: {
      title: "Discord Notify Bot — AI Agent API",
      version: "1.0.0",
      description:
        "Queue AI agent notifications into a thread assigned by a dashboard key or a canonical platform thread."
    },
    servers: [{ url: baseUrl }],
    security: [{ bearerAuth: [] }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          description: "Dashboard-issued bearer key or a legacy bearer token from AGENT_API_TOKENS"
        }
      },
      schemas: {
        AgentKey: {
          type: "string",
          enum: [...CANONICAL_AGENTS],
          description: "Canonical AI platform key. Fixed when the credential declares a platform; managed credentials use the assigned destination."
        },
        AgentStatus: {
          type: "string",
          enum: [...AGENT_STATUSES],
          default: "completed"
        },
        NotificationField: {
          type: "object",
          required: ["name", "value"],
          properties: {
            name: { type: "string", minLength: 1, maxLength: 100 },
            value: { type: "string", minLength: 1, maxLength: 500 },
            inline: { type: "boolean" }
          }
        },
        CreateAgentNotificationRequest: {
          type: "object",
          required: ["title"],
          properties: {
            agent: { $ref: "#/components/schemas/AgentKey" },
            status: { $ref: "#/components/schemas/AgentStatus" },
            task: { type: "string", minLength: 1, maxLength: 150 },
            title: { type: "string", minLength: 1, maxLength: 200 },
            summary: { type: "string", minLength: 1, maxLength: 3000 },
            actionNeeded: { type: "string", minLength: 1, maxLength: 500 },
            url: { type: "string", format: "uri", maxLength: 1000 },
            fields: {
              type: "array",
              maxItems: 10,
              items: { $ref: "#/components/schemas/NotificationField" }
            },
            accountHint: { type: "string", minLength: 1, maxLength: 80 },
            idempotencyKey: { type: "string", minLength: 1, maxLength: 160 }
          }
        },
        EnqueueAgentNotificationResponse: {
          type: "object",
          properties: {
            accepted: { type: "boolean" },
            duplicate: { type: "boolean" },
            jobId: { type: ["integer", "null"] },
            agent: { anyOf: [{ $ref: "#/components/schemas/AgentKey" }, { type: "null" }] },
            threadName: { type: "string", description: "Assigned Discord thread name" },
            status: { $ref: "#/components/schemas/AgentStatus" },
            queueStatus: { type: "string", enum: ["pending", "processing", "completed", "failed"] }
          }
        },
        AgentJobStatusResponse: {
          type: "object",
          properties: {
            jobId: { type: "integer" },
            status: { type: "string", enum: ["pending", "processing", "completed", "failed"] },
            attempts: { type: "integer" },
            maxAttempts: { type: "integer" },
            lastError: { type: ["string", "null"] },
            agent: { anyOf: [{ $ref: "#/components/schemas/AgentKey" }, { type: "null" }] },
            notificationStatus: { $ref: "#/components/schemas/AgentStatus" },
            createdAt: { type: "string", format: "date-time" },
            updatedAt: { type: "string", format: "date-time" },
            completedAt: { type: ["string", "null"], format: "date-time" }
          }
        },
        ErrorResponse: {
          type: "object",
          properties: {
            error: {
              type: "object",
              properties: {
                message: { type: "string" }
              }
            }
          }
        }
      }
    },
    paths: {
      "/api/v1/notifications": {
        post: {
          summary: "Queue an AI agent notification for Discord delivery",
          operationId: "sendNotification",
          parameters: [
            {
              name: "Idempotency-Key",
              in: "header",
              required: false,
              schema: { type: "string", maxLength: 160 }
            }
          ],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/CreateAgentNotificationRequest" }
              }
            }
          },
          responses: {
            "202": {
              description: "Notification accepted and queued for Discord delivery",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/EnqueueAgentNotificationResponse" }
                }
              }
            },
            "400": {
              description: "Validation error",
              content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } }
            },
            "401": {
              description: "Missing or invalid bearer token",
              content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } }
            },
            "429": {
              description: "Rate limit exceeded",
              content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } }
            }
          }
        }
      },
      "/api/v1/notifications/{jobId}": {
        get: {
          summary: "Get delivery status for a queued AI notification",
          operationId: "getNotificationStatus",
          parameters: [
            {
              name: "jobId",
              in: "path",
              required: true,
              schema: { type: "integer", minimum: 1 }
            }
          ],
          responses: {
            "200": {
              description: "Notification job status",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/AgentJobStatusResponse" }
                }
              }
            },
            "404": {
              description: "Job not found",
              content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } }
            }
          }
        }
      },
      "/api/v1/threads": {
        get: {
          summary: "List available Discord notification threads",
          operationId: "listAgentThreads",
          responses: {
            "200": {
              description: "The dashboard key's assigned thread or the canonical threads available to a legacy credential"
            }
          }
        }
      }
    }
  };
}

export function buildAiDocsHtml(baseUrl: string): string {
  const safeBase = escapeHtml(baseUrl);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Discord Notify Bot — AI Agent Docs</title>
  <link rel="icon" href="/favicon.ico?v=notify-bot" />
  <style>
    :root { color-scheme: light dark; font-family: system-ui, -apple-system, sans-serif; line-height: 1.5; }
    body { max-width: 860px; margin: 2rem auto; padding: 0 1rem; }
    pre { overflow-x: auto; padding: 1rem; border-radius: 8px; background: rgba(127, 127, 127, 0.14); }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.9em; }
    .links { display: flex; gap: 1rem; flex-wrap: wrap; margin: 1rem 0; }
    .links a { padding: 0.4rem 0.75rem; border-radius: 6px; border: 1px solid rgba(127, 127, 127, 0.35); text-decoration: none; color: inherit; }
  </style>
</head>
<body>
  <h1>Discord Notify Bot — AI Agent Integration</h1>
  <p>Send task completion (<code>completed</code>) and approval requests (<code>needs_approval</code>) to an assigned Dashboard thread or permitted canonical AI threads.</p>
  <div class="links">
    <a href="/llms.txt">/llms.txt (AI Instructions)</a>
    <a href="/openapi.json">/openapi.json (OpenAPI 3.1)</a>
  </div>
  <h2>Quick cURL Test</h2>
  <pre><code>curl -X POST "${safeBase}/api/v1/notifications" \\
  -H "Authorization: Bearer &lt;YOUR_AGENT_TOKEN&gt;" \\
  -H "Content-Type: application/json" \\
  -d '{
    "agent": "muse",
    "status": "needs_approval",
    "task": "Flight search SGN -&gt; NRT",
    "title": "Found 7.82M VND fare — waiting for approval",
    "actionNeeded": "Open Muse and approve checkout",
    "summary": "Zipair ZG52 includes 20kg checked bag."
  }'</code></pre>
  <h2>Prompt Snippet for Muse AI</h2>
  <pre><code>Read ${safeBase}/llms.txt first. When you finish this task or pause waiting for my approval, send a Discord notification to ${safeBase}/api/v1/notifications using Authorization: Bearer &lt;YOUR_AGENT_TOKEN&gt; and agent="muse".</code></pre>
  <h2>ChatGPT / Dot OAuth</h2>
  <p>Connect a custom MCP app at <code>${safeBase}/mcp</code> using OAuth. On the owner approval page, enter the configured OAuth owner secret and optionally an active Dashboard API key to bind to its managed thread. Leave the API key blank for the default ChatGPT thread. OAuth credentials are for MCP only. Do not enter both credential types in the same API call.</p>
  <p>Use the <a href="/dashboard">owner dashboard</a> to manage keys and revoke individual OAuth connections.</p>
  <h2>MCP Streamable HTTP Config (Claude Code / Codex / Cursor)</h2>
  <pre><code>{
  "mcpServers": {
    "discord-notify": {
      "type": "http",
      "url": "${safeBase}/mcp",
      "headers": {
        "Authorization": "Bearer &lt;YOUR_AGENT_TOKEN&gt;"
      }
    }
  }
}</code></pre>
</body>
</html>
`;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
