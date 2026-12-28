import "reflect-metadata";
import assert from "node:assert/strict";
import {
  BadRequestException,
  ForbiddenException,
} from "@nestjs/common";
import { PATH_METADATA } from "@nestjs/common/constants";
import type { JwtService } from "@nestjs/jwt";
import ExcelJS from "exceljs";
import type { PrismaService } from "../../../shared/Database/prisma.service";
import { ProjectController } from "../../controllers/project.controller";
import type {
  CreateFileData,
  FileData,
  IFileService,
  UploadedFileData,
} from "../../IService/IFileService";
import { ProjectServices } from "../project.service";
import {
  buildQuotationWorkbookBuffer,
  computeQuotationOverviewSummary,
  computeQuotationTotals,
  ProjectQuotationService,
} from "./project-quotation.service";
import { PROJECT_PROFILE_PRESETS } from "./project-quotation.presets";

function checkPricingModesAndSummaryMath() {
  // 1. DETAILED_BREAKDOWN + overhead/contingency/profit/VAT math
  const detailed = computeQuotationTotals({
    pricingMode: "DETAILED_BREAKDOWN",
    overheadPct: 6,
    contingencyPct: 5,
    profitPct: 10,
    vatPct: 8,
    sections: [
      {
        code: "I",
        title: "Móng & Kết cấu",
        budgetCategoryCode: "STRUCTURE",
        items: [
          {
            code: "A1",
            name: "Bê tông M300",
            unit: "m3",
            quantity: 10,
            materialUnitPrice: 2_000_000,
            laborUnitPrice: 500_000,
            machineUnitPrice: 300_000,
            unitPrice: 999, // ignored in DETAILED_BREAKDOWN
          },
        ],
      },
    ],
  });
  // effectiveUnitPrice = 2,800,000; lineTotal = 28,000,000
  assert.equal(detailed.sections[0].items[0].unitPrice, 2_800_000);
  assert.equal(detailed.sections[0].items[0].lineTotal, 28_000_000);
  assert.equal(detailed.sections[0].sectionTotal, 28_000_000);
  assert.equal(detailed.directCostTotal, 28_000_000);
  // overhead 6% = 1,680,000; contingency 5% = 1,400,000; costBase = 31,080,000
  assert.equal(detailed.overheadAmount, 1_680_000);
  assert.equal(detailed.contingencyAmount, 1_400_000);
  assert.equal(detailed.costBaseWithOverhead, 31_080_000);
  // profit 10% of 31,080,000 = 3,108,000; subtotalBeforeVat = 34,188,000
  assert.equal(detailed.profitAmount, 3_108_000);
  assert.equal(detailed.subtotalBeforeVat, 34_188_000);
  // VAT 8% of 34,188,000 = 2,735,040; grandTotal = 36,923,040
  assert.equal(detailed.vatAmount, 2_735_040);
  assert.equal(detailed.grandTotal, 36_923_040);
  assert.equal(detailed.categoryBreakdown.length, 1);
  assert.equal(detailed.categoryBreakdown[0].categoryCode, "STRUCTURE");
  assert.equal(detailed.categoryBreakdown[0].amount, 28_000_000);
  assert.equal(detailed.categoryBreakdown[0].pct, 100);

  // 2. UNIT_RATE mode
  const unitRate = computeQuotationTotals({
    pricingMode: "UNIT_RATE",
    overheadPct: 5,
    contingencyPct: 3,
    profitPct: 15,
    vatPct: 8,
    sections: [
      {
        code: "I",
        title: "Điện chiếu sáng",
        budgetCategoryCode: "ME_FIRE",
        items: [
          {
            name: "Đèn LED Panel",
            unit: "bộ",
            quantity: 100,
            unitPrice: 500_000,
            areaFactor: 0.5, // ignored in UNIT_RATE
          },
        ],
      },
    ],
  });
  assert.equal(unitRate.sections[0].items[0].lineTotal, 50_000_000);
  assert.equal(unitRate.directCostTotal, 50_000_000);
  assert.equal(unitRate.overheadAmount, 2_500_000);
  assert.equal(unitRate.contingencyAmount, 1_500_000);
  assert.equal(unitRate.costBaseWithOverhead, 54_000_000);
  assert.equal(unitRate.profitAmount, 8_100_000);
  assert.equal(unitRate.subtotalBeforeVat, 62_100_000);
  assert.equal(unitRate.vatAmount, 4_968_000);
  assert.equal(unitRate.grandTotal, 67_068_000);

  // 3. AREA_PACKAGE mode
  const areaPkg = computeQuotationTotals({
    pricingMode: "AREA_PACKAGE",
    overheadPct: 0,
    contingencyPct: 0,
    profitPct: 0,
    vatPct: 8,
    sections: [
      {
        code: "I",
        title: "Móng 50%",
        budgetCategoryCode: "STRUCTURE",
        items: [
          {
            name: "Móng băng",
            unit: "m2",
            quantity: 100,
            areaFactor: 0.5,
            unitPrice: 6_000_000,
          },
        ],
      },
      {
        code: "II",
        title: "Mái 30%",
        items: [
          {
            name: "Mái BTCT",
            unit: "m2",
            quantity: 100,
            areaFactor: 0.3,
            unitPrice: 6_000_000,
          },
        ],
      },
    ],
  });
  assert.equal(areaPkg.sections[0].sectionTotal, 300_000_000);
  assert.equal(areaPkg.sections[1].sectionTotal, 180_000_000);
  assert.equal(areaPkg.directCostTotal, 480_000_000);
  assert.equal(areaPkg.vatAmount, 38_400_000);
  assert.equal(areaPkg.grandTotal, 518_400_000);
  assert.deepEqual(
    areaPkg.categoryBreakdown.map((b) => [b.categoryCode, b.amount, b.pct]),
    [
      ["STRUCTURE", 300_000_000, 62.5],
      ["GENERAL", 180_000_000, 37.5],
    ],
  );

  // 4. Mixed per-section pricingMode override
  const mixed = computeQuotationTotals({
    pricingMode: "DETAILED_BREAKDOWN",
    overheadPct: 0,
    contingencyPct: 0,
    profitPct: 0,
    vatPct: 10,
    sections: [
      {
        code: "I",
        title: "Chi tiết kết cấu",
        pricingMode: null, // inherits DETAILED_BREAKDOWN
        budgetCategoryCode: "STRUCTURE",
        items: [
          {
            name: "Cột BTCT",
            unit: "m3",
            quantity: 10,
            materialUnitPrice: 1_000_000,
            laborUnitPrice: 300_000,
            machineUnitPrice: 200_000,
          },
        ],
      },
      {
        code: "II",
        title: "Đơn giá M&E",
        pricingMode: "UNIT_RATE",
        budgetCategoryCode: "ME_FIRE",
        items: [
          {
            name: "Tủ điện",
            unit: "tủ",
            quantity: 2,
            unitPrice: 10_000_000,
          },
        ],
      },
      {
        code: "III",
        title: "Trọn gói mái",
        pricingMode: "AREA_PACKAGE",
        budgetCategoryCode: "STRUCTURE",
        items: [
          {
            name: "Mái tôn",
            unit: "m2",
            quantity: 50,
            areaFactor: 0.3,
            unitPrice: 1_000_000,
            budgetCategoryCode: "LABOR_OPS", // item overrides section category
          },
        ],
      },
    ],
  });
  assert.equal(mixed.sections[0].sectionTotal, 15_000_000);
  assert.equal(mixed.sections[1].sectionTotal, 20_000_000);
  assert.equal(mixed.sections[2].sectionTotal, 15_000_000);
  assert.equal(mixed.directCostTotal, 50_000_000);
  assert.equal(mixed.vatAmount, 5_000_000);
  assert.equal(mixed.grandTotal, 55_000_000);
  assert.deepEqual(
    mixed.categoryBreakdown.map((b) => [b.categoryCode, b.amount, b.pct]),
    [
      ["STRUCTURE", 15_000_000, 30],
      ["ME_FIRE", 20_000_000, 40],
      ["LABOR_OPS", 15_000_000, 30],
    ],
  );

  // 5. Overview quotation summary & target margin
  const ovSummary = computeQuotationOverviewSummary(
    [
      {
        id: 1,
        code: "BG-001",
        version: 1,
        status: "SUPERSEDED",
        grandTotal: 1_000_000_000,
        updatedAt: "2026-06-01T00:00:00.000Z",
      },
      {
        id: 2,
        code: "BG-001-V2",
        version: 2,
        status: "APPROVED",
        grandTotal: 1_200_000_000,
        updatedAt: "2026-06-02T00:00:00.000Z",
      },
      {
        id: 3,
        code: "BG-002",
        version: 1,
        status: "DRAFT",
        grandTotal: 500_000_000,
        updatedAt: "2026-06-03T00:00:00.000Z",
      },
    ],
    1_200_000_000,
    900_000_000,
  );
  assert.equal(ovSummary.totalCount, 3);
  assert.equal(ovSummary.approvedCount, 1);
  assert.equal(ovSummary.latestApprovedId, 2);
  assert.equal(ovSummary.latestApprovedCode, "BG-001-V2");
  assert.equal(ovSummary.latestApprovedGrandTotal, 1_200_000_000);
  assert.equal(ovSummary.targetMargin, 300_000_000);
  assert.equal(ovSummary.targetMarginPct, 25);
}

async function checkServiceWorkflowsApplyBaselineAndExcel() {
  let nextConfigId = 1;
  let nextTemplateId = 1;
  let nextQuotationId = 1;
  let nextSectionId = 1;
  let nextItemId = 1;
  let nextAllocId = 100;

  const projectRecord: any = {
    id: 10,
    name: "Nhà phố Thủ Đức",
    projectCode: "NP-TD-01",
    location: "TP. Thủ Đức, TP.HCM",
    status: "PLANNING",
    progress: 0,
    budget: 0,
    contractValue: null,
    currency: "VND",
    createdBy: 7,
    managerIds: [],
    participantIds: [9],
    isDelete: false,
  };

  let costConfigRecord: any = null;
  const templates: any[] = [];
  const quotations: any[] = [];
  const milestones = [{ id: 50, projectId: 10, code: "01", title: "Móng" }];

  // Pre-seed allocations:
  // - id 1: STRUCTURE (has 1 linked expense -> must NEVER be deleted, must be updated)
  // - id 2: LEGACY_ZERO (has 0 linked dependents -> must be deleted in REPLACE mode)
  // - id 3: LEGACY_HAS_EXP (has 1 linked expense -> must NEVER be deleted even in REPLACE mode)
  // - id 4: LEGACY_HAS_STL (has 1 linked labor settlement -> must NEVER be deleted even in REPLACE mode)
  // - id 5: LEGACY_HAS_SUB (has 1 linked subcontract -> must NEVER be deleted even in REPLACE mode)
  const allocations: any[] = [
    {
      id: 1,
      projectId: 10,
      categoryCode: "STRUCTURE",
      name: "Vật tư kết cấu & hoàn thiện",
      sortOrder: 1,
      allocatedAmount: 50_000_000,
      note: null,
    },
    {
      id: 2,
      projectId: 10,
      categoryCode: "LEGACY_ZERO",
      name: "Hạng mục cũ không chi phí",
      sortOrder: 2,
      allocatedAmount: 10_000_000,
      note: null,
    },
    {
      id: 3,
      projectId: 10,
      categoryCode: "LEGACY_HAS_EXP",
      name: "Hạng mục cũ đã có chi phí",
      sortOrder: 3,
      allocatedAmount: 20_000_000,
      note: null,
    },
    {
      id: 4,
      projectId: 10,
      categoryCode: "LEGACY_HAS_STL",
      name: "Hạng mục cũ có bảng công",
      sortOrder: 4,
      allocatedAmount: 5_000_000,
      note: null,
    },
    {
      id: 5,
      projectId: 10,
      categoryCode: "LEGACY_HAS_SUB",
      name: "Hạng mục cũ có hợp đồng khoán",
      sortOrder: 5,
      allocatedAmount: 5_000_000,
      note: null,
    },
  ];
  const expenses = [
    { id: 1, projectId: 10, allocationId: 1 },
    { id: 2, projectId: 10, allocationId: 3 },
  ];
  const laborSettlements = [{ id: 1, projectId: 10, allocationId: 4 }];
  const subcontracts = [{ id: 1, projectId: 10, allocationId: 5 }];

  const createQuotationInStore = (data: any) => {
    const id = nextQuotationId++;
    const now = new Date();
    const sections = (data.sections?.create ?? []).map((s: any) => {
      const sectionId = nextSectionId++;
      const items = (s.items?.create ?? []).map((it: any) => ({
        id: nextItemId++,
        sectionId,
        ...it,
      }));
      return {
        id: sectionId,
        quotationId: id,
        code: s.code,
        title: s.title,
        pricingMode: s.pricingMode ?? null,
        milestoneId: s.milestoneId ?? null,
        budgetCategoryCode: s.budgetCategoryCode ?? null,
        sortOrder: s.sortOrder ?? 0,
        sectionTotal: s.sectionTotal ?? 0,
        items,
      };
    });
    const row = {
      id,
      projectId: data.projectId,
      code: data.code,
      version: data.version ?? 1,
      title: data.title,
      clientName: data.clientName ?? null,
      clientPhone: data.clientPhone ?? null,
      clientAddress: data.clientAddress ?? null,
      pricingMode: data.pricingMode,
      status: data.status ?? "DRAFT",
      isVariationOrder: Boolean(data.isVariationOrder ?? false),
      overheadPct: data.overheadPct ?? 0,
      contingencyPct: data.contingencyPct ?? 0,
      profitPct: data.profitPct ?? 0,
      vatPct: data.vatPct ?? 8,
      directCostTotal: data.directCostTotal ?? 0,
      subtotalBeforeVat: data.subtotalBeforeVat ?? 0,
      vatAmount: data.vatAmount ?? 0,
      grandTotal: data.grandTotal ?? 0,
      validUntil: data.validUntil ?? null,
      appliedToBudgetAt: data.appliedToBudgetAt ?? null,
      exportedFileId: data.exportedFileId ?? null,
      note: data.note ?? null,
      createdBy: data.createdBy,
      approvedBy: data.approvedBy ?? null,
      createdAt: now,
      updatedAt: now,
      sections,
    };
    quotations.push(row);
    return row;
  };

  const prisma: any = {
    user: {
      findUnique: async ({ where }: any) => {
        if (where.id === 7) return { id: 7, isActive: true, role: "USER" };
        if (where.id === 9) return { id: 9, isActive: true, role: "USER" };
        if (where.id === 1) return { id: 1, isActive: true, role: "ADMIN" };
        return null;
      },
    },
    project: {
      findUnique: async ({ where }: any) =>
        where.id === projectRecord.id ? { ...projectRecord } : null,
      update: async ({ where, data }: any) => {
        if (where.id !== projectRecord.id) throw new Error("Not found");
        Object.assign(projectRecord, data);
        return { ...projectRecord };
      },
      create: async ({ data }: any) => ({ id: 99, ...data }),
    },
    projectMilestone: {
      findMany: async ({ where }: any) =>
        milestones.filter(
          (m) =>
            m.projectId === where.projectId &&
            where.id.in.includes(m.id),
        ),
    },
    projectCostConfig: {
      findUnique: async ({ where }: any) =>
        costConfigRecord && costConfigRecord.projectId === where.projectId
          ? { ...costConfigRecord }
          : null,
      upsert: async ({ where, create, update }: any) => {
        const now = new Date();
        if (costConfigRecord && costConfigRecord.projectId === where.projectId) {
          costConfigRecord = { ...costConfigRecord, ...update, updatedAt: now };
        } else {
          costConfigRecord = {
            id: nextConfigId++,
            approvalRequiredAbove: null,
            ...create,
            createdAt: now,
            updatedAt: now,
          };
        }
        return { ...costConfigRecord };
      },
    },
    quotationTemplate: {
      findMany: async () => [...templates],
      findUnique: async ({ where }: any) =>
        templates.find((t) =>
          where.id !== undefined ? t.id === where.id : t.code === where.code,
        ) ?? null,
      create: async ({ data }: any) => {
        const now = new Date();
        const row = { id: nextTemplateId++, ...data, createdAt: now, updatedAt: now };
        templates.push(row);
        return row;
      },
      delete: async ({ where }: any) => {
        const idx = templates.findIndex((t) => t.id === where.id);
        if (idx >= 0) templates.splice(idx, 1);
      },
    },
    projectQuotation: {
      count: async ({ where }: any) =>
        quotations.filter((q) => q.projectId === where.projectId).length,
      findMany: async ({ where }: any) =>
        quotations
          .filter((q) => q.projectId === where.projectId)
          .map((q) => ({ ...q, _count: { sections: q.sections.length } })),
      findUnique: async ({ where }: any) =>
        quotations.find((q) =>
          where.id !== undefined ? q.id === where.id : q.code === where.code,
        ) ?? null,
      create: async ({ data }: any) => createQuotationInStore(data),
      update: async ({ where, data }: any) => {
        const target = quotations.find((q) => q.id === where.id);
        if (!target) throw new Error("Quotation not found");
        const { sections: sectionsMutation, ...scalarPatch } = data;
        Object.assign(target, scalarPatch, { updatedAt: new Date() });
        if (sectionsMutation?.create) {
          target.sections = sectionsMutation.create.map((s: any) => {
            const sectionId = nextSectionId++;
            return {
              id: sectionId,
              quotationId: target.id,
              code: s.code,
              title: s.title,
              pricingMode: s.pricingMode ?? null,
              milestoneId: s.milestoneId ?? null,
              budgetCategoryCode: s.budgetCategoryCode ?? null,
              sortOrder: s.sortOrder ?? 0,
              sectionTotal: s.sectionTotal ?? 0,
              items: (s.items?.create ?? []).map((it: any) => ({
                id: nextItemId++,
                sectionId,
                ...it,
              })),
            };
          });
        }
        return target;
      },
      updateMany: async ({ where, data }: any) => {
        let count = 0;
        for (const q of quotations) {
          if (where.id !== undefined && q.id !== where.id) continue;
          if (where.status !== undefined) {
            if (typeof where.status === "string") {
              if (q.status !== where.status) continue;
            } else if (
              where.status?.in &&
              !where.status.in.includes(q.status)
            ) {
              continue;
            }
          }
          if (
            where.appliedToBudgetAt !== undefined &&
            (q.appliedToBudgetAt ?? null) !== where.appliedToBudgetAt
          ) {
            continue;
          }
          Object.assign(q, data, { updatedAt: new Date() });
          count++;
        }
        return { count };
      },
      delete: async ({ where }: any) => {
        const idx = quotations.findIndex((q) => q.id === where.id);
        if (idx >= 0) quotations.splice(idx, 1);
      },
    },
    quotationSection: {
      deleteMany: async ({ where }: any) => {
        const target = quotations.find((q) => q.id === where.quotationId);
        if (target) target.sections = [];
      },
    },
    projectBudgetAllocation: {
      findMany: async ({ where }: any) =>
        allocations.filter((a) => a.projectId === where.projectId),
      create: async ({ data }: any) => {
        const row = { id: nextAllocId++, ...data };
        allocations.push(row);
        return row;
      },
      update: async ({ where, data }: any) => {
        const target = allocations.find((a) => a.id === where.id);
        Object.assign(target, data);
        return target;
      },
      delete: async ({ where }: any) => {
        const idx = allocations.findIndex((a) => a.id === where.id);
        if (idx >= 0) allocations.splice(idx, 1);
      },
    },
    projectExpense: {
      findMany: async ({ where }: any) =>
        expenses.filter((e) => e.projectId === where.projectId),
    },
    laborSettlement: {
      findMany: async ({ where }: any) =>
        laborSettlements.filter((s) => s.projectId === where.projectId),
    },
    subcontract: {
      findMany: async ({ where }: any) =>
        subcontracts.filter((s) => s.projectId === where.projectId),
    },
    $transaction: async (fn: (tx: any) => Promise<any>) => fn(prisma),
  };

  let capturedUploadedFile: UploadedFileData | undefined;
  let capturedCreateFileData: CreateFileData | undefined;
  const mockFileService = {
    createFile: async (
      data: CreateFileData,
      _accessToken?: string,
      file?: UploadedFileData,
    ): Promise<FileData> => {
      capturedCreateFileData = data;
      capturedUploadedFile = file;
      return {
        id: 777,
        key: "mock-key",
        projectId: data.projectId ?? null,
        taskId: null,
        folderId: null,
        fileName: data.fileName ?? "",
        originalName: data.originalName ?? data.fileName ?? null,
        mimeType: data.mimeType ?? null,
        size: data.size ?? 0,
        url: `/uploads/quotations/mock-${data.fileName}`,
        description: data.description ?? null,
        uploadedBy: 7,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
    },
  } as unknown as IFileService;

  const service = new ProjectQuotationService(
    prisma as PrismaService,
    mockFileService,
  );

  // 1. Cost Config defaults & profile preset application
  const defaultCfg = await service.getCostConfig(10, 7);
  assert.equal(defaultCfg.profileCode, "CUSTOM");
  assert.equal(defaultCfg.defaultVatPct, 8);

  // P0.3: Cost config profile & updates are locked to global ADMIN (Director) only
  await assert.rejects(
    service.applyCostConfigProfile(10, "TOWNHOUSE_TURNKEY", 7),
    ForbiddenException,
  );
  const townhouseCfg = await service.applyCostConfigProfile(
    10,
    "TOWNHOUSE_TURNKEY",
    1,
  );
  assert.equal(townhouseCfg.profileCode, "TOWNHOUSE_TURNKEY");
  assert.equal(townhouseCfg.defaultPricingMode, "AREA_PACKAGE");
  assert.equal(townhouseCfg.defaultOverheadPct, 5);
  assert.equal(townhouseCfg.defaultProfitPct, 12);

  // Participant (id 9) and PM (id 7) cannot update cost config
  await assert.rejects(
    service.updateCostConfig(10, { defaultVatPct: 10 }, 9),
    ForbiddenException,
  );
  await assert.rejects(
    service.updateCostConfig(10, { defaultVatPct: 10 }, 7),
    ForbiddenException,
  );

  // 2. Built-in templates + custom template CRUD & delete protections
  const tplList = await service.listQuotationTemplates(7);
  assert.deepEqual(
    tplList.data.map((t) => t.code),
    ["SYS_TOWNHOUSE", "SYS_CIVIL", "SYS_ME_INTERIOR", "SYS_BLANK"],
  );
  await assert.rejects(
    service.deleteQuotationTemplate(-1, 1),
    BadRequestException,
  );
  const customTpl = await service.createQuotationTemplate(
    {
      code: "TPL_CUSTOM_1",
      name: "Mẫu riêng",
      pricingMode: "UNIT_RATE",
      templateData: {
        sections: [{ code: "I", title: "Mục 1", items: [] }],
      },
    },
    7,
  );
  await assert.rejects(
    service.deleteQuotationTemplate(customTpl.id, 9),
    ForbiddenException,
  );
  const delTplRes = await service.deleteQuotationTemplate(customTpl.id, 7);
  assert.equal(delTplRes.deleted, true);

  // P0-W1/W4: QuotationTemplate auto-code TPL-YYYYMMDD-XXXX & QuotationSection default code '01','02'
  const autoCodeTpl = await service.createQuotationTemplate(
    {
      name: "Mẫu tự sinh mã",
      pricingMode: "UNIT_RATE",
      templateData: {
        sections: [
          { title: "Phần 1", items: [] },
          { code: "   ", title: "Phần 2", items: [] },
        ],
      },
    },
    7,
  );
  assert.match(autoCodeTpl.code, /^TPL-\d{8}-[A-Z0-9]{4}$/);
  assert.equal(autoCodeTpl.templateData.sections[0].code, "01");
  assert.equal(autoCodeTpl.templateData.sections[1].code, "02");

  // P1-3: Strict numeric & DECIMAL bounds, areaFactor null->1, reject boolean/empty/whitespace/overflow
  const areaNullQ = await service.createQuotation(
    10,
    {
      title: "Kiểm tra areaFactor null",
      pricingMode: "AREA_PACKAGE",
      sections: [
        {
          title: "Sàn",
          items: [
            {
              name: "Sàn trệt",
              unit: "m2",
              quantity: 100,
              areaFactor: null as any,
              unitPrice: 5_000_000,
            },
          ],
        },
      ],
    },
    7,
  );
  assert.equal(areaNullQ.sections[0].code, "01");
  assert.equal(areaNullQ.sections[0].items[0].areaFactor, 1);
  assert.equal(areaNullQ.directCostTotal, 500_000_000);
  await service.deleteQuotation(areaNullQ.id, 7);

  await assert.rejects(
    service.createQuotation(
      10,
      {
        title: "Bad bool qty",
        sections: [
          {
            title: "S1",
            items: [{ name: "Item", unit: "m2", quantity: true as any, unitPrice: 100 }],
          },
        ],
      },
      7,
    ),
    BadRequestException,
  );
  await assert.rejects(
    service.createQuotation(
      10,
      {
        title: "Bad empty price",
        sections: [
          {
            title: "S1",
            items: [{ name: "Item", unit: "m2", quantity: 1, unitPrice: "" as any }],
          },
        ],
      },
      7,
    ),
    BadRequestException,
  );
  await assert.rejects(
    service.createQuotation(
      10,
      {
        title: "Bad whitespace note",
        note: "   ",
        sections: [],
      },
      7,
    ),
    BadRequestException,
  );
  await assert.rejects(
    service.createQuotation(
      10,
      {
        title: "Bad areaFactor 0",
        sections: [
          {
            title: "S1",
            items: [{ name: "Item", unit: "m2", quantity: 1, areaFactor: 0, unitPrice: 100 }],
          },
        ],
      },
      7,
    ),
    BadRequestException,
  );
  await assert.rejects(
    service.createQuotation(
      10,
      {
        title: "Bad overflow price",
        sections: [
          {
            title: "S1",
            items: [{ name: "Item", unit: "m2", quantity: 1, unitPrice: 1e16 }],
          },
        ],
      },
      7,
    ),
    BadRequestException,
  );
  await assert.rejects(
    service.createQuotation(
      10,
      {
        title: "Bad overflow qty",
        sections: [
          {
            title: "S1",
            items: [{ name: "Item", unit: "m2", quantity: 1e10, unitPrice: 10 }],
          },
        ],
      },
      7,
    ),
    BadRequestException,
  );

  // 3. Create quotation from built-in template
  const q1 = await service.createQuotation(
    10,
    {
      title: "Báo giá nhà phố trọn gói",
      templateCode: "SYS_TOWNHOUSE",
      clientName: "Anh Minh",
    },
    7,
  );
  assert.equal(q1.pricingMode, "AREA_PACKAGE");
  assert.equal(q1.sections.length, 4);
  assert.ok(q1.grandTotal > 0);

  // Rejects invalid cross-project milestoneId on update
  await assert.rejects(
    service.updateQuotation(
      q1.id,
      {
        sections: [
          { code: "I", title: "Bad milestone", milestoneId: 999, items: [] },
        ],
      },
      7,
    ),
    BadRequestException,
  );

  // 4. Update quotation with explicit sections (for predictable baseline numbers)
  const q1Updated = await service.updateQuotation(
    q1.id,
    {
      pricingMode: "UNIT_RATE",
      overheadPct: 5,
      contingencyPct: 5,
      profitPct: 10,
      vatPct: 8,
      sections: [
        {
          code: "I",
          title: "Kết cấu",
          milestoneId: 50,
          budgetCategoryCode: "STRUCTURE",
          items: [
            {
              code: "S1",
              name: "Kết cấu thô",
              unit: "gói",
              quantity: 1,
              unitPrice: 100_000_000,
            },
          ],
        },
        {
          code: "II",
          title: "M&E",
          budgetCategoryCode: "ME_FIRE",
          items: [
            {
              code: "M1",
              name: "Hệ thống điện nước",
              unit: "gói",
              quantity: 1,
              unitPrice: 50_000_000,
            },
          ],
        },
      ],
    },
    7,
  );
  // direct=150M, overhead=7.5M, contingency=7.5M, base=165M, profit=16.5M, subtotal=181.5M, vat=14.52M, grand=196.02M
  assert.equal(q1Updated.directCostTotal, 150_000_000);
  assert.equal(q1Updated.overheadAmount, 7_500_000);
  assert.equal(q1Updated.contingencyAmount, 7_500_000);
  assert.equal(q1Updated.profitAmount, 16_500_000);
  assert.equal(q1Updated.subtotalBeforeVat, 181_500_000);
  assert.equal(q1Updated.vatAmount, 14_520_000);
  assert.equal(q1Updated.grandTotal, 196_020_000);

  // P1-3 (Item 9): createQuotation with whitespace-only code auto-generates, non-string rejects 400
  const blankCodeQ = await service.createQuotation(
    10,
    {
      code: "   ",
      title: "Báo giá mã trắng",
      sections: [],
    },
    7,
  );
  assert.ok(blankCodeQ.code.trim().length > 0 && blankCodeQ.code.startsWith("BG-"));
  await service.deleteQuotation(blankCodeQ.id, 7);
  await assert.rejects(
    service.createQuotation(
      10,
      { code: 123 as any, title: "Bad code type", sections: [] },
      7,
    ),
    BadRequestException,
  );

  // 5. Clone quotation (v2 DRAFT) & mark v1 SUPERSEDED
  const q2 = await service.cloneQuotation(
    q1.id,
    { markPreviousSuperseded: true },
    7,
  );
  assert.equal(q2.version, 2);
  assert.equal(q2.status, "DRAFT");
  const q1AfterClone = await service.getQuotation(q1.id, 7);
  assert.equal(q1AfterClone.status, "SUPERSEDED");

  // P0-B1: SUPERSEDED quotation is immutable & terminal (cannot edit or resurrect!)
  await assert.rejects(
    service.updateQuotation(q1.id, { title: "Edit superseded" }, 7),
    BadRequestException,
  );
  await assert.rejects(
    service.updateQuotationStatus(q1.id, "APPROVED", 7),
    BadRequestException,
  );
  await assert.rejects(
    service.updateQuotationStatus(q1.id, "DRAFT", 7),
    BadRequestException,
  );

  // P0-B1: Quotation state machine transitions: DRAFT -> SENT -> REJECTED -> DRAFT -> SENT -> APPROVED
  await service.updateQuotationStatus(q2.id, "SENT", 7);
  await service.updateQuotationStatus(q2.id, "REJECTED", 7);
  // REJECTED cannot be edited directly; must return to DRAFT first
  await assert.rejects(
    service.updateQuotation(q2.id, { note: "Edit rejected" }, 7),
    BadRequestException,
  );
  await service.updateQuotationStatus(q2.id, "DRAFT", 7);
  await assert.rejects(
    service.updateQuotationStatus(q2.id, "SUPERSEDED", 7),
    BadRequestException,
  );

  // 6. Apply baseline requires APPROVED
  await assert.rejects(
    service.applyBaseline(q2.id, {}, 7),
    BadRequestException,
  );

  // Approve v2 -> P0-B1: APPROVED quotation cannot be edited OR reverted to DRAFT even BEFORE applyBaseline!
  const q2Approved = await service.updateQuotationStatus(q2.id, "APPROVED", 7);
  assert.equal(q2Approved.status, "APPROVED");
  assert.equal(q2Approved.approvedBy, 7);
  await assert.rejects(
    service.updateQuotation(q2.id, { title: "Tamper approved" }, 7),
    BadRequestException,
  );
  await assert.rejects(
    service.updateQuotationStatus(q2.id, "DRAFT", 7),
    BadRequestException,
  );

  const baselineRes = await service.applyBaseline(
    q2.id,
    { budgetBasis: "SUBTOTAL_BEFORE_VAT", allocationMode: "REPLACE" },
    7,
  );
  // P0.2: Project.contractValue is pre-VAT subtotalBeforeVat (181.5M); VAT (14.52M) & gross (196.02M) stored separately
  assert.equal(baselineRes.project.contractValue, 181_500_000);
  assert.equal(baselineRes.project.contractValueVat, 14_520_000);
  assert.equal(baselineRes.project.contractValueGross, 196_020_000);
  assert.equal(baselineRes.project.budget, 165_000_000);
  assert.equal(baselineRes.allocationsUpdated, 1); // STRUCTURE updated in place
  assert.equal(baselineRes.allocationsCreated, 2); // ME_FIRE + CONTINGENCY created
  assert.ok(baselineRes.quotation.appliedToBudgetAt != null);

  // P1-1 & P1-2: Verify LEGACY_ZERO deleted; LEGACY_HAS_EXP, LEGACY_HAS_STL, LEGACY_HAS_SUB preserved;
  // CONTINGENCY includes overhead (7.5M) + contingency (7.5M) = 15M -> baseline buckets sum exactly to Project.budget (165M)
  const byCode = new Map(allocations.map((a) => [a.categoryCode, a]));
  assert.equal(byCode.has("LEGACY_ZERO"), false);
  assert.equal(byCode.has("LEGACY_HAS_EXP"), true);
  assert.equal(byCode.has("LEGACY_HAS_STL"), true);
  assert.equal(byCode.has("LEGACY_HAS_SUB"), true);
  assert.equal(byCode.get("STRUCTURE").allocatedAmount, 100_000_000);
  assert.equal(byCode.get("ME_FIRE").allocatedAmount, 50_000_000);
  assert.equal(byCode.get("CONTINGENCY").allocatedAmount, 15_000_000);
  assert.equal(
    byCode.get("STRUCTURE").allocatedAmount +
      byCode.get("ME_FIRE").allocatedAmount +
      byCode.get("CONTINGENCY").allocatedAmount,
    baselineRes.project.budget,
  );

  // P0-B1: Cloning an applied quotation with markPreviousSuperseded:true MUST keep the applied quotation APPROVED!
  const q3Cloned = await service.cloneQuotation(
    q2.id,
    { markPreviousSuperseded: true },
    7,
  );
  assert.equal(q3Cloned.version, 3);
  const q2AfterClone = await service.getQuotation(q2.id, 7);
  assert.equal(q2AfterClone.status, "APPROVED");
  await service.deleteQuotation(q3Cloned.id, 7);

  // P0-B1: Applied quotation cannot be edited OR have its status changed
  await assert.rejects(
    service.updateQuotation(q2.id, { note: "After apply" }, 7),
    BadRequestException,
  );
  await assert.rejects(
    service.updateQuotationStatus(q2.id, "DRAFT", 7),
    BadRequestException,
  );

  // Rejects double-applying baseline & deleting an applied quotation
  await assert.rejects(
    service.applyBaseline(q2.id, {}, 7),
    BadRequestException,
  );
  await assert.rejects(service.deleteQuotation(q2.id, 7), BadRequestException);

  // 7. Variation Order + P0-B2 atomic concurrent double-apply race test
  const vo = await service.createQuotation(
    10,
    {
      title: "Phụ lục phát sinh sân vườn",
      pricingMode: "UNIT_RATE",
      isVariationOrder: true,
      overheadPct: 0,
      contingencyPct: 0,
      profitPct: 0,
      vatPct: 8,
      sections: [
        {
          code: "I",
          title: "Phát sinh kết cấu",
          budgetCategoryCode: "STRUCTURE",
          items: [
            {
              name: "Tường rào bổ sung",
              unit: "m2",
              quantity: 10,
              unitPrice: 2_000_000,
            },
          ],
        },
      ],
    },
    7,
  );
  await service.updateQuotationStatus(vo.id, "APPROVED", 7);
  const raceResults = await Promise.allSettled([
    service.applyBaseline(
      vo.id,
      { budgetBasis: "DIRECT_COST", allocationMode: "REPLACE" },
      7,
    ),
    service.applyBaseline(
      vo.id,
      { budgetBasis: "DIRECT_COST", allocationMode: "REPLACE" },
      7,
    ),
  ]);
  const fulfilled = raceResults.filter((r) => r.status === "fulfilled");
  const rejected = raceResults.filter((r) => r.status === "rejected");
  assert.equal(fulfilled.length, 1, "Exactly one concurrent applyBaseline must succeed");
  assert.equal(rejected.length, 1, "Second concurrent applyBaseline must reject");
  assert.ok((rejected[0] as PromiseRejectedResult).reason instanceof BadRequestException);
  const voRes = (fulfilled[0] as PromiseFulfilledResult<any>).value;
  // VO direct=20M, pre-VAT subtotal=20M, vat=1.6M, grand=21.6M (applied ONCE, never double-added!)
  assert.equal(voRes.project.contractValue, 181_500_000 + 20_000_000);
  assert.equal(voRes.project.contractValueVat, 14_520_000 + 1_600_000);
  assert.equal(voRes.project.contractValueGross, 196_020_000 + 21_600_000);
  assert.equal(voRes.project.budget, 165_000_000 + 20_000_000);
  assert.equal(byCode.get("STRUCTURE").allocatedAmount, 120_000_000);
  assert.equal(voRes.allocationsUpdated, 1);

  // 8. Excel export via FileService + parse workbook back with ExcelJS
  const exportRes = await service.exportQuotationExcel(q2.id, 7);
  assert.equal(exportRes.fileId, 777);
  assert.equal(exportRes.quotationId, q2.id);
  assert.ok(exportRes.fileName.endsWith(".xlsx"));
  assert.equal(capturedCreateFileData?.projectId, 10);
  assert.equal(capturedCreateFileData?.folder, "quotations");
  assert.ok(capturedUploadedFile?.buffer);
  // ZIP / XLSX magic header PK\x03\x04
  assert.equal(capturedUploadedFile.buffer[0], 0x50);
  assert.equal(capturedUploadedFile.buffer[1], 0x4b);

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(capturedUploadedFile.buffer as unknown as ArrayBuffer);
  const sheet = wb.getWorksheet("Báo giá");
  assert.ok(sheet, "Expected worksheet 'Báo giá' in generated workbook");
  assert.ok(
    String(sheet.getCell(1, 1).value).includes("BẢNG BÁO GIÁ THI CÔNG XÂY DỰNG"),
  );
  const allValues: unknown[] = [];
  sheet.eachRow((row) => {
    row.eachCell((cell) => {
      const v: any = cell.value;
      allValues.push(v && typeof v === "object" && "result" in v ? v.result : v);
    });
  });
  assert.ok(allValues.includes(196_020_000), "Expected grandTotal in Excel workbook");
  assert.ok(allValues.includes("Kết cấu thô"), "Expected line item in Excel workbook");

  // Also test AREA_PACKAGE & mixed DETAILED_BREAKDOWN + AREA_PACKAGE workbook generation (P1-4)
  const areaBuffer = await buildQuotationWorkbookBuffer({
    project: {
      name: projectRecord.name,
      projectCode: projectRecord.projectCode,
      location: projectRecord.location,
      currency: "VND",
    },
    quotation: q1,
  });
  assert.equal(areaBuffer[0], 0x50);
  assert.equal(areaBuffer[1], 0x4b);

  const mixedQ = await service.createQuotation(
    10,
    {
      title: "Báo giá hỗn hợp chi tiết + diện tích",
      pricingMode: "DETAILED_BREAKDOWN",
      vatPct: 8,
      sections: [
        {
          code: "I",
          title: "Chi tiết",
          items: [
            {
              name: "Cột BTCT",
              unit: "m3",
              quantity: 10,
              materialUnitPrice: 1_000_000,
              laborUnitPrice: 500_000,
              machineUnitPrice: 0,
            },
          ],
        },
        {
          code: "II",
          title: "Trọn gói mái",
          pricingMode: "AREA_PACKAGE",
          items: [
            {
              name: "Mái tôn",
              unit: "m2",
              quantity: 50,
              areaFactor: 0.3,
              unitPrice: 1_000_000,
            },
          ],
        },
      ],
    },
    7,
  );
  const mixedBuf = await buildQuotationWorkbookBuffer({
    project: {
      name: projectRecord.name,
      projectCode: projectRecord.projectCode,
      location: projectRecord.location,
      currency: "VND",
    },
    quotation: mixedQ,
  });
  const mixedWb = new ExcelJS.Workbook();
  await mixedWb.xlsx.load(mixedBuf as unknown as ArrayBuffer);
  const mixedSheet = mixedWb.getWorksheet("Báo giá");
  assert.ok(mixedSheet);
  const headerValues = (mixedSheet.getRow(9).values as unknown[]).filter(Boolean);
  assert.ok(headerValues.includes("Hệ số"), "Mixed workbook must include 'Hệ số' column");
  assert.ok(headerValues.includes("ĐG Vật tư"), "Mixed workbook must include 'ĐG Vật tư' column");
  // Row 11 = detailed item (areaFactor displayed as 1), Row 13 = area item (areaFactor displayed as 0.3)
  assert.equal(mixedSheet.getRow(11).getCell(6).value, 1);
  assert.equal(mixedSheet.getRow(13).getCell(6).value, 0.3);
  const row13Val: any = mixedSheet.getRow(13).getCell(11).value;
  assert.equal(row13Val.formula, "E13*F13*J13");
  assert.equal(row13Val.result, 15_000_000);

  // 9. ProjectServices.createProject with profileCode auto-creates costConfig preset
  let savedProjectCreatePayload: Record<string, any> | undefined;
  const projectSvcPrisma = {
    user: {
      findUnique: async () => ({ id: 7, isActive: true, role: "USER" }),
      findMany: async () => [],
    },
    project: {
      create: async ({ data }: any) => {
        savedProjectCreatePayload = data;
        return { id: 20, ...data };
      },
    },
  } as unknown as PrismaService;
  const projectSvc = new ProjectServices(
    projectSvcPrisma,
    {} as unknown as JwtService,
  );
  await projectSvc.createProject(
    {
      name: "Nhà xưởng Bình Dương",
      projectCode: "NX-BD-01",
      location: "Bình Dương",
      contractValue: 5_000_000_000,
      currency: "vnd",
      profileCode: "CIVIL_INDUSTRIAL",
    },
    undefined,
    7,
  );
  assert.equal(savedProjectCreatePayload?.contractValue, 5_000_000_000);
  assert.equal(savedProjectCreatePayload?.currency, "VND");
  assert.deepEqual(
    savedProjectCreatePayload?.costConfig?.create,
    PROJECT_PROFILE_PRESETS.CIVIL_INDUSTRIAL,
  );
}

function checkControllerRouteOrdering() {
  const proto = ProjectController.prototype;
  const routes = Object.getOwnPropertyNames(proto)
    .filter((name) => name !== "constructor")
    .map((name) => ({
      name,
      path: Reflect.getMetadata(
        PATH_METADATA,
        proto[name as keyof ProjectController],
      ),
    }))
    .filter((r) => typeof r.path === "string");

  const firstParamIdx = routes.findIndex((r) => r.path.startsWith(":id/"));
  assert.ok(firstParamIdx > 0, "Expected :id/* routes to exist");

  const staticRoutesMustPrecedeParam = [
    "quotation-templates",
    "quotation-templates/create",
    "quotation-templates/:templateId/delete",
    "quotations/:quotationId",
    "quotations/:quotationId/update",
    "quotations/:quotationId/status",
    "quotations/:quotationId/clone",
    "quotations/:quotationId/apply-baseline",
    "quotations/:quotationId/export-excel",
    "quotations/:quotationId/delete",
  ];

  for (const staticRoute of staticRoutesMustPrecedeParam) {
    const idx = routes.findIndex((r) => r.path === staticRoute);
    assert.ok(
      idx >= 0 && idx < firstParamIdx,
      `Expected ${staticRoute} (idx=${idx}) before :id/* routes (firstParamIdx=${firstParamIdx})`,
    );
  }

  for (const projectRoute of [
    ":id/cost-config",
    ":id/cost-config/update",
    ":id/cost-config/apply-profile",
    ":id/quotations",
    ":id/quotations/create",
  ]) {
    const idx = routes.findIndex((r) => r.path === projectRoute);
    assert.ok(idx >= firstParamIdx, `Expected ${projectRoute} to be registered`);
  }
}

async function run() {
  checkPricingModesAndSummaryMath();
  await checkServiceWorkflowsApplyBaselineAndExcel();
  checkControllerRouteOrdering();
  console.log("project-quotation.service.check: ALL PASSED");
}

void run().catch((err) => {
  console.error(err);
  process.exit(1);
});
