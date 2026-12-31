import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  BadRequestException,
  ForbiddenException,
  HttpException,
} from "@nestjs/common";
import ExcelJS from "exceljs";
import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import type { Request, Response } from "express";
import type { PrismaService } from "../../../shared/Database/prisma.service";
import type { IFileService } from "../../IService/IFileService";
import type { ILanguageService } from "../../IService/ILanguageService";
import type { IprojectService } from "../../IService/IProjectService";
import type { ITaskService } from "../../IService/ITaskService";
import { ProjectQuotationAiController } from "../../controllers/project-quotation-ai.controller";
import { ResourceAuthzService } from "../Auth/resource-authz.service";
import { ByokModelFactory } from "../ChatWorkspace/byok-model.factory";
import { ChatWorkspaceService } from "../ChatWorkspace/chat-workspace.service";
import { LlmKeyVaultService } from "../ChatWorkspace/llm-key-vault.service";
import {
  ALWAYS_APPROVE_TOOLS,
  McpBridgeService,
} from "../ChatWorkspace/mcp-bridge.service";
import { shouldAttachMcpTools } from "../ChatWorkspace/mcp-intent-router";
import { McpToolsService } from "../MCP/mcp-tools.service";
import { RateLimitService } from "../RateLimit/rate-limit.service";
import {
  extractBoqSpreadsheet,
  formatSpreadsheetForLlm,
} from "./boq-spreadsheet-extractor";
import { CadExtractorClientService } from "./cad-extractor-client.service";
import { ProjectQuotationService } from "./project-quotation.service";
import {
  QuotationAiDraftService,
  recomputeAiQuotationDraft,
  type AiGeneratedQuotationDraftLlm,
} from "./quotation-ai-draft.service";

process.env.LLM_KEY_ENCRYPTION_SECRET =
  "test-quotation-ai-encryption-secret-0123456789abcdef0123456789";

function createMockSseResponse() {
  const ee = new EventEmitter();
  const chunks: string[] = [];
  let ended = false;
  const headers: Record<string, string> = {};
  const res = {
    setHeader(name: string, value: string) {
      headers[name.toLowerCase()] = value;
    },
    flushHeaders() {},
    write(chunk: string) {
      chunks.push(String(chunk));
      return true;
    },
    end() {
      ended = true;
      ee.emit("close");
    },
    get writableEnded() {
      return ended;
    },
    on: ee.on.bind(ee),
    off: ee.off.bind(ee),
  } as unknown as Response;

  const parseEvents = () => {
    const raw = chunks.join("");
    const blocks = raw.split("\n\n").filter((b) => b.trim() && !b.startsWith(":"));
    return blocks.map((block) => {
      let event = "message";
      let data = "";
      for (const line of block.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data += line.slice(5).trim();
      }
      return { event, data: data ? JSON.parse(data) : null };
    });
  };

  return { res, parseEvents, waitEnded: () => new Promise<void>((r) => (ended ? r() : ee.once("close", () => r()))) };
}

async function checkBoqSpreadsheetExtractor() {
  // 1. Real .xlsx workbook with formula result and Vietnamese BOQ rows
  const wb = new ExcelJS.Workbook();
  const sheet = wb.addWorksheet("BOQ-KetCau");
  sheet.addRow(["STT", "Mã hiệu", "Nội dung công việc", "ĐVT", "Khối lượng", "Đơn giá", "Thành tiền"]);
  sheet.addRow([1, "AF.11111", "Bê tông móng M250", "m3", 45.5, 1650000, { formula: "E2*F2", result: 75075000 }]);
  sheet.addRow([2, "AF.61110", "Cốt thép móng D<=18", "kg", 3200, 22500, 72000000]);
  const xlsxBuf = Buffer.from(await wb.xlsx.writeBuffer());

  const extractedXlsx = await extractBoqSpreadsheet(xlsxBuf, "du-toan-ket-cau.xlsx");
  assert.equal(extractedXlsx.format, "xlsx");
  assert.equal(extractedXlsx.sheetCount, 1);
  assert.equal(extractedXlsx.totalRows, 3);
  assert.equal(extractedXlsx.sheets[0].name, "BOQ-KetCau");
  assert.equal(extractedXlsx.sheets[0].rows[1][2], "Bê tông móng M250");
  assert.equal(extractedXlsx.sheets[0].rows[1][6], "75075000");

  const formatted = formatSpreadsheetForLlm(extractedXlsx);
  assert.match(formatted, /BOQ-KetCau/);
  assert.match(formatted, /Bê tông móng M250/);

  // 2. CSV with UTF-8 BOM, semicolon delimiter, and quoted Vietnamese fields
  const csvContent =
    '\uFEFFSTT;Hang muc;DVT;KL\r\n1;"Xây tường gạch ống 200, vữa XM M75";m2;125.5\r\n2;"Trát tường ngoài";m2;250';
  const extractedCsv = await extractBoqSpreadsheet(
    Buffer.from(csvContent, "utf8"),
    "boq.csv",
  );
  assert.equal(extractedCsv.format, "csv");
  assert.equal(extractedCsv.totalRows, 3);
  assert.equal(
    extractedCsv.sheets[0].rows[1][1],
    "Xây tường gạch ống 200, vữa XM M75",
  );
  assert.equal(extractedCsv.sheets[0].rows[1][3], "125.5");

  // 3. Reject unsupported extension
  await assert.rejects(
    extractBoqSpreadsheet(Buffer.from("abc"), "plan.pdf"),
    BadRequestException,
  );
}

async function checkDeterministicDraftRecomputation() {
  const rawDraft: AiGeneratedQuotationDraftLlm = {
    suggestedTitle: "Báo giá phần thô (AI)",
    suggestedNote: "Bóc tách từ bản vẽ KT-01",
    isVariationOrder: false, // should be overridden to true in ADDENDUM mode
    parentQuotationId: 999, // should be overridden to validated parentQuotationId
    pricingMode: "DETAILED_BREAKDOWN",
    overheadPct: 5,
    contingencyPct: 3,
    profitPct: 10,
    vatPct: 8,
    extractionSummary: "2 hạng mục chính",
    warnings: ["Cần kiểm tra chiều cao tường"],
    sections: [
      {
        sortOrder: 1,
        code: "01",
        title: "Phần xây thô",
        budgetCategoryCode: "MATERIALS",
        items: [
          {
            sortOrder: 1,
            code: "XT-01",
            name: "Bê tông cột M300",
            specification: "Đá 1x2",
            unit: "m3",
            quantity: 10,
            areaFactor: 1,
            materialUnitPrice: 1_500_000,
            laborUnitPrice: 400_000,
            machineUnitPrice: 100_000,
            // Deliberately wrong LLM unitPrice & lineTotal to verify server recomputation
            unitPrice: 999,
            lineTotal: 123,
            budgetCategoryCode: "MATERIALS",
            materialCatalogId: 101, // valid
            note: "Theo bản vẽ KC-01",
            sourceRef: "plan.dxf#S-COLUMN",
            confidence: "HIGH",
          },
          {
            sortOrder: 2,
            code: "XT-02",
            name: "Tường gạch ống 200",
            unit: "m2",
            quantity: 50,
            areaFactor: 1,
            materialUnitPrice: 200_000,
            laborUnitPrice: 120_000,
            machineUnitPrice: 0,
            unitPrice: 0,
            lineTotal: 0,
            materialCatalogId: 99999, // hallucinated ID -> must be nulled with warning
            confidence: "MEDIUM",
          },
        ],
      },
    ],
  };

  const { draft, totals } = recomputeAiQuotationDraft(rawDraft, {
    mode: "ADDENDUM",
    parentQuotationId: 42,
    pricingMode: "DETAILED_BREAKDOWN",
    defaultOverheadPct: 5,
    defaultContingencyPct: 3,
    defaultProfitPct: 10,
    defaultVatPct: 8,
    validMaterialCatalogIds: new Set([101, 102]),
    extractedFiles: [
      {
        fileId: 501,
        fileName: "plan.dxf",
        fileType: "dxf",
        status: "EXTRACTED",
        layerCount: 4,
        blockCount: 2,
        textCount: 10,
        warnings: [],
      },
    ],
  });

  assert.equal(draft.isVariationOrder, true);
  assert.equal(draft.parentQuotationId, 42);
  assert.equal(draft.extractionSummary.files.length, 1);
  assert.equal(draft.extractionSummary.files[0].fileName, "plan.dxf");
  assert.equal(draft.extractionSummary.summaryText, "2 hạng mục chính");
  // Item 1: 10 * (1,500,000 + 400,000 + 100,000) = 20,000,000
  assert.equal(draft.sections[0].items[0].unitPrice, 2_000_000);
  assert.equal(draft.sections[0].items[0].lineTotal, 20_000_000);
  assert.equal(draft.sections[0].items[0].materialCatalogId, 101);
  // Item 2: 50 * 320,000 = 16,000,000; hallucinated catalog ID stripped
  assert.equal(draft.sections[0].items[1].unitPrice, 320_000);
  assert.equal(draft.sections[0].items[1].lineTotal, 16_000_000);
  assert.equal(draft.sections[0].items[1].materialCatalogId, null);
  assert.ok(
    draft.warnings.some((w) => w.includes("materialCatalogId")),
    "Must warn when stripping unrecognized materialCatalogId",
  );

  // Totals: direct = 36,000,000; overhead 5% = 1,800,000; contingency 3% = 1,080,000
  // costBase = 38,880,000; profit 10% = 3,888,000; subtotalBeforeVat = 42,768,000
  // vat 8% = 3,421,440; grandTotal = 46,189,440
  assert.equal(totals.directCostTotal, 36_000_000);
  assert.equal(totals.overheadAmount, 1_800_000);
  assert.equal(totals.contingencyAmount, 1_080_000);
  assert.equal(totals.subtotalBeforeVat, 42_768_000);
  assert.equal(totals.vatAmount, 3_421_440);
  assert.equal(totals.grandTotal, 46_189_440);
}

function createInMemoryState() {
  const users = new Map<number, any>([
    [1, { id: 1, name: "Director", email: "dir@ldn.vn", isActive: true, role: "ADMIN" }],
    [2, { id: 2, name: "QS User", email: "qs@ldn.vn", isActive: true, role: "USER" }],
    [3, { id: 3, name: "Accountant", email: "acc@ldn.vn", isActive: true, role: "USER" }],
    [4, { id: 4, name: "Site Eng", email: "se@ldn.vn", isActive: true, role: "USER" }],
  ]);

  const projects = new Map<number, any>([
    [
      10,
      {
        id: 10,
        name: "Nhà phố Q7",
        projectCode: "NP-Q7",
        location: "TP.HCM",
        currency: "VND",
        status: "IN_PROGRESS",
        budget: 1_000_000_000,
        contractValue: 1_200_000_000,
        createdBy: 1,
        managerIds: [],
        participantIds: [2, 3, 4],
        memberRoles: { "2": "QS", "3": "ACCOUNTANT", "4": "SITE_ENGINEER" },
        isDelete: false,
      },
    ],
    [
      20,
      {
        id: 20,
        name: "Dự án khác",
        projectCode: "OTHER-20",
        location: "HN",
        currency: "VND",
        status: "PLANNING",
        createdBy: 1,
        managerIds: [],
        participantIds: [2],
        memberRoles: { "2": "QS" },
        isDelete: false,
      },
    ],
  ]);

  const files = new Map<number, any>();
  const quotations = new Map<number, any>();
  const materials = [
    {
      id: 101,
      code: "VT-BT250",
      name: "Bê tông thương phẩm M250",
      category: "STRUCTURAL",
      unit: "m3",
      referencePrice: 1_650_000,
      defaultBudgetCategoryCode: "MATERIALS",
      specs: "Đá 1x2",
      isActive: true,
    },
  ];
  const auditLogs: any[] = [];
  const llmKeys = new Map<string, any>();
  const threads = new Map<number, any>();
  const messages: any[] = [];
  const approvals = new Map<number, any>();
  let nextQuotationId = 100;
  let nextSectionId = 500;
  let nextItemId = 1000;
  let nextThreadId = 1;
  let nextMessageId = 1;
  let nextApprovalId = 1;

  const prisma: any = {
    user: {
      findUnique: async ({ where }: any) => users.get(where.id) ?? null,
    },
    project: {
      findUnique: async ({ where }: any) => {
        const p = projects.get(where.id);
        if (!p || (where.isDelete === false && p.isDelete)) return null;
        return p;
      },
      findMany: async () => Array.from(projects.values()),
    },
    file: {
      findFirst: async ({ where }: any) => files.get(where.id) ?? null,
      findUnique: async ({ where }: any) => files.get(where.id) ?? null,
    },
    task: {
      findUnique: async () => null,
      findFirst: async () => null,
    },
    folder: {
      findFirst: async () => null,
    },
    projectCostConfig: {
      findUnique: async ({ where }: any) =>
        where.projectId === 10
          ? {
              id: 1,
              projectId: 10,
              profileCode: "TOWNHOUSE_TURNKEY",
              defaultPricingMode: "DETAILED_BREAKDOWN",
              materialCostPolicy: "ON_PURCHASE_DIRECT",
              enableCentralWarehouse: false,
              enableDailyAttendance: true,
              enableSubcontract: true,
              enableSalaryAllocation: false,
              defaultOverheadPct: 5,
              defaultContingencyPct: 3,
              defaultProfitPct: 10,
              defaultVatPct: 8,
              otNormalMultiplier: 1.5,
              otWeekendMultiplier: 2.0,
              otHolidayMultiplier: 3.0,
              approvalRequiredAbove: null,
            }
          : null,
    },
    materialCatalog: {
      findMany: async ({ where }: any = {}) => {
        return materials.filter((m) => {
          if (where?.isActive !== undefined && m.isActive !== where.isActive) return false;
          if (where?.id?.in && !where.id.in.includes(m.id)) return false;
          if (where?.OR) {
            const term = String(where.OR[0]?.name?.contains ?? "").toLowerCase();
            return (
              m.name.toLowerCase().includes(term) ||
              m.code.toLowerCase().includes(term)
            );
          }
          return true;
        });
      },
    },
    worker: {
      findMany: async () => [
        {
          code: "W-01",
          fullName: "Thợ chính xây",
          trade: "MASON",
          workerType: "DAILY_WORKER",
          defaultDailyRate: 550_000,
        },
      ],
    },
    subcontract: {
      findMany: async () => [],
    },
    projectMilestone: {
      findMany: async () => [{ id: 1, code: "MS-01", name: "Phần móng" }],
    },
    projectQuotation: {
      count: async ({ where }: any) => {
        let c = 0;
        for (const q of quotations.values()) {
          if (where?.projectId && q.projectId !== where.projectId) continue;
          if (where?.exportedFileId && q.exportedFileId !== where.exportedFileId) continue;
          c++;
        }
        return c;
      },
      findMany: async ({ where }: any) =>
        Array.from(quotations.values())
          .filter((q) => !where?.projectId || q.projectId === where.projectId)
          .map((q) => ({ ...q, _count: { sections: q.sections?.length ?? 0 } })),
      findUnique: async ({ where }: any) => {
        if (where.id !== undefined) return quotations.get(where.id) ?? null;
        if (where.code !== undefined) {
          return Array.from(quotations.values()).find((q) => q.code === where.code) ?? null;
        }
        return null;
      },
      create: async ({ data }: any) => {
        const id = nextQuotationId++;
        const now = new Date();
        const sections = (data.sections?.create ?? []).map((s: any) => {
          const secId = nextSectionId++;
          return {
            id: secId,
            quotationId: id,
            ...s,
            items: (s.items?.create ?? []).map((it: any) => ({
              id: nextItemId++,
              sectionId: secId,
              ...it,
            })),
          };
        });
        const rec = {
          id,
          ...data,
          sections,
          createdAt: now,
          updatedAt: now,
        };
        quotations.set(id, rec);
        return rec;
      },
      update: async ({ where, data }: any) => {
        const existing = quotations.get(where.id)!;
        const nextSections = data.sections?.create
          ? data.sections.create.map((s: any) => {
              const secId = nextSectionId++;
              return {
                id: secId,
                quotationId: existing.id,
                ...s,
                items: (s.items?.create ?? []).map((it: any) => ({
                  id: nextItemId++,
                  sectionId: secId,
                  ...it,
                })),
              };
            })
          : existing.sections;
        const updated = {
          ...existing,
          ...data,
          sections: nextSections,
          updatedAt: new Date(),
        };
        quotations.set(existing.id, updated);
        return updated;
      },
    },
    quotationSection: {
      deleteMany: async ({ where }: any) => {
        const q = quotations.get(where.quotationId);
        if (q) q.sections = [];
        return { count: 1 };
      },
    },
    financialAuditLog: {
      create: async ({ data }: any) => {
        auditLogs.push(data);
        return data;
      },
    },
    mcpAuditLog: {
      create: async ({ data }: any) => {
        auditLogs.push(data);
        return data;
      },
    },
    userLlmKey: {
      upsert: async ({ where, create, update }: any) => {
        const k = `${where.userId_provider.userId}:${where.userId_provider.provider}`;
        const rec = { ...(llmKeys.get(k) ?? create), ...update, updatedAt: new Date() };
        llmKeys.set(k, rec);
        return rec;
      },
      findUnique: async ({ where }: any) =>
        llmKeys.get(`${where.userId_provider.userId}:${where.userId_provider.provider}`) ?? null,
      findMany: async () => [],
      deleteMany: async () => ({ count: 0 }),
    },
    chatThread: {
      create: async ({ data }: any) => {
        const id = nextThreadId++;
        const rec = { id, ...data, createdAt: new Date(), updatedAt: new Date() };
        threads.set(id, rec);
        return rec;
      },
      findUnique: async ({ where }: any) => threads.get(where.id) ?? null,
      update: async ({ where, data }: any) => {
        const rec = threads.get(where.id)!;
        Object.assign(rec, data);
        return rec;
      },
    },
    chatMessage: {
      create: async ({ data }: any) => {
        const rec = { id: nextMessageId++, ...data, createdAt: new Date() };
        messages.push(rec);
        return rec;
      },
      findMany: async ({ where }: any) =>
        messages.filter((m) => m.threadId === where.threadId),
    },
    chatActionApproval: {
      count: async () => 0,
      create: async ({ data }: any) => {
        const rec = { id: nextApprovalId++, ...data, createdAt: new Date() };
        approvals.set(rec.id, rec);
        return rec;
      },
    },
    $transaction: async (fn: any) => fn(prisma),
  };

  return { prisma: prisma as PrismaService, files, quotations, approvals, messages };
}

async function checkParentQuotationAndAiJobAndMcp() {
  const { prisma, files, quotations, approvals } = createInMemoryState();
  const authz = new ResourceAuthzService(prisma);
  const quotationService = new ProjectQuotationService(prisma, undefined, authz);

  // 1. Test parentQuotationId create/update/cross-project validation
  const baseQuotation = await quotationService.createQuotation(
    10,
    {
      title: "Báo giá hợp đồng chính",
      pricingMode: "UNIT_RATE",
      sections: [
        {
          code: "01",
          title: "Phần móng",
          items: [{ name: "Đào đất", unit: "m3", quantity: 100, unitPrice: 150_000 }],
        },
      ],
    },
    2, // QS
  );
  assert.equal(baseQuotation.parentQuotationId, null);

  const addendum = await quotationService.createQuotation(
    10,
    {
      title: "Phụ lục phát sinh 01",
      isVariationOrder: true,
      parentQuotationId: baseQuotation.id,
      pricingMode: "UNIT_RATE",
      sections: [],
    },
    2,
  );
  assert.equal(addendum.parentQuotationId, baseQuotation.id);
  assert.equal(addendum.isVariationOrder, true);

  // Non-VO quotation with parentQuotationId must fail with 400
  await assert.rejects(
    quotationService.createQuotation(
      10,
      {
        title: "Not a VO",
        isVariationOrder: false,
        parentQuotationId: baseQuotation.id,
      },
      2,
    ),
    BadRequestException,
  );
  // Clearing isVariationOrder=false on an addendum that keeps parentQuotationId must fail
  await assert.rejects(
    quotationService.updateQuotation(
      addendum.id,
      { isVariationOrder: false },
      2,
    ),
    BadRequestException,
  );

  // Cross-project parentQuotationId must fail
  const otherProjQ = await quotationService.createQuotation(
    20,
    { title: "BG Dự án 20", pricingMode: "UNIT_RATE", sections: [] },
    2,
  );
  await assert.rejects(
    quotationService.createQuotation(
      10,
      {
        title: "Cross parent",
        isVariationOrder: true,
        parentQuotationId: otherProjQ.id,
      },
      2,
    ),
    BadRequestException,
  );
  // Self-reference on update must fail
  await assert.rejects(
    quotationService.updateQuotation(
      addendum.id,
      { parentQuotationId: addendum.id },
      2,
    ),
    BadRequestException,
  );
  // Multi-hop cycle (Q1 -> Q2 -> Q3 -> Q1) must fail
  const q1 = await quotationService.createQuotation(
    10,
    { title: "VO-1", isVariationOrder: true, pricingMode: "UNIT_RATE", sections: [] },
    2,
  );
  const q2 = await quotationService.createQuotation(
    10,
    {
      title: "VO-2",
      isVariationOrder: true,
      parentQuotationId: q1.id,
      pricingMode: "UNIT_RATE",
      sections: [],
    },
    2,
  );
  const q3 = await quotationService.createQuotation(
    10,
    {
      title: "VO-3",
      isVariationOrder: true,
      parentQuotationId: q2.id,
      pricingMode: "UNIT_RATE",
      sections: [],
    },
    2,
  );
  await assert.rejects(
    quotationService.updateQuotation(q1.id, { parentQuotationId: q2.id }, 2),
    BadRequestException,
  );
  await assert.rejects(
    quotationService.updateQuotation(q1.id, { parentQuotationId: q3.id }, 2),
    BadRequestException,
  );

  // 2. Write a temporary CSV fixture inside uploads/test-ai-check/
  const testDir = resolve(process.cwd(), "uploads", "test-ai-check");
  await mkdir(testDir, { recursive: true });
  const csvPath = resolve(testDir, "boq-input.csv");
  await writeFile(
    csvPath,
    "STT,Hang muc,DVT,KL,Don gia\n1,Bê tông móng M250,m3,20,1650000\n",
    "utf8",
  );

  try {
    files.set(501, {
      id: 501,
      projectId: 10,
      taskId: null,
      folderId: null,
      fileName: "boq-input.csv",
      originalName: "boq-input.csv",
      mimeType: "text/csv",
      size: 64,
      url: "/uploads/test-ai-check/boq-input.csv",
      uploadedBy: 2,
      isReadOnly: false,
      isSuperseded: false,
      previewMetaJson: null,
    });
    files.set(502, {
      id: 502,
      projectId: 20,
      taskId: null,
      folderId: null,
      fileName: "other.csv",
      originalName: "other.csv",
      mimeType: "text/csv",
      size: 20,
      url: "/uploads/test-ai-check/boq-input.csv",
      uploadedBy: 2,
      isReadOnly: false,
      isSuperseded: false,
      previewMetaJson: null,
    });
    // Cached CAD metadata file (works without live sidecar)
    files.set(503, {
      id: 503,
      projectId: 10,
      taskId: null,
      folderId: null,
      fileName: "mat-bang.dxf",
      originalName: "mat-bang.dxf",
      mimeType: "application/dxf",
      size: 1024,
      url: "/uploads/test-ai-check/mat-bang.dxf",
      uploadedBy: 2,
      isReadOnly: false,
      isSuperseded: false,
      previewMetaJson: {
        unit: "mm",
        layers: [{ name: "A-FLOOR", total_closed_area_m2: 120 }],
      },
    });

    const keyVault = new LlmKeyVaultService(prisma);
    const modelFactory = new ByokModelFactory();
    const cadClient = new CadExtractorClientService();

    let capturedUntrustedPrompt = "";
    const aiService = new QuotationAiDraftService(
      prisma,
      keyVault,
      modelFactory,
      cadClient,
      authz,
      async ({ messages }) => {
        const parts = Array.isArray(messages[0]?.content)
          ? (messages[0].content as Array<{ type: string; text?: string }>)
          : [];
        capturedUntrustedPrompt = parts
          .filter((p) => p.type === "text" && typeof p.text === "string")
          .map((p) => p.text)
          .join("\n");
        return {
          suggestedTitle: "Phụ lục bê tông móng phát sinh",
          suggestedNote: "Bóc tách tự động từ boq-input.csv",
          isVariationOrder: true,
          parentQuotationId: baseQuotation.id,
          pricingMode: "UNIT_RATE",
          overheadPct: 5,
          contingencyPct: 3,
          profitPct: 10,
          vatPct: 8,
          extractionSummary: "Trích xuất 1 hạng mục từ CSV",
          warnings: [],
          sections: [
            {
              sortOrder: 1,
              code: "01",
              title: "Phần móng bổ sung",
              budgetCategoryCode: "MATERIALS",
              items: [
                {
                  sortOrder: 1,
                  code: "BT-01",
                  name: "Bê tông móng M250",
                  unit: "m3",
                  quantity: 20,
                  areaFactor: 1,
                  materialUnitPrice: 0,
                  laborUnitPrice: 0,
                  machineUnitPrice: 0,
                  unitPrice: 1_650_000,
                  lineTotal: 1, // deliberately wrong -> server recomputes to 33,000,000
                  materialCatalogId: 101,
                  sourceRef: "boq-input.csv#row2",
                  confidence: "HIGH",
                },
              ],
            },
          ],
        };
      },
    );

    // RBAC: SITE_ENGINEER (user 4) and ACCOUNTANT (user 3) must be rejected
    await assert.rejects(
      aiService.startGenerationJob(4, 10, {
        fileIds: [501],
        mode: "NEW_QUOTATION",
        pricingMode: "UNIT_RATE",
        provider: "google",
        model: "gemini-3.5-flash-lite",
        ephemeralApiKey: "test-ephemeral-key-123456",
      }),
      ForbiddenException,
    );
    await assert.rejects(
      aiService.startGenerationJob(3, 10, {
        fileIds: [501],
        mode: "NEW_QUOTATION",
        pricingMode: "UNIT_RATE",
        provider: "google",
        model: "gemini-3.5-flash-lite",
        ephemeralApiKey: "test-ephemeral-key-123456",
      }),
      ForbiddenException,
    );

    // Cross-project fileId must be rejected
    await assert.rejects(
      aiService.startGenerationJob(2, 10, {
        fileIds: [502],
        mode: "NEW_QUOTATION",
        pricingMode: "UNIT_RATE",
        provider: "google",
        model: "gemini-3.5-flash-lite",
        ephemeralApiKey: "test-ephemeral-key-123456",
      }),
      ForbiddenException,
    );

    // QS user starts ADDENDUM job & streams SSE to completion
    const started = await aiService.startGenerationJob(2, 10, {
      fileIds: [501],
      mode: "ADDENDUM",
      parentQuotationId: baseQuotation.id,
      pricingMode: "UNIT_RATE",
      provider: "google",
      model: "gemini-3.5-flash-lite",
      ephemeralApiKey: "test-ephemeral-key-123456",
      language: "vi",
    });
    assert.ok(started.jobId);
    assert.equal(started.status, "QUEUED");

    const sse = createMockSseResponse();
    await aiService.streamJob(2, 10, started.jobId, sse.res);
    await sse.waitEnded();

    const events = sse.parseEvents();
    const progressWithExtraction = events.find(
      (e) => e.event === "progress" && e.data?.extractionSummary,
    );
    assert.ok(
      progressWithExtraction,
      "Expected progress SSE event with structured extractionSummary",
    );
    assert.equal(progressWithExtraction.data.extractionSummary.files.length, 1);
    assert.equal(
      progressWithExtraction.data.extractionSummary.files[0].fileId,
      501,
    );
    assert.equal(
      progressWithExtraction.data.extractionSummary.files[0].fileName,
      "boq-input.csv",
    );
    assert.equal(
      progressWithExtraction.data.extractionSummary.files[0].fileType,
      "csv",
    );
    assert.equal(
      progressWithExtraction.data.extractionSummary.files[0].status,
      "EXTRACTED",
    );

    const resultEvent = events.find((e) => e.event === "result");
    assert.ok(resultEvent, "Expected SSE result event");
    assert.equal(resultEvent.data.draft.isVariationOrder, true);
    assert.equal(resultEvent.data.draft.parentQuotationId, baseQuotation.id);
    assert.equal(resultEvent.data.draft.extractionSummary.files.length, 1);
    assert.equal(
      resultEvent.data.draft.extractionSummary.files[0].fileName,
      "boq-input.csv",
    );
    assert.equal(
      resultEvent.data.draft.extractionSummary.summaryText,
      "Trích xuất 1 hạng mục từ CSV",
    );
    assert.equal(
      resultEvent.data.draft.sections[0].items[0].lineTotal,
      33_000_000,
    );
    assert.equal(resultEvent.data.totals.directCostTotal, 33_000_000);
    // Verify untrusted data nonce wrapping was used
    assert.match(capturedUntrustedPrompt, /<untrusted_data_[a-f0-9]{12} source="spreadsheet:boq-input\.csv">/);

    // Polling fallback matches completed job and exposes structured extractionSummary
    const polled = await aiService.getJobStatus(2, 10, started.jobId);
    assert.equal(polled.status, "COMPLETED");
    assert.equal(polled.extractionSummary?.files.length, 1);
    assert.equal(polled.result?.totals.directCostTotal, 33_000_000);

    // 2b. Verify controller RateLimit (429), active job concurrency cap (429), and active job eviction (JOB_EVICTED SSE)
    const rateLimit = new RateLimitService();
    const prevRateLimitEnv = process.env.QUOTATION_AI_RATE_LIMIT;
    process.env.QUOTATION_AI_RATE_LIMIT = "2";
    try {
      const ctrl = new ProjectQuotationAiController(aiService, rateLimit);
      const fakeReq = { user: { sub: 1 } } as unknown as Request;
      const fakeRes = { setHeader: () => {} } as unknown as Response;
      // Call 1 & 2 succeed (or fail later in service, rate limit allows 2)
      const r1 = await ctrl.startAiGenerate(
        10,
        {
          fileIds: [501],
          mode: "NEW_QUOTATION",
          pricingMode: "UNIT_RATE",
          provider: "google",
          model: "gemini-3.5-flash-lite",
          ephemeralApiKey: "test-ephemeral-key-123456",
        },
        fakeReq,
        fakeRes,
      );
      assert.ok(r1.jobId);
      const r2 = await ctrl.startAiGenerate(
        10,
        {
          fileIds: [501],
          mode: "NEW_QUOTATION",
          pricingMode: "UNIT_RATE",
          provider: "google",
          model: "gemini-3.5-flash-lite",
          ephemeralApiKey: "test-ephemeral-key-123456",
        },
        fakeReq,
        fakeRes,
      );
      assert.ok(r2.jobId);
      // Wait for r1/r2 to finish so we test rate limit cleanly (not concurrency)
      const sseR1 = createMockSseResponse();
      await aiService.streamJob(1, 10, r1.jobId, sseR1.res);
      await sseR1.waitEnded();
      const sseR2 = createMockSseResponse();
      await aiService.streamJob(1, 10, r2.jobId, sseR2.res);
      await sseR2.waitEnded();

      // Call 3 within same window must be rejected with 429 RATE_LIMITED
      await assert.rejects(
        ctrl.startAiGenerate(
          10,
          {
            fileIds: [501],
            mode: "NEW_QUOTATION",
            pricingMode: "UNIT_RATE",
            provider: "google",
            model: "gemini-3.5-flash-lite",
            ephemeralApiKey: "test-ephemeral-key-123456",
          },
          fakeReq,
          fakeRes,
        ),
        (err: unknown) =>
          err instanceof HttpException && err.getStatus() === 429,
      );
    } finally {
      rateLimit.onModuleDestroy();
      if (prevRateLimitEnv === undefined) delete process.env.QUOTATION_AI_RATE_LIMIT;
      else process.env.QUOTATION_AI_RATE_LIMIT = prevRateLimitEnv;
    }

    // Concurrency cap & eviction test with deferred generator
    let releaseDeferred!: () => void;
    const deferredDone = new Promise<void>((resolve) => {
      releaseDeferred = resolve;
    });
    const slowAiService = new QuotationAiDraftService(
      prisma,
      keyVault,
      modelFactory,
      cadClient,
      authz,
      async () => {
        await deferredDone;
        return {
          suggestedTitle: "Slow Draft",
          isVariationOrder: false,
          pricingMode: "UNIT_RATE",
          overheadPct: 5,
          contingencyPct: 3,
          profitPct: 10,
          vatPct: 8,
          extractionSummary: "slow",
          warnings: [],
          sections: [],
        };
      },
      { maxRetainedJobs: 2, maxUserActiveJobs: 1, maxGlobalActiveJobs: 2 },
    );

    const activeJob1 = await slowAiService.startGenerationJob(2, 10, {
      fileIds: [501],
      mode: "NEW_QUOTATION",
      pricingMode: "UNIT_RATE",
      provider: "google",
      model: "gemini-3.5-flash-lite",
      ephemeralApiKey: "test-ephemeral-key-123456",
    });
    // Same user (2) starting second concurrent job -> 429 CONCURRENCY_LIMITED
    await assert.rejects(
      slowAiService.startGenerationJob(2, 10, {
        fileIds: [501],
        mode: "NEW_QUOTATION",
        pricingMode: "UNIT_RATE",
        provider: "google",
        model: "gemini-3.5-flash-lite",
        ephemeralApiKey: "test-ephemeral-key-123456",
      }),
      (err: unknown) =>
        err instanceof HttpException && err.getStatus() === 429,
    );

    // Subscribe SSE listener to activeJob1, then force capacity eviction via admin (user 1) + higher cap
    const evictionService = new QuotationAiDraftService(
      prisma,
      keyVault,
      modelFactory,
      cadClient,
      authz,
      async () => {
        await deferredDone;
        return {
          suggestedTitle: "Evict Draft",
          isVariationOrder: false,
          pricingMode: "UNIT_RATE",
          overheadPct: 5,
          contingencyPct: 3,
          profitPct: 10,
          vatPct: 8,
          extractionSummary: "evict",
          warnings: [],
          sections: [],
        };
      },
      { maxRetainedJobs: 1, maxUserActiveJobs: 2, maxGlobalActiveJobs: 2 },
    );
    const evictJob1 = await evictionService.startGenerationJob(2, 10, {
      fileIds: [501],
      mode: "NEW_QUOTATION",
      pricingMode: "UNIT_RATE",
      provider: "google",
      model: "gemini-3.5-flash-lite",
      ephemeralApiKey: "test-ephemeral-key-123456",
    });
    const evictSse = createMockSseResponse();
    await evictionService.streamJob(2, 10, evictJob1.jobId, evictSse.res);
    // Starting second job with maxRetainedJobs=1 evicts evictJob1 and emits JOB_EVICTED
    const evictJob2 = await evictionService.startGenerationJob(1, 10, {
      fileIds: [501],
      mode: "NEW_QUOTATION",
      pricingMode: "UNIT_RATE",
      provider: "google",
      model: "gemini-3.5-flash-lite",
      ephemeralApiKey: "test-ephemeral-key-123456",
    });
    await evictSse.waitEnded();
    const evictEvents = evictSse.parseEvents();
    const evictedErr = evictEvents.find((e) => e.event === "error");
    assert.ok(evictedErr, "Expected JOB_EVICTED SSE error on active job eviction");
    assert.equal(evictedErr.data.code, "JOB_EVICTED");
    releaseDeferred();
    const waitSlow1 = createMockSseResponse();
    await slowAiService.streamJob(2, 10, activeJob1.jobId, waitSlow1.res);
    await waitSlow1.waitEnded();
    const waitEvict2 = createMockSseResponse();
    await evictionService.streamJob(1, 10, evictJob2.jobId, waitEvict2.res);
    await waitEvict2.waitEnded();

    // Verify no quotation was auto-approved or auto-applied
    for (const q of quotations.values()) {
      assert.equal(q.status, "DRAFT");
      assert.equal(q.appliedToBudgetAt ?? null, null);
    }

    // 3. Test new MCP tools via McpBridgeService & McpToolsService
    const stubProject = {} as IprojectService;
    const stubTask = {} as ITaskService;
    const stubFile = {} as IFileService;
    const stubLang = {} as ILanguageService;
    const mcpTools = new McpToolsService(
      stubProject,
      stubTask,
      stubFile,
      stubLang,
      prisma,
      authz,
      quotationService,
      cadClient,
    );
    const bridge = new McpBridgeService(mcpTools);

    // Check RBAC pre-check for create_quotation_draft: ACCOUNTANT denied, QS allowed
    const accCheck = await mcpTools.checkWritePermission(
      { userId: 3, scopes: ["read", "write"], authType: "jwt" },
      "create_quotation_draft",
      { projectId: 10, title: "Test" },
    );
    assert.equal(accCheck.allowed, false);

    const qsCheck = await mcpTools.checkWritePermission(
      { userId: 2, scopes: ["read", "write"], authType: "jwt" },
      "create_quotation_draft",
      { projectId: 10, title: "Test" },
    );
    assert.equal(qsCheck.allowed, true);

    const session = await bridge.openSession(
      { userId: 2, scopes: ["read", "write"], authType: "jwt" },
      "auto",
    );
    try {
      const matRes = await (session.tools.search_material_catalog as any).execute(
        { search: "Bê tông" },
        { toolCallId: "tc-mat" },
      );
      assert.match(String(matRes), /VT-BT250/);

      const cadRes = await (session.tools.extract_cad_summary as any).execute(
        { fileId: 503 },
        { toolCallId: "tc-cad" },
      );
      assert.match(String(cadRes), /A-FLOOR/);

      const listRes = await (session.tools.list_project_quotations as any).execute(
        { projectId: 10 },
        { toolCallId: "tc-list" },
      );
      assert.match(String(listRes), /Báo giá hợp đồng chính/);

      const cfgRes = await (session.tools.get_project_cost_config as any).execute(
        { projectId: 10 },
        { toolCallId: "tc-cfg" },
      );
      assert.match(String(cfgRes), /TOWNHOUSE_TURNKEY/);

      // ALWAYS_APPROVE_TOOLS: create_quotation_draft and import_quotation_items MUST NOT have execute in auto mode
      assert.equal(ALWAYS_APPROVE_TOOLS.has("create_quotation_draft"), true);
      assert.equal(ALWAYS_APPROVE_TOOLS.has("import_quotation_items"), true);
      assert.equal(
        (session.tools.create_quotation_draft as any).execute,
        undefined,
        "create_quotation_draft must omit execute even in auto mode",
      );
      assert.equal(
        (session.tools.import_quotation_items as any).execute,
        undefined,
        "import_quotation_items must omit execute even in auto mode",
      );
      assert.equal(session.requiresApproval("create_quotation_draft"), true);
      assert.equal(session.requiresApproval("import_quotation_items"), true);

      // Execute quotation write tools through HITL approved execution path
      const qsMcpActor = { userId: 2, scopes: ["read", "write"] as ("read" | "write")[], authType: "jwt" as const };
      const createdRes = await bridge.executeApprovedTool(
        qsMcpActor,
        "create_quotation_draft",
        {
          projectId: 10,
          title: "Phụ lục từ MCP",
          isVariationOrder: true,
          parentQuotationId: baseQuotation.id,
          pricingMode: "UNIT_RATE",
          sections: [
            {
              code: "01",
              title: "Hạng mục phát sinh",
              items: [{ name: "Ống PVC D110", unit: "m", quantity: 30, unitPrice: 90_000 }],
            },
          ],
        },
      );
      assert.equal(createdRes.ok, true);
      const createdDraft = createdRes.data as any;
      assert.equal(createdDraft.status, "DRAFT");
      assert.equal(createdDraft.parentQuotationId, baseQuotation.id);
      assert.equal(createdDraft.directCostTotal, 2_700_000);

      // import_quotation_items APPEND works on DRAFT
      const importedRes = await bridge.executeApprovedTool(
        qsMcpActor,
        "import_quotation_items",
        {
          projectId: 10,
          quotationId: createdDraft.id,
          mode: "APPEND",
          sections: [
            {
              code: "02",
              title: "Hạng mục bổ sung",
              items: [{ name: "Cút nối D110", unit: "cái", quantity: 10, unitPrice: 35_000 }],
            },
          ],
        },
      );
      assert.equal(importedRes.ok, true);
      const imported = importedRes.data as any;
      assert.equal(imported.sections.length, 2);
      assert.equal(imported.directCostTotal, 3_050_000);

      // import_quotation_items rejects non-DRAFT quotation
      quotations.get(createdDraft.id)!.status = "SENT";
      const nonDraftRes = await bridge.executeApprovedTool(
        qsMcpActor,
        "import_quotation_items",
        {
          projectId: 10,
          quotationId: createdDraft.id,
          mode: "REPLACE",
          sections: [
            {
              code: "01",
              title: "Should fail",
              items: [{ name: "X", unit: "m", quantity: 1, unitPrice: 100 }],
            },
          ],
        },
      );
      assert.equal(nonDraftRes.ok, false);
      assert.match(String(nonDraftRes.data), /DRAFT/);
    } finally {
      await session.close();
    }

    // 3b. SITE_ENGINEER (user 4) is blocked (403) on get_project_cost_config
    const seSession = await bridge.openSession(
      { userId: 4, scopes: ["read"], authType: "jwt" },
      "approve",
    );
    try {
      const seCfg = await (seSession.tools.get_project_cost_config as any).execute(
        { projectId: 10 },
        { toolCallId: "tc-se-cfg" },
      );
      assert.equal(seCfg.isError, true);
      assert.equal(seCfg.code, "PERMISSION_DENIED");
    } finally {
      await seSession.close();
    }

    // 4. Test mcp-intent-router quotation/BOQ/DWG keywords
    for (const phrase of [
      "Lập báo giá từ bản vẽ DWG này",
      "Tạo phụ lục phát sinh cho dự án 10",
      "Bóc tách khối lượng BOQ từ file dxf",
      "Generate a quotation addendum variation order",
      "Tra cứu dự toán và danh mục vật tư",
    ]) {
      const decision = shouldAttachMcpTools({ message: phrase, mcpEnabled: true });
      assert.equal(decision.useMcp, true, `Expected MCP enabled for: ${phrase}`);
    }

    // 5. Test ChatWorkspaceService with projectId + fileIds forces approve mode even when executionMode="auto"
    const mockStreamModel = new MockLanguageModelV4({
      doStream: async () => ({
        stream: simulateReadableStream<LanguageModelV4StreamPart>({
          chunks: [
            {
              type: "tool-call",
              toolCallId: "tc-chat-draft-1",
              toolName: "create_quotation_draft",
              input: JSON.stringify({
                projectId: 10,
                title: "Báo giá từ chat",
                pricingMode: "UNIT_RATE",
              }),
            },
            {
              type: "finish",
              finishReason: { unified: "tool-calls", raw: "tool_calls" },
              usage: {
                inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 5, text: 5, reasoning: 0 },
              },
            },
          ],
        }),
      }),
    });
    const fakeFactory = {
      normalizeModelId: (m: unknown) => String(m),
      createModel: () => mockStreamModel,
      getCatalog: () => [],
      getCatalogModels: () => [],
      getDefaultModel: () => "gemini-3.5-flash-lite",
      resolveWebSearchConfig: () => ({ model: mockStreamModel, webSearchActive: false }),
    } as unknown as ByokModelFactory;

    const chatService = new ChatWorkspaceService(
      prisma,
      keyVault,
      fakeFactory,
      bridge,
      authz,
      cadClient,
    );
    const chatSse = createMockSseResponse();
    await chatService.streamChat(
      { userId: 2, email: "qs@ldn.vn" },
      {
        message: "Tạo báo giá nháp từ file này",
        provider: "google",
        model: "gemini-3.5-flash-lite",
        ephemeralApiKey: "test-ephemeral-key-123456",
        executionMode: "auto", // must be downgraded to approve because project file is attached!
        mcpEnabled: true,
        projectId: 10,
        fileIds: [501],
      },
      chatSse.res,
    );
    const chatEvents = chatSse.parseEvents();
    const approvalEvt = chatEvents.find((e) => e.event === "action_approval");
    assert.ok(
      approvalEvt,
      "Expected action_approval SSE event because untrusted project file downgrades auto -> approve",
    );
    assert.equal(approvalEvt.data.toolName, "create_quotation_draft");
    assert.equal(approvals.size, 1);

    // 5b. Even WITHOUT attachments or fileIds, executionMode="auto" STILL requires HITL approval for create_quotation_draft!
    const chatSseNoFiles = createMockSseResponse();
    await chatService.streamChat(
      { userId: 2, email: "qs@ldn.vn" },
      {
        message: "Tạo báo giá nháp cho dự án 10",
        provider: "google",
        model: "gemini-3.5-flash-lite",
        ephemeralApiKey: "test-ephemeral-key-123456",
        executionMode: "auto",
        mcpEnabled: true,
      },
      chatSseNoFiles.res,
    );
    const noFilesEvents = chatSseNoFiles.parseEvents();
    const noFilesApproval = noFilesEvents.find((e) => e.event === "action_approval");
    assert.ok(
      noFilesApproval,
      "create_quotation_draft must ALWAYS emit action_approval in auto mode even without attachments/fileIds",
    );
    assert.equal(noFilesApproval.data.toolName, "create_quotation_draft");
    assert.equal(approvals.size, 2);
  } finally {
    await rm(testDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

void (async () => {
  await checkBoqSpreadsheetExtractor();
  await checkDeterministicDraftRecomputation();
  await checkParentQuotationAndAiJobAndMcp();
  console.log("ALL QUOTATION AI DRAFT, EXTRACTOR & MCP CHECKS PASSED!");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
