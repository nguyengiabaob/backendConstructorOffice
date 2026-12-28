import "reflect-metadata";
import assert from "node:assert/strict";
import { ForbiddenException } from "@nestjs/common";
import { PATH_METADATA } from "@nestjs/common/constants";
import { Prisma } from "@prisma/client";
import type { PrismaService } from "../../../shared/Database/prisma.service";
import { DashboardController } from "../../controllers/dashboard.controller";
import { ProjectController } from "../../controllers/project.controller";
import {
  computeBudgetSummary,
  computeMilestoneMetrics,
  computeProjectPnlMetrics,
  ProjectOverviewService,
} from "./project-overview.service";

function checkEvmAndHealthMath() {
  const now = new Date("2026-08-15T00:00:00.000Z");
  const m1 = computeMilestoneMetrics(
    {
      id: 1,
      projectId: 10,
      code: "01",
      title: "Móng",
      description: null,
      sortOrder: 1,
      weight: 50,
      plannedStartDate: new Date("2026-05-01T00:00:00.000Z"),
      plannedEndDate: new Date("2026-07-01T00:00:00.000Z"),
      actualStartDate: null,
      actualEndDate: null,
      status: "IN_PROGRESS",
      progressMode: "MANUAL",
      manualProgress: 50,
    },
    [],
    now,
  );

  // 1. NO_DATA when budget = 0 and actual = 0
  const noDataBudget = computeBudgetSummary(0, [], []);
  const noDataPnl = computeProjectPnlMetrics({
    project: {
      id: 1,
      name: "Empty",
      projectCode: "EMP",
      progress: 0,
      contractValue: null,
      budget: 0,
    },
    milestones: [],
    budgetSummary: noDataBudget,
    expenses: [],
    subcontracts: [],
  });
  assert.equal(noDataPnl.healthStatus, "NO_DATA");
  assert.equal(noDataPnl.cpi, null);
  assert.equal(noDataPnl.eac, null);

  // 2. HEALTHY case: budget 1B, contract 1.2B, progress 50% -> EV = 500M, actual = 450M -> CPI = 1.11
  const healthyAllocs = [
    {
      id: 1,
      projectId: 10,
      categoryCode: "MATERIAL",
      name: "Vật tư",
      sortOrder: 1,
      allocatedAmount: new Prisma.Decimal("600000000"),
      note: null,
    },
    {
      id: 2,
      projectId: 10,
      categoryCode: "LABOR_OPS",
      name: "Nhân công",
      sortOrder: 2,
      allocatedAmount: new Prisma.Decimal("400000000"),
      note: null,
    },
  ];
  const healthyExpenses = [
    {
      allocationId: 1,
      milestoneId: 1,
      amount: new Prisma.Decimal("300000000"),
      status: "PAID" as const,
      sourceType: "MATERIAL_PURCHASE",
      spentDate: new Date("2026-06-15T00:00:00.000Z"),
    },
    {
      allocationId: 2,
      milestoneId: 1,
      amount: new Prisma.Decimal("150000000"),
      status: "PAID" as const,
      sourceType: "LABOR_TIMESHEET",
      spentDate: new Date("2026-07-20T00:00:00.000Z"),
    },
    {
      allocationId: 2,
      milestoneId: 1,
      amount: new Prisma.Decimal("50000000"),
      status: "APPROVED" as const,
      sourceType: "SUBCONTRACT_PAYMENT",
      spentDate: new Date("2026-07-25T00:00:00.000Z"),
    },
  ];
  const healthyBudget = computeBudgetSummary(
    1000000000,
    healthyAllocs,
    healthyExpenses,
  );
  const healthyPnl = computeProjectPnlMetrics({
    project: {
      id: 10,
      name: "Healthy Tower",
      projectCode: "HT",
      progress: 50,
      currency: "VND",
      contractValue: 1200000000,
      budget: 1000000000,
    },
    milestones: [m1],
    budgetSummary: healthyBudget,
    expenses: healthyExpenses,
    subcontracts: [
      {
        status: "ACTIVE",
        contractValue: 200000000,
        acceptances: [{ status: "APPROVED", grossAmount: 50000000 }],
      },
    ],
  });

  assert.equal(healthyPnl.actualCost, 450000000);
  assert.equal(healthyPnl.committedCost, 50000000);
  assert.equal(healthyPnl.subcontractRemaining, 150000000);
  assert.equal(healthyPnl.totalExposure, 650000000);
  assert.equal(healthyPnl.earnedValue, 500000000);
  assert.equal(healthyPnl.cpi, 1.11);
  assert.equal(healthyPnl.costVariance, 50000000);
  // P1-17: EAC uses unrounded rawCpi = 500M / 450M => 1B / (500/450) = 900,000,000
  assert.equal(healthyPnl.eac, 900000000);
  assert.equal(healthyPnl.targetMargin, 200000000);
  assert.equal(healthyPnl.targetMarginPct, 16.7);
  assert.equal(healthyPnl.currentMargin, 750000000);
  assert.equal(healthyPnl.healthStatus, "HEALTHY");
  assert.equal(healthyPnl.costBySource.material.paid, 300000000);
  assert.equal(healthyPnl.costBySource.labor.paid, 150000000);
  assert.equal(healthyPnl.costBySource.subcontractor.approved, 50000000);
  assert.equal(healthyPnl.monthlySpendSeries.length, 2);
  assert.equal(healthyPnl.monthlySpendSeries[0].month, "2026-06");
  assert.equal(healthyPnl.monthlySpendSeries[0].material, 300000000);
  assert.equal(healthyPnl.monthlySpendSeries[1].month, "2026-07");
  assert.equal(healthyPnl.monthlySpendSeries[1].labor, 150000000);
  assert.equal(healthyPnl.milestoneCostBreakdown[0].spentAmount, 450000000);
  assert.equal(healthyPnl.milestoneCostBreakdown[0].approvedAmount, 50000000);

  // 3. WATCH case: CPI = 0.95 (between 0.9 and 1.0)
  const watchExpenses = [
    {
      allocationId: 1,
      amount: 526315789,
      status: "PAID" as const,
      sourceType: "MANUAL",
      spentDate: new Date("2026-07-01T00:00:00.000Z"),
    },
  ];
  const watchPnl = computeProjectPnlMetrics({
    project: {
      id: 11,
      name: "Watch Villa",
      projectCode: "WV",
      progress: 50,
      contractValue: 1200000000,
      budget: 1000000000,
    },
    milestones: [],
    budgetSummary: computeBudgetSummary(1000000000, healthyAllocs, watchExpenses),
    expenses: watchExpenses,
    subcontracts: [],
  });
  assert.equal(watchPnl.cpi, 0.95);
  assert.equal(watchPnl.healthStatus, "WATCH");
  assert.ok(watchPnl.alerts.some((a) => a.code === "CPI_WARNING"));

  // 4. AT_RISK case: CPI < 0.9 + EAC > contractValue + over-budget category + overdue milestone + over-plan material
  const riskExpenses = [
    {
      allocationId: 1,
      amount: 700000000,
      status: "PAID" as const,
      sourceType: "MATERIAL_PURCHASE",
      spentDate: new Date("2026-07-10T00:00:00.000Z"),
    },
  ];
  const riskPnl = computeProjectPnlMetrics({
    project: {
      id: 12,
      name: "Risk Plant",
      projectCode: "RP",
      progress: 50,
      contractValue: 1100000000,
      budget: 1000000000,
    },
    milestones: [m1],
    budgetSummary: computeBudgetSummary(1000000000, healthyAllocs, riskExpenses),
    expenses: riskExpenses,
    subcontracts: [],
    overPlanMaterialCount: 2,
  });
  // EV = 500M, AC = 700M -> CPI = 0.71, EAC = 1B / 0.71 > 1.4B > 1.1B contract -> negative projectedMargin
  assert.equal(riskPnl.cpi, 0.71);
  assert.ok((riskPnl.projectedMargin ?? 0) < 0);
  assert.equal(riskPnl.healthStatus, "AT_RISK");
  assert.ok(riskPnl.alerts.some((a) => a.code === "CPI_CRITICAL"));
  assert.ok(riskPnl.alerts.some((a) => a.code === "NEGATIVE_PROJECTED_MARGIN"));
  assert.ok(riskPnl.alerts.some((a) => a.code === "OVER_BUDGET_CATEGORIES"));
  assert.ok(riskPnl.alerts.some((a) => a.code === "OVERDUE_MILESTONES"));
  assert.ok(riskPnl.alerts.some((a) => a.code === "OVER_PLAN_MATERIALS"));

  // 5. P1-18: progress=0 with budgetBaseline > 0 and actualCost > 0 -> cpi=0, eac=BAC+AC (additive), AT_RISK
  const zeroProgExpenses = [
    {
      allocationId: 1,
      amount: 200000000,
      status: "PAID" as const,
      sourceType: "MATERIAL_PURCHASE",
      spentDate: new Date("2026-07-10T00:00:00.000Z"),
    },
  ];
  const zeroProgPnl = computeProjectPnlMetrics({
    project: {
      id: 13,
      name: "Zero Progress Site",
      projectCode: "ZP",
      progress: 0,
      contractValue: 1100000000,
      budget: 1000000000,
    },
    milestones: [],
    budgetSummary: computeBudgetSummary(1000000000, healthyAllocs, zeroProgExpenses),
    expenses: zeroProgExpenses,
    subcontracts: [],
  });
  assert.equal(zeroProgPnl.cpi, 0);
  assert.equal(zeroProgPnl.eac, 1200000000);
  assert.equal(zeroProgPnl.healthStatus, "AT_RISK");
  assert.ok(zeroProgPnl.alerts.some((a) => a.code === "CPI_CRITICAL"));

  // 6. P1-17: Very low rawCpi (progress=1%, budget=1B -> EV=10M, actual=5B -> rawCpi=0.002, cpi=0) still computes EAC from rawCpi
  const lowCpiExpenses = [
    {
      allocationId: 1,
      amount: 5000000000,
      status: "PAID" as const,
      sourceType: "MANUAL",
      spentDate: new Date("2026-07-10T00:00:00.000Z"),
    },
  ];
  const lowCpiPnl = computeProjectPnlMetrics({
    project: {
      id: 14,
      name: "Low CPI Site",
      projectCode: "LC",
      progress: 1,
      contractValue: 2000000000,
      budget: 1000000000,
    },
    milestones: [],
    budgetSummary: computeBudgetSummary(1000000000, healthyAllocs, lowCpiExpenses),
    expenses: lowCpiExpenses,
    subcontracts: [],
  });
  assert.equal(lowCpiPnl.cpi, 0);
  assert.equal(lowCpiPnl.eac, 500000000000);
  assert.equal(lowCpiPnl.healthStatus, "AT_RISK");

  // 7. P1-18: budgetBaseline === 0 with actualCost > 0 -> cpi=null, eac=actualCost, NO false CPI_CRITICAL alert
  const zeroBudgetPnl = computeProjectPnlMetrics({
    project: {
      id: 15,
      name: "Unbudgeted Site",
      projectCode: "UB",
      progress: 0,
      contractValue: null,
      budget: 0,
    },
    milestones: [],
    budgetSummary: computeBudgetSummary(0, [], zeroProgExpenses),
    expenses: zeroProgExpenses,
    subcontracts: [],
  });
  assert.equal(zeroBudgetPnl.cpi, null);
  assert.equal(zeroBudgetPnl.eac, 200000000);
  assert.equal(
    zeroBudgetPnl.alerts.some((a) => a.code === "CPI_CRITICAL"),
    false,
  );
}

async function checkPortfolioRbacAndOverviewExtensions() {
  const projects = [
    {
      id: 10,
      projectCode: "P10",
      name: "Project Alpha",
      location: "HCMC",
      status: "IN_PROGRESS",
      progress: 50,
      budget: new Prisma.Decimal("1000000000"),
      contractValue: new Prisma.Decimal("1200000000"),
      currency: "VND",
      expectedPersonnel: 10,
      imageUrl: null,
      description: null,
      startDate: null,
      plannedEndDate: null,
      createdBy: 7,
      modifiedBy: null,
      managerIds: [],
      participantIds: [9],
      isDelete: false,
    },
    {
      id: 20,
      projectCode: "P20",
      name: "Project Secret",
      location: "Hanoi",
      status: "IN_PROGRESS",
      progress: 40,
      budget: new Prisma.Decimal("500000000"),
      contractValue: new Prisma.Decimal("600000000"),
      currency: "VND",
      expectedPersonnel: 5,
      imageUrl: null,
      description: null,
      startDate: null,
      plannedEndDate: null,
      createdBy: 1,
      modifiedBy: null,
      managerIds: [],
      participantIds: [],
      isDelete: false,
    },
  ];

  const expenses = [
    {
      projectId: 10,
      allocationId: 1,
      milestoneId: null,
      amount: new Prisma.Decimal("400000000"),
      status: "PAID",
      sourceType: "LABOR_TIMESHEET",
      spentDate: new Date("2026-07-05T00:00:00.000Z"),
    },
    {
      projectId: 10,
      allocationId: 1,
      milestoneId: null,
      amount: new Prisma.Decimal("20000000"),
      status: "DRAFT",
      sourceType: "MANUAL",
      spentDate: new Date("2026-07-10T00:00:00.000Z"),
    },
    {
      projectId: 20,
      allocationId: 2,
      milestoneId: null,
      amount: new Prisma.Decimal("600000000"),
      status: "PAID",
      sourceType: "MATERIAL_PURCHASE",
      spentDate: new Date("2026-07-12T00:00:00.000Z"),
    },
  ];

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
        projects.find((p) => p.id === where.id && !p.isDelete) ?? null,
      findMany: async ({ where }: any) =>
        projects.filter((p) => {
          if (where?.isDelete === false && p.isDelete) return false;
          if (where?.id?.in && !where.id.in.includes(p.id)) return false;
          return true;
        }),
    },
    projectMilestone: { findMany: async () => [] },
    projectBudgetAllocation: { findMany: async () => [] },
    projectExpense: {
      findMany: async ({ where }: any) =>
        expenses.filter((e) => {
          if (where?.projectId?.in) return where.projectId.in.includes(e.projectId);
          return e.projectId === where?.projectId;
        }),
    },
    task: {
      findMany: async ({ where }: any) => {
        const all = [
          {
            id: 1,
            projectId: 10,
            milestoneId: null,
            status: "TODO",
            storyPoints: null,
            dueDate: new Date("2020-01-01T00:00:00.000Z"),
          },
          {
            id: 2,
            projectId: 20,
            milestoneId: null,
            status: "DONE",
            storyPoints: null,
            dueDate: null,
          },
        ];
        return all.filter((t) =>
          where?.projectId?.in
            ? where.projectId.in.includes(t.projectId)
            : t.projectId === where?.projectId,
        );
      },
    },
    projectLaborAssignment: {
      findMany: async ({ where }: any) => {
        const all = [
          {
            projectId: 10,
            workerId: 101,
            isActive: true,
            worker: { workerType: "DAILY_WORKER", isActive: true },
          },
          {
            projectId: 10,
            workerId: 103,
            isActive: true,
            worker: { workerType: "DAILY_WORKER", isActive: false }, // inactive worker must be excluded!
          },
          {
            projectId: 20,
            workerId: 102,
            isActive: true,
            worker: { workerType: "INTERNAL_STAFF", isActive: true },
          },
        ];
        return all.filter((a) =>
          where?.projectId?.in
            ? where.projectId.in.includes(a.projectId)
            : a.projectId === where?.projectId,
        );
      },
    },
    laborSettlement: {
      findMany: async ({ where }: any) => {
        const all = [
          { id: 1, projectId: 10, status: "PAID", totalAmount: 400000000 },
          { id: 2, projectId: 10, status: "DRAFT", totalAmount: 50000000 },
        ];
        return all.filter((s) => {
          const matchProj = where?.projectId?.in
            ? where.projectId.in.includes(s.projectId)
            : s.projectId === where?.projectId;
          const matchStatus =
            where?.status === undefined || s.status === where.status;
          return matchProj && matchStatus;
        });
      },
    },
    subcontract: {
      findMany: async ({ where }: any) => {
        const all = [
          {
            projectId: 10,
            status: "ACTIVE",
            contractValue: 100000000,
            acceptances: [
              { status: "PAID", grossAmount: 30000000, netPayable: 28500000 },
              { status: "DRAFT", grossAmount: 20000000, netPayable: 19000000 },
            ],
          },
        ];
        return all.filter((s) =>
          where?.projectId?.in
            ? where.projectId.in.includes(s.projectId)
            : s.projectId === where?.projectId,
        );
      },
    },
    projectMaterialPlan: { findMany: async () => [] },
    stockLocation: { findUnique: async () => null, findMany: async () => [] },
    materialTransaction: { findMany: async () => [] },
  };

  const service = new ProjectOverviewService(prisma as PrismaService);

  // Overview for PM (user 7) includes laborSummary and full pnlSnapshot
  const overview = await service.getProjectOverview(10, 7);
  assert.equal(overview.laborSummary.activeWorkersCount, 1);
  assert.equal(overview.laborSummary.dailyWorkersCount, 1);
  assert.equal(overview.laborSummary.subcontractorCount, 1);
  assert.equal(overview.laborSummary.settledLaborPaid, 400000000);
  assert.equal(overview.laborSummary.subcontractAcceptedPaid, 28500000);
  assert.equal(overview.pnlSnapshot.actualCost, 400000000);
  assert.equal(overview.pnlSnapshot.earnedValue, 500000000);
  assert.equal(overview.pnlSnapshot.cpi, 1.25);
  assert.equal(overview.pnlSnapshot.healthStatus, "HEALTHY");

  // Overview for participant / SITE_ENGINEER (user 9) strips margin/EVM/contractValue (Phase 5A P0.4)
  const siteOverview = await service.getProjectOverview(10, 9);
  assert.equal("contractValue" in siteOverview.project, false);
  assert.equal("earnedValue" in siteOverview.pnlSnapshot, false);
  assert.equal("projectedMargin" in siteOverview.pnlSnapshot, false);

  // Non-member cannot read P&L of project 20
  await assert.rejects(service.getProjectPnl(20, 9), ForbiddenException);

  // USER 9 portfolio summary strictly scoped to Project 10 only
  const userPortfolio = await service.getPortfolioSummary(9);
  assert.equal(userPortfolio.kpis.totalProjects, 1);
  assert.equal(userPortfolio.projects[0].id, 10);
  assert.equal(userPortfolio.kpis.totalActualCost, 400000000);
  assert.equal(userPortfolio.kpis.totalActiveWorkers, 1);
  // pendingApprovalCount for project 10: 1 DRAFT expense + 1 DRAFT settlement + 1 DRAFT acceptance = 3
  assert.equal(userPortfolio.kpis.pendingApprovalCount, 3);
  assert.equal(userPortfolio.taskSummary.overdue, 1);

  // ADMIN 1 portfolio summary sees both projects
  const adminPortfolio = await service.getPortfolioSummary(1);
  assert.equal(adminPortfolio.kpis.totalProjects, 2);
  assert.equal(adminPortfolio.kpis.totalActualCost, 1000000000);
  assert.equal(adminPortfolio.kpis.totalActiveWorkers, 2);
  assert.equal(adminPortfolio.kpis.overBudgetProjectsCount, 1);
  assert.equal(adminPortfolio.kpis.atRiskProjectsCount, 1);
  assert.equal(adminPortfolio.costBySource.labor, 400000000);
  assert.equal(adminPortfolio.costBySource.material, 600000000);
  assert.ok(
    adminPortfolio.alerts.some(
      (a) =>
        a.projectId === 20 &&
        a.projectCode === "P20" &&
        a.category === "BUDGET",
    ),
  );
  // P1-19: Every PortfolioAlert must include projectCode
  assert.ok(adminPortfolio.alerts.length > 0);
  for (const alert of adminPortfolio.alerts) {
    assert.ok(
      typeof alert.projectCode === "string" && alert.projectCode.length > 0,
      `Expected non-empty projectCode on alert: ${JSON.stringify(alert)}`,
    );
  }
}

function checkControllerRoutes() {
  const projProto = ProjectController.prototype;
  const pnlPath = Reflect.getMetadata(PATH_METADATA, projProto.getProjectPnl);
  assert.equal(pnlPath, ":id/pnl");

  const dashProto = DashboardController.prototype;
  const dashPath = Reflect.getMetadata(
    PATH_METADATA,
    dashProto.getPortfolioSummary,
  );
  assert.equal(dashPath, "portfolio-summary");
}

async function run() {
  checkEvmAndHealthMath();
  checkControllerRoutes();
  await checkPortfolioRbacAndOverviewExtensions();
  console.log("project-pnl.service.check: ALL PASSED");
}

void run().catch((err) => {
  console.error(err);
  process.exit(1);
});
