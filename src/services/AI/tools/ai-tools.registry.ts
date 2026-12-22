import { BadRequestException, Inject, Injectable } from "@nestjs/common";
import { tool, type ToolSet } from "ai";
import { z } from "zod";
import { PrismaService } from "../../../../shared/Database/prisma.service";
import { IFileService } from "../../../IService/IFileService";
import { ILanguageService } from "../../../IService/ILanguageService";
import { IprojectService } from "../../../IService/IProjectService";
import { ITaskService } from "../../../IService/ITaskService";
import {
  FILE_SERVICE,
  LANGUAGE_SERVICE,
  PROJECT_SERVICE,
  TASK_SERVICE,
} from "../../../TokenServices/Project.Token";

export type AffectedDomain = "projects" | "tasks" | "files" | "language";

export type WriteToolName =
  | "createProject"
  | "updateProject"
  | "createTask"
  | "updateTask"
  | "createFolder"
  | "setTranslations";

const taskTypeEnum = z.enum(["TASK", "STORY", "BUG", "EPIC", "SUBTASK"]);
const taskStatusEnum = z.enum(["TODO", "IN_PROGRESS", "IN_REVIEW", "DONE"]);
const taskPriorityEnum = z.enum(["LOWEST", "LOW", "MEDIUM", "HIGH", "HIGHEST"]);

const positiveInt = z.number().int().min(1).max(2147483647);

// Normalize YYYY-MM-DD dates from LLMs to ISO 8601 timestamps required by TaskService.
const dueDateSchema = z
  .string()
  .trim()
  .refine(
    (v) =>
      (/^\d{4}-\d{2}-\d{2}$/.test(v) || /^\d{4}-\d{2}-\d{2}T/.test(v)) &&
      Number.isFinite(Date.parse(v)),
    { message: "dueDate must be a valid YYYY-MM-DD or ISO 8601 date string" },
  )
  .transform((v) => (/^\d{4}-\d{2}-\d{2}$/.test(v) ? `${v}T00:00:00.000Z` : v));

const writeToolSchemas = {
  createProject: z.object({
    name: z.string().trim().min(1).max(191),
    projectCode: z.string().trim().min(1).max(100),
    location: z.string().trim().min(1).max(255),
    status: z.string().trim().min(1).max(50).optional(),
    progress: z.number().int().min(0).max(100).optional(),
    budget: z.number().finite().min(0).optional(),
    expectedPersonnel: z.number().int().min(1).optional(),
    imageUrl: z.string().trim().url().optional(),
    description: z.string().trim().max(2000).optional(),
  }),
  updateProject: z.object({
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
  }),
  createTask: z.object({
    projectId: positiveInt,
    summary: z.string().trim().min(1).max(191),
    description: z.string().max(10000).optional(),
    type: taskTypeEnum.optional(),
    status: taskStatusEnum.optional(),
    priority: taskPriorityEnum.optional(),
    assigneeId: positiveInt.nullable().optional(),
    parentTaskId: positiveInt.nullable().optional(),
    labels: z.array(z.string().trim().min(1).max(50)).max(20).optional(),
    dueDate: dueDateSchema.nullable().optional(),
    storyPoints: z.number().finite().min(0).nullable().optional(),
  }),
  updateTask: z.object({
    id: positiveInt,
    summary: z.string().trim().min(1).max(191).optional(),
    description: z.string().max(10000).optional(),
    type: taskTypeEnum.optional(),
    status: taskStatusEnum.optional(),
    priority: taskPriorityEnum.optional(),
    assigneeId: positiveInt.nullable().optional(),
    parentTaskId: positiveInt.nullable().optional(),
    labels: z.array(z.string().trim().min(1).max(50)).max(20).optional(),
    dueDate: dueDateSchema.nullable().optional(),
    storyPoints: z.number().finite().min(0).nullable().optional(),
  }),
  createFolder: z.object({
    name: z.string().trim().min(1).max(191),
    parentId: positiveInt.nullable().optional(),
    projectId: positiveInt.nullable().optional(),
    taskId: positiveInt.nullable().optional(),
  }),
  setTranslations: z.object({
    companyId: positiveInt.default(1),
    lang: z.string().trim().min(1).max(10),
    translations: z
      .record(z.string().trim().min(1).max(191), z.string())
      .refine((obj) => Object.keys(obj).length > 0, {
        message: "translations must include at least one key",
      }),
  }),
} as const;

const WRITE_TOOL_NAMES = new Set<string>(Object.keys(writeToolSchemas));

@Injectable()
export class AiToolsRegistry {
  constructor(
    @Inject(PROJECT_SERVICE) private readonly projectService: IprojectService,
    @Inject(TASK_SERVICE) private readonly taskService: ITaskService,
    @Inject(FILE_SERVICE) private readonly fileService: IFileService,
    @Inject(LANGUAGE_SERVICE)
    private readonly languageService: ILanguageService,
    private readonly prisma: PrismaService,
  ) {}

  public isWriteTool(toolName: string): toolName is WriteToolName {
    return WRITE_TOOL_NAMES.has(toolName);
  }

  public getWriteToolRiskLevel(_toolName: string): "WRITE" | "DESTRUCTIVE" {
    return "WRITE";
  }

  public getAffectedDomains(toolName: string): AffectedDomain[] {
    switch (toolName) {
      case "createProject":
      case "updateProject":
        return ["projects"];
      case "createTask":
      case "updateTask":
        return ["tasks"];
      case "createFolder":
        return ["files"];
      case "setTranslations":
        return ["language"];
      default:
        return [];
    }
  }

  public validateWriteArgs<T extends WriteToolName>(
    toolName: T,
    rawArgs: unknown,
  ): z.infer<(typeof writeToolSchemas)[T]>;
  public validateWriteArgs(
    toolName: string,
    rawArgs: unknown,
  ): Record<string, unknown>;
  public validateWriteArgs(
    toolName: string,
    rawArgs: unknown,
  ): Record<string, unknown> {
    if (!this.isWriteTool(toolName)) {
      throw new BadRequestException(`Unsupported write tool: ${toolName}`);
    }
    const schema = writeToolSchemas[toolName];
    const parsed = schema.safeParse(rawArgs);
    if (!parsed.success) {
      const details = parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`)
        .join("; ");
      throw new BadRequestException(
        `Invalid arguments for ${toolName}: ${details}`,
      );
    }
    return parsed.data as Record<string, unknown>;
  }

  public buildPreviewSummary(
    toolName: string,
    args: Record<string, unknown>,
    language: "vi" | "en" = "vi",
  ): string {
    const isVi = language === "vi";
    switch (toolName) {
      case "createProject": {
        const name = String(args.name ?? "");
        const code = String(args.projectCode ?? "");
        const location = String(args.location ?? "");
        const status = args.status ? ` (${String(args.status)})` : "";
        return isVi
          ? `Tạo dự án "${name}" [${code}] tại ${location}${status}`
          : `Create project "${name}" [${code}] at ${location}${status}`;
      }
      case "updateProject": {
        const id = args.id;
        const fields = Object.keys(args).filter(
          (k) => k !== "id" && args[k] !== undefined,
        );
        const fieldList = fields.join(", ");
        return isVi
          ? `Cập nhật dự án #${id} (${fieldList || "thông tin dự án"})`
          : `Update project #${id} (${fieldList || "project details"})`;
      }
      case "createTask": {
        const summary = String(args.summary ?? "");
        const projectId = args.projectId;
        const priority = args.priority ? `, ưu tiên ${String(args.priority)}` : "";
        const priorityEn = args.priority
          ? `, priority ${String(args.priority)}`
          : "";
        return isVi
          ? `Tạo công việc "${summary}" trong dự án #${projectId}${priority}`
          : `Create task "${summary}" in project #${projectId}${priorityEn}`;
      }
      case "updateTask": {
        const id = args.id;
        const changes: string[] = [];
        if (args.status !== undefined) changes.push(`status=${String(args.status)}`);
        if (args.priority !== undefined)
          changes.push(`priority=${String(args.priority)}`);
        if (args.assigneeId !== undefined)
          changes.push(`assigneeId=${String(args.assigneeId)}`);
        if (args.summary !== undefined)
          changes.push(`summary="${String(args.summary)}"`);
        if (changes.length === 0) {
          changes.push(
            ...Object.keys(args).filter(
              (k) => k !== "id" && args[k] !== undefined,
            ),
          );
        }
        return isVi
          ? `Cập nhật công việc #${id} (${changes.join(", ") || "thông tin công việc"})`
          : `Update task #${id} (${changes.join(", ") || "task details"})`;
      }
      case "createFolder": {
        const name = String(args.name ?? "");
        const scope =
          args.taskId != null
            ? isVi
              ? ` cho công việc #${args.taskId}`
              : ` for task #${args.taskId}`
            : args.projectId != null
              ? isVi
                ? ` cho dự án #${args.projectId}`
                : ` for project #${args.projectId}`
              : "";
        return isVi
          ? `Tạo thư mục "${name}"${scope}`
          : `Create folder "${name}"${scope}`;
      }
      case "setTranslations": {
        const lang = String(args.lang ?? "");
        const count =
          args.translations && typeof args.translations === "object"
            ? Object.keys(args.translations as Record<string, unknown>).length
            : 0;
        const companyId = args.companyId ?? 1;
        return isVi
          ? `Cập nhật ${count} bản dịch ngôn ngữ "${lang}" (công ty #${companyId})`
          : `Update ${count} translation entries for "${lang}" (company #${companyId})`;
      }
      default:
        return isVi
          ? `Thực thi hành động ${toolName}`
          : `Execute action ${toolName}`;
    }
  }

  public async executeWriteTool(
    toolName: string,
    rawArgs: unknown,
    actorUserId: number,
  ): Promise<unknown> {
    switch (toolName) {
      case "createProject": {
        const args = this.validateWriteArgs("createProject", rawArgs);
        return this.projectService.createProject(args, undefined, actorUserId);
      }
      case "updateProject": {
        const args = this.validateWriteArgs("updateProject", rawArgs);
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
      }
      case "createTask": {
        const args = this.validateWriteArgs("createTask", rawArgs);
        return this.taskService.createTask(args, undefined, actorUserId);
      }
      case "updateTask": {
        const { id, ...rest } = this.validateWriteArgs("updateTask", rawArgs);
        return this.taskService.updateTask(id, rest);
      }
      case "createFolder": {
        const args = this.validateWriteArgs("createFolder", rawArgs);
        return this.fileService.createFolder(args, undefined, actorUserId);
      }
      case "setTranslations": {
        const args = this.validateWriteArgs("setTranslations", rawArgs);
        return this.languageService.setTranslations(args);
      }
      default:
        throw new BadRequestException(`Unsupported write tool: ${toolName}`);
    }
  }

  public getToolSet(): ToolSet {
    return {
      // --- Read tools (auto-executed) ---
      searchProjects: tool({
        description:
          "Search or list construction projects by name, project code, or location.",
        inputSchema: z.object({
          search: z.string().optional(),
          page: z.number().int().min(1).default(1),
          pageSize: z.number().int().min(1).max(50).default(10),
        }),
        execute: async ({ search, page, pageSize }) =>
          this.projectService.getProjects(search ?? "", page, pageSize),
      }),

      getProject: tool({
        description: "Get full details of a single project by numeric ID.",
        inputSchema: z.object({
          id: positiveInt,
        }),
        execute: async ({ id }) => this.projectService.getProject(id),
      }),

      searchTasks: tool({
        description:
          "Search or filter tasks across projects by projectId, search text, status, type, priority, or assigneeId.",
        inputSchema: z.object({
          projectId: positiveInt.optional(),
          search: z.string().optional(),
          status: taskStatusEnum.optional(),
          type: taskTypeEnum.optional(),
          priority: taskPriorityEnum.optional(),
          assigneeId: positiveInt.optional(),
          page: z.number().int().min(1).default(1),
          pageSize: z.number().int().min(1).max(50).default(10),
        }),
        execute: async (query) => this.taskService.getTasks(query),
      }),

      getTask: tool({
        description: "Get full details of a single task by numeric ID.",
        inputSchema: z.object({
          id: positiveInt,
        }),
        execute: async ({ id }) => this.taskService.getTask(id),
      }),

      searchFiles: tool({
        description:
          "Search files by projectId, taskId, folderId, file name, mimeType, or uploadedBy.",
        inputSchema: z.object({
          projectId: positiveInt.optional(),
          taskId: positiveInt.optional(),
          folderId: positiveInt.optional(),
          search: z.string().optional(),
          mimeType: z.string().optional(),
          uploadedBy: positiveInt.optional(),
          page: z.number().int().min(1).default(1),
          pageSize: z.number().int().min(1).max(50).default(10),
        }),
        execute: async (query) => this.fileService.getFiles(query),
      }),

      getFolders: tool({
        description:
          "List folders filtered optionally by projectId, taskId, or parentId.",
        inputSchema: z.object({
          projectId: positiveInt.optional(),
          taskId: positiveInt.optional(),
          parentId: positiveInt.optional(),
        }),
        execute: async (query) => this.fileService.getFolders(query),
      }),

      getTranslations: tool({
        description:
          "Get translation key/value dictionary for a company and language code (e.g. vi, en).",
        inputSchema: z.object({
          companyId: positiveInt.default(1),
          lang: z.string().trim().min(1).max(10),
        }),
        execute: async ({ companyId, lang }) =>
          this.languageService.getTranslations(companyId, lang),
      }),

      getLanguages: tool({
        description: "List configured languages for a company.",
        inputSchema: z.object({
          companyId: positiveInt.default(1),
        }),
        execute: async ({ companyId }) =>
          this.languageService.getLanguages(companyId),
      }),

      searchUsers: tool({
        description:
          "Search users by name or email to find user IDs (returns only id, name, email).",
        inputSchema: z.object({
          search: z.string().optional(),
          limit: z.number().int().min(1).max(50).default(10),
        }),
        execute: async ({ search, limit }) => {
          const term = search?.trim();
          return this.prisma.user.findMany({
            where: term
              ? {
                  OR: [
                    { name: { contains: term } },
                    { email: { contains: term } },
                  ],
                }
              : undefined,
            take: limit,
            orderBy: { id: "asc" },
            select: {
              id: true,
              name: true,
              email: true,
            },
          });
        },
      }),

      // --- Write tools (HITL: intentionally NO execute function) ---
      createProject: tool({
        description:
          "Propose creating a new construction project. Requires user confirmation before execution.",
        inputSchema: writeToolSchemas.createProject,
      }),

      updateProject: tool({
        description:
          "Propose updating an existing project by ID. Requires user confirmation before execution.",
        inputSchema: writeToolSchemas.updateProject,
      }),

      createTask: tool({
        description:
          "Propose creating a new task inside a project. Requires user confirmation before execution.",
        inputSchema: writeToolSchemas.createTask,
      }),

      updateTask: tool({
        description:
          "Propose updating an existing task (status, priority, assignee, summary, description, dueDate, etc.). Requires user confirmation before execution.",
        inputSchema: writeToolSchemas.updateTask,
      }),

      createFolder: tool({
        description:
          "Propose creating a document folder optionally linked to a project, task, or parent folder. Requires user confirmation before execution.",
        inputSchema: writeToolSchemas.createFolder,
      }),

      setTranslations: tool({
        description:
          "Propose updating UI translation key/value pairs for a language. Requires user confirmation before execution.",
        inputSchema: writeToolSchemas.setTranslations,
      }),
    };
  }
}
