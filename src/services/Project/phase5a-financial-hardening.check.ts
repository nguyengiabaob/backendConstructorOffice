import "reflect-metadata";
import assert from "node:assert/strict";
import { BadRequestException, ConflictException, ForbiddenException } from "@nestjs/common";
import { PATH_METADATA } from "@nestjs/common/constants";
import ExcelJS from "exceljs";
import type { JwtService } from "@nestjs/jwt";
import type { PrismaService } from "../../../shared/Database/prisma.service";
import {
  ApprovalsController,
  ProjectsFinancialController,
} from "../../controllers/financial-approvals.controller";
import type { IFileService } from "../../IService/IFileService";
import { FileService } from "../File/File.Service";
import { LaborService } from "../Labor/labor.service";
import {
  computeExpenseBreakdownBySource,
  computePurchaseLandedCosts,
  MaterialService,
} from "../Material/material.service";
import { OnlyOfficeService } from "../OnlyOffice/onlyoffice.service";
import { ProjectServices } from "../project.service";
import { FinancialApprovalsService } from "./financial-approvals.service";
import {
  computeBudgetSummary,
  computeProjectPnlMetrics,
  ProjectOverviewService,
} from "./project-overview.service";
import {
  buildQuotationWorkbookBuffer,
  ProjectQuotationService,
} from "./project-quotation.service";

function createInMemoryPrisma() {
  let ids = {
    expense: 1,
    audit: 1,
    quotation: 1,
    section: 1,
    qItem: 1,
    matTx: 1,
    matTxItem: 1,
    stockBal: 1,
    plan: 1,
    settlement: 1,
    subcontract: 1,
    acceptance: 1,
    assignment: 1,
    attendance: 1,
    file: 1,
    alloc: 1,
    config: 1,
  };

  const users = new Map<number, any>([
    [1, { id: 1, name: "Director", email: "dir@test.local", role: "ADMIN", isActive: true }],
    [2, { id: 2, name: "PM", email: "pm@test.local", role: "USER", isActive: true }],
    [3, { id: 3, name: "QS", email: "qs@test.local", role: "USER", isActive: true }],
    [4, { id: 4, name: "Accountant", email: "acc@test.local", role: "USER", isActive: true }],
    [5, { id: 5, name: "SiteEng", email: "site@test.local", role: "USER", isActive: true }],
  ]);

  const projects = new Map<number, any>([
    [
      10,
      {
        id: 10,
        name: "Dự án Phase 5A",
        projectCode: "P5A-01",
        location: "TP.HCM",
        status: "IN_PROGRESS",
        progress: 50,
        budget: 1_000_000_000,
        contractValue: 1_200_000_000,
        contractValueVat: 96_000_000,
        contractValueGross: 1_296_000_000,
        currency: "VND",
        expectedPersonnel: 15,
        imageUrl: null,
        description: null,
        startDate: null,
        plannedEndDate: null,
        createdBy: 2,
        modifiedBy: null,
        managerIds: [2],
        participantIds: [3, 4, 5],
        memberRoles: { "3": "QS", "4": "ACCOUNTANT", "5": "SITE_ENGINEER" },
        isDelete: false,
      },
    ],
  ]);

  const costConfigs = new Map<number, any>([
    [
      10,
      {
        id: ids.config++,
        projectId: 10,
        profileCode: "CUSTOM",
        defaultPricingMode: "DETAILED_BREAKDOWN",
        materialCostPolicy: "ON_PURCHASE_DIRECT",
        enableCentralWarehouse: false,
        enableDailyAttendance: true,
        enableSubcontract: true,
        enableSalaryAllocation: false,
        defaultOverheadPct: 5,
        defaultContingencyPct: 5,
        defaultProfitPct: 10,
        defaultVatPct: 8,
        otNormalMultiplier: 1.5,
        otWeekendMultiplier: 2.0,
        otHolidayMultiplier: 3.0,
        approvalRequiredAbove: 50_000_000,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ],
  ]);

  const allocations: any[] = [
    {
      id: ids.alloc++,
      projectId: 10,
      categoryCode: "STRUCTURE",
      name: "Kết cấu & Vật tư",
      sortOrder: 1,
      allocatedAmount: 600_000_000,
      note: null,
    },
    {
      id: ids.alloc++,
      projectId: 10,
      categoryCode: "LABOR_OPS",
      name: "Nhân công",
      sortOrder: 2,
      allocatedAmount: 400_000_000,
      note: null,
    },
  ];

  const expenses: any[] = [];
  const auditLogs: any[] = [];
  const quotations: any[] = [];
  const files: any[] = [];
  const materialCatalog: any[] = [
    {
      id: 5,
      code: "MAT-05",
      name: "Xi măng PCB40",
      category: "Vật liệu thô",
      unit: "tấn",
      referencePrice: 1_500_000,
      defaultBudgetCategoryCode: "STRUCTURE",
      isActive: true,
    },
    {
      id: 20,
      code: "MAT-20",
      name: "Thép D16",
      category: "Vật liệu thô",
      unit: "tấn",
      referencePrice: 15_000_000,
      defaultBudgetCategoryCode: "STRUCTURE",
      isActive: true,
    },
  ];
  const stockLocations: any[] = [
    {
      id: 100,
      code: "SITE-P5A-01",
      name: "Kho công trường P5A",
      type: "PROJECT_SITE",
      projectId: 10,
      isActive: true,
    },
  ];
  const stockBalances: any[] = [];
  const materialPlans: any[] = [];
  const materialTxs: any[] = [];
  const workers: any[] = [
    {
      id: 1,
      code: "WKR-01",
      fullName: "Nguyễn Văn Thợ",
      workerType: "DAILY_WORKER",
      defaultDailyRate: 500_000,
      monthlySalary: 0,
      isActive: true,
    },
  ];
  const laborAssignments: any[] = [
    {
      id: ids.assignment++,
      projectId: 10,
      workerId: 1,
      payModel: "DAILY_WAGE",
      projectDailyRate: 500_000,
      dailyAllowance: 0,
      monthlyAllocationPct: 100,
      startDate: null,
      endDate: null,
      isActive: true,
      worker: workers[0],
    },
  ];
  const attendances: any[] = [];
  const settlements: any[] = [];
  const subcontracts: any[] = [];
  const acceptances: any[] = [];
  const rawSqlCalls: Array<{ sql: string; values: unknown[] }> = [];

  const attachExpenseIncludes = (e: any) => ({
    ...e,
    allocation: allocations.find((a) => a.id === e.allocationId) ?? null,
    milestone: null,
  });

  const attachTxIncludes = (t: any) => ({
    ...t,
    location: stockLocations.find((l) => l.id === t.locationId) ?? null,
    supplier: null,
    milestone: null,
    allocation: allocations.find((a) => a.id === t.allocationId) ?? null,
    items: (t.items ?? []).map((it: any) => ({
      ...it,
      material: materialCatalog.find((m) => m.id === it.materialId) ?? null,
    })),
  });

  const matchStatusFilter = (val: any, filter: any): boolean => {
    if (filter === undefined) return true;
    if (typeof filter === "string") return val === filter;
    if (filter?.in) return filter.in.includes(val);
    if (filter?.not !== undefined) return val !== filter.not;
    return true;
  };

  const matchInOrEq = (val: any, filter: any): boolean => {
    if (filter === undefined) return true;
    if (filter && typeof filter === "object" && "in" in filter) {
      return filter.in.includes(val);
    }
    return val === filter;
  };

  const db: any = {
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      rawSqlCalls.push({ sql: strings.join("?"), values });
      return [{ id: 1 }];
    },
    user: {
      findUnique: async ({ where }: any) => users.get(where.id) ?? null,
      findMany: async ({ where }: any) => {
        const list = Array.from(users.values());
        if (where?.id?.in) return list.filter((u) => where.id.in.includes(u.id));
        return list;
      },
    },
    project: {
      findUnique: async ({ where }: any) => {
        const p = projects.get(where.id);
        if (!p) return null;
        if (where.isDelete === false && p.isDelete) return null;
        return { ...p, budget: { toNumber: () => Number(p.budget), valueOf: () => Number(p.budget), [Symbol.toPrimitive]: () => Number(p.budget) } };
      },
      findMany: async ({ where }: any) =>
        Array.from(projects.values())
          .filter((p) => (where?.isDelete === false ? !p.isDelete : true))
          .filter((p) => matchInOrEq(p.id, where?.id))
          .map((p) => ({
            ...p,
            budget: { toNumber: () => Number(p.budget), valueOf: () => Number(p.budget), [Symbol.toPrimitive]: () => Number(p.budget) },
          })),
      count: async ({ where }: any) =>
        Array.from(projects.values())
          .filter((p) => (where?.isDelete === false ? !p.isDelete : true))
          .filter((p) => matchInOrEq(p.id, where?.id)).length,
      update: async ({ where, data }: any) => {
        const p = projects.get(where.id);
        Object.assign(p, data);
        return { ...p, budget: { toNumber: () => Number(p.budget), valueOf: () => Number(p.budget), [Symbol.toPrimitive]: () => Number(p.budget) } };
      },
    },
    projectMilestone: {
      findMany: async () => [],
      findUnique: async () => null,
    },
    task: {
      findMany: async () => [],
    },
    projectBudgetAllocation: {
      findUnique: async ({ where }: any) =>
        allocations.find((a) => a.id === where.id) ?? null,
      findMany: async ({ where }: any) =>
        allocations.filter((a) => matchInOrEq(a.projectId, where?.projectId)),
      create: async ({ data }: any) => {
        const row = { id: ids.alloc++, ...data };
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
    projectCostConfig: {
      findUnique: async ({ where }: any) => costConfigs.get(where.projectId) ?? null,
      findMany: async ({ where }: any) =>
        Array.from(costConfigs.values()).filter((c) =>
          matchInOrEq(c.projectId, where?.projectId),
        ),
      upsert: async ({ where, create, update }: any) => {
        const existing = costConfigs.get(where.projectId);
        if (existing) {
          Object.assign(existing, update, { updatedAt: new Date() });
          return existing;
        }
        const row = { id: ids.config++, ...create, createdAt: new Date(), updatedAt: new Date() };
        costConfigs.set(where.projectId, row);
        return row;
      },
    },
    projectExpense: {
      findUnique: async ({ where }: any) => {
        const found = expenses.find((e) => e.id === where.id);
        return found ? attachExpenseIncludes(found) : null;
      },
      findFirst: async ({ where }: any) => {
        const found = expenses.find(
          (e) =>
            (where.id === undefined || e.id === where.id) &&
            (where.projectId === undefined || e.projectId === where.projectId),
        );
        return found ? attachExpenseIncludes(found) : null;
      },
      findMany: async ({ where }: any) =>
        expenses
          .filter((e) => matchInOrEq(e.projectId, where?.projectId))
          .filter((e) => matchInOrEq(e.allocationId, where?.allocationId))
          .filter((e) => matchStatusFilter(e.status, where?.status))
          .filter((e) =>
            where?.entryType === undefined ? true : e.entryType === where.entryType,
          )
          .filter((e) => matchInOrEq(e.sourceType, where?.sourceType))
          .filter((e) => matchInOrEq(e.sourceRefId, where?.sourceRefId))
          .filter((e) =>
            where?.isAutoGenerated === undefined
              ? true
              : e.isAutoGenerated === where.isAutoGenerated,
          )
          .map(attachExpenseIncludes),
      count: async ({ where }: any) =>
        expenses
          .filter((e) => matchInOrEq(e.projectId, where?.projectId))
          .filter((e) => matchStatusFilter(e.status, where?.status)).length,
      create: async ({ data }: any) => {
        const row = {
          id: ids.expense++,
          subtotalNet: data.subtotalNet ?? data.amount,
          vatAmount: data.vatAmount ?? 0,
          entryType: data.entryType ?? "NORMAL",
          reversedExpenseId: data.reversedExpenseId ?? null,
          voidedAt: data.voidedAt ?? null,
          voidedById: data.voidedById ?? null,
          voidReason: data.voidReason ?? null,
          sourceType: data.sourceType ?? "MANUAL",
          sourceRefId: data.sourceRefId ?? null,
          isAutoGenerated: data.isAutoGenerated ?? false,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        expenses.push(row);
        return attachExpenseIncludes(row);
      },
      update: async ({ where, data }: any) => {
        const row = expenses.find((e) => e.id === where.id);
        Object.assign(row, data, { updatedAt: new Date() });
        return attachExpenseIncludes(row);
      },
      updateMany: async ({ where, data }: any) => {
        let count = 0;
        for (const e of expenses) {
          if (where?.id !== undefined && e.id !== where.id) continue;
          if (!matchStatusFilter(e.status, where?.status)) continue;
          if (where?.entryType !== undefined && e.entryType !== where.entryType) {
            continue;
          }
          Object.assign(e, data, { updatedAt: new Date() });
          count++;
        }
        return { count };
      },
      upsert: async ({ where, create, update }: any) => {
        const key = where.sourceType_sourceRefId_entryType;
        const found = expenses.find(
          (e) =>
            e.sourceType === key.sourceType &&
            e.sourceRefId === key.sourceRefId &&
            e.entryType === key.entryType,
        );
        if (found) {
          Object.assign(found, update, { updatedAt: new Date() });
          return attachExpenseIncludes(found);
        }
        return db.projectExpense.create({ data: create });
      },
      delete: async ({ where }: any) => {
        const idx = expenses.findIndex((e) => e.id === where.id);
        if (idx >= 0) expenses.splice(idx, 1);
      },
      deleteMany: async () => {
        throw new Error("HARD DELETE OF ProjectExpense IS FORBIDDEN IN PHASE 5A!");
      },
    },
    financialAuditLog: {
      create: async ({ data }: any) => {
        const row = { id: ids.audit++, createdAt: new Date(), inTx: false, ...data };
        auditLogs.push(row);
        return row;
      },
    },
    projectQuotation: {
      findUnique: async ({ where }: any) => {
        const q = quotations.find(
          (x) =>
            (where.id !== undefined && x.id === where.id) ||
            (where.code !== undefined && x.code === where.code),
        );
        return q ?? null;
      },
      findMany: async ({ where }: any) =>
        quotations
          .filter((q) => matchInOrEq(q.projectId, where?.projectId))
          .filter((q) => matchStatusFilter(q.status, where?.status))
          .filter((q) =>
            where?.exportedFileId === undefined
              ? true
              : where.exportedFileId?.not === null
                ? q.exportedFileId != null
                : q.exportedFileId === where.exportedFileId,
          ),
      count: async ({ where }: any) =>
        quotations
          .filter((q) => matchInOrEq(q.projectId, where?.projectId))
          .filter((q) =>
            where?.exportedFileId === undefined
              ? true
              : q.exportedFileId === where.exportedFileId,
          ).length,
      create: async ({ data }: any) => {
        const qId = ids.quotation++;
        const sections = (data.sections?.create ?? []).map((s: any) => {
          const sId = ids.section++;
          return {
            id: sId,
            quotationId: qId,
            ...s,
            items: (s.items?.create ?? []).map((it: any) => ({
              id: ids.qItem++,
              sectionId: sId,
              ...it,
            })),
          };
        });
        const row = {
          id: qId,
          appliedToBudgetAt: null,
          exportedFileId: null,
          approvedBy: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
          sections,
        };
        quotations.push(row);
        return row;
      },
      update: async ({ where, data }: any) => {
        const q = quotations.find((x) => x.id === where.id);
        const { sections, ...rest } = data;
        Object.assign(q, rest, { updatedAt: new Date() });
        if (sections?.create) {
          q.sections = sections.create.map((s: any) => {
            const sId = ids.section++;
            return {
              id: sId,
              quotationId: q.id,
              ...s,
              items: (s.items?.create ?? []).map((it: any) => ({
                id: ids.qItem++,
                sectionId: sId,
                ...it,
              })),
            };
          });
        }
        return q;
      },
      updateMany: async ({ where, data }: any) => {
        let count = 0;
        for (const q of quotations) {
          if (where.id !== undefined && q.id !== where.id) continue;
          if (!matchStatusFilter(q.status, where.status)) continue;
          if (where.appliedToBudgetAt === null && q.appliedToBudgetAt != null) continue;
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
        const q = quotations.find((x) => x.id === where.quotationId);
        if (q) q.sections = [];
        return { count: 1 };
      },
    },
    materialCatalog: {
      findUnique: async ({ where }: any) =>
        materialCatalog.find((m) => m.id === where.id) ?? null,
      findMany: async ({ where }: any) =>
        materialCatalog.filter((m) => matchInOrEq(m.id, where?.id)),
    },
    stockLocation: {
      findUnique: async ({ where }: any) =>
        stockLocations.find(
          (l) =>
            (where.id !== undefined && l.id === where.id) ||
            (where.projectId !== undefined && l.projectId === where.projectId) ||
            (where.code !== undefined && l.code === where.code),
        ) ?? null,
      findMany: async ({ where }: any) =>
        stockLocations.filter((l) => matchInOrEq(l.projectId, where?.projectId)),
    },
    stockBalance: {
      findUnique: async ({ where }: any) => {
        const key = where.locationId_materialId;
        return (
          stockBalances.find(
            (b) => b.locationId === key.locationId && b.materialId === key.materialId,
          ) ?? null
        );
      },
      findMany: async ({ where }: any) =>
        stockBalances.filter((b) => matchInOrEq(b.locationId, where?.locationId)),
      create: async ({ data }: any) => {
        const row = { id: ids.stockBal++, ...data };
        stockBalances.push(row);
        return row;
      },
      update: async ({ where, data }: any) => {
        const row = stockBalances.find((b) => b.id === where.id);
        Object.assign(row, data);
        return row;
      },
      updateMany: async ({ where, data }: any) => {
        let count = 0;
        for (const b of stockBalances) {
          if (where.id !== undefined && b.id !== where.id) continue;
          if (where.qtyOnHand?.gte !== undefined && b.qtyOnHand < where.qtyOnHand.gte) continue;
          if (data.qtyOnHand?.decrement !== undefined) {
            b.qtyOnHand -= data.qtyOnHand.decrement;
          }
          count++;
        }
        return { count };
      },
    },
    projectMaterialPlan: {
      findUnique: async ({ where }: any) => {
        const key = where.projectId_materialId;
        return (
          materialPlans.find(
            (p) => p.projectId === key.projectId && p.materialId === key.materialId,
          ) ?? null
        );
      },
      findMany: async ({ where }: any) =>
        materialPlans
          .filter((p) => matchInOrEq(p.projectId, where?.projectId))
          .map((p) => ({
            ...p,
            material: materialCatalog.find((m) => m.id === p.materialId),
          })),
      upsert: async ({ where, create, update }: any) => {
        const key = where.projectId_materialId;
        const found = materialPlans.find(
          (p) => p.projectId === key.projectId && p.materialId === key.materialId,
        );
        if (found) {
          Object.assign(found, update, { updatedAt: new Date() });
          return { ...found, material: materialCatalog.find((m) => m.id === found.materialId) };
        }
        const row = {
          id: ids.plan++,
          purchasedQty: 0,
          issuedQty: 0,
          returnedQty: 0,
          minStockThreshold: 0,
          zone: null,
          cocqVerified: false,
          etaDate: null,
          updatedAt: new Date(),
          ...create,
        };
        materialPlans.push(row);
        return { ...row, material: materialCatalog.find((m) => m.id === row.materialId) };
      },
      update: async ({ where, data }: any) => {
        const row = materialPlans.find((p) => p.id === where.id);
        Object.assign(row, data);
        return row;
      },
    },
    materialTransaction: {
      findUnique: async ({ where }: any) => {
        const found = materialTxs.find(
          (t) =>
            (where.id !== undefined && t.id === where.id) ||
            (where.code !== undefined && t.code === where.code),
        );
        return found ? attachTxIncludes(found) : null;
      },
      findMany: async ({ where }: any) =>
        materialTxs
          .filter((t) => matchInOrEq(t.projectId, where?.projectId))
          .filter((t) => matchInOrEq(t.locationId, where?.locationId))
          .filter((t) => matchStatusFilter(t.status, where?.status))
          .map(attachTxIncludes),
      count: async ({ where }: any) =>
        materialTxs
          .filter((t) => matchInOrEq(t.projectId, where?.projectId))
          .filter((t) => matchStatusFilter(t.status, where?.status)).length,
      create: async ({ data }: any) => {
        const txId = ids.matTx++;
        const items = (data.items?.create ?? []).map((it: any) => ({
          id: ids.matTxItem++,
          transactionId: txId,
          ...it,
        }));
        const row = {
          id: txId,
          approvedBy: null,
          postedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
          items,
        };
        materialTxs.push(row);
        return attachTxIncludes(row);
      },
      update: async ({ where, data }: any) => {
        const row = materialTxs.find((t) => t.id === where.id);
        Object.assign(row, data, { updatedAt: new Date() });
        return attachTxIncludes(row);
      },
      updateMany: async ({ where, data }: any) => {
        let count = 0;
        for (const t of materialTxs) {
          if (where.id !== undefined && t.id !== where.id) continue;
          if (!matchStatusFilter(t.status, where.status)) continue;
          Object.assign(t, data, { updatedAt: new Date() });
          count++;
        }
        return { count };
      },
    },
    materialTransactionItem: {
      update: async ({ where, data }: any) => {
        for (const t of materialTxs) {
          const it = t.items.find((x: any) => x.id === where.id);
          if (it) {
            Object.assign(it, data);
            return it;
          }
        }
        return null;
      },
    },
    projectLaborAssignment: {
      findUnique: async ({ where }: any) =>
        laborAssignments.find((a) => a.id === where.id) ?? null,
      findMany: async ({ where }: any) =>
        laborAssignments.filter((a) => matchInOrEq(a.projectId, where?.projectId)),
    },
    dailyAttendance: {
      findUnique: async ({ where }: any) => {
        const key = where.assignmentId_workDate;
        return (
          attendances.find(
            (a) =>
              a.assignmentId === key.assignmentId &&
              new Date(a.workDate).toISOString() === new Date(key.workDate).toISOString(),
          ) ?? null
        );
      },
      findMany: async ({ where }: any) =>
        attendances.filter(
          (a) =>
            matchInOrEq(a.projectId, where?.projectId) &&
            (where?.settlementId === undefined ? true : a.settlementId === where.settlementId),
        ),
      upsert: async ({ where, create, update }: any) => {
        const key = where.assignmentId_workDate;
        const found = attendances.find(
          (a) =>
            a.assignmentId === key.assignmentId &&
            new Date(a.workDate).toISOString() === new Date(key.workDate).toISOString(),
        );
        if (found) {
          Object.assign(found, update);
          return found;
        }
        const row = {
          id: ids.attendance++,
          settlementId: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...create,
          assignment: laborAssignments.find((la) => la.id === create.assignmentId),
          milestone: null,
        };
        attendances.push(row);
        return row;
      },
      updateMany: async ({ where, data }: any) => {
        let count = 0;
        for (const a of attendances) {
          if (where.id?.in && !where.id.in.includes(a.id)) continue;
          if (where.settlementId !== undefined && a.settlementId !== where.settlementId) continue;
          Object.assign(a, data);
          count++;
        }
        return { count };
      },
    },
    laborSettlement: {
      findUnique: async ({ where }: any) => {
        const row = settlements.find((s) => s.id === where.id);
        return row
          ? { ...row, allocation: allocations.find((a) => a.id === row.allocationId) }
          : null;
      },
      findMany: async ({ where }: any) =>
        settlements
          .filter((s) => matchInOrEq(s.projectId, where?.projectId))
          .filter((s) => matchStatusFilter(s.status, where?.status))
          .map((s) => ({
            ...s,
            allocation: allocations.find((a) => a.id === s.allocationId),
          })),
      create: async ({ data }: any) => {
        const row = {
          id: ids.settlement++,
          approvedBy: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        settlements.push(row);
        return { ...row, allocation: allocations.find((a) => a.id === row.allocationId) };
      },
      updateMany: async ({ where, data }: any) => {
        let count = 0;
        for (const s of settlements) {
          if (where.id !== undefined && s.id !== where.id) continue;
          if (!matchStatusFilter(s.status, where.status)) continue;
          Object.assign(s, data, { updatedAt: new Date() });
          count++;
        }
        return { count };
      },
    },
    subcontract: {
      findUnique: async ({ where }: any) => {
        const sub = subcontracts.find((s) => s.id === where.id);
        return sub
          ? {
              ...sub,
              acceptances: acceptances.filter((a) => a.subcontractId === sub.id),
            }
          : null;
      },
      findMany: async ({ where }: any) =>
        subcontracts
          .filter((s) => matchInOrEq(s.projectId, where?.projectId))
          .map((sub) => ({
            ...sub,
            acceptances: acceptances.filter((a) => a.subcontractId === sub.id),
          })),
      create: async ({ data }: any) => {
        const row = { id: ids.subcontract++, createdAt: new Date(), updatedAt: new Date(), ...data };
        subcontracts.push(row);
        return { ...row, acceptances: [] };
      },
    },
    subcontractAcceptance: {
      findUnique: async ({ where }: any) => {
        const acc = acceptances.find((a) => a.id === where.id);
        if (!acc) return null;
        const sub = subcontracts.find((s) => s.id === acc.subcontractId);
        return {
          ...acc,
          subcontract: sub
            ? { ...sub, acceptances: acceptances.filter((a) => a.subcontractId === sub.id) }
            : null,
          milestone: null,
        };
      },
      findMany: async ({ where }: any) =>
        acceptances
          .filter((a) => matchStatusFilter(a.status, where?.status))
          .map((a) => ({
            ...a,
            subcontract: subcontracts.find((s) => s.id === a.subcontractId) ?? null,
          }))
          .filter((a) =>
            where?.subcontract?.projectId
              ? matchInOrEq(a.subcontract?.projectId, where.subcontract.projectId)
              : true,
          ),
      create: async ({ data }: any) => {
        const row = {
          id: ids.acceptance++,
          approvedBy: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        acceptances.push(row);
        return { ...row, milestone: null };
      },
      updateMany: async ({ where, data }: any) => {
        let count = 0;
        for (const a of acceptances) {
          if (where.id !== undefined && a.id !== where.id) continue;
          if (!matchStatusFilter(a.status, where.status)) continue;
          Object.assign(a, data, { updatedAt: new Date() });
          count++;
        }
        return { count };
      },
    },
    file: {
      findFirst: async ({ where }: any) =>
        files.find((f) => f.id === where.id) ?? null,
      findUnique: async ({ where }: any) =>
        files.find((f) => f.id === where.id) ?? null,
      findMany: async ({ where, skip = 0, take }: any) => {
        const matchFileWhere = (f: any, w: any): boolean => {
          if (!w || typeof w !== "object") return true;
          if (w.isSuperseded !== undefined && Boolean(f.isSuperseded) !== w.isSuperseded) {
            return false;
          }
          if (w.isReadOnly !== undefined && Boolean(f.isReadOnly) !== w.isReadOnly) {
            return false;
          }
          if (w.projectId !== undefined && !matchInOrEq(f.projectId, w.projectId)) {
            return false;
          }
          if (w.id !== undefined && !matchInOrEq(f.id, w.id)) {
            return false;
          }
          if (w.uploadedBy !== undefined && f.uploadedBy !== w.uploadedBy) {
            return false;
          }
          if (w.taskId !== undefined && f.taskId !== w.taskId) {
            return false;
          }
          if (w.folderId !== undefined && f.folderId !== w.folderId) {
            return false;
          }
          if (Array.isArray(w.AND)) {
            if (!w.AND.every((sub: any) => matchFileWhere(f, sub))) return false;
          }
          if (Array.isArray(w.OR)) {
            if (!w.OR.some((sub: any) => matchFileWhere(f, sub))) return false;
          }
          if (w.NOT !== undefined) {
            const notList = Array.isArray(w.NOT) ? w.NOT : [w.NOT];
            if (notList.some((sub: any) => matchFileWhere(f, sub))) return false;
          }
          return true;
        };
        const matched = files.filter((f) => matchFileWhere(f, where));
        return take != null ? matched.slice(skip, skip + take) : matched.slice(skip);
      },
      count: async ({ where }: any) => {
        const matched = await db.file.findMany({ where });
        return matched.length;
      },
      create: async ({ data }: any) => {
        const row = {
          id: ids.file++,
          isReadOnly: false,
          isSuperseded: false,
          previewMetaJson: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        files.push(row);
        return row;
      },
      update: async ({ where, data }: any) => {
        const f = files.find((x) => x.id === where.id);
        Object.assign(f, data, { updatedAt: new Date() });
        return f;
      },
      updateMany: async ({ where, data }: any) => {
        let count = 0;
        for (const f of files) {
          if (where.id !== undefined && f.id !== where.id) continue;
          Object.assign(f, data, { updatedAt: new Date() });
          count++;
        }
        return { count };
      },
      delete: async ({ where }: any) => {
        const idx = files.findIndex((x) => x.id === where.id);
        if (idx >= 0) files.splice(idx, 1);
      },
    },
    folder: { findFirst: async () => null },
  };
  const txClient: any = {
    ...db,
    financialAuditLog: {
      create: async ({ data }: any) => {
        const row = { id: ids.audit++, createdAt: new Date(), inTx: true, ...data };
        auditLogs.push(row);
        return row;
      },
    },
  };
  db.$transaction = async (fn: (tx: any) => Promise<any>) => fn(txClient);

  return {
    db: db as PrismaService,
    state: {
      projects,
      costConfigs,
      allocations,
      expenses,
      auditLogs,
      quotations,
      files,
      stockBalances,
      materialPlans,
      materialTxs,
      settlements,
      subcontracts,
      acceptances,
      rawSqlCalls,
    },
  };
}

async function runPhase5aChecks() {
  // Verify route decorators on new controllers
  assert.equal(Reflect.getMetadata(PATH_METADATA, ApprovalsController), "approvals");
  assert.equal(
    Reflect.getMetadata(PATH_METADATA, ProjectsFinancialController),
    "projects",
  );

  const { db, state } = createInMemoryPrisma();
  const mockFileService: IFileService = {
    createFile: async (data, _tok, file, actorUserId) => {
      const created = await (db as any).file.create({
        data: {
          key: `file-${Date.now()}-${Math.random()}`,
          projectId: data.projectId ?? null,
          fileName: data.fileName ?? file?.originalname ?? "export.xlsx",
          originalName: data.originalName ?? data.fileName ?? "export.xlsx",
          mimeType: data.mimeType ?? "application/octet-stream",
          size: file?.size ?? 100,
          url: "https://cdn.example.local/export.xlsx",
          description: data.description ?? null,
          uploadedBy: actorUserId ?? 1,
        },
      });
      return {
        ...created,
        createdAt: created.createdAt.toISOString(),
        updatedAt: created.updatedAt.toISOString(),
      };
    },
  } as IFileService;

  const projectService = new ProjectServices(db, {} as JwtService);
  const overviewService = new ProjectOverviewService(db);
  const quotationService = new ProjectQuotationService(db, mockFileService);
  const materialService = new MaterialService(db);
  const laborService = new LaborService(db);
  const approvalsService = new FinancialApprovalsService(
    db,
    overviewService,
    quotationService,
    materialService,
    laborService,
  );

  // =========================================================================
  // (a) P0.1: Immutable ProjectExpense ledger (void + reversal = 0 net impact)
  // =========================================================================
  const manualPaid = await overviewService.createExpense(
    10,
    {
      allocationId: 1,
      amount: 20_000_000,
      subtotalNet: 20_000_000,
      vatAmount: 1_600_000,
      status: "PAID",
      spentDate: "2026-09-01",
      description: "Chi phí đổ bê tông thủ công",
    },
    2, // PM (below 50M threshold)
  );
  assert.equal(manualPaid.subtotalNet, 20_000_000);
  assert.equal(manualPaid.vatAmount, 1_600_000);
  assert.equal(manualPaid.entryType, "NORMAL");

  // PAID expense cannot be edited or deleted directly
  await assert.rejects(
    () => overviewService.updateExpense(manualPaid.id, { amount: 25_000_000 }, 2),
    ConflictException,
  );
  await assert.rejects(
    () => overviewService.deleteExpense(manualPaid.id, 2),
    ConflictException,
  );

  // Void + Reversal
  const voidRes = await overviewService.voidExpense(
    10,
    manualPaid.id,
    "Nhập nhầm chứng từ",
    2,
  );
  assert.equal(voidRes.voidedExpense.status, "VOIDED");
  assert.equal(voidRes.voidedExpense.voidReason, "Nhập nhầm chứng từ");
  assert.equal(voidRes.reversalExpense.entryType, "REVERSAL");
  assert.equal(voidRes.reversalExpense.status, "VOIDED");
  assert.equal(voidRes.reversalExpense.amount, -20_000_000);
  assert.equal(voidRes.reversalExpense.subtotalNet, -20_000_000);
  assert.equal(voidRes.reversalExpense.vatAmount, -1_600_000);
  assert.equal(voidRes.reversalExpense.reversedExpenseId, manualPaid.id);

  // Canonical active-expense filter nets voided + reversal pair to 0
  const budgetAfterVoid = computeBudgetSummary(
    1_000_000_000,
    state.allocations,
    state.expenses,
  );
  assert.equal(budgetAfterVoid.disbursedTotal, 0);
  assert.equal(budgetAfterVoid.disbursedVatTotal, 0);
  const pnlAfterVoid = await overviewService.getProjectPnl(10, 2);
  assert.equal(pnlAfterVoid.actualCost, 0);
  assert.equal(pnlAfterVoid.actualVatTotal, 0);
  assert.deepEqual(computeExpenseBreakdownBySource(state.expenses), {
    manual: 0,
    material: 0,
    labor: 0,
    subcontractor: 0,
  });
  assert.ok(
    state.auditLogs.some(
      (l) => l.entityType === "PROJECT_EXPENSE" && l.action === "VOID",
    ),
  );

  // =========================================================================
  // (b) P0.2: Net Pre-VAT consistency across Baseline, Materials MWA, & P&L
  // =========================================================================
  const landed = computePurchaseLandedCosts({
    items: [
      { quantity: 10, unitCost: 1_000_000 }, // 10M
      { quantity: 20, unitCost: 1_000_000 }, // 20M
    ],
    vatPct: 10, // VAT = 3M (MUST NOT inflate landedUnitCosts!)
    freightCost: 3_000_000, // Freight = 3M -> netTotal = 33M -> landed unit cost = 1.1M
  });
  assert.equal(landed.subtotalAmount, 30_000_000);
  assert.equal(landed.vatAmount, 3_000_000);
  assert.equal(landed.netTotal, 33_000_000);
  assert.equal(landed.totalAmount, 36_000_000);
  assert.deepEqual(landed.landedUnitCosts, [1_100_000, 1_100_000]);

  // Quotation applyBaseline sets Project.contractValue = pre-VAT subtotalBeforeVat
  const q1 = await quotationService.createQuotation(
    10,
    {
      title: "Báo giá chuẩn Phase 5A",
      pricingMode: "UNIT_RATE",
      overheadPct: 0,
      contingencyPct: 0,
      profitPct: 10,
      vatPct: 8,
      sections: [
        {
          code: "I",
          title: "Kết cấu",
          budgetCategoryCode: "STRUCTURE",
          items: [
            {
              code: "A1",
              name: "Đổ bê tông",
              unit: "m3",
              quantity: 100,
              unitPrice: 1_000_000,
            },
          ],
        },
      ],
    },
    3, // QS can create BOQ!
  );
  // direct=100M, profit=10M -> subtotalBeforeVat=110M, vat=8.8M, grandTotal=118.8M
  assert.equal(q1.subtotalBeforeVat, 110_000_000);
  assert.equal(q1.vatAmount, 8_800_000);
  assert.equal(q1.grandTotal, 118_800_000);
  assert.equal(q1.needsDirectorApproval, true);

  // =========================================================================
  // (c) P0.3: Config lock + approvalRequiredAbove across all 5 surfaces
  // =========================================================================
  // Non-ADMIN (PM) cannot edit ProjectCostConfig or apply profile
  await assert.rejects(
    () =>
      quotationService.updateCostConfig(
        10,
        { approvalRequiredAbove: 999_999_999 },
        2,
      ),
    ForbiddenException,
  );
  await assert.rejects(
    () => quotationService.applyCostConfigProfile(10, "ME_INTERIOR", 2),
    ForbiddenException,
  );

  // Surface 1: Quotation approval >= 50M blocked for PM with DIRECTOR_APPROVAL_REQUIRED
  await assert.rejects(
    () => quotationService.updateQuotationStatus(q1.id, "APPROVED", 2),
    (err: any) => {
      assert.ok(err instanceof ForbiddenException);
      assert.equal((err.getResponse() as any)?.code, "DIRECTOR_APPROVAL_REQUIRED");
      return true;
    },
  );
  // Director (ADMIN) approves q1 -> then applyBaseline sets net contractValue
  await quotationService.updateQuotationStatus(q1.id, "APPROVED", 1);
  const applied = await quotationService.applyBaseline(q1.id, {}, 2);
  assert.equal(applied.project.contractValue, 110_000_000); // pre-VAT!
  assert.equal(applied.project.contractValueVat, 8_800_000);
  assert.equal(applied.project.contractValueGross, 118_800_000);
  assert.equal(applied.project.budget, 100_000_000);

  // Surface 2: Expense >= 50M blocked for PM/Accountant on create & update
  await assert.rejects(
    () =>
      overviewService.createExpense(
        10,
        {
          allocationId: 1,
          amount: 60_000_000,
          status: "APPROVED",
          spentDate: "2026-09-02",
        },
        4, // Accountant
      ),
    (err: any) =>
      err instanceof ForbiddenException &&
      (err.getResponse() as any)?.code === "DIRECTOR_APPROVAL_REQUIRED",
  );
  const bigDraftExp = await overviewService.createExpense(
    10,
    {
      allocationId: 1,
      amount: 60_000_000,
      vatAmount: 4_800_000,
      status: "DRAFT",
      spentDate: "2026-09-02",
    },
    4,
  );
  assert.equal(bigDraftExp.needsDirectorApproval, true);
  await assert.rejects(
    () => overviewService.updateExpense(bigDraftExp.id, { status: "PAID" }, 2),
    (err: any) =>
      err instanceof ForbiddenException &&
      (err.getResponse() as any)?.code === "DIRECTOR_APPROVAL_REQUIRED",
  );

  // Surface 3: MaterialTransaction post >= 50M blocked for PM
  const bigMatTx = await materialService.createTransaction(
    10,
    {
      type: "PURCHASE_IMPORT",
      transactionDate: "2026-09-03",
      vatPct: 10,
      freightCost: 2_000_000,
      items: [
        { materialId: 20, quantity: 4, unitCost: 15_000_000 }, // 60M + 2M freight = 62M net, 6M VAT
        { materialId: 5, quantity: 2, unitCost: 1_500_000 }, // 3M -> total net = 65M
      ],
    },
    2,
  );
  assert.equal(bigMatTx.needsDirectorApproval, true);
  assert.equal(bigMatTx.netAmount, 65_000_000);
  assert.equal(bigMatTx.vatAmount, 6_300_000);
  await assert.rejects(
    () => materialService.postTransaction(bigMatTx.id, 2),
    (err: any) =>
      err instanceof ForbiddenException &&
      (err.getResponse() as any)?.code === "DIRECTOR_APPROVAL_REQUIRED",
  );

  // Director posts bigMatTx -> check FOR UPDATE sorted order (materialId 5 before 20!) & pre-VAT expense
  state.rawSqlCalls.length = 0;
  const postedMatTx = await materialService.postTransaction(bigMatTx.id, 1);
  assert.equal(postedMatTx.status, "POSTED");
  const stockLockCalls = state.rawSqlCalls.filter((c) =>
    c.sql.includes("FROM StockBalance") && c.sql.includes("FOR UPDATE"),
  );
  assert.equal(stockLockCalls.length, 2);
  assert.equal(stockLockCalls[0].values[1], 5); // sorted ascending: 5 before 20
  assert.equal(stockLockCalls[1].values[1], 20);

  const autoPurchaseExp = state.expenses.find(
    (e) =>
      e.sourceType === "MATERIAL_PURCHASE" &&
      e.sourceRefId === bigMatTx.id &&
      e.entryType === "NORMAL",
  );
  assert.ok(autoPurchaseExp);
  assert.equal(autoPurchaseExp.amount, 65_000_000); // pre-VAT net (63M goods + 2M freight)
  assert.equal(autoPurchaseExp.subtotalNet, 65_000_000);
  assert.equal(autoPurchaseExp.vatAmount, 6_300_000); // VAT stored separately!

  // P&L uses pre-VAT net AC (65M) and exposes VAT separately (6.3M)
  const pnlWithPurchase = await overviewService.getProjectPnl(10, 4); // Accountant can view P&L
  assert.equal(pnlWithPurchase.actualCost, 65_000_000);
  assert.equal(pnlWithPurchase.actualVatTotal, 6_300_000);
  assert.equal(pnlWithPurchase.contractValue, 110_000_000);
  assert.equal(pnlWithPurchase.contractValueVat, 8_800_000);
  assert.equal(pnlWithPurchase.contractValueGross, 118_800_000);

  // Cancel postedMatTx -> voids+reverses expense (NO hard delete!)
  await materialService.cancelTransaction(bigMatTx.id, 1);
  assert.equal(autoPurchaseExp.status, "VOIDED");
  const matReversal = state.expenses.find(
    (e) =>
      e.sourceType === "MATERIAL_PURCHASE" &&
      e.sourceRefId === bigMatTx.id &&
      e.entryType === "REVERSAL",
  );
  assert.ok(matReversal);
  assert.equal(matReversal.subtotalNet, -65_000_000);
  assert.equal(matReversal.vatAmount, -6_300_000);
  assert.equal((await overviewService.getProjectPnl(10, 1)).actualCost, 0);

  // Surface 4: LaborSettlement >= 50M blocked for PM with DIRECTOR_APPROVAL_REQUIRED
  // Seed a 60M settlement directly and test approval + cancellation void/reversal
  const bigStl = await (db as any).laborSettlement.create({
    data: {
      code: "STL-BIG-01",
      projectId: 10,
      allocationId: 2,
      settlementType: "DAILY_WAGE",
      periodStart: new Date("2026-09-01"),
      periodEnd: new Date("2026-09-30"),
      totalWorkUnits: 120,
      totalAmount: 60_000_000,
      status: "DRAFT",
      createdBy: 2,
    },
  });
  await assert.rejects(
    () => laborService.updateSettlementStatus(bigStl.id, "APPROVED", 2),
    (err: any) =>
      err instanceof ForbiddenException &&
      (err.getResponse() as any)?.code === "DIRECTOR_APPROVAL_REQUIRED",
  );
  const approvedStl = await laborService.updateSettlementStatus(
    bigStl.id,
    "APPROVED",
    1,
  );
  assert.equal(approvedStl.needsDirectorApproval, true);
  await laborService.updateSettlementStatus(bigStl.id, "CANCELLED", 1);
  const stlReversal = state.expenses.find(
    (e) =>
      e.sourceType === "LABOR_TIMESHEET" &&
      e.sourceRefId === bigStl.id &&
      e.entryType === "REVERSAL",
  );
  assert.ok(stlReversal);
  assert.equal(stlReversal.subtotalNet, -60_000_000);

  // Surface 5: SubcontractAcceptance >= 50M blocked for PM with DIRECTOR_APPROVAL_REQUIRED
  const sub = await laborService.createSubcontract(
    10,
    {
      subcontractorName: "Đội khoán A",
      scopeTitle: "Xây tô tầng 1-3",
      allocationId: 2,
      pricingType: "LUMP_SUM",
      contractValue: 200_000_000,
      retentionPct: 5,
    },
    2,
  );
  const bigAcc = await laborService.createAcceptance(
    sub.id,
    { acceptanceDate: "2026-09-10", acceptedPct: 30 }, // gross=60M, netPayable=57M
    2,
  );
  assert.equal(bigAcc.needsDirectorApproval, true);
  await assert.rejects(
    () => laborService.updateAcceptanceStatus(bigAcc.id, "APPROVED", 2),
    (err: any) =>
      err instanceof ForbiddenException &&
      (err.getResponse() as any)?.code === "DIRECTOR_APPROVAL_REQUIRED",
  );

  // Pending Approvals API returns pending Expense & Acceptance & decides cleanly
  const pendingAll = await approvalsService.listPendingApprovals(null, 1);
  assert.ok(pendingAll.items.some((i) => i.entityType === "EXPENSE" && i.entityId === bigDraftExp.id));
  assert.ok(
    pendingAll.items.some(
      (i) => i.entityType === "SUBCONTRACT_ACCEPTANCE" && i.entityId === bigAcc.id,
    ),
  );
  // PM blocked from approving bigAcc via unified decision API
  await assert.rejects(
    () =>
      approvalsService.decideApproval(
        10,
        "SUBCONTRACT_ACCEPTANCE",
        bigAcc.id,
        { action: "APPROVE" },
        2,
      ),
    (err: any) =>
      err instanceof ForbiddenException &&
      (err.getResponse() as any)?.code === "DIRECTOR_APPROVAL_REQUIRED",
  );
  // Director approves via unified decision API
  const decisionRes = await approvalsService.decideApproval(
    10,
    "SUBCONTRACT_ACCEPTANCE",
    bigAcc.id,
    { action: "APPROVE", reason: "Đạt khối lượng nghiệm thu" },
    1,
  );
  assert.equal(decisionRes.status, "APPROVED");

  // =========================================================================
  // (d) P0.4: Granular Financial RBAC (SITE_ENGINEER denial & field stripping)
  // =========================================================================
  await assert.rejects(
    () => quotationService.listQuotations(10, 5),
    ForbiddenException,
  );
  await assert.rejects(
    () => quotationService.getQuotation(q1.id, 5),
    ForbiddenException,
  );
  await assert.rejects(
    () => overviewService.getProjectPnl(10, 5),
    ForbiddenException,
  );
  await assert.rejects(
    () => approvalsService.listPendingApprovals(10, 5),
    ForbiddenException,
  );

  // Project detail & overview & portfolio-summary strip contractValue/VAT/gross/margin for SITE_ENGINEER
  const siteProject = await projectService.getProject(10, 5);
  assert.equal(siteProject.financialPermissions?.projectRole, "SITE_ENGINEER");
  assert.equal("contractValue" in siteProject, false);
  assert.equal("contractValueVat" in siteProject, false);
  assert.equal("contractValueGross" in siteProject, false);

  const siteOverview = await overviewService.getProjectOverview(10, 5);
  assert.equal("contractValue" in siteOverview.project, false);
  assert.equal("targetMargin" in siteOverview.quotationSummary, false);
  assert.equal("projectedMargin" in siteOverview.pnlSnapshot, false);

  const sitePortfolio = await overviewService.getPortfolioSummary(5);
  assert.equal("totalContractValue" in sitePortfolio.kpis, false);
  assert.equal("totalProjectedMargin" in sitePortfolio.kpis, false);
  assert.equal("contractValue" in sitePortfolio.projects[0], false);
  assert.equal("projectedMargin" in sitePortfolio.projects[0], false);

  // SITE_ENGINEER still accesses attendance & draft material issue
  const att = await laborService.upsertAttendance(
    10,
    { assignmentId: 1, workDate: "2026-09-12", status: "PRESENT" },
    5,
  );
  assert.equal(att.data.length, 1);
  const draftIssue = await materialService.createTransaction(
    10,
    {
      type: "SITE_ISSUE",
      transactionDate: "2026-09-12",
      items: [{ materialId: 5, quantity: 1 }],
    },
    5,
  );
  assert.equal(draftIssue.status, "DRAFT");

  // QS can edit material plans & BOQ, but cannot approve or edit cost config
  const plan = await materialService.upsertProjectMaterialPlan(
    10,
    { materialId: 5, plannedQty: 100, plannedUnitPrice: 1_500_000 },
    3,
  );
  assert.equal(plan.plannedQty, 100);
  await assert.rejects(
    () => overviewService.createExpense(10, { allocationId: 1, amount: 1_000_000, spentDate: "2026-09-12" }, 3),
    ForbiddenException,
  );

  // PM can manage memberRoles
  const updatedRolesProject = await projectService.updateProjectMemberRoles(
    10,
    { memberRoles: { "3": "QS", "4": "ACCOUNTANT", "5": "SITE_ENGINEER" } },
    2,
  );
  assert.equal(updatedRolesProject.memberRoles?.["3"], "QS");
  assert.equal(updatedRolesProject.financialPermissions?.projectRole, "PM");

  // =========================================================================
  // (e) P0.5: materialCostPolicy lock + ADJUSTMENT expense posting & reversal
  // =========================================================================
  // First seed stock via a POSTED ADJUSTMENT (+10 units @ 2M = +20M stock -> -20M credit expense)
  const adjGainTx = await materialService.createTransaction(
    10,
    {
      type: "ADJUSTMENT",
      transactionDate: "2026-09-15",
      postImmediately: true,
      items: [{ materialId: 5, quantity: 10, unitCost: 2_000_000 }],
    },
    2,
  );
  assert.equal(adjGainTx.status, "POSTED");

  // Now a POSTED MaterialTransaction exists -> changing materialCostPolicy MUST fail 409 MATERIAL_POLICY_LOCKED
  await assert.rejects(
    () =>
      quotationService.updateCostConfig(
        10,
        { materialCostPolicy: "ON_SITE_ISSUE" },
        1,
      ),
    (err: any) =>
      err instanceof ConflictException &&
      (err.getResponse() as any)?.code === "MATERIAL_POLICY_LOCKED",
  );

  // Negative ADJUSTMENT (loss of 2 units @ 2M = 4M loss -> +4M MATERIAL_ADJUSTMENT expense)
  const adjLossTx = await materialService.createTransaction(
    10,
    {
      type: "ADJUSTMENT",
      transactionDate: "2026-09-16",
      postImmediately: true,
      items: [{ materialId: 5, quantity: -2 }],
    },
    2,
  );
  const adjLossExp = state.expenses.find(
    (e) =>
      e.sourceType === "MATERIAL_ADJUSTMENT" &&
      e.sourceRefId === adjLossTx.id &&
      e.entryType === "NORMAL",
  );
  assert.ok(adjLossExp);
  assert.equal(adjLossExp.amount, 4_000_000);
  assert.equal(adjLossExp.subtotalNet, 4_000_000);

  // Cancelling adjLossTx voids & reverses the MATERIAL_ADJUSTMENT expense
  await materialService.cancelTransaction(adjLossTx.id, 2);
  assert.equal(adjLossExp.status, "VOIDED");
  const adjLossRev = state.expenses.find(
    (e) =>
      e.sourceType === "MATERIAL_ADJUSTMENT" &&
      e.sourceRefId === adjLossTx.id &&
      e.entryType === "REVERSAL",
  );
  assert.ok(adjLossRev);
  assert.equal(adjLossRev.subtotalNet, -4_000_000);

  // =========================================================================
  // (f) ONLYOFFICE Mode A: Formula Excel Export + Read-Only canEdit:false + BOQ Import
  // =========================================================================
  const draftQ = await quotationService.createQuotation(
    10,
    {
      title: "Báo giá Mode A",
      pricingMode: "DETAILED_BREAKDOWN",
      overheadPct: 5,
      contingencyPct: 5,
      profitPct: 10,
      vatPct: 8,
      sections: [
        {
          code: "I",
          title: "Phần thô",
          budgetCategoryCode: "STRUCTURE",
          items: [
            {
              code: "A1",
              name: "Bê tông M250",
              unit: "m3",
              quantity: 10,
              materialUnitPrice: 1_200_000,
              laborUnitPrice: 300_000,
              machineUnitPrice: 100_000,
            },
          ],
        },
      ],
    },
    3, // QS
  );

  // 1. Real Excel formulas in exported workbook
  const xlsxBuf = await buildQuotationWorkbookBuffer({
    project: {
      name: "Dự án Phase 5A",
      projectCode: "P5A-01",
      location: "TP.HCM",
      currency: "VND",
    },
    quotation: draftQ,
  });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(xlsxBuf as any);
  const ws = wb.getWorksheet("Báo giá")!;
  // Row 10 = Section I header; Row 11 = item 1 (DETAILED: E=qty, F=mat, G=lab, H=mach, I=unitPrice, J=lineTotal)
  const secVal: any = ws.getCell("J10").value;
  assert.equal(secVal.formula, "SUM(J11:J11)");
  const unitPriceVal: any = ws.getCell("I11").value;
  assert.equal(unitPriceVal.formula, "F11+G11+H11");
  const lineTotalVal: any = ws.getCell("J11").value;
  assert.equal(lineTotalVal.formula, "E11*I11");
  // Summary formulas (rows 13..19): direct, overhead, contingency, profit, subtotal, vat, grandTotal
  assert.equal((ws.getCell("J13").value as any).formula, "SUM(J10)");
  assert.equal((ws.getCell("J18").value as any).formula, "ROUND(J17*8/100,2)");
  assert.equal((ws.getCell("J19").value as any).formula, "J17+J18");

  // 2. Export marks file read-only & second export supersedes prior file
  const exp1 = await quotationService.exportQuotationExcel(draftQ.id, 3);
  const file1 = state.files.find((f) => f.id === exp1.fileId);
  assert.equal(file1.isReadOnly, true);
  assert.equal(file1.isSuperseded, false);

  const exp2 = await quotationService.exportQuotationExcel(draftQ.id, 3);
  assert.equal(file1.isSuperseded, true);
  const file2 = state.files.find((f) => f.id === exp2.fileId);
  assert.equal(file2.isReadOnly, true);
  assert.equal(file2.isSuperseded, false);

  // 3. OnlyOfficeService enforces canEdit: false on quotation export even for ADMIN
  process.env.ONLYOFFICE_PUBLIC_URL = "https://oo.example.local";
  process.env.ONLYOFFICE_INTERNAL_URL = "http://oo:80";
  process.env.ONLYOFFICE_BACKEND_URL = "http://api:3000";
  process.env.ONLYOFFICE_JWT_SECRET = "test-onlyoffice-secret-phase5a-123456";
  // Override file url to external https so getEditorConfig skips local disk statSync,
  // AND also test non-external read-only via mock check: wait — for external URL, canEdit is false anyway;
  // let's also verify isQuotationExportOrReadOnlyFile directly by making a real temp local file!
  const { writeFileSync, mkdirSync, unlinkSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const uploadsDir = resolve(process.cwd(), "uploads");
  mkdirSync(uploadsDir, { recursive: true });
  const tmpFileName = `phase5a_check_${Date.now()}.xlsx`;
  const tmpAbs = resolve(uploadsDir, tmpFileName);
  writeFileSync(tmpAbs, xlsxBuf);
  try {
    file2.url = `/uploads/${tmpFileName}`;
    const ooService = new OnlyOfficeService(db);
    const editorCfg = await ooService.getEditorConfig(file2.id, 1, "vi");
    assert.equal(editorCfg.configured, true);
    assert.equal(editorCfg.canEdit, false);
    assert.equal((editorCfg.config as any).document.permissions.edit, false);
    assert.equal((editorCfg.config as any).editorConfig.mode, "view");
  } finally {
    unlinkSync(tmpAbs);
  }

  // 4. BOQ import-items: APPEND & REPLACE + reject APPROVED/applied
  const appended = await quotationService.importQuotationItems(
    10,
    draftQ.id,
    {
      mode: "APPEND",
      sections: [
        {
          code: "II",
          title: "Trọn gói diện tích",
          pricingMode: "AREA_PACKAGE",
          budgetCategoryCode: "FINISHING",
          items: [
            {
              name: "Sàn tầng 1",
              unit: "m2",
              quantity: 100,
              areaFactor: 0.5,
              unitPrice: 5_000_000,
            },
          ],
        },
      ],
    },
    3, // QS
  );
  assert.equal(appended.sections.length, 2);
  // 10 * 1.6M = 16M + 100 * 0.5 * 5M = 250M => 266M
  assert.equal(appended.directCostTotal, 266_000_000);

  const replaced = await quotationService.importQuotationItems(
    10,
    draftQ.id,
    {
      mode: "REPLACE",
      sections: [
        {
          code: "I",
          title: "Đơn giá trọn hạng mục",
          pricingMode: "UNIT_RATE",
          items: [{ name: "Lắp đèn", unit: "bộ", quantity: 20, unitPrice: 500_000 }],
        },
      ],
    },
    3,
  );
  assert.equal(replaced.sections.length, 1);
  assert.equal(replaced.directCostTotal, 10_000_000);
  assert.ok(
    state.auditLogs.some(
      (l) =>
        l.entityType === "PROJECT_QUOTATION" && l.action === "IMPORT_ITEMS",
    ),
  );

  // Reject import-items on APPROVED / applied quotation q1
  await assert.rejects(
    () =>
      quotationService.importQuotationItems(
        10,
        q1.id,
        {
          mode: "REPLACE",
          sections: [
            {
              code: "I",
              title: "Blocked",
              items: [{ name: "X", unit: "m", quantity: 1, unitPrice: 100 }],
            },
          ],
        },
        1,
      ),
    ConflictException,
  );

  // =========================================================================
  // (g) QC Regression Suite: All 9 Phase 5A Hardening Defects
  // =========================================================================

  // --- Fix 1: Member-role privilege escalation ---
  // Reject assigning DIRECTOR via memberRoles
  await assert.rejects(
    () =>
      projectService.updateProjectMemberRoles(
        10,
        { memberRoles: { "3": "DIRECTOR" as any } },
        1,
      ),
    BadRequestException,
  );
  // Promote user 4 to PM (added to managerIds), then demote back to SITE_ENGINEER (removed from managerIds)
  const promotedProj = await projectService.updateProjectMemberRoles(
    10,
    { memberRoles: { "3": "QS", "4": "PM", "5": "SITE_ENGINEER" } },
    1,
  );
  assert.ok((promotedProj.managerIds as number[]).includes(4));
  const demotedProj = await projectService.updateProjectMemberRoles(
    10,
    { memberRoles: { "3": "QS", "4": "SITE_ENGINEER", "5": "SITE_ENGINEER" } },
    1,
  );
  assert.equal((demotedProj.managerIds as number[]).includes(4), false);
  assert.ok((demotedProj.participantIds as number[]).includes(4));
  // Demoted user 4 cannot re-elevate themselves
  await assert.rejects(
    () =>
      projectService.updateProjectMemberRoles(
        10,
        { memberRoles: { "4": "PM" } },
        4,
      ),
    ForbiddenException,
  );
  // Even if legacy data had user 4 still in managerIds while memberRoles says QS, assertProjectFinancialRole blocks manage
  state.projects.get(10)!.managerIds = [2, 4];
  state.projects.get(10)!.memberRoles = { "3": "QS", "4": "QS", "5": "SITE_ENGINEER" };
  await assert.rejects(
    () =>
      projectService.updateProjectPermissions(
        10,
        { memberRoles: { "4": "PM" } },
        4,
      ),
    ForbiddenException,
  );
  // Restore clean role map for remaining checks
  await projectService.updateProjectMemberRoles(
    10,
    { memberRoles: { "3": "QS", "4": "ACCOUNTANT", "5": "SITE_ENGINEER" } },
    1,
  );
  assert.equal((state.projects.get(10)!.managerIds as number[]).includes(4), false);

  // --- Fix 2: Portfolio EVM (cpi/eac + EVM alerts) hidden from SITE_ENGINEER ---
  // Create a PAID expense > EV (progress=50%, budget=100M -> EV=50M; spend 80M -> CPI=0.625 < 0.9 -> EVM alert!)
  const evmTriggerExp = await overviewService.createExpense(
    10,
    {
      allocationId: 1,
      amount: 80_000_000,
      status: "PAID",
      spentDate: "2026-09-18",
      description: "Trigger EVM CPI alert",
    },
    1, // Director
  );
  const pmPortfolio = await overviewService.getPortfolioSummary(2);
  assert.ok(pmPortfolio.projects[0].cpi != null && pmPortfolio.projects[0].cpi < 0.9);
  assert.ok(pmPortfolio.projects[0].eac != null);
  assert.ok(pmPortfolio.alerts.some((a) => a.category === "EVM" && a.projectId === 10));

  const sitePortfolioEvm = await overviewService.getPortfolioSummary(5);
  assert.equal("cpi" in sitePortfolioEvm.projects[0], false);
  assert.equal("eac" in sitePortfolioEvm.projects[0], false);
  assert.equal(
    sitePortfolioEvm.alerts.some((a) => a.category === "EVM" && a.projectId === 10),
    false,
  );
  // Clean up EVM trigger expense via Director void
  await overviewService.voidExpense(10, evmTriggerExp.id, "Cleanup EVM test", 1);

  // --- Fix 3: deleteExpense strictly DRAFT-only + transactional audit log ---
  const smallDraft = await overviewService.createExpense(
    10,
    {
      allocationId: 1,
      amount: 5_000_000,
      status: "DRAFT",
      spentDate: "2026-09-19",
      description: "Draft to delete",
    },
    2,
  );
  const deletedDraft = await overviewService.deleteExpense(smallDraft.id, 2);
  assert.equal(deletedDraft.deleted, true);

  const smallApproved = await overviewService.createExpense(
    10,
    {
      allocationId: 1,
      amount: 10_000_000,
      status: "APPROVED",
      spentDate: "2026-09-19",
      description: "Approved must not hard-delete",
    },
    2,
  );
  await assert.rejects(
    () => overviewService.deleteExpense(smallApproved.id, 1),
    ConflictException,
  );
  assert.ok(state.expenses.some((e) => e.id === smallApproved.id));

  // --- Fix 4: updateExpense & voidExpense threshold bypass on APPROVED expenses ---
  const bigApprovedExp = await overviewService.createExpense(
    10,
    {
      allocationId: 1,
      amount: 60_000_000,
      status: "APPROVED",
      spentDate: "2026-09-20",
      description: "Above-threshold approved expense",
    },
    1, // Director
  );
  // PM cannot downgrade APPROVED >= 50M to DRAFT
  await assert.rejects(
    () => overviewService.updateExpense(bigApprovedExp.id, { status: "DRAFT" }, 2),
    (err: any) =>
      err instanceof ForbiddenException &&
      (err.getResponse() as any)?.code === "DIRECTOR_APPROVAL_REQUIRED",
  );
  // PM cannot lower amount of APPROVED >= 50M to 1 to bypass threshold
  await assert.rejects(
    () => overviewService.updateExpense(bigApprovedExp.id, { amount: 1, subtotalNet: 1 }, 2),
    (err: any) =>
      err instanceof ForbiddenException &&
      (err.getResponse() as any)?.code === "DIRECTOR_APPROVAL_REQUIRED",
  );
  // PM cannot void APPROVED >= 50M
  await assert.rejects(
    () => overviewService.voidExpense(10, bigApprovedExp.id, "PM void attempt", 2),
    (err: any) =>
      err instanceof ForbiddenException &&
      (err.getResponse() as any)?.code === "DIRECTOR_APPROVAL_REQUIRED",
  );
  // Director CAN void it
  await overviewService.voidExpense(10, bigApprovedExp.id, "Director void approved", 1);

  // --- Fix 5: cancelTransaction enforces Director threshold on POSTED transactions ---
  const bigPostedMatTx = await materialService.createTransaction(
    10,
    {
      type: "PURCHASE_IMPORT",
      transactionDate: "2026-09-21",
      postImmediately: true,
      items: [{ materialId: 20, quantity: 4, unitCost: 15_000_000 }], // 60M >= 50M
    },
    1, // Director posts
  );
  assert.equal(bigPostedMatTx.status, "POSTED");
  // PM cannot cancel POSTED >= 50M directly
  await assert.rejects(
    () => materialService.cancelTransaction(bigPostedMatTx.id, 2),
    (err: any) =>
      err instanceof ForbiddenException &&
      (err.getResponse() as any)?.code === "DIRECTOR_APPROVAL_REQUIRED",
  );
  // PM cannot cancel POSTED >= 50M via unified approvals REJECT
  await assert.rejects(
    () =>
      approvalsService.decideApproval(
        10,
        "MATERIAL_TRANSACTION",
        bigPostedMatTx.id,
        { action: "REJECT", reason: "Try bypass via approvals" },
        2,
      ),
    (err: any) =>
      err instanceof ForbiddenException &&
      (err.getResponse() as any)?.code === "DIRECTOR_APPROVAL_REQUIRED",
  );
  // Director CAN reject/cancel via approvals
  const dirRejectMat = await approvalsService.decideApproval(
    10,
    "MATERIAL_TRANSACTION",
    bigPostedMatTx.id,
    { action: "REJECT", reason: "Director cancel posted tx" },
    1,
  );
  assert.equal(dirRejectMat.status, "CANCELLED");

  // --- Fix 6: Concurrent voidExpense prevents duplicate REVERSAL rows ---
  const raceExp = await overviewService.createExpense(
    10,
    {
      allocationId: 1,
      amount: 12_000_000,
      status: "PAID",
      spentDate: "2026-09-22",
      description: "Race void expense",
    },
    2,
  );
  const raceResults = await Promise.allSettled([
    overviewService.voidExpense(10, raceExp.id, "Race void 1", 2),
    overviewService.voidExpense(10, raceExp.id, "Race void 2", 2),
  ]);
  const fulfilledCount = raceResults.filter((r) => r.status === "fulfilled").length;
  const rejectedResults = raceResults.filter(
    (r): r is PromiseRejectedResult => r.status === "rejected",
  );
  assert.equal(fulfilledCount, 1);
  assert.equal(rejectedResults.length, 1);
  assert.ok(rejectedResults[0].reason instanceof ConflictException);
  const raceReversals = state.expenses.filter(
    (e) => e.reversedExpenseId === raceExp.id && e.entryType === "REVERSAL",
  );
  assert.equal(raceReversals.length, 1);

  // --- Fix 7: ADJUSTMENT cancel restores avgUnitCost when negative adj drained qty to 0 ---
  const seedMat20 = await materialService.createTransaction(
    10,
    {
      type: "ADJUSTMENT",
      transactionDate: "2026-09-23",
      postImmediately: true,
      items: [{ materialId: 20, quantity: 5, unitCost: 15_000_000 }], // 75M
    },
    1,
  );
  assert.equal(seedMat20.status, "POSTED");
  const balAfterSeed = state.stockBalances.find(
    (b) => b.locationId === 100 && b.materialId === 20,
  );
  assert.equal(balAfterSeed.qtyOnHand, 5);
  assert.equal(balAfterSeed.avgUnitCost, 15_000_000);

  const drainMat20 = await materialService.createTransaction(
    10,
    {
      type: "ADJUSTMENT",
      transactionDate: "2026-09-24",
      postImmediately: true,
      items: [{ materialId: 20, quantity: -5 }], // drains qtyOnHand -> 0, avgUnitCost -> 0
    },
    1,
  );
  assert.equal(balAfterSeed.qtyOnHand, 0);
  assert.equal(balAfterSeed.avgUnitCost, 0);

  await materialService.cancelTransaction(drainMat20.id, 1);
  assert.equal(balAfterSeed.qtyOnHand, 5);
  assert.equal(balAfterSeed.avgUnitCost, 15_000_000);

  // --- Fix 8: Transactional FinancialAuditLog writes across all 5 services ---
  // Exercise remaining audit paths: updateCostConfig, applyCostConfigProfile (same policy), updateQuotation, deleteQuotation, createSettlement
  await quotationService.updateCostConfig(10, { defaultVatPct: 10 }, 1);
  await quotationService.applyCostConfigProfile(10, "CUSTOM", 1);
  const tempQ = await quotationService.createQuotation(
    10,
    {
      title: "Temp Quotation for Audit Tx Check",
      pricingMode: "UNIT_RATE",
      sections: [
        {
          code: "I",
          title: "Temp",
          items: [{ name: "Item 1", unit: "m", quantity: 2, unitPrice: 100_000 }],
        },
      ],
    },
    3,
  );
  await quotationService.updateQuotation(tempQ.id, { title: "Temp Updated" }, 3);
  await quotationService.deleteQuotation(tempQ.id, 2);
  await laborService.createSettlement(
    10,
    {
      allocationId: 2,
      settlementType: "DAILY_WAGE",
      periodStart: "2026-09-01",
      periodEnd: "2026-09-30",
    },
    2,
  );
  assert.ok(state.auditLogs.length > 0);
  const nonTxAudits = state.auditLogs.filter((l) => l.inTx !== true);
  assert.equal(
    nonTxAudits.length,
    0,
    `Expected all FinancialAuditLog writes to be inside $transaction, found non-tx: ${JSON.stringify(nonTxAudits)}`,
  );

  // --- Fix 9: Quotation export file RBAC & read-only protection ---
  const fileService = new FileService(db, {} as JwtService);
  const normalProjectFile = await (db as any).file.create({
    data: {
      key: `normal-${Date.now()}`,
      projectId: 10,
      fileName: "site-photo.png",
      originalName: "site-photo.png",
      mimeType: "image/png",
      size: 1024,
      url: "https://cdn.example.local/site-photo.png",
      uploadedBy: 2,
      isReadOnly: false,
      isSuperseded: false,
    },
  });
  // SITE_ENGINEER (5): listing hides quotation export file2, shows normalProjectFile
  const siteFiles = await fileService.getFiles({ projectId: 10 }, 5);
  assert.equal(
    siteFiles.data.some((f) => f.id === normalProjectFile.id),
    true,
  );
  assert.equal(
    siteFiles.data.some((f) => f.id === file2.id),
    false,
  );
  // QS (3): listing includes quotation export file2
  const qsFiles = await fileService.getFiles({ projectId: 10 }, 3);
  assert.equal(
    qsFiles.data.some((f) => f.id === file2.id),
    true,
  );
  // SITE_ENGINEER (5): denied (403) on getFile, prepareFileDownload, and OnlyOffice getEditorConfig
  await assert.rejects(() => fileService.getFile(file2.id, 5), ForbiddenException);
  await assert.rejects(
    () => fileService.prepareFileDownload(file2.id, 5),
    ForbiddenException,
  );
  const ooServiceCheck = new OnlyOfficeService(db);
  await assert.rejects(
    () => ooServiceCheck.getEditorConfig(file2.id, 5, "vi"),
    ForbiddenException,
  );
  // QS (3) CAN read & prepare download of quotation export file2
  const qsFileRead = await fileService.getFile(file2.id, 3);
  assert.equal(qsFileRead.id, file2.id);
  // User-initiated updateFile & deleteFile blocked (403) on read-only file2 even for ADMIN (1)
  await assert.rejects(
    () => fileService.updateFile(file2.id, { fileName: "tampered.xlsx" }, 1),
    ForbiddenException,
  );
  await assert.rejects(
    () => fileService.deleteFile(file2.id, 1),
    ForbiddenException,
  );
  // Internal system re-export superseding still works cleanly
  const exp3 = await quotationService.exportQuotationExcel(draftQ.id, 3);
  assert.equal(file2.isSuperseded, true);
  const file3 = state.files.find((f) => f.id === exp3.fileId);
  assert.equal(file3.isReadOnly, true);
  assert.equal(file3.isSuperseded, false);

  console.log("ALL PHASE 5A FINANCIAL HARDENING CHECKS PASSED!");
}

runPhase5aChecks().catch((err) => {
  console.error("PHASE 5A CHECK FAILED:", err);
  process.exit(1);
});
