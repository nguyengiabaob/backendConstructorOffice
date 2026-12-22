import {
  BadRequestException,
  HttpException,
  Inject,
  Injectable,
} from "@nestjs/common";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { PrismaService } from "../../../shared/Database/prisma.service";
import { IFileService } from "../../IService/IFileService";
import { ILanguageService } from "../../IService/ILanguageService";
import { IprojectService } from "../../IService/IProjectService";
import { ITaskService } from "../../IService/ITaskService";
import {
  FILE_SERVICE,
  LANGUAGE_SERVICE,
  PROJECT_SERVICE,
  TASK_SERVICE,
} from "../../TokenServices/Project.Token";
import type { McpActorContext, McpScope } from "./mcp-auth.service";

const positiveInt = z.number().int().min(1).max(2147483647);
const taskTypeEnum = z.enum(["TASK", "STORY", "BUG", "EPIC", "SUBTASK"]);
const taskStatusEnum = z.enum(["TODO", "IN_PROGRESS", "IN_REVIEW", "DONE"]);
const taskPriorityEnum = z.enum(["LOWEST", "LOW", "MEDIUM", "HIGH", "HIGHEST"]);

const MAX_AUDIT_STRING_LENGTH = 500;
const MAX_AUDIT_JSON_CHARS = 4096;
const SENSITIVE_KEY_PATTERN = /(password|secret|token|authorization|apikey|keyhash)/i;

function normalizeDueDate(value: string | null | undefined): string | null | undefined {
  if (value === undefined || value === null) return value;
  const trimmed = value.trim();
  const isDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(trimmed);
  const isIsoDateTime = /^\d{4}-\d{2}-\d{2}T/.test(trimmed);
  if ((!isDateOnly && !isIsoDateTime) || !Number.isFinite(Date.parse(trimmed))) {
    throw new BadRequestException(
      "dueDate must be a valid YYYY-MM-DD or ISO 8601 date string",
    );
  }
  return isDateOnly ? `${trimmed}T00:00:00.000Z` : trimmed;
}

function sanitizeForAudit(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return null;
  if (depth > 4) return "[truncated]";
  if (typeof value === "string") {
    return value.length > MAX_AUDIT_STRING_LENGTH
      ? `${value.slice(0, MAX_AUDIT_STRING_LENGTH)}...[truncated]`
      : value;
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    const sliced = value.slice(0, 20).map((item) => sanitizeForAudit(item, depth + 1));
    if (value.length > 20) sliced.push(`[+${value.length - 20} more]`);
    return sliced;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    const out: Record<string, unknown> = {};
    for (const [k, v] of entries.slice(0, 30)) {
      out[k] = SENSITIVE_KEY_PATTERN.test(k)
        ? "[REDACTED]"
        : sanitizeForAudit(v, depth + 1);
    }
    if (entries.length > 30) {
      out._truncatedKeys = entries.length - 30;
    }
    return out;
  }
  return String(value);
}

function buildAuditArgsJson(args: unknown): Prisma.InputJsonValue | undefined {
  if (args === undefined) return undefined;
  const sanitized = sanitizeForAudit(args);
  try {
    const serialized = JSON.stringify(sanitized);
    if (serialized && serialized.length > MAX_AUDIT_JSON_CHARS) {
      return {
        _truncated: true,
        preview: serialized.slice(0, MAX_AUDIT_JSON_CHARS),
      };
    }
  } catch {
    return { _truncated: true };
  }
  return sanitized as Prisma.InputJsonValue;
}

function extractErrorMessage(error: unknown): string {
  if (error instanceof HttpException) {
    const resp = error.getResponse();
    if (resp && typeof resp === "object") {
      const msg = (resp as Record<string, unknown>).message;
      if (Array.isArray(msg)) return msg.join("; ");
      if (typeof msg === "string") return msg;
    }
    return typeof resp === "string" ? resp : error.message;
  }
  if (error instanceof Error) return error.message || "Tool execution failed";
  return "Tool execution failed";
}

@Injectable()
export class McpToolsService {
  constructor(
    @Inject(PROJECT_SERVICE) private readonly projectService: IprojectService,
    @Inject(TASK_SERVICE) private readonly taskService: ITaskService,
    @Inject(FILE_SERVICE) private readonly fileService: IFileService,
    @Inject(LANGUAGE_SERVICE)
    private readonly languageService: ILanguageService,
    private readonly prisma: PrismaService,
  ) {}

  public createServerForActor(actor: McpActorContext): McpServer {
    const server = new McpServer({
      name: "myoffice-mcp",
      version: "1.0.0",
    });

    const readAnnotations = {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    };

    const nonIdempotentWriteAnnotations = {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    };

    const idempotentWriteAnnotations = {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    };

    // --- 9 Read tools ---
    server.registerTool(
      "search_projects",
      {
        description:
          "Search or list construction projects by name, project code, or location.",
        inputSchema: {
          search: z.string().optional(),
          page: z.number().int().min(1).default(1),
          pageSize: z.number().int().min(1).max(50).default(10),
        },
        annotations: readAnnotations,
      },
      (args) =>
        this.runTool(actor, "search_projects", "READ", "read", args, () =>
          this.projectService.getProjects(args.search ?? "", args.page, args.pageSize),
        ),
    );

    server.registerTool(
      "get_project",
      {
        description: "Get full details of a single project by numeric ID.",
        inputSchema: {
          id: positiveInt,
        },
        annotations: readAnnotations,
      },
      (args) =>
        this.runTool(actor, "get_project", "READ", "read", args, () =>
          this.projectService.getProject(args.id),
        ),
    );

    server.registerTool(
      "search_tasks",
      {
        description:
          "Search or filter tasks across projects by projectId, search text, status, type, priority, or assigneeId.",
        inputSchema: {
          projectId: positiveInt.optional(),
          search: z.string().optional(),
          status: taskStatusEnum.optional(),
          type: taskTypeEnum.optional(),
          priority: taskPriorityEnum.optional(),
          assigneeId: positiveInt.optional(),
          page: z.number().int().min(1).default(1),
          pageSize: z.number().int().min(1).max(50).default(10),
        },
        annotations: readAnnotations,
      },
      (args) =>
        this.runTool(actor, "search_tasks", "READ", "read", args, () =>
          this.taskService.getTasks(args),
        ),
    );

    server.registerTool(
      "get_task",
      {
        description: "Get full details of a single task by numeric ID.",
        inputSchema: {
          id: positiveInt,
        },
        annotations: readAnnotations,
      },
      (args) =>
        this.runTool(actor, "get_task", "READ", "read", args, () =>
          this.taskService.getTask(args.id),
        ),
    );

    server.registerTool(
      "search_files",
      {
        description:
          "Search files by projectId, taskId, folderId, file name, mimeType, or uploadedBy.",
        inputSchema: {
          projectId: positiveInt.optional(),
          taskId: positiveInt.optional(),
          folderId: positiveInt.optional(),
          search: z.string().optional(),
          mimeType: z.string().optional(),
          uploadedBy: positiveInt.optional(),
          page: z.number().int().min(1).default(1),
          pageSize: z.number().int().min(1).max(50).default(10),
        },
        annotations: readAnnotations,
      },
      (args) =>
        this.runTool(actor, "search_files", "READ", "read", args, () =>
          this.fileService.getFiles(args),
        ),
    );

    server.registerTool(
      "get_folders",
      {
        description:
          "List folders filtered optionally by projectId, taskId, or parentId.",
        inputSchema: {
          projectId: positiveInt.optional(),
          taskId: positiveInt.optional(),
          parentId: positiveInt.optional(),
        },
        annotations: readAnnotations,
      },
      (args) =>
        this.runTool(actor, "get_folders", "READ", "read", args, () =>
          this.fileService.getFolders(args),
        ),
    );

    server.registerTool(
      "get_languages",
      {
        description: "List configured languages for a company.",
        inputSchema: {
          companyId: positiveInt.default(1),
        },
        annotations: readAnnotations,
      },
      (args) =>
        this.runTool(actor, "get_languages", "READ", "read", args, () =>
          this.languageService.getLanguages(args.companyId),
        ),
    );

    server.registerTool(
      "get_translations",
      {
        description:
          "Get translation key/value dictionary for a company and language code (e.g. vi, en).",
        inputSchema: {
          companyId: positiveInt.default(1),
          lang: z.string().trim().min(1).max(10),
        },
        annotations: readAnnotations,
      },
      (args) =>
        this.runTool(actor, "get_translations", "READ", "read", args, () =>
          this.languageService.getTranslations(args.companyId, args.lang),
        ),
    );

    server.registerTool(
      "search_users",
      {
        description:
          "Search users by name or email to find user IDs (returns only id, name, email).",
        inputSchema: {
          search: z.string().optional(),
          limit: z.number().int().min(1).max(50).default(10),
        },
        annotations: readAnnotations,
      },
      (args) =>
        this.runTool(actor, "search_users", "READ", "read", args, () => {
          const term = args.search?.trim();
          return this.prisma.user.findMany({
            where: term
              ? {
                  OR: [
                    { name: { contains: term } },
                    { email: { contains: term } },
                  ],
                }
              : undefined,
            take: args.limit,
            orderBy: { id: "asc" },
            select: {
              id: true,
              name: true,
              email: true,
            },
          });
        }),
    );

    // --- 6 Write tools ---
    server.registerTool(
      "create_project",
      {
        description: "Create a new construction project.",
        inputSchema: {
          name: z.string().trim().min(1).max(191),
          projectCode: z.string().trim().min(1).max(100),
          location: z.string().trim().min(1).max(255),
          status: z.string().trim().min(1).max(50).optional(),
          progress: z.number().int().min(0).max(100).optional(),
          budget: z.number().finite().min(0).optional(),
          expectedPersonnel: z.number().int().min(1).optional(),
          imageUrl: z.string().trim().url().optional(),
          description: z.string().trim().max(2000).optional(),
        },
        annotations: nonIdempotentWriteAnnotations,
      },
      (args) =>
        this.runTool(actor, "create_project", "WRITE", "write", args, () =>
          this.projectService.createProject(args, undefined, actor.userId),
        ),
    );

    server.registerTool(
      "update_project",
      {
        description: "Update an existing project by ID.",
        inputSchema: {
          id: positiveInt,
          name: z.string().trim().min(1).max(191).optional(),
          projectCode: z.string().trim().min(1).max(100).optional(),
          location: z.string().trim().min(1).max(255).optional(),
          status: z.string().trim().min(1).max(50).optional(),
          progress: z.number().int().min(0).max(100).optional(),
          budget: z.number().finite().min(0).optional(),
          expectedPersonnel: z.number().int().min(1).optional(),
          imageUrl: z.string().trim().url().optional(),
          description: z.string().trim().max(2000).nullable().optional(),
        },
        annotations: idempotentWriteAnnotations,
      },
      (args) =>
        this.runTool(actor, "update_project", "WRITE", "write", args, async () => {
          const existing = await this.projectService.getProject(args.id);
          return this.projectService.updateProject(args.id, {
            name: args.name ?? existing.name,
            projectCode: args.projectCode ?? existing.projectCode,
            location: args.location ?? existing.location,
            status: args.status,
            progress: args.progress,
            budget: args.budget,
            expectedPersonnel: args.expectedPersonnel,
            imageUrl: args.imageUrl,
            description: args.description,
          });
        }),
    );

    server.registerTool(
      "create_task",
      {
        description: "Create a new task inside a project.",
        inputSchema: {
          projectId: positiveInt,
          summary: z.string().trim().min(1).max(191),
          description: z.string().max(10000).optional(),
          type: taskTypeEnum.optional(),
          status: taskStatusEnum.optional(),
          priority: taskPriorityEnum.optional(),
          assigneeId: positiveInt.nullable().optional(),
          parentTaskId: positiveInt.nullable().optional(),
          labels: z.array(z.string().trim().min(1).max(50)).max(20).optional(),
          dueDate: z
            .string()
            .trim()
            .describe("Due date as YYYY-MM-DD or ISO 8601 timestamp")
            .nullable()
            .optional(),
          storyPoints: z.number().finite().min(0).nullable().optional(),
        },
        annotations: nonIdempotentWriteAnnotations,
      },
      (args) =>
        this.runTool(actor, "create_task", "WRITE", "write", args, () =>
          this.taskService.createTask(
            { ...args, dueDate: normalizeDueDate(args.dueDate) },
            undefined,
            actor.userId,
          ),
        ),
    );

    server.registerTool(
      "update_task",
      {
        description:
          "Update an existing task (status, priority, assignee, summary, description, dueDate, etc.).",
        inputSchema: {
          id: positiveInt,
          summary: z.string().trim().min(1).max(191).optional(),
          description: z.string().max(10000).optional(),
          type: taskTypeEnum.optional(),
          status: taskStatusEnum.optional(),
          priority: taskPriorityEnum.optional(),
          assigneeId: positiveInt.nullable().optional(),
          parentTaskId: positiveInt.nullable().optional(),
          labels: z.array(z.string().trim().min(1).max(50)).max(20).optional(),
          dueDate: z
            .string()
            .trim()
            .describe("Due date as YYYY-MM-DD or ISO 8601 timestamp")
            .nullable()
            .optional(),
          storyPoints: z.number().finite().min(0).nullable().optional(),
        },
        annotations: idempotentWriteAnnotations,
      },
      (args) =>
        this.runTool(actor, "update_task", "WRITE", "write", args, () => {
          const { id, dueDate, ...rest } = args;
          return this.taskService.updateTask(id, {
            ...rest,
            ...(dueDate !== undefined
              ? { dueDate: normalizeDueDate(dueDate) }
              : {}),
          });
        }),
    );

    server.registerTool(
      "create_folder",
      {
        description:
          "Create a document folder optionally linked to a project, task, or parent folder.",
        inputSchema: {
          name: z.string().trim().min(1).max(191),
          parentId: positiveInt.nullable().optional(),
          projectId: positiveInt.nullable().optional(),
          taskId: positiveInt.nullable().optional(),
        },
        annotations: nonIdempotentWriteAnnotations,
      },
      (args) =>
        this.runTool(actor, "create_folder", "WRITE", "write", args, () =>
          this.fileService.createFolder(args, undefined, actor.userId),
        ),
    );

    server.registerTool(
      "set_translations",
      {
        description:
          "Update UI translation key/value pairs for a company and language.",
        inputSchema: {
          companyId: positiveInt.default(1),
          lang: z.string().trim().min(1).max(10),
          translations: z.record(z.string().trim().min(1).max(191), z.string()),
        },
        annotations: idempotentWriteAnnotations,
      },
      (args) =>
        this.runTool(actor, "set_translations", "WRITE", "write", args, () => {
          if (Object.keys(args.translations).length === 0) {
            throw new BadRequestException(
              "translations must include at least one key",
            );
          }
          return this.languageService.setTranslations(args);
        }),
    );

    return server;
  }

  private async runTool(
    actor: McpActorContext,
    toolName: string,
    riskLevel: "READ" | "WRITE",
    requiredScope: McpScope,
    args: unknown,
    execute: () => Promise<unknown>,
  ): Promise<CallToolResult> {
    const startedAt = Date.now();
    const argsJson = buildAuditArgsJson(args);

    if (!actor.scopes.includes(requiredScope)) {
      const message =
        requiredScope === "write"
          ? `Permission denied: tool "${toolName}" requires "write" scope, but this API key is read-only.`
          : `Permission denied: tool "${toolName}" requires "${requiredScope}" scope.`;
      await this.writeAuditLog({
        userId: actor.userId,
        apiKeyId: actor.apiKeyId ?? null,
        toolName,
        riskLevel,
        argsJson,
        status: "DENIED",
        errorMessage: message,
        durationMs: Date.now() - startedAt,
      });
      return {
        isError: true,
        content: [{ type: "text", text: message }],
      };
    }

    try {
      const result = await execute();
      await this.writeAuditLog({
        userId: actor.userId,
        apiKeyId: actor.apiKeyId ?? null,
        toolName,
        riskLevel,
        argsJson,
        status: "SUCCESS",
        errorMessage: null,
        durationMs: Date.now() - startedAt,
      });
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    } catch (error) {
      const message = extractErrorMessage(error);
      await this.writeAuditLog({
        userId: actor.userId,
        apiKeyId: actor.apiKeyId ?? null,
        toolName,
        riskLevel,
        argsJson,
        status: "ERROR",
        errorMessage: message,
        durationMs: Date.now() - startedAt,
      });
      return {
        isError: true,
        content: [{ type: "text", text: message }],
      };
    }
  }

  private async writeAuditLog(data: {
    userId: number;
    apiKeyId: number | null;
    toolName: string;
    riskLevel: "READ" | "WRITE";
    argsJson: Prisma.InputJsonValue | undefined;
    status: "SUCCESS" | "ERROR" | "DENIED";
    errorMessage: string | null;
    durationMs: number;
  }): Promise<void> {
    try {
      await this.prisma.mcpAuditLog.create({ data });
    } catch (err) {
      console.error("Failed to write MCP audit log:", err);
    }
  }
}
