import "reflect-metadata";
import assert from "node:assert/strict";
import { BadRequestException, ForbiddenException } from "@nestjs/common";
import { PATH_METADATA } from "@nestjs/common/constants";
import type { PrismaService } from "../../../shared/Database/prisma.service";
import { MaterialController } from "../../controllers/material.controller";
import { ProjectOverviewService } from "../Project/project-overview.service";
import { ProjectQuotationService } from "../Project/project-quotation.service";
import {
  computeExpenseBreakdownBySource,
  computeMovingWeightedAverage,
  computePurchaseLandedCosts,
  MaterialService,
} from "./material.service";

function checkPureCalculations() {
  // 1. Moving Weighted Average
  const mwa1 = computeMovingWeightedAverage(0, 0, 100, 15_000);
  assert.deepEqual(mwa1, { newQty: 100, newAvgUnitCost: 15_000 });

  const mwa2 = computeMovingWeightedAverage(100, 15_000, 100, 18_000);
  assert.deepEqual(mwa2, { newQty: 200, newAvgUnitCost: 16_500 });

  const mwa3 = computeMovingWeightedAverage(50, 16_500, 150, 17_300);
  // (825,000 + 2,595,000) / 200 = 17,100
  assert.deepEqual(mwa3, { newQty: 200, newAvgUnitCost: 17_100 });

  // 2. Purchase Landed Cost proportional distribution (VAT + freight)
  const landed = computePurchaseLandedCosts({
    items: [
      { quantity: 10, unitCost: 1_000_000 }, // 10,000,000 (1/3)
      { quantity: 20, unitCost: 1_000_000 }, // 20,000,000 (2/3)
    ],
    vatPct: 10, // 3,000,000
    freightCost: 3_000_000, // total extra = 6,000,000 (20% uplift)
  });
  assert.equal(landed.subtotalAmount, 30_000_000);
  assert.equal(landed.vatAmount, 3_000_000);
  assert.equal(landed.totalAmount, 36_000_000);
  assert.deepEqual(landed.landedUnitCosts, [1_200_000, 1_200_000]);

  // 3. Expense breakdown by source (PAID only)
  const breakdown = computeExpenseBreakdownBySource([
    { amount: 10_000_000, status: "PAID", sourceType: "MANUAL" },
    { amount: 25_000_000, status: "PAID", sourceType: "MATERIAL_PURCHASE" },
    { amount: -5_000_000, status: "PAID", sourceType: "MATERIAL_ISSUE" },
    { amount: 12_000_000, status: "PAID", sourceType: "LABOR_TIMESHEET" },
    { amount: 8_000_000, status: "PAID", sourceType: "SALARY_ALLOCATION" },
    { amount: 30_000_000, status: "PAID", sourceType: "SUBCONTRACT_PAYMENT" },
    { amount: 99_000_000, status: "DRAFT", sourceType: "MANUAL" },
  ]);
  assert.deepEqual(breakdown, {
    manual: 10_000_000,
    material: 20_000_000,
    labor: 20_000_000,
    subcontractor: 30_000_000,
  });
}

async function checkFullMaterialInventoryAndLedgerWorkflows() {
  let nextCatalogId = 1;
  let nextSupplierId = 1;
  let nextLocationId = 1;
  let nextPlanId = 1;
  let nextBalanceId = 1;
  let nextTxId = 1;
  let nextTxItemId = 1;
  let nextAllocId = 1;
  let nextExpenseId = 1;
  let nextQuotationId = 1;
  let nextSectionId = 1;
  let nextQItemId = 1;

  const projectRecord: any = {
    id: 10,
    name: "Chung cư Phú Mỹ",
    projectCode: "PM-2026",
    location: "Quận 7, TP.HCM",
    status: "IN_PROGRESS",
    progress: 25,
    budget: 500_000_000,
    contractValue: 600_000_000,
    currency: "VND",
    expectedPersonnel: 30,
    imageUrl: null,
    description: null,
    startDate: null,
    plannedEndDate: null,
    createdBy: 7,
    modifiedBy: null,
    managerIds: [],
    participantIds: [9],
    isDelete: false,
  };

  let materialCostPolicy: "ON_PURCHASE_DIRECT" | "ON_SITE_ISSUE" =
    "ON_SITE_ISSUE";

  const catalog: any[] = [];
  const suppliers: any[] = [];
  const locations: any[] = [];
  const plans: any[] = [];
  const balances: any[] = [];
  const transactions: any[] = [];
  const allocations: any[] = [];
  const expenses: any[] = [];
  const quotations: any[] = [];

  const hydrateTx = (tx: any) => ({
    ...tx,
    location: locations.find((l) => l.id === tx.locationId) ?? null,
    supplier: suppliers.find((s) => s.id === tx.supplierId) ?? null,
    milestone: null,
    allocation: allocations.find((a) => a.id === tx.allocationId) ?? null,
    items: (tx.items ?? []).map((it: any) => ({
      ...it,
      material: catalog.find((c) => c.id === it.materialId) ?? null,
    })),
  });

  const hydratePlan = (plan: any) => ({
    ...plan,
    material: catalog.find((c) => c.id === plan.materialId) ?? null,
    milestone: null,
    allocation: allocations.find((a) => a.id === plan.allocationId) ?? null,
  });

  const prisma: any = {
    user: {
      findUnique: async ({ where }: any) => {
        if (where.id === 1) return { id: 1, isActive: true, role: "ADMIN" };
        if (where.id === 7) return { id: 7, isActive: true, role: "USER" };
        if (where.id === 9) return { id: 9, isActive: true, role: "USER" };
        return null;
      },
    },
    project: {
      findUnique: async ({ where }: any) =>
        where.id === projectRecord.id ? { ...projectRecord } : null,
      update: async ({ where, data }: any) => {
        if (where.id !== projectRecord.id) throw new Error("Project not found");
        Object.assign(projectRecord, data);
        return { ...projectRecord };
      },
    },
    projectMilestone: {
      findMany: async () => [],
      findUnique: async () => null,
    },
    task: {
      findMany: async () => [],
    },
    projectCostConfig: {
      findUnique: async ({ where }: any) =>
        where.projectId === projectRecord.id
          ? {
              id: 1,
              projectId: projectRecord.id,
              profileCode: "CIVIL_INDUSTRIAL",
              defaultPricingMode: "DETAILED_BREAKDOWN",
              materialCostPolicy,
              enableCentralWarehouse: true,
              enableDailyAttendance: true,
              enableSubcontract: true,
              enableSalaryAllocation: true,
              defaultOverheadPct: 6,
              defaultContingencyPct: 5,
              defaultProfitPct: 10,
              defaultVatPct: 8,
              otNormalMultiplier: 1.5,
              otWeekendMultiplier: 2,
              otHolidayMultiplier: 3,
              approvalRequiredAbove: null,
              createdAt: new Date(),
              updatedAt: new Date(),
            }
          : null,
    },
    projectBudgetAllocation: {
      findMany: async ({ where }: any) =>
        allocations.filter((a) => a.projectId === where.projectId),
      findUnique: async ({ where }: any) =>
        allocations.find((a) => a.id === where.id) ?? null,
      create: async ({ data }: any) => {
        const row = { id: nextAllocId++, ...data };
        allocations.push(row);
        return row;
      },
      update: async ({ where, data }: any) => {
        const row = allocations.find((a) => a.id === where.id);
        Object.assign(row, data);
        return row;
      },
      delete: async ({ where }: any) => {
        const idx = allocations.findIndex((a) => a.id === where.id);
        if (idx >= 0) allocations.splice(idx, 1);
      },
    },
    projectExpense: {
      findMany: async ({ where }: any) =>
        expenses
          .filter((e) => {
            if (where?.projectId !== undefined && e.projectId !== where.projectId)
              return false;
            if (where?.sourceRefId !== undefined && e.sourceRefId !== where.sourceRefId)
              return false;
            if (
              where?.sourceType?.in &&
              !where.sourceType.in.includes(e.sourceType)
            )
              return false;
            if (
              where?.isAutoGenerated !== undefined &&
              e.isAutoGenerated !== where.isAutoGenerated
            )
              return false;
            return true;
          })
          .map((e) => ({
            ...e,
            allocation: allocations.find((a) => a.id === e.allocationId) ?? null,
            milestone: null,
          })),
      count: async ({ where }: any) =>
        expenses.filter((e) =>
          where?.projectId !== undefined ? e.projectId === where.projectId : true,
        ).length,
      findFirst: async ({ where }: any) =>
        expenses.find((e) => e.id === where.id) ?? null,
      upsert: async ({ where, create, update }: any) => {
        const key = where.sourceType_sourceRefId;
        const found = expenses.find(
          (e) =>
            e.sourceType === key.sourceType && e.sourceRefId === key.sourceRefId,
        );
        const now = new Date();
        if (found) {
          Object.assign(found, update, { updatedAt: now });
          return found;
        }
        const row = {
          id: nextExpenseId++,
          ...create,
          createdAt: now,
          updatedAt: now,
        };
        expenses.push(row);
        return row;
      },
      deleteMany: async ({ where }: any) => {
        for (let i = expenses.length - 1; i >= 0; i--) {
          const e = expenses[i];
          const matchRef =
            where.sourceRefId === undefined || e.sourceRefId === where.sourceRefId;
          const matchType =
            !where.sourceType?.in || where.sourceType.in.includes(e.sourceType);
          const matchAuto =
            where.isAutoGenerated === undefined ||
            e.isAutoGenerated === where.isAutoGenerated;
          if (matchRef && matchType && matchAuto) {
            expenses.splice(i, 1);
          }
        }
      },
      delete: async ({ where }: any) => {
        const idx = expenses.findIndex((e) => e.id === where.id);
        if (idx >= 0) expenses.splice(idx, 1);
      },
    },
    materialCatalog: {
      findMany: async ({ where }: any = {}) =>
        catalog.filter((c) => {
          if (where?.id?.in && !where.id.in.includes(c.id)) return false;
          if (where?.isActive !== undefined && c.isActive !== where.isActive)
            return false;
          return true;
        }),
      findUnique: async ({ where }: any) =>
        catalog.find((c) =>
          where.id !== undefined ? c.id === where.id : c.code === where.code,
        ) ?? null,
      create: async ({ data }: any) => {
        const now = new Date();
        const row = {
          id: nextCatalogId++,
          ...data,
          createdAt: now,
          updatedAt: now,
        };
        catalog.push(row);
        return row;
      },
      update: async ({ where, data }: any) => {
        const row = catalog.find((c) => c.id === where.id);
        Object.assign(row, data, { updatedAt: new Date() });
        return row;
      },
      delete: async ({ where }: any) => {
        const idx = catalog.findIndex((c) => c.id === where.id);
        if (idx >= 0) catalog.splice(idx, 1);
      },
    },
    supplier: {
      findMany: async () => [...suppliers],
      findUnique: async ({ where }: any) =>
        suppliers.find((s) =>
          where.id !== undefined ? s.id === where.id : s.code === where.code,
        ) ?? null,
      create: async ({ data }: any) => {
        const now = new Date();
        const row = {
          id: nextSupplierId++,
          ...data,
          createdAt: now,
          updatedAt: now,
        };
        suppliers.push(row);
        return row;
      },
      update: async ({ where, data }: any) => {
        const row = suppliers.find((s) => s.id === where.id);
        Object.assign(row, data, { updatedAt: new Date() });
        return row;
      },
      delete: async ({ where }: any) => {
        const idx = suppliers.findIndex((s) => s.id === where.id);
        if (idx >= 0) suppliers.splice(idx, 1);
      },
    },
    stockLocation: {
      findUnique: async ({ where }: any) =>
        locations.find((l) =>
          where.id !== undefined
            ? l.id === where.id
            : where.projectId !== undefined
              ? l.projectId === where.projectId
              : l.code === where.code,
        ) ?? null,
      create: async ({ data }: any) => {
        const now = new Date();
        const row = {
          id: nextLocationId++,
          ...data,
          createdAt: now,
          updatedAt: now,
        };
        locations.push(row);
        return row;
      },
    },
    projectMaterialPlan: {
      count: async ({ where }: any) =>
        plans.filter((p) => p.materialId === where.materialId).length,
      findMany: async ({ where }: any) =>
        plans
          .filter((p) => p.projectId === where.projectId)
          .map(hydratePlan),
      findUnique: async ({ where }: any) => {
        if (where.id !== undefined) {
          return plans.find((p) => p.id === where.id) ?? null;
        }
        const key = where.projectId_materialId;
        return (
          plans.find(
            (p) => p.projectId === key.projectId && p.materialId === key.materialId,
          ) ?? null
        );
      },
      upsert: async ({ where, create, update }: any) => {
        const key = where.projectId_materialId;
        const found = plans.find(
          (p) => p.projectId === key.projectId && p.materialId === key.materialId,
        );
        const now = new Date();
        if (found) {
          Object.assign(found, update, { updatedAt: now });
          return hydratePlan(found);
        }
        const row = {
          id: nextPlanId++,
          purchasedQty: 0,
          issuedQty: 0,
          returnedQty: 0,
          minStockThreshold: 0,
          zone: null,
          cocqVerified: false,
          etaDate: null,
          ...create,
          updatedAt: now,
        };
        plans.push(row);
        return hydratePlan(row);
      },
      update: async ({ where, data }: any) => {
        const row = plans.find((p) => p.id === where.id);
        Object.assign(row, data, { updatedAt: new Date() });
        return hydratePlan(row);
      },
      delete: async ({ where }: any) => {
        const idx = plans.findIndex((p) => p.id === where.id);
        if (idx >= 0) plans.splice(idx, 1);
      },
    },
    stockBalance: {
      count: async ({ where }: any) =>
        balances.filter((b) => b.materialId === where.materialId).length,
      findMany: async ({ where }: any) =>
        balances.filter((b) => b.locationId === where.locationId),
      findUnique: async ({ where }: any) => {
        const key = where.locationId_materialId;
        return (
          balances.find(
            (b) =>
              b.locationId === key.locationId && b.materialId === key.materialId,
          ) ?? null
        );
      },
      create: async ({ data }: any) => {
        const row = { id: nextBalanceId++, ...data, updatedAt: new Date() };
        balances.push(row);
        return row;
      },
      update: async ({ where, data }: any) => {
        const row = balances.find((b) => b.id === where.id);
        Object.assign(row, data, { updatedAt: new Date() });
        return row;
      },
    },
    materialTransaction: {
      count: async ({ where }: any) =>
        transactions.filter((t) => {
          if (where?.projectId !== undefined && t.projectId !== where.projectId)
            return false;
          if (where?.type !== undefined && t.type !== where.type) return false;
          if (where?.supplierId !== undefined && t.supplierId !== where.supplierId)
            return false;
          return true;
        }).length,
      findMany: async ({ where }: any) =>
        transactions
          .filter((t) => t.projectId === where.projectId)
          .map(hydrateTx),
      findUnique: async ({ where }: any) => {
        const found = transactions.find((t) =>
          where.id !== undefined ? t.id === where.id : t.code === where.code,
        );
        return found ? hydrateTx(found) : null;
      },
      create: async ({ data }: any) => {
        const id = nextTxId++;
        const now = new Date();
        const items = (data.items?.create ?? []).map((it: any) => ({
          id: nextTxItemId++,
          transactionId: id,
          ...it,
        }));
        const row = {
          id,
          ...data,
          items,
          approvedBy: null,
          postedAt: null,
          createdAt: now,
          updatedAt: now,
        };
        transactions.push(row);
        return hydrateTx(row);
      },
      update: async ({ where, data }: any) => {
        const row = transactions.find((t) => t.id === where.id);
        Object.assign(row, data, { updatedAt: new Date() });
        return hydrateTx(row);
      },
    },
    materialTransactionItem: {
      count: async ({ where }: any) =>
        transactions.reduce(
          (sum, t) =>
            sum +
            t.items.filter((it: any) => it.materialId === where.materialId)
              .length,
          0,
        ),
      update: async ({ where, data }: any) => {
        for (const t of transactions) {
          const item = t.items.find((it: any) => it.id === where.id);
          if (item) {
            Object.assign(item, data);
            return item;
          }
        }
        throw new Error("TxItem not found");
      },
    },
    projectQuotation: {
      count: async () => quotations.length,
      findMany: async () => [],
      findUnique: async ({ where }: any) =>
        quotations.find((q) =>
          where.id !== undefined ? q.id === where.id : q.code === where.code,
        ) ?? null,
      create: async ({ data }: any) => {
        const id = nextQuotationId++;
        const now = new Date();
        const sections = (data.sections?.create ?? []).map((s: any) => {
          const sectionId = nextSectionId++;
          return {
            id: sectionId,
            quotationId: id,
            ...s,
            items: (s.items?.create ?? []).map((it: any) => ({
              id: nextQItemId++,
              sectionId,
              ...it,
            })),
          };
        });
        const row = {
          id,
          ...data,
          sections,
          createdAt: now,
          updatedAt: now,
        };
        quotations.push(row);
        return row;
      },
      update: async ({ where, data }: any) => {
        const row = quotations.find((q) => q.id === where.id);
        Object.assign(row, data, { updatedAt: new Date() });
        return row;
      },
    },
    $transaction: async (fn: (tx: any) => Promise<any>) => fn(prisma),
  };

  const materialService = new MaterialService(prisma as PrismaService);
  const overviewService = new ProjectOverviewService(prisma as PrismaService);
  const quotationService = new ProjectQuotationService(prisma as PrismaService);

  // 1. Create catalog materials & supplier
  const steel = await materialService.createCatalogItem(
    {
      code: "THEP-D16",
      name: "Thép Hòa Phát D16 CB400-V",
      category: "Thép xây dựng",
      unit: "kg",
      referencePrice: 16_000,
      defaultBudgetCategoryCode: "STRUCTURE",
    },
    7,
  );
  const unusedMat = await materialService.createCatalogItem(
    {
      code: "GACH-ONG",
      name: "Gạch ống 8x8x18",
      category: "Gạch xây",
      unit: "viên",
      referencePrice: 1_500,
    },
    7,
  );
  const supplier = await materialService.createSupplier(
    {
      code: "NCC-HP",
      name: "Công ty TNHH Thép Hòa Phát",
      phone: "0909123456",
    },
    7,
  );

  // 2. Policy ON_SITE_ISSUE: 2 imports -> Moving Weighted Average, NO expense on import
  const imp1 = await materialService.createTransaction(
    10,
    {
      type: "PURCHASE_IMPORT",
      supplierId: supplier.id,
      transactionDate: "2026-06-01",
      vatPct: 10,
      freightCost: 500_000,
      postImmediately: true,
      items: [{ materialId: steel.id, quantity: 1000, unitCost: 15_000 }],
    },
    7,
  );
  // subtotal=15,000,000; vat=1,500,000; freight=500,000 -> total=17,000,000 -> landed=17,000/kg
  assert.equal(imp1.status, "POSTED");
  assert.equal(imp1.subtotalAmount, 15_000_000);
  assert.equal(imp1.totalAmount, 17_000_000);
  assert.equal(expenses.length, 0); // ON_SITE_ISSUE does NOT post expense on import

  const imp2 = await materialService.createTransaction(
    10,
    {
      type: "PURCHASE_IMPORT",
      supplierId: supplier.id,
      transactionDate: "2026-06-02",
      vatPct: 0,
      freightCost: 0,
      postImmediately: true,
      items: [{ materialId: steel.id, quantity: 1000, unitCost: 19_000 }],
    },
    7,
  );
  assert.equal(imp2.status, "POSTED");
  // MWA: (1000 * 17,000 + 1000 * 19,000) / 2000 = 18,000/kg
  assert.equal(balances[0].qtyOnHand, 2000);
  assert.equal(balances[0].avgUnitCost, 18_000);

  // Upsert plan with plannedQty = 500 and minStockThreshold = 1500 to verify over-plan & low-stock flags
  await materialService.upsertProjectMaterialPlan(
    10,
    {
      materialId: steel.id,
      plannedQty: 500,
      plannedUnitPrice: 17_500,
      minStockThreshold: 1500,
      zone: "Khu A - Móng",
      cocqVerified: true,
    },
    7,
  );

  // 3. Insufficient stock guard on SITE_ISSUE
  await assert.rejects(
    materialService.createTransaction(
      10,
      {
        type: "SITE_ISSUE",
        transactionDate: "2026-06-03",
        postImmediately: true,
        items: [{ materialId: steel.id, quantity: 2500 }],
      },
      7,
    ),
    (err: unknown) =>
      err instanceof BadRequestException &&
      err.message.includes("Thép Hòa Phát D16") &&
      err.message.includes("2000"),
  );

  // 4. Valid SITE_ISSUE under ON_SITE_ISSUE -> snapshots avgUnitCost=18,000 & posts MATERIAL_ISSUE expense
  const issue1 = await materialService.createTransaction(
    10,
    {
      type: "SITE_ISSUE",
      transactionDate: "2026-06-03",
      postImmediately: true,
      items: [{ materialId: steel.id, quantity: 800 }],
    },
    7,
  );
  assert.equal(issue1.status, "POSTED");
  assert.equal(issue1.items[0].unitCost, 18_000);
  assert.equal(issue1.totalAmount, 14_400_000);
  assert.equal(balances[0].qtyOnHand, 1200);
  assert.equal(expenses.length, 1);
  assert.equal(expenses[0].sourceType, "MATERIAL_ISSUE");
  assert.equal(expenses[0].sourceRefId, issue1.id);
  assert.equal(expenses[0].amount, 14_400_000);
  assert.equal(expenses[0].isAutoGenerated, true);

  // Auto-generated expense MUST be protected against direct edit & delete
  await assert.rejects(
    overviewService.updateExpense(expenses[0].id, { amount: 1 }, 7),
    BadRequestException,
  );
  await assert.rejects(
    overviewService.deleteExpense(expenses[0].id, 7),
    BadRequestException,
  );

  // 5. SITE_RETURN posts negative credit expense (-3,600,000) & increases qtyOnHand
  const ret1 = await materialService.createTransaction(
    10,
    {
      type: "SITE_RETURN",
      transactionDate: "2026-06-04",
      postImmediately: true,
      items: [{ materialId: steel.id, quantity: 200 }],
    },
    7,
  );
  assert.equal(ret1.status, "POSTED");
  assert.equal(ret1.totalAmount, 3_600_000);
  assert.equal(balances[0].qtyOnHand, 1400);
  assert.equal(expenses.length, 2);
  assert.equal(expenses[1].amount, -3_600_000);
  assert.equal(expenses[1].sourceType, "MATERIAL_ISSUE");

  // Check Project Summary & Project Overview integrations
  const summary = await materialService.getProjectSummary(10, 7);
  assert.equal(summary.materialCostPolicy, "ON_SITE_ISSUE");
  assert.equal(summary.items.length, 1);
  assert.equal(summary.items[0].netConsumedQty, 600); // 800 issued - 200 returned
  assert.equal(summary.items[0].isLowStock, true); // 1400 <= 1500
  assert.equal(summary.items[0].isOverPlan, true); // 600 > 500
  assert.equal(summary.items[0].overPlanPct, 120);
  assert.equal(summary.kpis.lowStockCount, 1);
  assert.equal(summary.kpis.overPlanCount, 1);

  const overview = await overviewService.getProjectOverview(10, 7);
  assert.equal(overview.expenseBreakdownBySource.material, 10_800_000); // 14.4M - 3.6M
  assert.equal(overview.materialSummary.itemCount, 1);
  assert.equal(overview.materialSummary.lowStockCount, 1);
  assert.equal(overview.materialSummary.overPlanCount, 1);

  const expList = await overviewService.getExpenses(10, {}, 7);
  assert.equal(expList.items[0].isAutoGenerated, true);
  assert.equal(expList.items[0].sourceType, "MATERIAL_ISSUE");

  // 6. ADJUSTMENT: positive & negative works, negative below zero rejected, no expense posted
  const adj1 = await materialService.createTransaction(
    10,
    {
      type: "ADJUSTMENT",
      transactionDate: "2026-06-05",
      postImmediately: true,
      items: [{ materialId: steel.id, quantity: -100 }],
    },
    7,
  );
  assert.equal(adj1.status, "POSTED");
  assert.equal(balances[0].qtyOnHand, 1300);
  assert.equal(expenses.length, 2); // ADJUSTMENT does NOT post expense

  await assert.rejects(
    materialService.createTransaction(
      10,
      {
        type: "ADJUSTMENT",
        transactionDate: "2026-06-05",
        postImmediately: true,
        items: [{ materialId: steel.id, quantity: -5000 }],
      },
      7,
    ),
    BadRequestException,
  );

  // 7. Cancel guard & full reversal
  // First cancel adj1 (-100 -> adds +100 back -> 1400), then cancel ret1 (+200 -> -200 -> 1200)
  await materialService.cancelTransaction(adj1.id, 7);
  assert.equal(balances[0].qtyOnHand, 1400);
  await materialService.cancelTransaction(ret1.id, 7);
  assert.equal(balances[0].qtyOnHand, 1200);
  assert.equal(expenses.length, 1); // credit expense removed

  // Cancel issue1 -> restores 800 -> qtyOnHand=2000, removes MATERIAL_ISSUE expense
  await materialService.cancelTransaction(issue1.id, 7);
  assert.equal(balances[0].qtyOnHand, 2000);
  assert.equal(expenses.length, 0);
  assert.equal(plans[0].issuedQty, 0);

  // Cancel imp2 -> subtracts 1000 -> qtyOnHand=1000, purchasedQty=1000
  await materialService.cancelTransaction(imp2.id, 7);
  assert.equal(balances[0].qtyOnHand, 1000);
  assert.equal(plans[0].purchasedQty, 1000);

  // 8. Switch policy to ON_PURCHASE_DIRECT -> PURCHASE_IMPORT posts MATERIAL_PURCHASE expense & increments issuedQty
  materialCostPolicy = "ON_PURCHASE_DIRECT";
  const impDirect = await materialService.createTransaction(
    10,
    {
      type: "PURCHASE_IMPORT",
      supplierId: supplier.id,
      transactionDate: "2026-06-06",
      postImmediately: true,
      items: [{ materialId: steel.id, quantity: 300, unitCost: 20_000 }],
    },
    7,
  );
  assert.equal(impDirect.status, "POSTED");
  assert.equal(expenses.length, 1);
  assert.equal(expenses[0].sourceType, "MATERIAL_PURCHASE");
  assert.equal(expenses[0].amount, 6_000_000);
  assert.equal(plans[0].issuedQty, 300);

  // Reversing impDirect removes expense and reverses BOTH purchasedQty & issuedQty
  await materialService.cancelTransaction(impDirect.id, 7);
  assert.equal(expenses.length, 0);
  assert.equal(plans[0].issuedQty, 0);
  assert.equal(plans[0].purchasedQty, 1000);

  // Reversing imp1 after a fresh issue of 500 MUST fail because qtyOnHand (500) < imp1.qty (1000)
  await materialService.createTransaction(
    10,
    {
      type: "SITE_ISSUE",
      transactionDate: "2026-06-07",
      postImmediately: true,
      items: [{ materialId: steel.id, quantity: 500 }],
    },
    7,
  );
  await assert.rejects(
    materialService.cancelTransaction(imp1.id, 7),
    BadRequestException,
  );

  // 9. Catalog delete: non-admin rejected, referenced item deactivated, unreferenced hard-deleted
  await assert.rejects(
    materialService.deleteCatalogItem(steel.id, 7),
    ForbiddenException,
  );
  const softDel = await materialService.deleteCatalogItem(steel.id, 1);
  assert.deepEqual(softDel, { deleted: true, id: steel.id, deactivated: true });
  assert.equal(catalog.find((c) => c.id === steel.id).isActive, false);

  const hardDel = await materialService.deleteCatalogItem(unusedMat.id, 1);
  assert.deepEqual(hardDel, { deleted: true, id: unusedMat.id });
  assert.equal(catalog.find((c) => c.id === unusedMat.id), undefined);

  // 10. Quotation applyBaseline syncs materialCatalogId items into ProjectMaterialPlan.plannedQty
  const qWithMat = await quotationService.createQuotation(
    10,
    {
      title: "Báo giá có gắn danh mục vật tư",
      pricingMode: "UNIT_RATE",
      vatPct: 8,
      sections: [
        {
          code: "I",
          title: "Thép kết cấu",
          budgetCategoryCode: "STRUCTURE",
          items: [
            {
              name: "Thép D16",
              unit: "kg",
              quantity: 1200,
              unitPrice: 17_000,
              materialCatalogId: steel.id,
            },
          ],
        },
      ],
    },
    7,
  );
  await quotationService.updateQuotationStatus(qWithMat.id, "APPROVED", 7);
  await quotationService.applyBaseline(qWithMat.id, {}, 7);
  assert.equal(plans[0].plannedQty, 1200);
}

function checkMaterialControllerRouteOrdering() {
  const proto = MaterialController.prototype;
  const routes = Object.getOwnPropertyNames(proto)
    .filter((name) => name !== "constructor")
    .map((name) => ({
      name,
      path: Reflect.getMetadata(
        PATH_METADATA,
        proto[name as keyof MaterialController],
      ),
    }))
    .filter((r) => typeof r.path === "string");

  const idx = (path: string) => routes.findIndex((r) => r.path === path);

  const expectedPaths = [
    "catalog",
    "catalog/create",
    "catalog/:id/update",
    "catalog/:id/delete",
    "suppliers",
    "suppliers/create",
    "suppliers/:id/update",
    "suppliers/:id/delete",
    "transactions/:txId/post",
    "transactions/:txId/cancel",
    "projects/:projectId/summary",
    "projects/:projectId/plans/upsert",
    "projects/:projectId/plans/:planId/delete",
    "projects/:projectId/transactions",
    "projects/:projectId/transactions/create",
  ];

  for (const p of expectedPaths) {
    assert.ok(idx(p) >= 0, `Expected route ${p} to be registered`);
  }

  assert.ok(
    idx("catalog/create") < idx("catalog/:id/update"),
    "catalog/create must be registered before catalog/:id/*",
  );
  assert.ok(
    idx("suppliers/create") < idx("suppliers/:id/update"),
    "suppliers/create must be registered before suppliers/:id/*",
  );
  assert.ok(
    idx("projects/:projectId/plans/upsert") <
      idx("projects/:projectId/plans/:planId/delete"),
    "plans/upsert must be registered before plans/:planId/delete",
  );
}

async function run() {
  checkPureCalculations();
  await checkFullMaterialInventoryAndLedgerWorkflows();
  checkMaterialControllerRouteOrdering();
  console.log("material.service.check: ALL PASSED");
}

void run().catch((err) => {
  console.error(err);
  process.exit(1);
});
