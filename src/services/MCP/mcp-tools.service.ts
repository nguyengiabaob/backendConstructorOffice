import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  UnauthorizedException,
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
import { isValidSegmentName } from "../File/upload-path.util";
import { ResourceAuthzService } from "../Auth/resource-authz.service";
import {
  extractBoqSpreadsheet,
  isSpreadsheetFile,
} from "../Project/boq-spreadsheet-extractor";
import {
  CadExtractorClientService,
  isCadDrawingFile,
} from "../Project/cad-extractor-client.service";
import {
  getDisplayFileName,
  getFileExtension,
  readStoredFileBuffer,
} from "../Project/project-file-loader.util";
import { ProjectQuotationService } from "../Project/project-quotation.service";
import type { McpActorContext, McpScope } from "./mcp-auth.service";

const positiveInt = z.number().int().min(1).max(2147483647);
const taskTypeEnum = z.enum(["TASK", "STORY", "BUG", "EPIC", "SUBTASK"]);
const taskStatusEnum = z.enum(["TODO", "IN_PROGRESS", "IN_REVIEW", "DONE"]);
const taskPriorityEnum = z.enum(["LOWEST", "LOW", "MEDIUM", "HIGH", "HIGHEST"]);
const quotationPricingModeEnum = z.enum([
  "DETAILED_BREAKDOWN",
  "UNIT_RATE",
  "AREA_PACKAGE",
]);
const drawingUnitEnum = z.enum(["mm", "cm", "m"]);

const quotationItemInputSchema = z.object({
  code: z.string().trim().max(80).nullable().optional(),
  name: z.string().trim().min(1).max(191),
  unit: z.string().trim().min(1).max(40),
  quantity: z.number().finite().min(0).optional(),
  areaFactor: z.number().finite().positive().optional(),
  materialUnitPrice: z.number().finite().min(0).optional(),
  laborUnitPrice: z.number().finite().min(0).optional(),
  machineUnitPrice: z.number().finite().min(0).optional(),
  unitPrice: z.number().finite().min(0).optional(),
  budgetCategoryCode: z.string().trim().max(80).nullable().optional(),
  materialCatalogId: positiveInt.nullable().optional(),
  sortOrder: z.number().int().min(0).optional(),
  note: z.string().max(2000).nullable().optional(),
});

const quotationSectionInputSchema = z.object({
  code: z.string().trim().max(40).optional(),
  title: z.string().trim().min(1).max(191),
  pricingMode: quotationPricingModeEnum.nullable().optional(),
  milestoneId: positiveInt.nullable().optional(),
  budgetCategoryCode: z.string().trim().max(80).nullable().optional(),
  sortOrder: z.number().int().min(0).optional(),
  items: z.array(quotationItemInputSchema).max(200).optional(),
});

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
  private readonly authz: ResourceAuthzService;
  private readonly projectQuotation: ProjectQuotationService;
  private readonly cadExtractor: CadExtractorClientService;

  constructor(
    @Inject(PROJECT_SERVICE) private readonly projectService: IprojectService,
    @Inject(TASK_SERVICE) private readonly taskService: ITaskService,
    @Inject(FILE_SERVICE) private readonly fileService: IFileService,
    @Inject(LANGUAGE_SERVICE)
    private readonly languageService: ILanguageService,
    private readonly prisma: PrismaService,
    @Optional() authz?: ResourceAuthzService,
    @Optional() projectQuotation?: ProjectQuotationService,
    @Optional() cadExtractor?: CadExtractorClientService,
  ) {
    this.authz = authz ?? new ResourceAuthzService(prisma);
    this.projectQuotation =
      projectQuotation ??
      new ProjectQuotationService(prisma, fileService, this.authz);
    this.cadExtractor = cadExtractor ?? new CadExtractorClientService();
  }

  public async checkWritePermission(
    actor: McpActorContext,
    toolName: string,
    args: Record<string, unknown>,
    options?: { logDenied?: boolean },
  ): Promise<
    | { allowed: true }
    | { allowed: false; reason: string }
  > {
    const startedAt = Date.now();
    const deny = async (reason: string) => {
      if (options?.logDenied) {
        await this.writeAuditLog({
          userId: actor.userId,
          apiKeyId: actor.apiKeyId ?? null,
          toolName,
          riskLevel: "WRITE",
          argsJson: buildAuditArgsJson(args),
          status: "DENIED",
          errorMessage: reason,
          durationMs: Date.now() - startedAt,
        });
      }
      return { allowed: false as const, reason };
    };

    if (!actor.scopes.includes("write")) {
      return deny(
        `Permission denied: tool "${toolName}" requires "write" scope, but this API key is read-only.`,
      );
    }

    const toPosInt = (v: unknown): number | null => {
      const n = Number(v);
      return Number.isSafeInteger(n) && n >= 1 && n <= 2147483647 ? n : null;
    };

    try {
      const authzActor = await this.authz.loadActor(actor.userId);
      switch (toolName) {
        case "create_project":
          return { allowed: true };
        case "update_project": {
          const projectId = toPosInt(args?.id);
          if (projectId !== null) {
            await this.authz.assertProjectAccess(authzActor, projectId, "manage");
          }
          return { allowed: true };
        }
        case "create_task": {
          const projectId = toPosInt(args?.projectId);
          if (projectId !== null) {
            await this.authz.assertProjectAccess(authzActor, projectId, "write");
          }
          return { allowed: true };
        }
        case "update_task": {
          const taskId = toPosInt(args?.id);
          if (taskId !== null) {
            await this.authz.assertTaskAccess(authzActor, taskId, "write");
          }
          return { allowed: true };
        }
        case "create_folder": {
          const parentId = toPosInt(args?.parentId);
          if (parentId !== null) {
            await this.authz.assertFolderAccess(authzActor, parentId, "write");
          }
          const projectId = toPosInt(args?.projectId);
          if (projectId !== null) {
            await this.authz.assertProjectAccess(authzActor, projectId, "write");
          }
          const taskId = toPosInt(args?.taskId);
          if (taskId !== null) {
            await this.authz.assertTaskAccess(authzActor, taskId, "write");
          }
          return { allowed: true };
        }
        case "set_translations": {
          this.authz.assertAdmin(authzActor);
          const companyId =
            args?.companyId !== undefined ? toPosInt(args.companyId) : undefined;
          this.authz.resolveCompanyId(companyId === null ? undefined : companyId);
          return { allowed: true };
        }
        case "create_quotation_draft": {
          const projectId = toPosInt(args?.projectId);
          if (projectId !== null) {
            await this.authz.assertProjectFinancialRole(
              authzActor,
              projectId,
              ["DIRECTOR", "PM", "QS"],
              "Bạn không có quyền tạo báo giá nháp cho dự án này",
            );
          }
          return { allowed: true };
        }
        case "import_quotation_items": {
          const projectId = toPosInt(args?.projectId);
          if (projectId !== null) {
            await this.authz.assertProjectFinancialRole(
              authzActor,
              projectId,
              ["DIRECTOR", "PM", "QS"],
              "Bạn không có quyền import hạng mục BOQ vào báo giá của dự án này",
            );
          }
          return { allowed: true };
        }
        default:
          return { allowed: true };
      }
    } catch (error) {
      if (
        error instanceof ForbiddenException ||
        error instanceof UnauthorizedException
      ) {
        return deny(extractErrorMessage(error));
      }
      if (error instanceof NotFoundException) {
        // Let actual execution return the 404 resource error cleanly.
        return { allowed: true };
      }
      throw error;
    }
  }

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
          this.projectService.getProjects(
            args.search ?? "",
            args.page,
            args.pageSize,
            actor.userId,
          ),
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
          this.projectService.getProject(args.id, actor.userId),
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
          this.taskService.getTasks(args, actor.userId),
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
          this.taskService.getTask(args.id, actor.userId),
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
          this.fileService.getFiles(args, actor.userId),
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
          this.fileService.getFolders(args, actor.userId),
        ),
    );

    server.registerTool(
      "get_languages",
      {
        description: "List configured languages for the server company.",
        inputSchema: {
          companyId: positiveInt.optional(),
        },
        annotations: readAnnotations,
      },
      (args) =>
        this.runTool(actor, "get_languages", "READ", "read", args, () =>
          this.languageService.getLanguages(args.companyId, actor.userId),
        ),
    );

    server.registerTool(
      "get_translations",
      {
        description:
          "Get translation key/value dictionary for the server company and language code (e.g. vi, en).",
        inputSchema: {
          companyId: positiveInt.optional(),
          lang: z.string().trim().min(1).max(10),
        },
        annotations: readAnnotations,
      },
      (args) =>
        this.runTool(actor, "get_translations", "READ", "read", args, () =>
          this.languageService.getTranslations(
            args.companyId,
            args.lang,
            actor.userId,
          ),
        ),
    );

    server.registerTool(
      "search_users",
      {
        description:
          "Search active users by name or email to find user IDs (returns only id, name, email).",
        inputSchema: {
          search: z.string().optional(),
          limit: z.number().int().min(1).max(50).default(10),
        },
        annotations: readAnnotations,
      },
      (args) =>
        this.runTool(actor, "search_users", "READ", "read", args, async () => {
          const authzActor = await this.authz.loadActor(actor.userId);
          const term = args.search?.trim() ?? "";

          if (authzActor.role === "ADMIN") {
            return this.prisma.user.findMany({
              where: {
                isActive: true,
                ...(term
                  ? {
                      OR: [
                        { name: { contains: term } },
                        { email: { contains: term } },
                      ],
                    }
                  : {}),
              },
              take: args.limit,
              orderBy: { id: "asc" },
              select: {
                id: true,
                name: true,
                email: true,
                role: true,
              },
            });
          }

          if (term.length < 2) {
            const coMemberIds = await this.authz.getCoMemberUserIds(authzActor);
            return this.prisma.user.findMany({
              where: {
                isActive: true,
                id: { in: coMemberIds },
                ...(term
                  ? {
                      OR: [
                        { name: { contains: term } },
                        { email: { contains: term } },
                      ],
                    }
                  : {}),
              },
              take: Math.min(args.limit, 20),
              orderBy: { id: "asc" },
              select: {
                id: true,
                name: true,
                email: true,
              },
            });
          }

          return this.prisma.user.findMany({
            where: {
              isActive: true,
              OR: [
                { name: { contains: term } },
                { email: { contains: term } },
              ],
            },
            take: Math.min(args.limit, 20),
            orderBy: { id: "asc" },
            select: {
              id: true,
              name: true,
              email: true,
            },
          });
        }),
    );

    // --- 5 Quotation / BOQ / CAD Read tools ---
    server.registerTool(
      "extract_cad_summary",
      {
        description:
          "Extract structured geometry, layer lengths/areas, block counts, texts (from .dwg/.dxf) or BOQ tables (from .xlsx/.csv) for a project file by fileId.",
        inputSchema: {
          fileId: positiveInt,
          drawingUnit: drawingUnitEnum.optional(),
        },
        annotations: readAnnotations,
      },
      (args) =>
        this.runTool(actor, "extract_cad_summary", "READ", "read", args, async () => {
          const authzActor = await this.authz.loadActor(actor.userId);
          await this.authz.assertFileAccess(authzActor, args.fileId, "read");
          const file = await this.prisma.file.findUnique({
            where: { id: args.fileId },
          });
          if (!file) {
            throw new NotFoundException(`File #${args.fileId} not found`);
          }
          const fileName = getDisplayFileName(file);
          const ext = getFileExtension(file);

          if (isCadDrawingFile(fileName) || isCadDrawingFile(ext)) {
            if (this.cadExtractor.isConfigured()) {
              const buffer = await readStoredFileBuffer(file, {
                maxBytes: 50 * 1024 * 1024,
              });
              const extracted = await this.cadExtractor.extractFromBuffer(
                buffer,
                fileName,
                { drawingUnit: args.drawingUnit, renderPreview: false },
              );
              return {
                fileId: file.id,
                fileName,
                kind: "cad",
                summary: this.cadExtractor.summarizeForLlm(extracted),
              };
            }
            if (
              file.previewMetaJson &&
              typeof file.previewMetaJson === "object"
            ) {
              return {
                fileId: file.id,
                fileName,
                kind: "cad_cached_meta",
                warning:
                  "CAD_EXTRACTOR_URL is not configured; returning cached previewMetaJson.",
                summary: file.previewMetaJson,
              };
            }
            throw new BadRequestException(
              "CAD_EXTRACTOR_URL is not configured and no cached CAD metadata is available for this file.",
            );
          }

          if (isSpreadsheetFile(fileName) || isSpreadsheetFile(ext)) {
            const buffer = await readStoredFileBuffer(file, {
              maxBytes: 20 * 1024 * 1024,
            });
            const extracted = await extractBoqSpreadsheet(buffer, fileName);
            return {
              fileId: file.id,
              fileName,
              kind: "spreadsheet",
              summary: extracted,
            };
          }

          throw new BadRequestException(
            `File "${fileName}" (${ext || "unknown"}) is not a supported CAD (.dwg/.dxf) or BOQ spreadsheet (.xlsx/.csv) file.`,
          );
        }),
    );

    server.registerTool(
      "list_project_quotations",
      {
        description:
          "List quotations and variation orders (phụ lục phát sinh) for a construction project.",
        inputSchema: {
          projectId: positiveInt,
        },
        annotations: readAnnotations,
      },
      (args) =>
        this.runTool(
          actor,
          "list_project_quotations",
          "READ",
          "read",
          args,
          () => this.projectQuotation.listQuotations(args.projectId, actor.userId),
        ),
    );

    server.registerTool(
      "get_quotation_detail",
      {
        description:
          "Get full details of a project quotation including sections, BOQ items, and totals.",
        inputSchema: {
          quotationId: positiveInt,
        },
        annotations: readAnnotations,
      },
      (args) =>
        this.runTool(
          actor,
          "get_quotation_detail",
          "READ",
          "read",
          args,
          () => this.projectQuotation.getQuotation(args.quotationId, actor.userId),
        ),
    );

    server.registerTool(
      "search_material_catalog",
      {
        description:
          "Search active construction materials in MaterialCatalog by name, code, or category to look up reference prices and units.",
        inputSchema: {
          search: z.string().optional(),
          category: z.string().optional(),
          limit: z.number().int().min(1).max(50).default(20),
        },
        annotations: readAnnotations,
      },
      (args) =>
        this.runTool(
          actor,
          "search_material_catalog",
          "READ",
          "read",
          args,
          async () => {
            await this.authz.loadActor(actor.userId);
            const term = args.search?.trim() ?? "";
            const category = args.category?.trim() ?? "";
            const rows = await (this.prisma as any).materialCatalog.findMany({
              where: {
                isActive: true,
                ...(category ? { category: { contains: category } } : {}),
                ...(term
                  ? {
                      OR: [
                        { name: { contains: term } },
                        { code: { contains: term } },
                        { specs: { contains: term } },
                      ],
                    }
                  : {}),
              },
              take: args.limit,
              orderBy: { id: "asc" },
              select: {
                id: true,
                code: true,
                name: true,
                category: true,
                unit: true,
                referencePrice: true,
                defaultBudgetCategoryCode: true,
                specs: true,
              },
            });
            return rows.map((r: any) => ({
              ...r,
              referencePrice: Number(r.referencePrice ?? 0),
            }));
          },
        ),
    );

    server.registerTool(
      "get_project_cost_config",
      {
        description:
          "Get cost configuration defaults (pricing mode, overhead/contingency/profit/VAT percentages) for a project (requires DIRECTOR, PM, QS, or ACCOUNTANT role).",
        inputSchema: {
          projectId: positiveInt,
        },
        annotations: readAnnotations,
      },
      (args) =>
        this.runTool(
          actor,
          "get_project_cost_config",
          "READ",
          "read",
          args,
          async () => {
            const authzActor = await this.authz.loadActor(actor.userId);
            await this.authz.assertProjectFinancialRole(
              authzActor,
              args.projectId,
              ["DIRECTOR", "PM", "QS", "ACCOUNTANT"],
              "Bạn không có quyền xem cấu hình chi phí của dự án này",
            );
            return this.projectQuotation.getCostConfig(
              args.projectId,
              actor.userId,
            );
          },
        ),
    );

    // --- 8 Write tools ---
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
          const existing = await this.projectService.getProject(args.id, actor.userId);
          return this.projectService.updateProject(
            args.id,
            {
              name: args.name ?? existing.name,
              projectCode: args.projectCode ?? existing.projectCode,
              location: args.location ?? existing.location,
              status: args.status,
              progress: args.progress,
              budget: args.budget,
              expectedPersonnel: args.expectedPersonnel,
              imageUrl: args.imageUrl,
              description: args.description,
            },
            actor.userId,
          );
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
          return this.taskService.updateTask(
            id,
            {
              ...rest,
              ...(dueDate !== undefined
                ? { dueDate: normalizeDueDate(dueDate) }
                : {}),
            },
            actor.userId,
          );
        }),
    );

    server.registerTool(
      "create_folder",
      {
        description:
          "Create a document folder optionally linked to a project, task, or parent folder.",
        inputSchema: {
          name: z
            .string()
            .trim()
            .min(1)
            .max(150)
            .refine(isValidSegmentName, {
              message:
                "Invalid folder name: must be at most 180 UTF-8 bytes and cannot contain path separators, invalid/control characters, trailing dots or spaces, '.' or '..', or Windows reserved device names",
            }),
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
          "Update UI translation key/value pairs for the server company and language (ADMIN only).",
        inputSchema: {
          companyId: positiveInt.optional(),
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
          return this.languageService.setTranslations(args, actor.userId);
        }),
    );

    server.registerTool(
      "create_quotation_draft",
      {
        description:
          "Create a new DRAFT project quotation or variation order / addendum (status is always DRAFT; requires DIRECTOR, PM, or QS role).",
        inputSchema: {
          projectId: positiveInt,
          title: z.string().trim().min(1).max(191),
          pricingMode: quotationPricingModeEnum.optional(),
          isVariationOrder: z.boolean().optional(),
          parentQuotationId: positiveInt.nullable().optional(),
          overheadPct: z.number().finite().min(0).max(100).optional(),
          contingencyPct: z.number().finite().min(0).max(100).optional(),
          profitPct: z.number().finite().min(0).max(100).optional(),
          vatPct: z.number().finite().min(0).max(100).optional(),
          clientName: z.string().trim().max(191).nullable().optional(),
          clientPhone: z.string().trim().max(50).nullable().optional(),
          clientAddress: z.string().trim().max(191).nullable().optional(),
          note: z.string().max(4000).nullable().optional(),
          sections: z.array(quotationSectionInputSchema).max(50).optional(),
        },
        annotations: nonIdempotentWriteAnnotations,
      },
      (args) =>
        this.runTool(
          actor,
          "create_quotation_draft",
          "WRITE",
          "write",
          args,
          () => {
            const { projectId, ...rest } = args;
            return this.projectQuotation.createQuotation(
              projectId,
              rest,
              actor.userId,
            );
          },
        ),
    );

    server.registerTool(
      "import_quotation_items",
      {
        description:
          "Import BOQ sections and items into an existing DRAFT quotation using REPLACE or APPEND mode (requires DIRECTOR, PM, or QS role).",
        inputSchema: {
          projectId: positiveInt,
          quotationId: positiveInt,
          mode: z.enum(["REPLACE", "APPEND"]),
          sections: z.array(quotationSectionInputSchema).min(1).max(50),
        },
        annotations: idempotentWriteAnnotations,
      },
      (args) =>
        this.runTool(
          actor,
          "import_quotation_items",
          "WRITE",
          "write",
          args,
          async () => {
            const existing = await this.projectQuotation.getQuotation(
              args.quotationId,
              actor.userId,
            );
            if (existing.projectId !== args.projectId) {
              throw new NotFoundException("Quotation not found in this project");
            }
            if (existing.status !== "DRAFT") {
              throw new BadRequestException(
                "MCP import_quotation_items can only modify quotations in DRAFT status",
              );
            }
            return this.projectQuotation.importQuotationItems(
              args.projectId,
              args.quotationId,
              { mode: args.mode, sections: args.sections },
              actor.userId,
            );
          },
        ),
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
      const isDenied =
        error instanceof ForbiddenException ||
        error instanceof UnauthorizedException;
      await this.writeAuditLog({
        userId: actor.userId,
        apiKeyId: actor.apiKeyId ?? null,
        toolName,
        riskLevel,
        argsJson,
        status: isDenied ? "DENIED" : "ERROR",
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
