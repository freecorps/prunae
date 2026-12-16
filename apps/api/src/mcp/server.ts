/**
 * Model Context Protocol server for coding agents (JSON-RPC 2.0 over a single `POST /mcp`, the Streamable HTTP
 * transport's request/response mode; no server-initiated messages).
 *
 * Methods: `initialize`, `notifications/initialized` (and any other notification: 202, no body), `ping`,
 * `tools/list`, `tools/call`. Five read-only tools expose an org's Prunae data:
 *
 * | Tool                    | What it returns                                                    |
 * |-------------------------|--------------------------------------------------------------------|
 * | `prunae_list_reviews`   | recent reviews (optionally one repository / PR)                    |
 * | `prunae_get_review`     | one review with its parts, findings and pre-merge checks           |
 * | `prunae_list_findings`  | findings of a review or a pull request (filterable by severity)     |
 * | `prunae_list_rules`     | the org's learned review rules                                     |
 * | `prunae_usage_summary`  | rolling 5h / 7d LLM usage per endpoint                              |
 *
 * Transport-agnostic and pure: the HTTP route authenticates the caller and supplies a {@link McpToolHost} bound to
 * the caller's org shard.
 */

export const MCP_PROTOCOL_VERSION = "2025-06-18";
export const MCP_SUPPORTED_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;
export const MCP_SERVER_INFO = { name: "prunae", title: "Prunae PR reviewer", version: "0.1.0" } as const;

export type JsonRpcId = string | number | null;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  method: string;
  params?: unknown;
}

export type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: JsonRpcId; result: unknown }
  | { jsonrpc: "2.0"; id: JsonRpcId; error: { code: number; message: string; data?: unknown } };

export const JSONRPC = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
} as const;

/** Read access to one org shard, implemented by the HTTP route over internal queries. */
export interface McpToolHost {
  listReviews(args: { repository?: string; prNumber?: number; limit: number }): Promise<unknown>;
  getReview(args: { reviewId: string }): Promise<unknown>;
  listFindings(args: { reviewId?: string; repository?: string; prNumber?: number; severity?: string; limit: number }): Promise<unknown>;
  listRules(args: { repository?: string; includeInactive: boolean }): Promise<unknown>;
  usageSummary(args: Record<string, never>): Promise<unknown>;
}

export class McpToolError extends Error {
  override name = "McpToolError";
}

interface ToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: { readOnlyHint: true; openWorldHint: false };
  run: (host: McpToolHost, args: Record<string, unknown>) => Promise<unknown>;
}

const SEVERITIES = ["critical", "high", "medium", "low", "info"];

function optString(args: Record<string, unknown>, key: string, max = 200): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.trim() === "" || value.length > max) throw new McpToolError(`\`${key}\` must be a non-empty string`);
  return value.trim();
}

function optInt(args: Record<string, unknown>, key: string, min: number, max: number): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) throw new McpToolError(`\`${key}\` must be an integer between ${min} and ${max}`);
  return value;
}

const REPOSITORY = { type: "string", description: "Repository full name, e.g. `acme/app`." };
const PR_NUMBER = { type: "integer", minimum: 1, description: "Pull request number (with `repository`)." };
const LIMIT = { type: "integer", minimum: 1, maximum: 100, default: 20 };

export const MCP_TOOLS: readonly ToolDefinition[] = [
  {
    name: "prunae_list_reviews",
    title: "List Prunae reviews",
    description: "Recent Prunae pull request reviews of the organization, newest first: status, verdict, findings posted, cost.",
    inputSchema: { type: "object", additionalProperties: false, properties: { repository: REPOSITORY, prNumber: PR_NUMBER, limit: LIMIT } },
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: (host, args) => {
      const repository = optString(args, "repository");
      const prNumber = optInt(args, "prNumber", 1, 10_000_000);
      return host.listReviews({ ...(repository ? { repository } : {}), ...(prNumber !== undefined ? { prNumber } : {}), limit: optInt(args, "limit", 1, 100) ?? 20 });
    },
  },
  {
    name: "prunae_get_review",
    title: "Get a Prunae review",
    description: "One review by id with its parts, posted and dismissed findings, and pre-merge check results.",
    inputSchema: { type: "object", additionalProperties: false, required: ["reviewId"], properties: { reviewId: { type: "string" } } },
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: (host, args) => {
      const reviewId = optString(args, "reviewId", 100);
      if (!reviewId) throw new McpToolError("`reviewId` is required");
      return host.getReview({ reviewId });
    },
  },
  {
    name: "prunae_list_findings",
    title: "List Prunae findings",
    description: "Findings of a review (`reviewId`) or of a pull request (`repository` + `prNumber`), most severe first.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { reviewId: { type: "string" }, repository: REPOSITORY, prNumber: PR_NUMBER, severity: { type: "string", enum: SEVERITIES }, limit: LIMIT },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: (host, args) => {
      const reviewId = optString(args, "reviewId", 100);
      const repository = optString(args, "repository");
      const prNumber = optInt(args, "prNumber", 1, 10_000_000);
      const severity = optString(args, "severity", 20);
      if (severity !== undefined && !SEVERITIES.includes(severity)) throw new McpToolError(`\`severity\` must be one of ${SEVERITIES.join(", ")}`);
      if (!reviewId && !(repository && prNumber !== undefined)) throw new McpToolError("pass `reviewId`, or `repository` and `prNumber`");
      return host.listFindings({
        ...(reviewId ? { reviewId } : {}),
        ...(repository ? { repository } : {}),
        ...(prNumber !== undefined ? { prNumber } : {}),
        ...(severity ? { severity } : {}),
        limit: optInt(args, "limit", 1, 100) ?? 50,
      });
    },
  },
  {
    name: "prunae_list_rules",
    title: "List learned review rules",
    description: "The organization's learned review rules (active by default), optionally for one repository.",
    inputSchema: { type: "object", additionalProperties: false, properties: { repository: REPOSITORY, includeInactive: { type: "boolean", default: false } } },
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: (host, args) => {
      const repository = optString(args, "repository");
      return host.listRules({ ...(repository ? { repository } : {}), includeInactive: args.includeInactive === true });
    },
  },
  {
    name: "prunae_usage_summary",
    title: "LLM usage summary",
    description: "Rolling 5-hour and 7-day LLM token usage, USD estimate and plan credits per configured endpoint.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: (host) => host.usageSummary({}),
  },
];

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorResponse(id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message, ...(data !== undefined ? { data } : {}) } };
}

function toolList() {
  return MCP_TOOLS.map(({ name, title, description, inputSchema, annotations }) => ({ name, title, description, inputSchema, annotations }));
}

/** Handles one JSON-RPC message; `null` for a notification (nothing to answer). */
export async function handleMcpMessage(message: unknown, host: McpToolHost): Promise<JsonRpcResponse | null> {
  if (!isObject(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    const id = isObject(message) && (typeof message.id === "string" || typeof message.id === "number") ? message.id : null;
    return errorResponse(id, JSONRPC.INVALID_REQUEST, "Invalid JSON-RPC 2.0 request");
  }
  const isNotification = !("id" in message);
  const id: JsonRpcId = typeof message.id === "string" || typeof message.id === "number" ? message.id : null;
  if (isNotification) return null;
  const params = isObject(message.params) ? message.params : {};

  switch (message.method) {
    case "initialize": {
      const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : MCP_PROTOCOL_VERSION;
      const protocolVersion = (MCP_SUPPORTED_VERSIONS as readonly string[]).includes(requested) ? requested : MCP_PROTOCOL_VERSION;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: MCP_SERVER_INFO,
          instructions:
            "Read-only access to Prunae, the evidence-based AI pull request reviewer: reviews, findings, learned rules and LLM usage of your organization. Use prunae_list_findings before fixing a PR to see what the reviewer flagged.",
        },
      };
    }
    case "ping":
      return { jsonrpc: "2.0", id, result: {} };
    case "tools/list":
      return { jsonrpc: "2.0", id, result: { tools: toolList() } };
    case "tools/call": {
      const name = params.name;
      const tool = MCP_TOOLS.find((t) => t.name === name);
      if (!tool) return errorResponse(id, JSONRPC.INVALID_PARAMS, `Unknown tool: ${typeof name === "string" ? name : "(missing)"}`);
      const args = params.arguments === undefined ? {} : params.arguments;
      if (!isObject(args)) return errorResponse(id, JSONRPC.INVALID_PARAMS, "`arguments` must be an object");
      try {
        const value = await tool.run(host, args);
        return {
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: JSON.stringify(value, null, 2) }], structuredContent: { result: value }, isError: false },
        };
      } catch (error) {
        // Tool failures are results the model can read, not protocol errors.
        const text = error instanceof McpToolError ? error.message : "The tool failed; try again or narrow the request.";
        return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], isError: true } };
      }
    }
    default:
      return errorResponse(id, JSONRPC.METHOD_NOT_FOUND, `Method not found: ${message.method}`);
  }
}

/** Handles a JSON-RPC body (single message or batch). `null` when it held only notifications. */
export async function handleMcpBody(body: string, host: McpToolHost): Promise<JsonRpcResponse | JsonRpcResponse[] | null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return errorResponse(null, JSONRPC.PARSE_ERROR, "Parse error");
  }
  if (Array.isArray(parsed)) {
    if (parsed.length === 0) return errorResponse(null, JSONRPC.INVALID_REQUEST, "Empty batch");
    const responses = (await Promise.all(parsed.slice(0, 50).map((m) => handleMcpMessage(m, host)))).filter((r): r is JsonRpcResponse => r !== null);
    return responses.length > 0 ? responses : null;
  }
  return handleMcpMessage(parsed, host);
}
