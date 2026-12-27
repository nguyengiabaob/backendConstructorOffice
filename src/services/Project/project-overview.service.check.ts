import "reflect-metadata";
import assert from "node:assert/strict";
import {
  BadRequestException,
  ForbiddenException,
} from "@nestjs/common";
import { PATH_METADATA } from "@nestjs/common/constants";
import { Prisma } from "@prisma/client";
import type { JwtService } from "@nestjs/jwt";
import type { PrismaService } from "../../../shared/Database/prisma.service";
import { ProjectController } from "../../controllers/project.controller";
import {
  computeBudgetSummary,
  computeMilestoneMetrics,
  computeTaskSummary,
  computeWeightedProjectProgress,
  ProjectOverviewService,
} from "./project-overview.service";
import { TaskService } from "../Task/Task.Service";

function checkMilestoneCalculations() {
  const now = new Date("2026-06-15T00:00:00.000Z");
  const baseMilestone = {
    id: 1,
    projectId: 10,
    code: "01",
    title: "Foundation",
    description: null,
    sortOrder: 1,
    weight: 30,
    plannedStartDate: new Date("2026-05-01T00:00:00.000Z"),
    plannedEndDate: new Date("2026-06-01T00:00:00.000Z"),
    actualStartDate: null,
    actualEndDate: null,
    status: "IN_PROGRESS" as const,
    progressMode: "AUTO_FROM_TASKS" as const,
    manualProgress: 40,
  };

  // 1. MANUAL mode uses clamped manualProgress and preserves status while computing isOverdue
  const manualRes = computeMilestoneMetrics(
    { ...baseMilestone, progressMode: "MANUAL", manualProgress: 120, status: "IN_PROGRESS" },
    [{ id: 1, milestoneId: 1, status: "TODO", storyPoints: null }],
    now,
  );
  assert.equal(manualRes.computedProgress, 100);
  assert.equal(manualRes.derivedStatus, "IN_PROGRESS");
  assert.equal(manualRes.isOverdue, false); // computedProgress === 100

  const manualOverdue = computeMilestoneMetrics(
    { ...baseMilestone, progressMode: "MANUAL", manualProgress: 50, status: "IN_PROGRESS" },
    [],
    now,
  );
  assert.equal(manualOverdue.computedProgress, 50);
  assert.equal(manualOverdue.derivedStatus, "IN_PROGRESS");
  assert.equal(manualOverdue.isOverdue, true);

  // 2. AUTO_FROM_TASKS with 0 tasks falls back to manualProgress (or 100 if COMPLETED)
  const emptyAuto = computeMilestoneMetrics(
    { ...baseMilestone, manualProgress: 35, status: "UPCOMING" },
    [],
    now,
  );
  assert.equal(emptyAuto.computedProgress, 35);
  assert.equal(emptyAuto.derivedStatus, "UPCOMING");
  assert.equal(emptyAuto.isOverdue, true);

  const emptyCompleted = computeMilestoneMetrics(
    { ...baseMilestone, manualProgress: 10, status: "COMPLETED" },
    [],
    now,
  );
  assert.equal(emptyCompleted.computedProgress, 100);
  assert.equal(emptyCompleted.derivedStatus, "COMPLETED");
  assert.equal(emptyCompleted.isOverdue, false);

  // 3. AUTO_FROM_TASKS with all storyPoints > 0 uses weighted story points
  const spRes = computeMilestoneMetrics(
    { ...baseMilestone, plannedEndDate: new Date("2026-07-01T00:00:00.000Z") },
    [
      { id: 1, milestoneId: 1, status: "DONE", storyPoints: 8 },
      { id: 2, milestoneId: 1, status: "TODO", storyPoints: 2 },
    ],
    now,
  );
  assert.equal(spRes.computedProgress, 80);
  assert.equal(spRes.derivedStatus, "IN_PROGRESS");
  assert.equal(spRes.totalTasks, 2);
  assert.equal(spRes.doneTasks, 1);
  assert.equal(spRes.isOverdue, false);

  // 4. AUTO_FROM_TASKS with mixed storyPoints falls back to task count
  const countRes = computeMilestoneMetrics(
    { ...baseMilestone, plannedEndDate: new Date("2026-06-01T00:00:00.000Z") },
    [
      { id: 1, milestoneId: 1, status: "DONE", storyPoints: 8 },
      { id: 2, milestoneId: 1, status: "TODO", storyPoints: null },
      { id: 3, milestoneId: 1, status: "IN_PROGRESS", storyPoints: 2 },
    ],
    now,
  );
  assert.equal(countRes.computedProgress, 33);
  assert.equal(countRes.inProgressTasks, 1);
  assert.equal(countRes.isOverdue, true);
  assert.equal(countRes.derivedStatus, "DELAYED");

  // 5. All tasks DONE -> 100% & COMPLETED
  const doneRes = computeMilestoneMetrics(
    baseMilestone,
    [
      { id: 1, milestoneId: 1, status: "DONE", storyPoints: null },
      { id: 2, milestoneId: 1, status: "DONE", storyPoints: null },
    ],
    now,
  );
  assert.equal(doneRes.computedProgress, 100);
  assert.equal(doneRes.derivedStatus, "COMPLETED");
  assert.equal(doneRes.isOverdue, false);
}

function checkWeightedProjectRollup() {
  assert.equal(computeWeightedProjectProgress([]), null);

  // Weighted average: (100*20 + 50*30 + 0*30 + 0*20) / 100 = 35
  assert.equal(
    computeWeightedProjectProgress([
      { computedProgress: 100, weight: 20 },
      { computedProgress: 50, weight: 30 },
      { computedProgress: 0, weight: 30 },
      { computedProgress: 0, weight: 20 },
    ]),
    35,
  );

  // Zero weights fallback to simple average: (100 + 50) / 2 = 75
  assert.equal(
    computeWeightedProjectProgress([
      { computedProgress: 100, weight: 0 },
      { computedProgress: 50, weight: 0 },
    ]),
    75,
  );
}

function checkBudgetAndTaskSummary() {
  const summary = computeBudgetSummary(
    new Prisma.Decimal("1000.00"),
    [
      {
        id: 1,
        projectId: 10,
        categoryCode: "STRUCTURE",
        name: "Structure",
        sortOrder: 1,
        allocatedAmount: new Prisma.Decimal("600.00"),
        note: null,
      },
      {
        id: 2,
        projectId: 10,
        categoryCode: "ME_FIRE",
        name: "M&E",
        sortOrder: 2,
        allocatedAmount: new Prisma.Decimal("500.00"),
        note: "Over-allocated total",
      },
    ],
    [
      { allocationId: 1, amount: new Prisma.Decimal("650.00"), status: "PAID" },
      { allocationId: 1, amount: new Prisma.Decimal("100.00"), status: "APPROVED" },
      { allocationId: 2, amount: new Prisma.Decimal("50.00"), status: "DRAFT" },
    ],
  );

  assert.equal(summary.totalBudget, 1000);
  assert.equal(summary.allocatedTotal, 1100);
  assert.equal(summary.unallocatedBudget, -100);
  assert.equal(summary.disbursedTotal, 650);
  assert.equal(summary.approvedTotal, 100);
  assert.equal(summary.remainingBudget, 350);
  assert.equal(summary.disbursementPct, 65);
  assert.equal(summary.isOverAllocated, true);
  assert.equal(summary.isOverBudget, false);
  assert.equal(summary.hasAllocations, true);
  assert.equal(summary.hasExpenses, true);

  assert.equal(summary.allocations[0].spentAmount, 650);
  assert.equal(summary.allocations[0].approvedAmount, 100);
  assert.equal(summary.allocations[0].draftAmount, 0);
  assert.equal(summary.allocations[0].remainingAmount, -50);
  assert.equal(summary.allocations[0].allocationPct, 60);
  assert.equal(summary.allocations[0].utilizationPct, 108);
  assert.equal(summary.allocations[0].isOverBudget, true);

  assert.equal(summary.allocations[1].draftAmount, 50);
  assert.equal(summary.allocations[1].isOverBudget, false);

  const now = new Date("2026-06-15T00:00:00.000Z");
  const tasks = computeTaskSummary(
    [
      { status: "TODO", dueDate: new Date("2026-06-01T00:00:00.000Z") },
      { status: "IN_PROGRESS", dueDate: new Date("2026-07-01T00:00:00.000Z") },
      { status: "IN_REVIEW", dueDate: new Date("2026-06-10T00:00:00.000Z") },
      { status: "DONE", dueDate: new Date("2026-06-01T00:00:00.000Z") },
    ],
    now,
  );
  assert.deepEqual(tasks, {
    total: 4,
    todo: 1,
    inProgress: 1,
    inReview: 1,
    done: 1,
    overdue: 2,
  });
}

async function checkServiceWorkflowsAndTaskSync() {
  const milestones: any[] = [];
  const allocations: any[] = [];
  const expenses: any[] = [];
  const tasks: any[] = [];
  const laborSettlements: any[] = [];
  const subcontracts: any[] = [];
  const files: any[] = [
    { id: 101, projectId: 10, uploadedBy: 7 },
    { id: 102, projectId: 99, uploadedBy: 7 }, // another project
    { id: 103, projectId: null, uploadedBy: 7 }, // actor's own private file
    { id: 104, projectId: null, uploadedBy: 99 }, // another user's private file
  ];
  let nextMilestoneId = 1;
  let nextAllocationId = 1;
  let nextExpenseId = 1;
  let nextTaskId = 1;

  const projectRecord: any = {
    id: 10,
    name: "Tower A",
    projectCode: "TA",
    location: "HCMC",
    status: "IN_PROGRESS",
    progress: 15,
    budget: new Prisma.Decimal("100000000.01"),
    expectedPersonnel: 10,
    imageUrl: null,
    description: null,
    startDate: new Date("2026-01-01T00:00:00.000Z"),
    plannedEndDate: new Date("2026-12-31T00:00:00.000Z"),
    createdBy: 7,
    modifiedBy: null,
    managerIds: [],
    participantIds: [9],
    isDelete: false,
  };

  const prisma: any = {
    user: {
      findUnique: async ({ where }: any) => {
        if (where.id === 7) return { id: 7, isActive: true, role: "USER" };
        if (where.id === 9) return { id: 9, isActive: true, role: "USER" };
        return null;
      },
    },
    project: {
      findUnique: async ({ where }: any) =>
        where.id === 10 && !projectRecord.isDelete ? projectRecord : null,
      update: async ({ where, data }: any) => {
        assert.equal(where.id, 10);
        Object.assign(projectRecord, data);
        return projectRecord;
      },
    },
    projectMilestone: {
      count: async ({ where }: any) =>
        milestones.filter((m) => m.projectId === where.projectId).length,
      findMany: async ({ where }: any) =>
        milestones
          .filter((m) => m.projectId === where.projectId)
          .sort((a, b) => a.sortOrder - b.sortOrder || a.id - b.id),
      findUnique: async ({ where }: any) =>
        milestones.find((m) => m.id === where.id) ?? null,
      findFirst: async ({ where }: any) =>
        milestones.find((m) => m.id === where.id) ?? null,
      create: async ({ data }: any) => {
        const row = {
          id: nextMilestoneId++,
          description: null,
          sortOrder: 0,
          weight: 25,
          plannedStartDate: null,
          plannedEndDate: null,
          actualStartDate: null,
          actualEndDate: null,
          status: "UPCOMING",
          progressMode: "AUTO_FROM_TASKS",
          manualProgress: 0,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        milestones.push(row);
        return row;
      },
      update: async ({ where, data }: any) => {
        const row = milestones.find((m) => m.id === where.id);
        Object.assign(row, data, { updatedAt: new Date() });
        return row;
      },
      delete: async ({ where }: any) => {
        const idx = milestones.findIndex((m) => m.id === where.id);
        return milestones.splice(idx, 1)[0];
      },
    },
    projectBudgetAllocation: {
      count: async ({ where }: any) =>
        allocations.filter((a) => a.projectId === where.projectId).length,
      findMany: async ({ where }: any) =>
        allocations
          .filter((a) => a.projectId === where.projectId)
          .sort((a, b) => a.sortOrder - b.sortOrder || a.id - b.id),
      findUnique: async ({ where }: any) =>
        allocations.find((a) => a.id === where.id) ?? null,
      findFirst: async ({ where }: any) => {
        const row = allocations.find((a) => a.id === where.id);
        return row ? { ...row, project: projectRecord } : null;
      },
      create: async ({ data }: any) => {
        const row = {
          id: nextAllocationId++,
          sortOrder: 0,
          note: null,
          ...data,
          allocatedAmount: new Prisma.Decimal(data.allocatedAmount ?? 0),
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        allocations.push(row);
        return row;
      },
      delete: async ({ where }: any) => {
        const idx = allocations.findIndex((a) => a.id === where.id);
        return allocations.splice(idx, 1)[0];
      },
    },
    projectExpense: {
      count: async ({ where }: any) =>
        expenses.filter(
          (e) =>
            (where.projectId === undefined || e.projectId === where.projectId) &&
            (where.allocationId === undefined ||
              e.allocationId === where.allocationId),
        ).length,
      findMany: async ({ where }: any) =>
        expenses
          .filter(
            (e) =>
              (where.projectId === undefined || e.projectId === where.projectId) &&
              (where.allocationId === undefined ||
                e.allocationId === where.allocationId) &&
              (where.milestoneId === undefined ||
                e.milestoneId === where.milestoneId) &&
              (where.status === undefined || e.status === where.status),
          )
          .map((e) => ({
            ...e,
            allocation: allocations.find((a) => a.id === e.allocationId),
            milestone: milestones.find((m) => m.id === e.milestoneId) ?? null,
          })),
      create: async ({ data }: any) => {
        const row = {
          id: nextExpenseId++,
          ...data,
          amount: new Prisma.Decimal(data.amount),
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        expenses.push(row);
        return {
          ...row,
          allocation: allocations.find((a) => a.id === row.allocationId),
          milestone: milestones.find((m) => m.id === row.milestoneId) ?? null,
        };
      },
    },
    task: {
      findMany: async ({ where }: any) =>
        tasks.filter(
          (t) =>
            t.projectId === where.projectId &&
            (where.milestoneId?.not === null
              ? t.milestoneId !== null
              : where.milestoneId === undefined ||
                t.milestoneId === where.milestoneId),
        ),
      findFirst: async ({ where }: any) => {
        const row = tasks.find((t) => t.id === where.id);
        return row ? { ...row } : null;
      },
      findUnique: async ({ where }: any) => {
        const row = tasks.find((t) => t.id === where.id);
        return row ? { ...row } : null;
      },
      create: async ({ data }: any) => {
        const definedData = Object.fromEntries(
          Object.entries(data).filter(([, v]) => v !== undefined),
        );
        const row = {
          id: nextTaskId++,
          type: "TASK",
          status: "TODO",
          priority: "MEDIUM",
          assigneeId: null,
          parentTaskId: null,
          milestoneId: null,
          labels: [],
          dueDate: null,
          storyPoints: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...definedData,
        };
        tasks.push(row);
        return { ...row };
      },
      update: async ({ where, data }: any) => {
        const row = tasks.find((t) => t.id === where.id);
        for (const [k, v] of Object.entries(data)) {
          if (v !== undefined) row[k] = v;
        }
        row.updatedAt = new Date();
        return { ...row };
      },
      delete: async ({ where }: any) => {
        const idx = tasks.findIndex((t) => t.id === where.id);
        return tasks.splice(idx, 1)[0];
      },
    },
    file: {
      findUnique: async ({ where }: any) =>
        files.find((f) => f.id === where.id) ?? null,
    },
    laborSettlement: {
      count: async ({ where }: any) =>
        laborSettlements.filter((s) => s.allocationId === where.allocationId)
          .length,
    },
    subcontract: {
      count: async ({ where }: any) =>
        subcontracts.filter((s) => s.allocationId === where.allocationId).length,
    },
    $transaction: async (cb: any) => cb(prisma),
  };

  const overviewService = new ProjectOverviewService(prisma as PrismaService);
  const taskService = new TaskService(
    prisma as PrismaService,
    {} as JwtService,
    undefined,
    undefined,
    overviewService,
  );

  // Participant (9) can read overview, cannot init defaults
  const initialOverview = await overviewService.getProjectOverview(10, 9);
  assert.equal(initialOverview.progressSource, "MANUAL");
  assert.equal(initialOverview.project.progress, 15);
  await assert.rejects(
    overviewService.initDefaultMilestones(10, 9),
    ForbiddenException,
  );

  // Owner (7) initializes default milestones (4 phases, weights 20+30+30+20 = 100)
  const { data: defaultMilestones } = await overviewService.initDefaultMilestones(10, 7);
  assert.equal(defaultMilestones.length, 4);
  assert.equal(projectRecord.progress, 0);
  await assert.rejects(
    overviewService.initDefaultMilestones(10, 7),
    BadRequestException,
  );

  // Creating a DONE task in milestone 1 (weight 20) rolls Project.progress up to 20%
  const t1 = await taskService.createTask(
    {
      projectId: 10,
      summary: "Site permit",
      status: "DONE",
      milestoneId: defaultMilestones[0].id,
    },
    undefined,
    7,
  );
  assert.equal(t1.milestoneId, defaultMilestones[0].id);
  assert.equal(projectRecord.progress, 20);

  // Rejects task pointing to non-existent milestone
  await assert.rejects(
    taskService.createTask(
      { projectId: 10, summary: "Bad link", milestoneId: 999 },
      undefined,
      7,
    ),
    BadRequestException,
  );

  // Updating task to TODO drops Project.progress back to 0%, DONE brings it back to 20%, delete drops to 0%
  await taskService.updateTask(t1.id, { status: "TODO" }, 7);
  assert.equal(projectRecord.progress, 0);
  await taskService.updateTask(t1.id, { status: "DONE" }, 7);
  assert.equal(projectRecord.progress, 20);
  await taskService.deleteTask(t1.id, 7);
  assert.equal(projectRecord.progress, 0);

  // Init default budget allocations: exact split sums to 100000000.01
  const { data: defaultAllocs } =
    await overviewService.initDefaultBudgetAllocations(10, 7);
  assert.equal(defaultAllocs.length, 3);
  const allocSum =
    defaultAllocs[0].allocatedAmount +
    defaultAllocs[1].allocatedAmount +
    defaultAllocs[2].allocatedAmount;
  assert.equal(Math.round(allocSum * 100) / 100, 100000000.01);
  await assert.rejects(
    overviewService.initDefaultBudgetAllocations(10, 7),
    BadRequestException,
  );

  // Create expense & verify allocation cannot be deleted while referenced
  const exp = await overviewService.createExpense(
    10,
    {
      allocationId: defaultAllocs[0].id,
      milestoneId: defaultMilestones[0].id,
      amount: 5000000,
      status: "PAID",
      spentDate: "2026-06-10",
      vendor: "Hoa Phat Steel",
    },
    7,
  );
  assert.equal(exp.allocationName, "Vật tư kết cấu & hoàn thiện");
  assert.equal(exp.milestoneCode, "01");
  await assert.rejects(
    overviewService.deleteBudgetAllocation(defaultAllocs[0].id, 7),
    BadRequestException,
  );

  // P1-2: deleteBudgetAllocation MUST reject when referenced by LaborSettlement or Subcontract
  laborSettlements.push({ id: 1, allocationId: defaultAllocs[1].id });
  await assert.rejects(
    overviewService.deleteBudgetAllocation(defaultAllocs[1].id, 7),
    BadRequestException,
  );
  subcontracts.push({ id: 1, allocationId: defaultAllocs[2].id });
  await assert.rejects(
    overviewService.deleteBudgetAllocation(defaultAllocs[2].id, 7),
    BadRequestException,
  );

  // P1-8: receiptFileId IDOR protection (cross-project & other user's private file rejected; own private & same-project allowed)
  await assert.rejects(
    overviewService.createExpense(
      10,
      {
        allocationId: defaultAllocs[0].id,
        amount: 100000,
        spentDate: "2026-06-11",
        receiptFileId: 102, // belongs to project 99
      },
      7,
    ),
    ForbiddenException,
  );
  await assert.rejects(
    overviewService.createExpense(
      10,
      {
        allocationId: defaultAllocs[0].id,
        amount: 100000,
        spentDate: "2026-06-11",
        receiptFileId: 104, // private file uploaded by user 99
      },
      7,
    ),
    ForbiddenException,
  );
  const expSameProjFile = await overviewService.createExpense(
    10,
    {
      allocationId: defaultAllocs[0].id,
      amount: 100000,
      status: "DRAFT",
      spentDate: "2026-06-11",
      receiptFileId: 101,
    },
    7,
  );
  assert.equal(expSameProjFile.receiptFileId, 101);
  const expOwnPrivateFile = await overviewService.createExpense(
    10,
    {
      allocationId: defaultAllocs[0].id,
      amount: 100000,
      status: "DRAFT",
      spentDate: "2026-06-11",
      receiptFileId: 103,
    },
    7,
  );
  assert.equal(expOwnPrivateFile.receiptFileId, 103);

  // P1-3: strict numeric/string guards on allocations & expenses
  await assert.rejects(
    overviewService.createExpense(
      10,
      {
        allocationId: defaultAllocs[0].id,
        amount: true as any,
        spentDate: "2026-06-11",
      },
      7,
    ),
    BadRequestException,
  );
  await assert.rejects(
    overviewService.createExpense(
      10,
      {
        allocationId: defaultAllocs[0].id,
        amount: 100000,
        spentDate: "2026-06-11",
        vendor: "   ",
      },
      7,
    ),
    BadRequestException,
  );
  await assert.rejects(
    overviewService.createBudgetAllocation(
      10,
      {
        categoryCode: "EXTRA",
        name: "Overflow",
        allocatedAmount: 1e16,
      },
      7,
    ),
    BadRequestException,
  );
  // P1-3 (Item 9): normalizeMilestonePayload rejects booleans, empty strings, and whitespace-only description
  await assert.rejects(
    overviewService.createMilestone(
      10,
      { code: "M9", title: "Bad weight", weight: true as any },
      7,
    ),
    BadRequestException,
  );
  await assert.rejects(
    overviewService.createMilestone(
      10,
      { code: "M9", title: "Bad sortOrder", sortOrder: "" as any },
      7,
    ),
    BadRequestException,
  );
  await assert.rejects(
    overviewService.createMilestone(
      10,
      { code: "M9", title: "Bad progress", manualProgress: false as any },
      7,
    ),
    BadRequestException,
  );
  await assert.rejects(
    overviewService.createMilestone(
      10,
      { code: "M9", title: "Bad desc", description: "   " },
      7,
    ),
    BadRequestException,
  );

  // Overview reflects MILESTONES progressSource + budget/expense rollups
  const fullOverview = await overviewService.getProjectOverview(10, 7);
  assert.equal(fullOverview.progressSource, "MILESTONES");
  assert.equal(fullOverview.budgetSummary.disbursedTotal, 5000000);
  assert.equal(fullOverview.budgetSummary.hasAllocations, true);
  assert.equal(fullOverview.budgetSummary.hasExpenses, true);
  assert.equal(fullOverview.budgetSummary.unallocatedBudget, 0);
}

function checkControllerRouteOrdering() {
  const proto = ProjectController.prototype;
  const routes = Object.getOwnPropertyNames(proto)
    .filter((name) => name !== "constructor")
    .map((name) => ({
      name,
      path: Reflect.getMetadata(PATH_METADATA, proto[name as keyof ProjectController]),
    }))
    .filter((r) => typeof r.path === "string");

  const firstParamIdx = routes.findIndex((r) => r.path.startsWith(":id/"));
  assert.ok(firstParamIdx > 0, "Expected :id/* routes to exist");

  for (const staticRoute of [
    "milestones/:milestoneId/update",
    "milestones/:milestoneId/delete",
    "budget-allocations/:allocationId/update",
    "budget-allocations/:allocationId/delete",
    "expenses/:expenseId/update",
    "expenses/:expenseId/delete",
  ]) {
    const idx = routes.findIndex((r) => r.path === staticRoute);
    assert.ok(
      idx >= 0 && idx < firstParamIdx,
      `Expected ${staticRoute} (idx=${idx}) to be registered before :id/* routes (firstParamIdx=${firstParamIdx})`,
    );
  }
}

async function run() {
  checkMilestoneCalculations();
  checkWeightedProjectRollup();
  checkBudgetAndTaskSummary();
  checkControllerRouteOrdering();
  await checkServiceWorkflowsAndTaskSync();
  console.log("project-overview.service.check: ALL PASSED");
}

void run().catch((err) => {
  console.error(err);
  process.exit(1);
});
