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

  // 2. Purchase Landed Cost proportional distribution (P0.2: pre-VAT net distributes ONLY freightCost, never VAT)
  const landed = computePurchaseLandedCosts({
    items: [
      { quantity: 10, unitCost: 1_000_000 }, // 10,000,000 (1/3)
      { quantity: 20, unitCost: 1_000_000 }, // 20,000,000 (2/3)
    ],
    vatPct: 10, // 3,000,000 (tracked separately, NOT in landedUnitCosts)
    freightCost: 3_000_000, // netTotal = 33,000,000 (10% freight uplift)
  });
  assert.equal(landed.subtotalAmount, 30_000_000);
  assert.equal(landed.vatAmount, 3_000_000);
  assert.equal(landed.netTotal, 33_000_000);
  assert.equal(landed.totalAmount, 36_000_000);
  assert.deepEqual(landed.landedUnitCosts, [1_100_000, 1_100_000]);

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
  let enableCentralWarehouse = true;

  const catalog: any[] = [];
  const suppliers: any[] = [];
  const locations: any[] = [
    {
      id: 901,
      code: "CENTRAL-01",
      name: "Kho trung tâm",
      type: "CENTRAL_WAREHOUSE",
      projectId: null,
      isActive: true,
    },
    {
      id: 902,
      code: "CENTRAL-OFF",
      name: "Kho trung tâm ngưng hoạt động",
      type: "CENTRAL_WAREHOUSE",
      projectId: null,
      isActive: false,
    },
    {
      id: 903,
      code: "SITE-OTHER",
      name: "Kho dự án khác",
      type: "PROJECT_SITE",
      projectId: 99,
      isActive: true,
    },
  ];
  const files: any[] = [
    { id: 201, projectId: 10, uploadedBy: 7 },
    { id: 202, projectId: 99, uploadedBy: 7 },
    { id: 203, projectId: null, uploadedBy: 7 },
    { id: 204, projectId: null, uploadedBy: 1 },
  ];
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
      findMany: async () => [{ ...projectRecord }],
      findUnique: async ({ where }: any) =>
        where.id === projectRecord.id ? { ...projectRecord } : null,
      update: async ({ where, data }: any) => {
        if (where.id !== projectRecord.id) throw new Error("Project not found");
        Object.assign(projectRecord, data);
        return { ...projectRecord };
      },
    },
    file: {
      findUnique: async ({ where }: any) =>
        files.find((f) => f.id === where.id) ?? null,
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
              enableCentralWarehouse,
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
            if (where?.sourceRefId !== undefined) {
              if (typeof where.sourceRefId === "number") {
                if (e.sourceRefId !== where.sourceRefId) return false;
              } else if (
                where.sourceRefId?.in &&
                !where.sourceRefId.in.includes(e.sourceRefId)
              ) {
                return false;
              }
            }
            if (where?.sourceType !== undefined) {
              if (typeof where.sourceType === "string") {
                if (e.sourceType !== where.sourceType) return false;
              } else if (
                where.sourceType?.in &&
                !where.sourceType.in.includes(e.sourceType)
              ) {
                return false;
              }
            }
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
      create: async ({ data }: any) => {
        const now = new Date();
        const row = {
          id: nextExpenseId++,
          entryType: "NORMAL",
          subtotalNet: data.subtotalNet ?? data.amount,
          vatAmount: data.vatAmount ?? 0,
          ...data,
          createdAt: now,
          updatedAt: now,
        };
        expenses.push(row);
        return row;
      },
      update: async ({ where, data }: any) => {
        const found = expenses.find((e) => e.id === where.id);
        if (found) Object.assign(found, data, { updatedAt: new Date() });
        return found;
      },
      upsert: async ({ where, create, update }: any) => {
        const key =
          where.sourceType_sourceRefId_entryType ?? where.sourceType_sourceRefId;
        const entryType = key.entryType ?? "NORMAL";
        const found = expenses.find(
          (e) =>
            e.sourceType === key.sourceType &&
            e.sourceRefId === key.sourceRefId &&
            (e.entryType ?? "NORMAL") === entryType,
        );
        const now = new Date();
        if (found) {
          Object.assign(found, update, { updatedAt: now });
          return found;
        }
        const row = {
          id: nextExpenseId++,
          entryType,
          subtotalNet: create.subtotalNet ?? create.amount,
          vatAmount: create.vatAmount ?? 0,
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
      updateMany: async ({ where, data }: any) => {
        let count = 0;
        for (const row of balances) {
          if (where.id !== undefined && row.id !== where.id) continue;
          if (
            where.qtyOnHand?.gte !== undefined &&
            Number(row.qtyOnHand ?? 0) < Number(where.qtyOnHand.gte)
          ) {
            continue;
          }
          if (data.qtyOnHand?.decrement !== undefined) {
            row.qtyOnHand =
              Math.round(
                (Number(row.qtyOnHand ?? 0) - Number(data.qtyOnHand.decrement)) *
                  10000,
              ) / 10000;
          } else if (data.qtyOnHand !== undefined) {
            row.qtyOnHand = data.qtyOnHand;
          }
          row.updatedAt = new Date();
          count++;
        }
        return { count };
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
          .filter((t) => {
            if (where?.projectId !== undefined && t.projectId !== where.projectId)
              return false;
            if (
              where?.locationId !== undefined &&
              t.locationId !== where.locationId
            )
              return false;
            if (where?.status !== undefined && t.status !== where.status)
              return false;
            if (where?.type !== undefined) {
              if (typeof where.type === "string") {
                if (t.type !== where.type) return false;
              } else if (where.type?.in && !where.type.in.includes(t.type)) {
                return false;
              }
            }
            return true;
          })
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
      updateMany: async ({ where, data }: any) => {
        let count = 0;
        for (const row of transactions) {
          if (where.id !== undefined && row.id !== where.id) continue;
          if (where.status !== undefined) {
            if (typeof where.status === "string") {
              if (row.status !== where.status) continue;
            } else if (
              where.status?.in &&
              !where.status.in.includes(row.status)
            ) {
              continue;
            }
          }
          Object.assign(row, data, { updatedAt: new Date() });
          count++;
        }
        return { count };
      },
    },
    materialTransactionItem: {
      count: async ({ where }: any) =>
        transactions.reduce((sum, t) => {
          if (
            where?.transaction?.projectId !== undefined &&
            t.projectId !== where.transaction.projectId
          ) {
            return sum;
          }
          if (
            where?.transaction?.status?.in &&
            !where.transaction.status.in.includes(t.status)
          ) {
            return sum;
          }
          return (
            sum +
            t.items.filter((it: any) => it.materialId === where.materialId)
              .length
          );
        }, 0),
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
          appliedToBudgetAt: null,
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
    },
    $transaction: (() => {
      let queue: Promise<unknown> = Promise.resolve();
      return (fn: (tx: any) => Promise<any>) => {
        const runTx = async () => {
          const snap = {
            locations: locations.map((x) => ({ ...x })),
            plans: plans.map((x) => ({ ...x })),
            balances: balances.map((x) => ({ ...x })),
            transactions: transactions.map((x) => ({
              ...x,
              items: (x.items ?? []).map((it: any) => ({ ...it })),
            })),
            allocations: allocations.map((x) => ({ ...x })),
            expenses: expenses.map((x) => ({ ...x })),
          };
          try {
            return await fn(prisma);
          } catch (err) {
            locations.splice(0, locations.length, ...snap.locations);
            plans.splice(0, plans.length, ...snap.plans);
            balances.splice(0, balances.length, ...snap.balances);
            transactions.splice(0, transactions.length, ...snap.transactions);
            allocations.splice(0, allocations.length, ...snap.allocations);
            expenses.splice(0, expenses.length, ...snap.expenses);
            throw err;
          }
        };
        const res = queue.then(runTx, runTx);
        queue = res.catch(() => undefined);
        return res;
      };
    })(),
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

  // P0-W1/W4: Auto-codes for MaterialCatalog & Supplier when code is omitted/blank
  const autoMat = await materialService.createCatalogItem(
    {
      name: "Xi măng PC40",
      category: "Xi măng",
      unit: "bao",
      referencePrice: 90_000,
    },
    7,
  );
  assert.match(autoMat.code, /^MAT-\d{8}-[A-Z0-9]{4}$/);
  const autoSup = await materialService.createSupplier(
    {
      code: "   ",
      name: "NCC Xi măng Miền Nam",
    },
    7,
  );
  assert.match(autoSup.code, /^SUP-\d{8}-[A-Z0-9]{4}$/);

  // P1-7 (Item 11): Global catalog & supplier RBAC (create: manager/admin; update/delete: ADMIN ONLY!)
  await assert.rejects(
    materialService.createCatalogItem(
      { name: "Blocked", category: "Khác", unit: "cái" },
      9,
    ),
    ForbiddenException,
  );
  await assert.rejects(
    materialService.updateCatalogItem(autoMat.id, { name: "Blocked" }, 9),
    ForbiddenException,
  );
  await assert.rejects(
    materialService.updateCatalogItem(autoMat.id, { name: "Manager blocked" }, 7),
    ForbiddenException,
  );
  await assert.rejects(
    materialService.updateCatalogItem(autoMat.id, { isActive: false }, 7),
    ForbiddenException,
  );
  await assert.rejects(
    materialService.createSupplier({ name: "Blocked NCC" }, 9),
    ForbiddenException,
  );
  await assert.rejects(
    materialService.updateSupplier(autoSup.id, { name: "Manager blocked" }, 7),
    ForbiddenException,
  );
  await assert.rejects(
    materialService.updateSupplier(autoSup.id, { isActive: false }, 7),
    ForbiddenException,
  );
  // ADMIN can update/deactivate global catalog & supplier
  const updatedAutoMat = await materialService.updateCatalogItem(
    autoMat.id,
    { referencePrice: 92_000 },
    1,
  );
  assert.equal(updatedAutoMat.referencePrice, 92_000);
  const deactivatedSup = await materialService.updateSupplier(
    autoSup.id,
    { isActive: false },
    1,
  );
  assert.equal(deactivatedSup.isActive, false);

  // P1-3: Reject boolean/empty/whitespace/overflow on catalog & transaction validators
  await assert.rejects(
    materialService.createCatalogItem(
      { name: "Bad specs", category: "Khác", unit: "kg", specs: "   " },
      7,
    ),
    BadRequestException,
  );
  await assert.rejects(
    materialService.createTransaction(
      10,
      {
        type: "PURCHASE_IMPORT",
        transactionDate: "2026-06-01",
        items: [{ materialId: steel.id, quantity: true as any, unitCost: 100 }],
      },
      7,
    ),
    BadRequestException,
  );
  await assert.rejects(
    materialService.createTransaction(
      10,
      {
        type: "PURCHASE_IMPORT",
        transactionDate: "2026-06-01",
        items: [{ materialId: steel.id, quantity: 1, unitCost: "" as any }],
      },
      7,
    ),
    BadRequestException,
  );
  await assert.rejects(
    materialService.createTransaction(
      10,
      {
        type: "PURCHASE_IMPORT",
        transactionDate: "2026-06-01",
        items: [{ materialId: steel.id, quantity: 1, unitCost: 1e16 }],
      },
      7,
    ),
    BadRequestException,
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
  // P0.2: subtotal=15M, freight=500k -> pre-VAT net=15.5M (landed=15,500/kg); vat=1.5M stored separately -> gross total=17M
  assert.equal(imp1.status, "POSTED");
  assert.equal(imp1.subtotalAmount, 15_000_000);
  assert.equal(imp1.vatAmount, 1_500_000);
  assert.equal(imp1.netAmount, 15_500_000);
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
  // Pre-VAT MWA: (1000 * 15,500 + 1000 * 19,000) / 2000 = 17,250/kg
  assert.equal(balances[0].qtyOnHand, 2000);
  assert.equal(balances[0].avgUnitCost, 17_250);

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
  assert.equal(issue1.items[0].unitCost, 17_250);
  assert.equal(issue1.totalAmount, 13_800_000);
  assert.equal(balances[0].qtyOnHand, 1200);
  assert.equal(expenses.length, 1);
  assert.equal(expenses[0].sourceType, "MATERIAL_ISSUE");
  assert.equal(expenses[0].sourceRefId, issue1.id);
  assert.equal(expenses[0].amount, 13_800_000);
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

  // 5. SITE_RETURN: P0-B3 over-return guard (returning > 800 issued rejected!) + valid return posts negative credit under ON_SITE_ISSUE
  await assert.rejects(
    materialService.createTransaction(
      10,
      {
        type: "SITE_RETURN",
        transactionDate: "2026-06-04",
        postImmediately: true,
        items: [{ materialId: steel.id, quantity: 801 }],
      },
      7,
    ),
    BadRequestException,
  );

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
  assert.equal(ret1.totalAmount, 3_450_000);
  assert.equal(balances[0].qtyOnHand, 1400);
  assert.equal(expenses.length, 2);
  assert.equal(expenses[1].amount, -3_450_000);
  assert.equal(expenses[1].sourceType, "MATERIAL_ISSUE");

  // Second return pushing cumulative returnedQty (200 + 601 = 801 > 800 issued) MUST also reject!
  await assert.rejects(
    materialService.createTransaction(
      10,
      {
        type: "SITE_RETURN",
        transactionDate: "2026-06-04",
        postImmediately: true,
        items: [{ materialId: steel.id, quantity: 601 }],
      },
      7,
    ),
    BadRequestException,
  );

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
  assert.equal(overview.expenseBreakdownBySource.material, 10_350_000); // 13.8M - 3.45M
  assert.equal(overview.materialSummary.itemCount, 1);
  assert.equal(overview.materialSummary.lowStockCount, 1);
  assert.equal(overview.materialSummary.overPlanCount, 1);

  const expList = await overviewService.getExpenses(10, {}, 7);
  assert.equal(expList.items[0].isAutoGenerated, true);
  assert.equal(expList.items[0].sourceType, "MATERIAL_ISSUE");

  // 6. ADJUSTMENT: positive & negative works, negative below zero rejected, posts MATERIAL_ADJUSTMENT expense (P0.5)
  const activeExpenses = () =>
    expenses.filter(
      (e) => (e.entryType ?? "NORMAL") === "NORMAL" && e.status !== "VOIDED",
    );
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
  assert.equal(activeExpenses().length, 3); // P0.5: ADJUSTMENT posts MATERIAL_ADJUSTMENT expense (+1.8M)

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

  // 7. Cancel guard & full reversal (P0.1: voids + creates REVERSAL instead of hard deleting)
  // P0-B3 (Item 2): Cancelling issue1 while ret1 (200) is still active MUST reject 400 (issuedQty 800 - 800 = 0 < returnedQty 200!)
  await assert.rejects(
    materialService.cancelTransaction(issue1.id, 7),
    BadRequestException,
  );

  // First cancel adj1 (-100 -> adds +100 back -> 1400), then cancel ret1 (+200 -> -200 -> 1200)
  await materialService.cancelTransaction(adj1.id, 7);
  assert.equal(balances[0].qtyOnHand, 1400);
  await materialService.cancelTransaction(ret1.id, 7);
  assert.equal(balances[0].qtyOnHand, 1200);
  assert.equal(activeExpenses().length, 1); // credit & adjustment expenses voided+reversed

  // Cancel issue1 -> restores 800 -> qtyOnHand=2000, voids+reverses MATERIAL_ISSUE expense
  await materialService.cancelTransaction(issue1.id, 7);
  assert.equal(balances[0].qtyOnHand, 2000);
  assert.equal(activeExpenses().length, 0);
  assert.equal(plans[0].issuedQty, 0);

  // P0-B4 (Item 7): Chronological MWA replay with intervening SITE_ISSUE + positive ADJUSTMENT
  const mwaMat = await materialService.createCatalogItem(
    { name: "Cát vàng MWA", category: "Cát đá", unit: "m3", referencePrice: 10_000 },
    7,
  );
  await materialService.createTransaction(
    10,
    {
      type: "PURCHASE_IMPORT",
      transactionDate: "2026-06-01",
      postImmediately: true,
      items: [{ materialId: mwaMat.id, quantity: 100, unitCost: 10_000 }],
    },
    7,
  );
  await materialService.createTransaction(
    10,
    {
      type: "SITE_ISSUE",
      transactionDate: "2026-06-02",
      postImmediately: true,
      items: [{ materialId: mwaMat.id, quantity: 80 }],
    },
    7,
  );
  await materialService.createTransaction(
    10,
    {
      type: "PURCHASE_IMPORT",
      transactionDate: "2026-06-03",
      postImmediately: true,
      items: [{ materialId: mwaMat.id, quantity: 80, unitCost: 20_000 }],
    },
    7,
  );
  // After 100@10k -> issue 80 (20@10k) -> +80@20k => qty=100, avg=(200k+1600k)/100 = 18,000
  const mwaPosAdj = await materialService.createTransaction(
    10,
    {
      type: "ADJUSTMENT",
      transactionDate: "2026-06-04",
      postImmediately: true,
      items: [{ materialId: mwaMat.id, quantity: 20, unitCost: 30_000 }],
    },
    7,
  );
  assert.equal(
    balances.find((b) => b.materialId === mwaMat.id).avgUnitCost,
    20_000,
  );
  await materialService.cancelTransaction(mwaPosAdj.id, 7);
  // Chronological replay MUST restore exact 18,000 (NOT naive 14,444.44!)
  assert.equal(
    balances.find((b) => b.materialId === mwaMat.id).avgUnitCost,
    18_000,
  );

  // P0-B4: Cancel imp2 -> subtracts 1000 -> qtyOnHand=1000, purchasedQty=1000, AND pre-VAT avgUnitCost deterministically recomputed back to 15,500!
  await materialService.cancelTransaction(imp2.id, 7);
  assert.equal(balances[0].qtyOnHand, 1000);
  assert.equal(balances[0].avgUnitCost, 15_500);
  assert.equal(plans[0].purchasedQty, 1000);

  // P0-B4 (qtyOnHand === 0 -> avgUnitCost = 0) + P0-B6 atomic double-post & double-cancel on autoMat
  const draftMatTx = await materialService.createTransaction(
    10,
    {
      type: "PURCHASE_IMPORT",
      supplierId: supplier.id,
      transactionDate: "2026-06-05",
      items: [{ materialId: autoMat.id, quantity: 50, unitCost: 95_000 }],
    },
    7,
  );
  const postRace = await Promise.allSettled([
    materialService.postTransaction(draftMatTx.id, 7),
    materialService.postTransaction(draftMatTx.id, 7),
  ]);
  assert.equal(postRace.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(postRace.filter((r) => r.status === "rejected").length, 1);
  const getAutoMatBal = () => balances.find((b) => b.materialId === autoMat.id);
  assert.equal(getAutoMatBal().qtyOnHand, 50);
  assert.equal(getAutoMatBal().avgUnitCost, 95_000);

  const cancelRace = await Promise.allSettled([
    materialService.cancelTransaction(draftMatTx.id, 7),
    materialService.cancelTransaction(draftMatTx.id, 7),
  ]);
  assert.equal(cancelRace.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(cancelRace.filter((r) => r.status === "rejected").length, 1);
  assert.equal(getAutoMatBal().qtyOnHand, 0);
  assert.equal(getAutoMatBal().avgUnitCost, 0);

  // P1-9: deleteProjectMaterialPlan rejects when live StockBalance.qtyOnHand > 0 (even if purchased/issued/returned === 0)
  await materialService.createTransaction(
    10,
    {
      type: "ADJUSTMENT",
      transactionDate: "2026-06-05",
      postImmediately: true,
      items: [{ materialId: autoMat.id, quantity: 10, unitCost: 90_000 }],
    },
    7,
  );
  const autoMatPlan = plans.find((p) => p.materialId === autoMat.id);
  assert.equal(autoMatPlan.purchasedQty, 0);
  await assert.rejects(
    materialService.deleteProjectMaterialPlan(10, autoMatPlan.id, 7),
    BadRequestException,
  );

  // P1-9 (Item 10): deleteProjectMaterialPlan also rejects when a DRAFT (non-cancelled) transaction references the material!
  const pendingPlanMat = await materialService.createCatalogItem(
    { name: "Đá 1x2", category: "Cát đá", unit: "m3", referencePrice: 300_000 },
    7,
  );
  const pendingPlanRow = await materialService.upsertProjectMaterialPlan(
    10,
    { materialId: pendingPlanMat.id, plannedQty: 50 },
    7,
  );
  const pendingDraftTx = await materialService.createTransaction(
    10,
    {
      code: "   ", // P1-3 (Item 9): whitespace-only code auto-generates cleanly!
      type: "PURCHASE_IMPORT",
      transactionDate: "2026-06-05",
      items: [{ materialId: pendingPlanMat.id, quantity: 10, unitCost: 300_000 }],
    },
    7,
  );
  assert.ok(pendingDraftTx.code.trim().length > 0 && pendingDraftTx.code.startsWith("PN-"));
  await assert.rejects(
    materialService.deleteProjectMaterialPlan(10, pendingPlanRow.planId, 7),
    BadRequestException,
  );
  await materialService.cancelTransaction(pendingDraftTx.id, 7);
  const deletedPendingPlan = await materialService.deleteProjectMaterialPlan(
    10,
    pendingPlanRow.planId,
    7,
  );
  assert.equal(deletedPendingPlan.deleted, true);

  // 8. P0-B5 & P0-B3: Switch policy to ON_PURCHASE_DIRECT -> PURCHASE_IMPORT posts MATERIAL_PURCHASE expense & increments issuedQty WITHOUT adding to StockBalance.qtyOnHand!
  materialCostPolicy = "ON_PURCHASE_DIRECT";

  // P0-B5 (Item 2): Pure ON_PURCHASE_DIRECT material with qtyOnHand=0 STILL reports accurate consumedValue > 0!
  const directOnlyMat = await materialService.createCatalogItem(
    { name: "Ống nhựa PVC", category: "M&E", unit: "m", referencePrice: 20_000 },
    7,
  );
  const dirImp1 = await materialService.createTransaction(
    10,
    {
      type: "PURCHASE_IMPORT",
      supplierId: supplier.id,
      transactionDate: "2026-06-06",
      vatPct: 10,
      postImmediately: true,
      items: [{ materialId: directOnlyMat.id, quantity: 100, unitCost: 25_000 }],
    },
    7,
  );
  // P0.2: pre-VAT landed = 25,000 (10% VAT tracked separately); qtyOnHand = 0; avgUnitCost = 25,000 -> consumedValue = 2,500,000!
  const dirSummary1 = await materialService.getProjectSummary(10, 7);
  const dirRow1 = dirSummary1.items.find((r) => r.materialId === directOnlyMat.id)!;
  assert.equal(dirRow1.qtyOnHand, 0);
  assert.equal(dirRow1.avgUnitCost, 25_000);
  assert.equal(dirRow1.consumedValue, 2_500_000);

  const dirImp2 = await materialService.createTransaction(
    10,
    {
      type: "PURCHASE_IMPORT",
      supplierId: supplier.id,
      transactionDate: "2026-06-06",
      postImmediately: true,
      items: [{ materialId: directOnlyMat.id, quantity: 100, unitCost: 32_500 }],
    },
    7,
  );
  assert.equal(
    balances.find((b) => b.materialId === directOnlyMat.id).avgUnitCost,
    28_750,
  );
  await materialService.cancelTransaction(dirImp2.id, 7);
  assert.equal(
    balances.find((b) => b.materialId === directOnlyMat.id).avgUnitCost,
    25_000,
  );
  await materialService.cancelTransaction(dirImp1.id, 7);
  assert.equal(
    balances.find((b) => b.materialId === directOnlyMat.id).avgUnitCost,
    0,
  );

  const qtyBeforeDirect = balances[0].qtyOnHand;
  const activeBeforeDirect = activeExpenses().length;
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
  assert.equal(balances[0].qtyOnHand, qtyBeforeDirect); // NO warehouse double-count!
  assert.equal(activeExpenses().length, activeBeforeDirect + 1);
  const impDirectExp = activeExpenses().find((e) => e.sourceRefId === impDirect.id);
  assert.ok(impDirectExp);
  assert.equal(impDirectExp.sourceType, "MATERIAL_PURCHASE");
  assert.equal(impDirectExp.amount, 6_000_000);
  assert.equal(plans[0].issuedQty, 300);

  // P0-B3: SITE_RETURN under ON_PURCHASE_DIRECT adds to qtyOnHand & returnedQty WITHOUT creating negative credit expense!
  const retDirect = await materialService.createTransaction(
    10,
    {
      type: "SITE_RETURN",
      transactionDate: "2026-06-06",
      postImmediately: true,
      items: [{ materialId: steel.id, quantity: 50, unitCost: 20_000 }],
    },
    7,
  );
  assert.equal(balances[0].qtyOnHand, qtyBeforeDirect + 50);
  assert.equal(plans[0].returnedQty, 50);
  assert.equal(activeExpenses().length, activeBeforeDirect + 1); // NO negative credit expense posted!

  // P0-B3 (Item 2): Cancelling impDirect while retDirect (50) is still active MUST reject 400!
  await assert.rejects(
    materialService.cancelTransaction(impDirect.id, 7),
    BadRequestException,
  );

  await materialService.cancelTransaction(retDirect.id, 7);
  assert.equal(balances[0].qtyOnHand, qtyBeforeDirect);
  assert.equal(plans[0].returnedQty, 0);

  // P0-B5: Cancelling ON_PURCHASE_DIRECT import on zero-stock material succeeds WITHOUT requiring qtyOnHand >= qty!
  const impDirectZeroStock = await materialService.createTransaction(
    10,
    {
      type: "PURCHASE_IMPORT",
      supplierId: supplier.id,
      transactionDate: "2026-06-06",
      postImmediately: true,
      items: [{ materialId: autoMat.id, quantity: 500, unitCost: 90_000 }],
    },
    7,
  );
  assert.equal(getAutoMatBal().qtyOnHand, 10); // still 10 (< 500!)
  await materialService.cancelTransaction(impDirectZeroStock.id, 7);
  assert.equal(getAutoMatBal().qtyOnHand, 10); // untouched!

  // Reversing impDirect voids+reverses expense and reverses BOTH purchasedQty & issuedQty
  await materialService.cancelTransaction(impDirect.id, 7);
  assert.equal(activeExpenses().length, activeBeforeDirect);
  assert.equal(
    activeExpenses().some((e) => e.sourceRefId === impDirect.id),
    false,
  );
  assert.equal(plans[0].issuedQty, 0);
  assert.equal(plans[0].purchasedQty, 1000);

  // P1-8: Warehouse & File IDOR protections
  await assert.rejects(
    materialService.createTransaction(
      10,
      {
        type: "PURCHASE_IMPORT",
        locationId: 903, // belongs to project 99
        transactionDate: "2026-06-06",
        items: [{ materialId: steel.id, quantity: 1, unitCost: 1000 }],
      },
      7,
    ),
    ForbiddenException,
  );
  await assert.rejects(
    materialService.createTransaction(
      10,
      {
        type: "PURCHASE_IMPORT",
        locationId: 902, // inactive central warehouse
        transactionDate: "2026-06-06",
        items: [{ materialId: steel.id, quantity: 1, unitCost: 1000 }],
      },
      7,
    ),
    BadRequestException,
  );
  enableCentralWarehouse = false;
  await assert.rejects(
    materialService.createTransaction(
      10,
      {
        type: "PURCHASE_IMPORT",
        locationId: 901, // central warehouse disabled in project costConfig
        transactionDate: "2026-06-06",
        items: [{ materialId: steel.id, quantity: 1, unitCost: 1000 }],
      },
      7,
    ),
    BadRequestException,
  );
  enableCentralWarehouse = true;
  await assert.rejects(
    materialService.createTransaction(
      10,
      {
        type: "PURCHASE_IMPORT",
        locationId: 901, // participant 9 lacks manage role for central warehouse
        transactionDate: "2026-06-06",
        items: [{ materialId: steel.id, quantity: 1, unitCost: 1000 }],
      },
      9,
    ),
    ForbiddenException,
  );
  await assert.rejects(
    materialService.createTransaction(
      10,
      {
        type: "PURCHASE_IMPORT",
        invoiceFileId: 202, // file belongs to project 99
        transactionDate: "2026-06-06",
        items: [{ materialId: steel.id, quantity: 1, unitCost: 1000 }],
      },
      7,
    ),
    ForbiddenException,
  );
  await assert.rejects(
    materialService.createTransaction(
      10,
      {
        type: "PURCHASE_IMPORT",
        invoiceFileId: 204, // private file owned by user 1, actor is user 7
        transactionDate: "2026-06-06",
        items: [{ materialId: steel.id, quantity: 1, unitCost: 1000 }],
      },
      7,
    ),
    ForbiddenException,
  );
  const validPrivateInvoiceTx = await materialService.createTransaction(
    10,
    {
      type: "PURCHASE_IMPORT",
      locationId: 901, // manager 7 allowed when enabled & active
      invoiceFileId: 203, // user 7's own private file allowed
      transactionDate: "2026-06-06",
      items: [{ materialId: steel.id, quantity: 1, unitCost: 1000 }],
    },
    7,
  );
  assert.equal(validPrivateInvoiceTx.invoiceFileId, 203);
  assert.equal(validPrivateInvoiceTx.locationId, 901);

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
