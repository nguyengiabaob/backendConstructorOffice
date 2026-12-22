import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { stepCountIs, streamText, type ModelMessage } from "ai";
import { PrismaService } from "../../../shared/Database/prisma.service";
import {
  AiProviderId,
  LlmProviderRegistry,
} from "./providers/llm-provider.registry";
import { AffectedDomain, AiToolsRegistry } from "./tools/ai-tools.registry";

const PROPOSAL_TTL_MS = 30 * 60 * 1000;
const MAX_AGENT_STEPS = 6;
const MAX_HISTORY_MESSAGES = 20;

export interface AiChatContext {
  route?: string;
  projectId?: number | null;
  taskId?: number | null;
  workflowId?: string | null;
  language?: "vi" | "en";
  pageSummary?: Record<string, unknown>;
}

export interface StreamChatInput {
  conversationId?: number;
  message: string;
  provider?: AiProviderId;
  model?: string;
  context?: AiChatContext;
}

export type SseEmit = (event: string, data: unknown) => void;

export interface ConfirmActionResult {
  id: number;
  toolName: string;
  status: "EXECUTED";
  result: unknown;
  summary: string;
  affectedDomains: AffectedDomain[];
}

export interface RejectActionResult {
  id: number;
  status: "REJECTED";
}

function toJsonSafe(value: unknown): unknown {
  if (value === undefined) return null;
  return JSON.parse(
    JSON.stringify(value, (_key, v) =>
      typeof v === "bigint" ? v.toString() : v,
    ),
  );
}

function summarizeReadOutput(toolName: string, output: unknown): string {
  if (Array.isArray(output)) {
    return `${toolName}: ${output.length} item(s)`;
  }
  if (output && typeof output === "object") {
    const record = output as Record<string, unknown>;
    if (Array.isArray(record.data)) {
      const total =
        typeof record.total === "number" ? record.total : record.data.length;
      return `${toolName}: ${record.data.length} of ${total} item(s)`;
    }
    if (typeof record.id === "number") {
      return `${toolName}: #${record.id}`;
    }
    if (toolName === "getTranslations") {
      return `${toolName}: ${Object.keys(record).length} key(s)`;
    }
  }
  return `${toolName}: completed`;
}

function extractErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  return "Unknown error";
}

@Injectable()
export class AiOrchestratorService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly providerRegistry: LlmProviderRegistry,
    private readonly toolsRegistry: AiToolsRegistry,
  ) {}

  private validateId(id: number, label: string): number {
    if (!Number.isSafeInteger(id) || id < 1 || id > 2147483647) {
      throw new BadRequestException(`${label} must be a positive integer`);
    }
    return id;
  }

  private buildSystemPrompt(context?: AiChatContext): string {
    const lang = context?.language === "en" ? "en" : "vi";
    const languageInstruction =
      lang === "en"
        ? "Respond in clear, concise English."
        : "Trả lời bằng tiếng Việt rõ ràng, ngắn gọn và chuyên nghiệp.";

    const contextLines: string[] = [];
    if (context?.route) contextLines.push(`- Current route: ${context.route}`);
    if (context?.projectId != null)
      contextLines.push(`- Active projectId: ${context.projectId}`);
    if (context?.taskId != null)
      contextLines.push(`- Active taskId: ${context.taskId}`);
    if (context?.workflowId)
      contextLines.push(`- Active workflowId: ${context.workflowId}`);
    if (context?.pageSummary && Object.keys(context.pageSummary).length > 0) {
      const serialized = JSON.stringify(context.pageSummary).slice(0, 2000);
      contextLines.push(`- Page summary: ${serialized}`);
    }

    const contextBlock =
      contextLines.length > 0
        ? `\nCurrent user workspace context:\n${contextLines.join("\n")}`
        : "";

    return [
      "You are the actionable business AI assistant for myoffice / LDN Design & Construction.",
      "You help project managers, engineers, and coordinators inspect and manage construction projects, tasks, folders/files, and UI translations.",
      languageInstruction,
      "Rules:",
      "- Always use read tools to look up real project, task, folder, file, user, or translation data before answering factual questions. Never fabricate IDs or metrics.",
      "- When the user asks to create or update records, first resolve any needed IDs (e.g. projectId, assigneeId) using read tools, then call the appropriate write tool.",
      "- Write tools require explicit human confirmation and are NOT executed automatically. Never claim a write action has already been saved before the user confirms it.",
      "- Never attempt destructive deletes, authentication changes, or raw SQL.",
      contextBlock,
    ]
      .filter(Boolean)
      .join("\n");
  }

  public async streamChat(
    actorUserId: number,
    input: StreamChatInput,
    emit: SseEmit,
    abortSignal?: AbortSignal,
  ): Promise<void> {
    this.validateId(actorUserId, "User ID");
    const userMessage =
      typeof input?.message === "string" ? input.message.trim() : "";
    if (!userMessage) {
      throw new BadRequestException("Message is required");
    }

    const { provider, model, languageModel } =
      this.providerRegistry.resolveModel(input.provider, input.model);

    let conversation =
      input.conversationId != null
        ? await this.prisma.aiConversation.findFirst({
            where: {
              id: this.validateId(input.conversationId, "Conversation ID"),
              userId: actorUserId,
            },
          })
        : null;

    if (input.conversationId != null && !conversation) {
      throw new NotFoundException("Conversation not found");
    }

    if (!conversation) {
      conversation = await this.prisma.aiConversation.create({
        data: {
          userId: actorUserId,
          provider,
          model,
          title: userMessage.slice(0, 100),
        },
      });
    } else if (
      conversation.provider !== provider ||
      conversation.model !== model
    ) {
      conversation = await this.prisma.aiConversation.update({
        where: { id: conversation.id },
        data: { provider, model },
      });
    }

    emit("meta", {
      conversationId: conversation.id,
      provider,
      model,
    });

    const priorRows = await this.prisma.aiMessage.findMany({
      where: { conversationId: conversation.id },
      orderBy: { id: "desc" },
      take: MAX_HISTORY_MESSAGES,
    });
    priorRows.reverse();

    const historyMessages: ModelMessage[] = priorRows
      .filter(
        (m) =>
          (m.role === "user" || m.role === "assistant") &&
          m.content.trim().length > 0,
      )
      .map((m) => ({
        role: m.role as "user" | "assistant",
        content: m.content,
      }));

    await this.prisma.aiMessage.create({
      data: {
        conversationId: conversation.id,
        role: "user",
        content: userMessage,
      },
    });

    historyMessages.push({ role: "user", content: userMessage });

    const language: "vi" | "en" = input.context?.language === "en" ? "en" : "vi";
    const tools = this.toolsRegistry.getToolSet();

    const result = streamText({
      model: languageModel,
      system: this.buildSystemPrompt(input.context),
      messages: historyMessages,
      tools,
      stopWhen: stepCountIs(MAX_AGENT_STEPS),
      abortSignal,
    });

    let assistantText = "";
    let proposalCount = 0;
    const recordedToolCalls: Array<Record<string, unknown>> = [];
    const recordedToolResults: Array<Record<string, unknown>> = [];

    for await (const part of result.fullStream) {
      switch (part.type) {
        case "text-delta": {
          if (part.text) {
            assistantText += part.text;
            emit("text_delta", { delta: part.text });
          }
          break;
        }
        case "tool-call": {
          recordedToolCalls.push({
            toolCallId: part.toolCallId,
            toolName: part.toolName,
            input: toJsonSafe(part.input),
          });

          if (this.toolsRegistry.isWriteTool(part.toolName)) {
            try {
              const validatedArgs = this.toolsRegistry.validateWriteArgs(
                part.toolName,
                part.input,
              );
              const previewSummary = this.toolsRegistry.buildPreviewSummary(
                part.toolName,
                validatedArgs,
                language,
              );
              const expiresAt = new Date(Date.now() + PROPOSAL_TTL_MS);

              const proposal = await this.prisma.aiActionProposal.create({
                data: {
                  conversationId: conversation.id,
                  userId: actorUserId,
                  toolName: part.toolName,
                  riskLevel: this.toolsRegistry.getWriteToolRiskLevel(
                    part.toolName,
                  ),
                  argsJson: toJsonSafe(validatedArgs) as Prisma.InputJsonValue,
                  previewSummary,
                  status: "PENDING",
                  expiresAt,
                },
              });

              proposalCount++;
              emit("action_proposal", {
                id: proposal.id,
                toolName: proposal.toolName,
                riskLevel: proposal.riskLevel,
                previewSummary: proposal.previewSummary,
                args: validatedArgs,
                status: proposal.status,
                expiresAt: proposal.expiresAt.toISOString(),
              });
            } catch (err) {
              const message = extractErrorMessage(err);
              emit("tool_status", {
                toolCallId: part.toolCallId,
                toolName: part.toolName,
                status: "error",
                summary: message,
              });
            }
          } else {
            emit("tool_status", {
              toolCallId: part.toolCallId,
              toolName: part.toolName,
              status: "running",
            });
          }
          break;
        }
        case "tool-result": {
          const summary = summarizeReadOutput(part.toolName, part.output);
          recordedToolResults.push({
            toolCallId: part.toolCallId,
            toolName: part.toolName,
            output: toJsonSafe(part.output),
          });
          emit("tool_status", {
            toolCallId: part.toolCallId,
            toolName: part.toolName,
            status: "done",
            summary,
          });
          break;
        }
        case "tool-error": {
          const summary = extractErrorMessage(part.error);
          recordedToolResults.push({
            toolCallId: part.toolCallId,
            toolName: part.toolName,
            error: summary,
          });
          emit("tool_status", {
            toolCallId: part.toolCallId,
            toolName: part.toolName,
            status: "error",
            summary,
          });
          break;
        }
        case "error": {
          throw part.error instanceof Error
            ? part.error
            : new Error(extractErrorMessage(part.error));
        }
        default:
          break;
      }
    }

    if (!assistantText.trim() && proposalCount > 0) {
      assistantText =
        language === "en"
          ? "I prepared the action proposal below. Please review and confirm to execute it."
          : "Tôi đã chuẩn bị đề xuất hành động bên dưới. Vui lòng xem lại và xác nhận để thực hiện.";
      emit("text_delta", { delta: assistantText });
    }

    const assistantMessage = await this.prisma.aiMessage.create({
      data: {
        conversationId: conversation.id,
        role: "assistant",
        content: assistantText,
        ...(recordedToolCalls.length > 0
          ? {
              toolCallsJson: toJsonSafe(
                recordedToolCalls,
              ) as Prisma.InputJsonValue,
            }
          : {}),
        ...(recordedToolResults.length > 0
          ? {
              toolResultsJson: toJsonSafe(
                recordedToolResults,
              ) as Prisma.InputJsonValue,
            }
          : {}),
      },
    });

    await this.prisma.aiConversation.update({
      where: { id: conversation.id },
      data: { updatedAt: new Date() },
    });

    emit("done", {
      conversationId: conversation.id,
      messageId: assistantMessage.id,
    });
  }

  public async confirmAction(
    proposalId: number,
    actorUserId: number,
  ): Promise<ConfirmActionResult> {
    this.validateId(proposalId, "Proposal ID");
    this.validateId(actorUserId, "User ID");

    const proposal = await this.prisma.aiActionProposal.findUnique({
      where: { id: proposalId },
    });

    if (!proposal) {
      throw new NotFoundException("Action proposal not found");
    }
    if (proposal.userId !== actorUserId) {
      throw new ForbiddenException(
        "You are not allowed to confirm this action proposal",
      );
    }
    if (proposal.status !== "PENDING") {
      throw new ConflictException(
        `Action proposal is already ${proposal.status}`,
      );
    }

    const now = new Date();
    if (proposal.expiresAt.getTime() <= now.getTime()) {
      await this.prisma.aiActionProposal.updateMany({
        where: { id: proposalId, userId: actorUserId, status: "PENDING" },
        data: { status: "EXPIRED" },
      });
      throw new BadRequestException("Action proposal has expired");
    }

    // Atomically claim PENDING -> EXECUTED to prevent concurrent double execution.
    const claimed = await this.prisma.aiActionProposal.updateMany({
      where: {
        id: proposalId,
        userId: actorUserId,
        status: "PENDING",
        expiresAt: { gt: now },
      },
      data: {
        status: "EXECUTED",
        confirmedAt: now,
      },
    });

    if (claimed.count !== 1) {
      throw new ConflictException(
        "Action proposal was already processed or expired",
      );
    }

    let result: unknown;
    try {
      result = await this.toolsRegistry.executeWriteTool(
        proposal.toolName,
        proposal.argsJson,
        actorUserId,
      );
    } catch (error) {
      // Revert claim so a failed validation/transient error is not falsely marked EXECUTED.
      await this.prisma.aiActionProposal
        .updateMany({
          where: { id: proposalId, userId: actorUserId, status: "EXECUTED" },
          data: { status: "PENDING", confirmedAt: null },
        })
        .catch(() => {});
      throw error;
    }

    const safeResult = toJsonSafe(result);
    await this.prisma.aiActionProposal.update({
      where: { id: proposalId },
      data: {
        resultJson: safeResult as Prisma.InputJsonValue,
        confirmedAt: now,
      },
    });

    return {
      id: proposal.id,
      toolName: proposal.toolName,
      status: "EXECUTED",
      result: safeResult,
      summary: proposal.previewSummary,
      affectedDomains: this.toolsRegistry.getAffectedDomains(proposal.toolName),
    };
  }

  public async rejectAction(
    proposalId: number,
    actorUserId: number,
    reason?: string,
  ): Promise<RejectActionResult> {
    this.validateId(proposalId, "Proposal ID");
    this.validateId(actorUserId, "User ID");

    const proposal = await this.prisma.aiActionProposal.findUnique({
      where: { id: proposalId },
    });

    if (!proposal) {
      throw new NotFoundException("Action proposal not found");
    }
    if (proposal.userId !== actorUserId) {
      throw new ForbiddenException(
        "You are not allowed to reject this action proposal",
      );
    }
    if (proposal.status !== "PENDING") {
      throw new ConflictException(
        `Action proposal is already ${proposal.status}`,
      );
    }

    const trimmedReason =
      typeof reason === "string" && reason.trim() ? reason.trim() : undefined;

    const updated = await this.prisma.aiActionProposal.updateMany({
      where: {
        id: proposalId,
        userId: actorUserId,
        status: "PENDING",
      },
      data: {
        status: "REJECTED",
        ...(trimmedReason
          ? {
              resultJson: {
                rejectedReason: trimmedReason,
              } as Prisma.InputJsonValue,
            }
          : {}),
      },
    });

    if (updated.count !== 1) {
      throw new ConflictException("Action proposal was already processed");
    }

    return {
      id: proposal.id,
      status: "REJECTED",
    };
  }

  public async listConversations(actorUserId: number) {
    this.validateId(actorUserId, "User ID");
    const items = await this.prisma.aiConversation.findMany({
      where: { userId: actorUserId },
      orderBy: { updatedAt: "desc" },
      take: 50,
      select: {
        id: true,
        title: true,
        provider: true,
        model: true,
        updatedAt: true,
      },
    });

    return {
      items: items.map((item) => ({
        ...item,
        updatedAt: item.updatedAt.toISOString(),
      })),
    };
  }

  public async getConversation(conversationId: number, actorUserId: number) {
    this.validateId(conversationId, "Conversation ID");
    this.validateId(actorUserId, "User ID");

    const conversation = await this.prisma.aiConversation.findFirst({
      where: { id: conversationId, userId: actorUserId },
      include: {
        messages: { orderBy: { id: "asc" } },
        proposals: { orderBy: { id: "asc" } },
      },
    });

    if (!conversation) {
      throw new NotFoundException("Conversation not found");
    }

    return {
      id: conversation.id,
      title: conversation.title,
      provider: conversation.provider,
      model: conversation.model,
      messages: conversation.messages.map((m) => ({
        id: m.id,
        role: m.role,
        content: m.content,
        toolCallsJson: m.toolCallsJson,
        toolResultsJson: m.toolResultsJson,
        createdAt: m.createdAt.toISOString(),
      })),
      proposals: conversation.proposals.map((p) => ({
        id: p.id,
        toolName: p.toolName,
        riskLevel: p.riskLevel,
        previewSummary: p.previewSummary,
        args: p.argsJson,
        argsJson: p.argsJson,
        status: p.status,
        result: p.resultJson,
        resultJson: p.resultJson,
        expiresAt: p.expiresAt.toISOString(),
        confirmedAt: p.confirmedAt?.toISOString() ?? null,
        createdAt: p.createdAt.toISOString(),
      })),
    };
  }
}
