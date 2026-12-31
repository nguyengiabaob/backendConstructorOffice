import { BadRequestException, Injectable } from "@nestjs/common";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { jsonSchema, tool, type ToolSet } from "ai";
import type { JSONSchema7 } from "ai";
import type { McpActorContext } from "../MCP/mcp-auth.service";
import { McpToolsService } from "../MCP/mcp-tools.service";
import {
  createContextNonce,
  wrapUntrustedData,
} from "./untrusted-data.util";

export const MAX_AUTO_WRITES_PER_TURN = 5;

// Financial / BOQ quotation write tools ALWAYS require explicit HITL approval,
// even when executionMode === "auto" and no untrusted files are attached.
export const ALWAYS_APPROVE_TOOLS: ReadonlySet<string> = new Set([
  "create_quotation_draft",
  "import_quotation_items",
]);

export type ChatExecutionMode = "approve" | "auto";

export interface ChatToolEvent {
  toolCallId: string;
  toolName: string;
  status: "running" | "done" | "error";
  args?: Record<string, unknown>;
  summary?: string;
  sources?: Array<{ title: string; url: string }>;
}

export interface DiscoveredMcpTool {
  name: string;
  description: string;
  readOnly: boolean;
}

export interface McpBridgeSessionOptions {
  nonce?: string;
  hasUntrustedAttachment?: boolean;
  language?: "vi" | "en";
}

export interface McpBridgeSession {
  tools: ToolSet;
  discoveredTools: DiscoveredMcpTool[];
  effectiveExecutionMode: ChatExecutionMode;
  isWriteTool: (toolName: string) => boolean;
  requiresApproval: (toolName: string) => boolean;
  checkWritePermission: (
    toolName: string,
    args: Record<string, unknown>,
    options?: { logDenied?: boolean },
  ) => Promise<{ allowed: true } | { allowed: false; reason: string }>;
  close: () => Promise<void>;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`)
    .join(",")}}`;
}

export function formatPermissionDeniedMessage(
  reason: string,
  language: "vi" | "en",
): string {
  const prefix =
    language === "en"
      ? "You don't have permission to perform this action."
      : "Bạn không có quyền thực hiện thao tác này.";
  return reason ? `${prefix} (${reason})` : prefix;
}

function buildPermissionDeniedPayload(
  reason: string,
  language: "vi" | "en",
) {
  return {
    isError: true,
    code: "PERMISSION_DENIED",
    reason,
    error: formatPermissionDeniedMessage(reason, language),
    instruction:
      "Do NOT retry this denied action. Inform the user plainly that they do not have permission to perform this action.",
  };
}

function isPermissionDeniedText(text: string): boolean {
  return /permission denied|do not have permission|admin role required|forbidden|account is not active|không có quyền/i.test(
    text,
  );
}

export interface ApprovedToolExecutionResult {
  ok: boolean;
  data: unknown;
  summary: string;
}

const UNSUPPORTED_JSON_SCHEMA_KEYS = new Set([
  "$schema",
  "$id",
  "propertyNames",
  "unevaluatedProperties",
  "unevaluatedItems",
  "patternProperties",
  "dependentRequired",
  "dependentSchemas",
  "contentEncoding",
  "contentMediaType",
]);

function sanitizeSchemaNode(node: unknown, isRoot = false): unknown {
  if (Array.isArray(node)) {
    return node.map((item) => sanitizeSchemaNode(item, false));
  }
  if (!node || typeof node !== "object") {
    return node;
  }

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (UNSUPPORTED_JSON_SCHEMA_KEYS.has(key) || value === undefined) {
      continue;
    }
    if (key === "properties" && value && typeof value === "object" && !Array.isArray(value)) {
      const sanitizedProps: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(
        value as Record<string, unknown>,
      )) {
        sanitizedProps[propName] = sanitizeSchemaNode(propSchema, false);
      }
      out.properties = sanitizedProps;
      continue;
    }
    if (key === "required" && Array.isArray(value)) {
      if (value.length > 0) {
        out.required = value;
      }
      continue;
    }
    if (
      key === "items" ||
      key === "additionalProperties" ||
      key === "anyOf" ||
      key === "oneOf" ||
      key === "allOf"
    ) {
      out[key] = sanitizeSchemaNode(value, false);
      continue;
    }
    out[key] = value;
  }

  if (isRoot) {
    if (!out.type) {
      out.type = "object";
    }
    if (out.type === "object" && !out.properties) {
      out.properties = {};
    }
  }

  return out;
}

export function normalizeInputSchema(raw: unknown): JSONSchema7 {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return sanitizeSchemaNode(raw, true) as JSONSchema7;
  }
  return { type: "object", properties: {} };
}

function extractMcpText(result: unknown): string {
  if (!result || typeof result !== "object") return "";
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return "";
  return content
    .map((item) => {
      if (item && typeof item === "object" && "text" in item) {
        return typeof (item as { text?: unknown }).text === "string"
          ? (item as { text: string }).text
          : "";
      }
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function parseMcpPayload(text: string): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export function summarizeToolResult(
  toolName: string,
  data: unknown,
  isError: boolean,
): string {
  if (isError) {
    const msg = typeof data === "string" ? data : JSON.stringify(data);
    return msg.length > 240 ? `${msg.slice(0, 240)}...` : msg;
  }
  if (Array.isArray(data)) {
    return `${toolName}: returned ${data.length} item(s)`;
  }
  if (data && typeof data === "object") {
    const rec = data as Record<string, unknown>;
    if (Array.isArray(rec.data)) {
      const total =
        typeof rec.total === "number" ? rec.total : rec.data.length;
      return `${toolName}: returned ${rec.data.length} of ${total} item(s)`;
    }
    if (typeof rec.summary === "string") {
      return `${toolName}: ${rec.summary}`;
    }
    if (typeof rec.name === "string") {
      return `${toolName}: ${rec.name}`;
    }
    if (typeof rec.id === "number" || typeof rec.id === "string") {
      return `${toolName}: #${rec.id}`;
    }
  }
  return `${toolName}: completed`;
}

export function summarizeWriteToolCall(
  toolName: string,
  args: Record<string, unknown>,
): string {
  const highlights: string[] = [];
  for (const key of [
    "id",
    "projectId",
    "quotationId",
    "title",
    "name",
    "projectCode",
    "summary",
    "mode",
    "isVariationOrder",
    "parentQuotationId",
    "status",
    "priority",
    "lang",
  ]) {
    const val = args[key];
    if (val !== undefined && val !== null && val !== "") {
      highlights.push(`${key}=${String(val)}`);
    }
  }
  if (highlights.length === 0) {
    return `Execute ${toolName}`;
  }
  return `${toolName} (${highlights.slice(0, 4).join(", ")})`;
}

@Injectable()
export class McpBridgeService {
  constructor(private readonly mcpToolsService: McpToolsService) {}

  private async connectClient(actor: McpActorContext) {
    const server = this.mcpToolsService.createServerForActor(actor);
    const client = new Client(
      { name: "myoffice-chat-workspace", version: "1.0.0" },
      { capabilities: {} },
    );
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();

    await server.connect(serverTransport);
    await client.connect(clientTransport);

    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      await Promise.allSettled([client.close(), server.close()]);
    };

    return { client, close };
  }

  public async openSession(
    actor: McpActorContext,
    executionMode: ChatExecutionMode,
    onToolEvent?: (event: ChatToolEvent) => void,
    options?: McpBridgeSessionOptions,
  ): Promise<McpBridgeSession> {
    const { client, close } = await this.connectClient(actor);
    const nonce = options?.nonce ?? createContextNonce();
    const language = options?.language ?? "vi";
    const hasUntrustedAttachment = Boolean(options?.hasUntrustedAttachment);
    // Downgrade auto writes to approve when untrusted attachments taint the turn.
    const effectiveExecutionMode: ChatExecutionMode = hasUntrustedAttachment
      ? "approve"
      : executionMode;

    try {
      const listed = await client.listTools();
      const tools: ToolSet = {};
      const discoveredTools: DiscoveredMcpTool[] = [];
      const writeToolNames = new Set<string>();
      let autoWriteCount = 0;
      const seenWriteCalls = new Set<string>();

      for (const mcpTool of listed.tools) {
        const readOnly = mcpTool.annotations?.readOnlyHint === true;
        if (!readOnly) {
          writeToolNames.add(mcpTool.name);
        }
        discoveredTools.push({
          name: mcpTool.name,
          description: mcpTool.description ?? "",
          readOnly,
        });

        const schema = jsonSchema<Record<string, unknown>>(
          normalizeInputSchema(mcpTool.inputSchema),
        );

        const shouldAttachExecute =
          readOnly ||
          (effectiveExecutionMode === "auto" &&
            !ALWAYS_APPROVE_TOOLS.has(mcpTool.name));

        if (shouldAttachExecute) {
          tools[mcpTool.name] = tool({
            description: mcpTool.description,
            inputSchema: schema,
            execute: async (input, callOptions) => {
              const args =
                input && typeof input === "object"
                  ? (input as Record<string, unknown>)
                  : {};
              const toolCallId =
                callOptions?.toolCallId || `${mcpTool.name}-${Date.now()}`;

              if (!readOnly) {
                if (autoWriteCount >= MAX_AUTO_WRITES_PER_TURN) {
                  const message =
                    language === "en"
                      ? `Auto-execution limit reached (max ${MAX_AUTO_WRITES_PER_TURN} write actions per turn). Ask the user to confirm in a follow-up turn before continuing.`
                      : `Đã đạt giới hạn tự động thực thi (tối đa ${MAX_AUTO_WRITES_PER_TURN} thao tác ghi mỗi lượt). Hãy hỏi người dùng xác nhận ở lượt tiếp theo trước khi tiếp tục.`;
                  onToolEvent?.({
                    toolCallId,
                    toolName: mcpTool.name,
                    status: "error",
                    args,
                    summary: message,
                  });
                  return {
                    isError: true,
                    code: "AUTO_WRITE_LIMIT",
                    error: message,
                    instruction:
                      "Stop calling write tools and ask the user to confirm in a follow-up turn.",
                  };
                }

                const dedupKey = `${mcpTool.name}:${canonicalJson(args)}`;
                if (seenWriteCalls.has(dedupKey)) {
                  const message =
                    language === "en"
                      ? `Blocked duplicate write call "${mcpTool.name}" with identical arguments in this turn.`
                      : `Đã chặn thao tác ghi trùng lặp "${mcpTool.name}" với cùng tham số trong lượt này.`;
                  onToolEvent?.({
                    toolCallId,
                    toolName: mcpTool.name,
                    status: "error",
                    args,
                    summary: message,
                  });
                  return {
                    isError: true,
                    code: "DUPLICATE_WRITE_BLOCKED",
                    error: message,
                    instruction:
                      "Do NOT repeat the same write call in this turn.",
                  };
                }
                seenWriteCalls.add(dedupKey);
              }

              onToolEvent?.({
                toolCallId,
                toolName: mcpTool.name,
                status: "running",
                args,
              });

              try {
                const callResult = await client.callTool({
                  name: mcpTool.name,
                  arguments: args,
                });
                const isError = callResult.isError === true;
                const text = extractMcpText(callResult);
                const parsed = parseMcpPayload(text);

                if (isError && isPermissionDeniedText(text)) {
                  const deniedPayload = buildPermissionDeniedPayload(
                    text,
                    language,
                  );
                  onToolEvent?.({
                    toolCallId,
                    toolName: mcpTool.name,
                    status: "error",
                    args,
                    summary: deniedPayload.error,
                  });
                  return deniedPayload;
                }

                const summary = summarizeToolResult(
                  mcpTool.name,
                  parsed,
                  isError,
                );

                if (!readOnly && !isError) {
                  autoWriteCount += 1;
                }

                onToolEvent?.({
                  toolCallId,
                  toolName: mcpTool.name,
                  status: isError ? "error" : "done",
                  args,
                  summary,
                });

                if (isError) {
                  return { isError: true, error: text || "Tool execution failed" };
                }

                // Wrap every MCP read result in untrusted nonce-tagged framing.
                return readOnly
                  ? wrapUntrustedData(parsed, `mcp:${mcpTool.name}`, nonce)
                  : parsed;
              } catch (err) {
                const message =
                  err instanceof Error ? err.message : "Tool execution failed";
                if (isPermissionDeniedText(message)) {
                  const deniedPayload = buildPermissionDeniedPayload(
                    message,
                    language,
                  );
                  onToolEvent?.({
                    toolCallId,
                    toolName: mcpTool.name,
                    status: "error",
                    args,
                    summary: deniedPayload.error,
                  });
                  return deniedPayload;
                }
                onToolEvent?.({
                  toolCallId,
                  toolName: mcpTool.name,
                  status: "error",
                  args,
                  summary: message,
                });
                return { isError: true, error: message };
              }
            },
          });
        } else {
          // Omit execute in approve mode so streamText pauses for HITL confirmation.
          tools[mcpTool.name] = tool({
            description: mcpTool.description,
            inputSchema: schema,
          });
        }
      }

      return {
        tools,
        discoveredTools,
        effectiveExecutionMode,
        isWriteTool: (toolName: string) => writeToolNames.has(toolName),
        requiresApproval: (toolName: string) =>
          writeToolNames.has(toolName) &&
          (effectiveExecutionMode === "approve" ||
            ALWAYS_APPROVE_TOOLS.has(toolName)),
        checkWritePermission: (toolName, args, checkOpts) =>
          this.mcpToolsService.checkWritePermission(
            actor,
            toolName,
            args,
            checkOpts,
          ),
        close,
      };
    } catch (err) {
      await close();
      throw err;
    }
  }

  public async executeApprovedTool(
    actor: McpActorContext,
    toolName: string,
    argsInput: unknown,
  ): Promise<ApprovedToolExecutionResult> {
    const args =
      argsInput && typeof argsInput === "object" && !Array.isArray(argsInput)
        ? (argsInput as Record<string, unknown>)
        : {};

    const { client, close } = await this.connectClient(actor);
    try {
      const listed = await client.listTools();
      const matched = listed.tools.find((t) => t.name === toolName);
      if (!matched) {
        throw new BadRequestException(`Unknown MCP tool "${toolName}"`);
      }

      const callResult = await client.callTool({
        name: toolName,
        arguments: args,
      });
      const isError = callResult.isError === true;
      const text = extractMcpText(callResult);
      const data = parseMcpPayload(text);
      const summary = summarizeToolResult(toolName, data, isError);

      return {
        ok: !isError,
        data,
        summary,
      };
    } finally {
      await close();
    }
  }
}
