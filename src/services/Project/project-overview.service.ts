import {
  BadRequestException,
  Injectable,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { PrismaService } from "../../../shared/Database/prisma.service";
import type { ProjectData } from "../../IService/IProjectService";
import type {
  BudgetAllocationItemData,
  BudgetSummaryData,
  CreateBudgetAllocationData,
  CreateExpenseData,
  CreateMilestoneData,
  ExpenseItemData,
  ExpenseListData,
  ExpenseListQuery,
  ExpenseStatus,
  MilestoneItemData,
  MilestoneProgressMode,
  MilestoneStatus,
  ProjectOverviewData,
  TaskSummaryData,
  UpdateBudgetAllocationData,
  UpdateExpenseData,
  UpdateMilestoneData,
} from "../../IService/IProjectOverviewService";
import { ResourceAuthzService } from "../Auth/resource-authz.service";
import {
  computeExpenseBreakdownBySource,
  computeProjectMaterialMetrics,
} from "../Material/material.service";
import {
  buildDefaultCostConfigData,
  computeQuotationOverviewSummary,
  mapCostConfigRow,
} from "./project-quotation.service";

const MAX_INT32 = 2147483647;
const MILESTONE_STATUSES: readonly MilestoneStatus[] = [
  "UPCOMING",
  "IN_PROGRESS",
  "COMPLETED",
  "DELAYED",
];
const MILESTONE_PROGRESS_MODES: readonly MilestoneProgressMode[] = [
  "AUTO_FROM_TASKS",
  "MANUAL",
];
const EXPENSE_STATUSES: readonly ExpenseStatus[] = [
  "DRAFT",
  "APPROVED",
  "PAID",
];

const DEFAULT_MILESTONES: ReadonlyArray<{
  code: string;
  title: string;
  weight: number;
  sortOrder: number;
}> = [
  {
    code: "01",
    title: "Chuẩn bị mặt bằng & Pháp lý công trình",
    weight: 20,
    sortOrder: 1,
  },
  {
    code: "02",
    title: "Thi công móng & Hạng mục ngầm",
    weight: 30,
    sortOrder: 2,
  },
  {
    code: "03",
    title: "Kết cấu phần thân & Hệ thống cơ điện (M&E)",
    weight: 30,
    sortOrder: 3,
  },
  {
    code: "04",
    title: "Hoàn thiện kiến trúc & Nghiệm thu bàn giao",
    weight: 20,
    sortOrder: 4,
  },
];

export interface MilestoneCalcInput {
  id: number;
  projectId: number;
  code: string;
  title: string;
  description: string | null;
  sortOrder: number;
  weight: number;
  plannedStartDate: Date | string | null;
  plannedEndDate: Date | string | null;
  actualStartDate: Date | string | null;
  actualEndDate: Date | string | null;
  status: MilestoneStatus;
  progressMode: MilestoneProgressMode;
  manualProgress: number;
}

export interface TaskCalcInput {
  id: number;
  milestoneId: number | null;
  status: string;
  storyPoints: number | null;
  dueDate?: Date | string | null;
}

export interface AllocationCalcInput {
  id: number;
  projectId: number;
  categoryCode: string;
  name: string;
  sortOrder: number;
  allocatedAmount: unknown;
  note: string | null;
}

export interface ExpenseCalcInput {
  allocationId: number;
  amount: unknown;
  status: ExpenseStatus;
}

export function clampProgress(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

export function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function toIsoOrNull(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function parseOptionalDate(
  value: unknown,
  fieldName: string,
): Date | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value !== "string") {
    throw new BadRequestException(
      `${fieldName} must be a valid YYYY-MM-DD or ISO 8601 date string`,
    );
  }
  const trimmed = value.trim();
  const isDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(trimmed);
  const isIsoDateTime = /^\d{4}-\d{2}-\d{2}T/.test(trimmed);
  if (!isDateOnly && !isIsoDateTime) {
    throw new BadRequestException(
      `${fieldName} must be a valid YYYY-MM-DD or ISO 8601 date string`,
    );
  }
  const normalized = isDateOnly ? `${trimmed}T00:00:00.000Z` : trimmed;
  const parsed = new Date(normalized);
  if (!Number.isFinite(parsed.getTime())) {
    throw new BadRequestException(
      `${fieldName} must be a valid YYYY-MM-DD or ISO 8601 date string`,
    );
  }
  if (isDateOnly && !parsed.toISOString().startsWith(trimmed)) {
    throw new BadRequestException(`${fieldName} is not a valid calendar date`);
  }
  return parsed;
}

export function computeMilestoneMetrics(
  milestone: MilestoneCalcInput,
  tasks: readonly TaskCalcInput[],
  now: Date = new Date(),
): MilestoneItemData {
  const linkedTasks = tasks.filter((t) => t.milestoneId === milestone.id);
  const totalTasks = linkedTasks.length;
  const doneTasks = linkedTasks.filter((t) => t.status === "DONE").length;
  // Treat IN_PROGRESS and IN_REVIEW as active work in flight for milestone status derivation.
  const inProgressTasks = linkedTasks.filter(
    (t) => t.status === "IN_PROGRESS" || t.status === "IN_REVIEW",
  ).length;

  let computedProgress: number;
  if (milestone.progressMode === "MANUAL") {
    computedProgress = clampProgress(milestone.manualProgress);
  } else if (totalTasks === 0) {
    computedProgress =
      milestone.status === "COMPLETED"
        ? 100
        : clampProgress(milestone.manualProgress);
  } else {
    const allHaveStoryPoints = linkedTasks.every(
      (t) => t.storyPoints != null && Number.isFinite(t.storyPoints) && t.storyPoints > 0,
    );
    if (allHaveStoryPoints) {
      const totalPoints = linkedTasks.reduce((sum, t) => sum + (t.storyPoints ?? 0), 0);
      const donePoints = linkedTasks
        .filter((t) => t.status === "DONE")
        .reduce((sum, t) => sum + (t.storyPoints ?? 0), 0);
      computedProgress =
        totalPoints > 0 ? clampProgress((donePoints / totalPoints) * 100) : 0;
    } else {
      computedProgress = clampProgress((doneTasks / totalTasks) * 100);
    }
  }

  const plannedEnd = milestone.plannedEndDate
    ? new Date(milestone.plannedEndDate)
    : null;
  const isOverdue = Boolean(
    plannedEnd &&
      plannedEnd.getTime() < now.getTime() &&
      computedProgress < 100 &&
      milestone.status !== "COMPLETED",
  );

  let derivedStatus: MilestoneStatus;
  if (milestone.progressMode === "MANUAL") {
    derivedStatus = milestone.status;
  } else if (totalTasks > 0) {
    if (computedProgress === 100) {
      derivedStatus = "COMPLETED";
    } else if (isOverdue) {
      derivedStatus = "DELAYED";
    } else if (computedProgress > 0 || inProgressTasks > 0) {
      derivedStatus = "IN_PROGRESS";
    } else {
      derivedStatus = "UPCOMING";
    }
  } else {
    derivedStatus = milestone.status;
  }

  return {
    id: milestone.id,
    projectId: milestone.projectId,
    code: milestone.code,
    title: milestone.title,
    description: milestone.description ?? null,
    sortOrder: milestone.sortOrder,
    weight: milestone.weight,
    plannedStartDate: toIsoOrNull(milestone.plannedStartDate),
    plannedEndDate: toIsoOrNull(milestone.plannedEndDate),
    actualStartDate: toIsoOrNull(milestone.actualStartDate),
    actualEndDate: toIsoOrNull(milestone.actualEndDate),
    status: milestone.status,
    derivedStatus,
    progressMode: milestone.progressMode,
    manualProgress: milestone.manualProgress,
    computedProgress,
    totalTasks,
    doneTasks,
    inProgressTasks,
    isOverdue,
  };
}

export function computeWeightedProjectProgress(
  milestones: ReadonlyArray<Pick<MilestoneItemData, "computedProgress" | "weight">>,
): number | null {
  if (milestones.length === 0) return null;
  const totalWeight = milestones.reduce(
    (sum, m) => sum + (Number.isFinite(m.weight) && m.weight > 0 ? m.weight : 0),
    0,
  );
  if (totalWeight > 0) {
    const weightedSum = milestones.reduce(
      (sum, m) =>
        sum +
        m.computedProgress *
          (Number.isFinite(m.weight) && m.weight > 0 ? m.weight : 0),
      0,
    );
    return clampProgress(weightedSum / totalWeight);
  }
  const avg =
    milestones.reduce((sum, m) => sum + m.computedProgress, 0) /
    milestones.length;
  return clampProgress(avg);
}

export function computeBudgetSummary(
  projectBudget: unknown,
  allocations: readonly AllocationCalcInput[],
  expenses: readonly ExpenseCalcInput[],
): BudgetSummaryData {
  const totalBudget = roundMoney(Number(projectBudget ?? 0));

  const totalsByAllocation = new Map<
    number,
    { paid: number; approved: number; draft: number }
  >();
  let disbursedTotal = 0;
  let approvedTotal = 0;

  for (const exp of expenses) {
    const amount = Number(exp.amount ?? 0);
    const bucket = totalsByAllocation.get(exp.allocationId) ?? {
      paid: 0,
      approved: 0,
      draft: 0,
    };
    if (exp.status === "PAID") {
      bucket.paid += amount;
      disbursedTotal += amount;
    } else if (exp.status === "APPROVED") {
      bucket.approved += amount;
      approvedTotal += amount;
    } else if (exp.status === "DRAFT") {
      bucket.draft += amount;
    }
    totalsByAllocation.set(exp.allocationId, bucket);
  }

  disbursedTotal = roundMoney(disbursedTotal);
  approvedTotal = roundMoney(approvedTotal);

  let allocatedTotal = 0;
  const allocationItems: BudgetAllocationItemData[] = allocations.map((a) => {
    const allocatedAmount = roundMoney(Number(a.allocatedAmount ?? 0));
    allocatedTotal += allocatedAmount;
    const bucket = totalsByAllocation.get(a.id) ?? {
      paid: 0,
      approved: 0,
      draft: 0,
    };
    const spentAmount = roundMoney(bucket.paid);
    const approvedAmount = roundMoney(bucket.approved);
    const draftAmount = roundMoney(bucket.draft);
    const remainingAmount = roundMoney(allocatedAmount - spentAmount);
    const allocationPct =
      totalBudget > 0 ? Math.round((allocatedAmount / totalBudget) * 100) : 0;
    const utilizationPct =
      allocatedAmount > 0 ? Math.round((spentAmount / allocatedAmount) * 100) : 0;

    return {
      id: a.id,
      projectId: a.projectId,
      categoryCode: a.categoryCode,
      name: a.name,
      sortOrder: a.sortOrder,
      allocatedAmount,
      spentAmount,
      approvedAmount,
      draftAmount,
      remainingAmount,
      allocationPct,
      utilizationPct,
      isOverBudget: spentAmount > allocatedAmount,
      note: a.note ?? null,
    };
  });

  allocatedTotal = roundMoney(allocatedTotal);
  const unallocatedBudget = roundMoney(totalBudget - allocatedTotal);
  const remainingBudget = roundMoney(totalBudget - disbursedTotal);
  const disbursementPct =
    totalBudget > 0 ? Math.round((disbursedTotal / totalBudget) * 100) : 0;

  return {
    totalBudget,
    allocatedTotal,
    unallocatedBudget,
    disbursedTotal,
    approvedTotal,
    remainingBudget,
    disbursementPct,
    isOverAllocated: allocatedTotal > totalBudget,
    isOverBudget: disbursedTotal > totalBudget,
    hasAllocations: allocations.length > 0,
    hasExpenses: expenses.length > 0,
    allocations: allocationItems,
  };
}

export function computeTaskSummary(
  tasks: readonly Pick<TaskCalcInput, "status" | "dueDate">[],
  now: Date = new Date(),
): TaskSummaryData {
  let todo = 0;
  let inProgress = 0;
  let inReview = 0;
  let done = 0;
  let overdue = 0;

  for (const task of tasks) {
    if (task.status === "TODO") todo++;
    else if (task.status === "IN_PROGRESS") inProgress++;
    else if (task.status === "IN_REVIEW") inReview++;
    else if (task.status === "DONE") done++;

    if (
      task.status !== "DONE" &&
      task.dueDate &&
      new Date(task.dueDate).getTime() < now.getTime()
    ) {
      overdue++;
    }
  }

  return {
    total: tasks.length,
    todo,
    inProgress,
    inReview,
    done,
    overdue,
  };
}

@Injectable()
export class ProjectOverviewService {
  private readonly authz: ResourceAuthzService;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() authz?: ResourceAuthzService,
  ) {
    this.authz = authz ?? new ResourceAuthzService(prisma);
  }

  private assertPositiveInt(value: number, label: string): number {
    if (!Number.isSafeInteger(value) || value < 1 || value > MAX_INT32) {
      throw new BadRequestException(`${label} must be a positive integer`);
    }
    return value;
  }

  private normalizeMilestonePayload(
    data: UpdateMilestoneData,
    requireCore: boolean,
  ) {
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new BadRequestException("Milestone data is required");
    }

    let code: string | undefined;
    if (data.code !== undefined || requireCore) {
      if (typeof data.code !== "string" || !data.code.trim() || data.code.trim().length > 50) {
        throw new BadRequestException("Milestone code must be 1 to 50 characters");
      }
      code = data.code.trim();
    }

    let title: string | undefined;
    if (data.title !== undefined || requireCore) {
      if (typeof data.title !== "string" || !data.title.trim() || data.title.trim().length > 191) {
        throw new BadRequestException("Milestone title must be 1 to 191 characters");
      }
      title = data.title.trim();
    }

    let description: string | null | undefined;
    if (data.description !== undefined) {
      if (data.description !== null && typeof data.description !== "string") {
        throw new BadRequestException("Milestone description must be a string");
      }
      description = data.description === null ? null : data.description.trim() || null;
    }

    let sortOrder: number | undefined;
    if (data.sortOrder !== undefined) {
      const parsed = Number(data.sortOrder);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > MAX_INT32) {
        throw new BadRequestException("sortOrder must be a non-negative integer");
      }
      sortOrder = parsed;
    }

    let weight: number | undefined;
    if (data.weight !== undefined) {
      const parsed = Number(data.weight);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1000) {
        throw new BadRequestException("weight must be a non-negative number");
      }
      weight = parsed;
    }

    if (
      data.status !== undefined &&
      !MILESTONE_STATUSES.includes(data.status)
    ) {
      throw new BadRequestException("Invalid milestone status");
    }

    if (
      data.progressMode !== undefined &&
      !MILESTONE_PROGRESS_MODES.includes(data.progressMode)
    ) {
      throw new BadRequestException("Invalid milestone progressMode");
    }

    let manualProgress: number | undefined;
    if (data.manualProgress !== undefined) {
      const parsed = Number(data.manualProgress);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 100) {
        throw new BadRequestException(
          "manualProgress must be an integer from 0 to 100",
        );
      }
      manualProgress = parsed;
    }

    return {
      ...(code !== undefined ? { code } : {}),
      ...(title !== undefined ? { title } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(sortOrder !== undefined ? { sortOrder } : {}),
      ...(weight !== undefined ? { weight } : {}),
      ...(data.plannedStartDate !== undefined
        ? { plannedStartDate: parseOptionalDate(data.plannedStartDate, "plannedStartDate") }
        : {}),
      ...(data.plannedEndDate !== undefined
        ? { plannedEndDate: parseOptionalDate(data.plannedEndDate, "plannedEndDate") }
        : {}),
      ...(data.actualStartDate !== undefined
        ? { actualStartDate: parseOptionalDate(data.actualStartDate, "actualStartDate") }
        : {}),
      ...(data.actualEndDate !== undefined
        ? { actualEndDate: parseOptionalDate(data.actualEndDate, "actualEndDate") }
        : {}),
      ...(data.status !== undefined ? { status: data.status } : {}),
      ...(data.progressMode !== undefined ? { progressMode: data.progressMode } : {}),
      ...(manualProgress !== undefined ? { manualProgress } : {}),
    };
  }

  private normalizeAllocationPayload(
    data: UpdateBudgetAllocationData,
    requireCore: boolean,
  ) {
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new BadRequestException("Budget allocation data is required");
    }

    let categoryCode: string | undefined;
    if (data.categoryCode !== undefined || requireCore) {
      if (
        typeof data.categoryCode !== "string" ||
        !data.categoryCode.trim() ||
        data.categoryCode.trim().length > 50
      ) {
        throw new BadRequestException("categoryCode must be 1 to 50 characters");
      }
      categoryCode = data.categoryCode.trim();
    }

    let name: string | undefined;
    if (data.name !== undefined || requireCore) {
      if (
        typeof data.name !== "string" ||
        !data.name.trim() ||
        data.name.trim().length > 191
      ) {
        throw new BadRequestException("Allocation name must be 1 to 191 characters");
      }
      name = data.name.trim();
    }

    let sortOrder: number | undefined;
    if (data.sortOrder !== undefined) {
      const parsed = Number(data.sortOrder);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > MAX_INT32) {
        throw new BadRequestException("sortOrder must be a non-negative integer");
      }
      sortOrder = parsed;
    }

    let allocatedAmount: number | undefined;
    if (data.allocatedAmount !== undefined) {
      const parsed = Number(data.allocatedAmount);
      if (!Number.isFinite(parsed) || parsed < 0) {
        throw new BadRequestException(
          "allocatedAmount must be a non-negative number",
        );
      }
      allocatedAmount = roundMoney(parsed);
    }

    let note: string | null | undefined;
    if (data.note !== undefined) {
      if (data.note !== null && typeof data.note !== "string") {
        throw new BadRequestException("note must be a string");
      }
      note = data.note === null ? null : data.note.trim() || null;
    }

    return {
      ...(categoryCode !== undefined ? { categoryCode } : {}),
      ...(name !== undefined ? { name } : {}),
      ...(sortOrder !== undefined ? { sortOrder } : {}),
      ...(allocatedAmount !== undefined ? { allocatedAmount } : {}),
      ...(note !== undefined ? { note } : {}),
    };
  }

  private normalizeExpensePayload(
    data: UpdateExpenseData,
    requireCore: boolean,
  ) {
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new BadRequestException("Expense data is required");
    }

    let allocationId: number | undefined;
    if (data.allocationId !== undefined || requireCore) {
      allocationId = this.assertPositiveInt(
        Number(data.allocationId),
        "allocationId",
      );
    }

    let milestoneId: number | null | undefined;
    if (data.milestoneId !== undefined) {
      milestoneId =
        data.milestoneId === null
          ? null
          : this.assertPositiveInt(Number(data.milestoneId), "milestoneId");
    }

    let amount: number | undefined;
    if (data.amount !== undefined || requireCore) {
      const parsed = Number(data.amount);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new BadRequestException("Expense amount must be greater than 0");
      }
      amount = roundMoney(parsed);
    }

    if (data.status !== undefined && !EXPENSE_STATUSES.includes(data.status)) {
      throw new BadRequestException("Invalid expense status");
    }

    let spentDate: Date | undefined;
    if (data.spentDate !== undefined || requireCore) {
      const parsed = parseOptionalDate(data.spentDate, "spentDate");
      if (!parsed) {
        throw new BadRequestException("spentDate is required");
      }
      spentDate = parsed;
    }

    let vendor: string | null | undefined;
    if (data.vendor !== undefined) {
      if (data.vendor !== null && typeof data.vendor !== "string") {
        throw new BadRequestException("vendor must be a string");
      }
      if (data.vendor && data.vendor.trim().length > 191) {
        throw new BadRequestException("vendor must be at most 191 characters");
      }
      vendor = data.vendor === null ? null : data.vendor.trim() || null;
    }

    let description: string | null | undefined;
    if (data.description !== undefined) {
      if (data.description !== null && typeof data.description !== "string") {
        throw new BadRequestException("description must be a string");
      }
      description =
        data.description === null ? null : data.description.trim() || null;
    }

    let receiptFileId: number | null | undefined;
    if (data.receiptFileId !== undefined) {
      receiptFileId =
        data.receiptFileId === null
          ? null
          : this.assertPositiveInt(Number(data.receiptFileId), "receiptFileId");
    }

    return {
      ...(allocationId !== undefined ? { allocationId } : {}),
      ...(milestoneId !== undefined ? { milestoneId } : {}),
      ...(amount !== undefined ? { amount } : {}),
      ...(data.status !== undefined ? { status: data.status } : {}),
      ...(spentDate !== undefined ? { spentDate } : {}),
      ...(vendor !== undefined ? { vendor } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(receiptFileId !== undefined ? { receiptFileId } : {}),
    };
  }

  private toExpenseItem(row: any): ExpenseItemData {
    return {
      id: row.id,
      projectId: row.projectId,
      allocationId: row.allocationId,
      allocationName: row.allocation?.name ?? "",
      allocationCategoryCode: row.allocation?.categoryCode ?? "",
      milestoneId: row.milestoneId ?? null,
      milestoneCode: row.milestone?.code ?? null,
      milestoneTitle: row.milestone?.title ?? null,
      amount: roundMoney(Number(row.amount ?? 0)),
      status: row.status,
      spentDate: toIsoOrNull(row.spentDate) ?? new Date().toISOString(),
      vendor: row.vendor ?? null,
      description: row.description ?? null,
      receiptFileId: row.receiptFileId ?? null,
      sourceType: row.sourceType ?? "MANUAL",
      sourceRefId: row.sourceRefId ?? null,
      isAutoGenerated: Boolean(row.isAutoGenerated),
      createdBy: row.createdBy,
      createdAt: toIsoOrNull(row.createdAt) ?? new Date().toISOString(),
      updatedAt: toIsoOrNull(row.updatedAt) ?? new Date().toISOString(),
    };
  }

  public async syncProjectProgress(
    projectId: number,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<number | null> {
    const milestones = await db.projectMilestone.findMany({
      where: { projectId },
      orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
    });
    if (milestones.length === 0) {
      return null;
    }

    const tasks = await db.task.findMany({
      where: { projectId, milestoneId: { not: null } },
      select: {
        id: true,
        milestoneId: true,
        status: true,
        storyPoints: true,
      },
    });

    const now = new Date();
    const computed = milestones.map((m) =>
      computeMilestoneMetrics(m as MilestoneCalcInput, tasks, now),
    );
    const weightedProgress = computeWeightedProjectProgress(computed);
    if (weightedProgress === null) return null;

    await db.project.update({
      where: { id: projectId },
      data: { progress: weightedProgress },
    });
    return weightedProgress;
  }

  public async getProjectOverview(
    projectId: number,
    actorUserId?: number,
  ): Promise<ProjectOverviewData> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(projectId, "Project ID");
    await this.authz.assertProjectAccess(actor, projectId, "read");

    const [
      project,
      milestones,
      allocations,
      expenses,
      tasks,
      costConfigRow,
      quotations,
      materialPlans,
      siteLocation,
    ] = await Promise.all([
      this.prisma.project.findUnique({
        where: { id: projectId, isDelete: false },
        select: {
          id: true,
          name: true,
          projectCode: true,
          location: true,
          status: true,
          progress: true,
          budget: true,
          contractValue: true,
          currency: true,
          expectedPersonnel: true,
          imageUrl: true,
          description: true,
          startDate: true,
          plannedEndDate: true,
          createdBy: true,
          modifiedBy: true,
          managerIds: true,
          participantIds: true,
        },
      }),
      this.prisma.projectMilestone.findMany({
        where: { projectId },
        orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
      }),
      this.prisma.projectBudgetAllocation.findMany({
        where: { projectId },
        orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
      }),
      this.prisma.projectExpense.findMany({
        where: { projectId },
        select: {
          allocationId: true,
          amount: true,
          status: true,
          sourceType: true,
        },
      }),
      this.prisma.task.findMany({
        where: { projectId },
        select: {
          id: true,
          milestoneId: true,
          status: true,
          storyPoints: true,
          dueDate: true,
        },
      }),
      (this.prisma as any).projectCostConfig?.findUnique
        ? (this.prisma as any).projectCostConfig.findUnique({
            where: { projectId },
          })
        : Promise.resolve(null),
      (this.prisma as any).projectQuotation?.findMany
        ? (this.prisma as any).projectQuotation.findMany({
            where: { projectId },
            select: {
              id: true,
              code: true,
              version: true,
              status: true,
              grandTotal: true,
              updatedAt: true,
            },
          })
        : Promise.resolve([]),
      (this.prisma as any).projectMaterialPlan?.findMany
        ? (this.prisma as any).projectMaterialPlan.findMany({
            where: { projectId },
            include: {
              material: {
                select: { code: true, name: true, category: true, unit: true },
              },
            },
          })
        : Promise.resolve([]),
      (this.prisma as any).stockLocation?.findUnique
        ? (this.prisma as any).stockLocation.findUnique({
            where: { projectId },
            select: { id: true },
          })
        : Promise.resolve(null),
    ]);

    if (!project) {
      throw new NotFoundException("Project not found");
    }

    const stockBalances: Array<{
      materialId: number;
      qtyOnHand: unknown;
      avgUnitCost: unknown;
    }> =
      siteLocation?.id != null && (this.prisma as any).stockBalance?.findMany
        ? await (this.prisma as any).stockBalance.findMany({
            where: { locationId: siteLocation.id },
            select: { materialId: true, qtyOnHand: true, avgUnitCost: true },
          })
        : [];
    const balancesByMaterialId = new Map<
      number,
      { qtyOnHand: unknown; avgUnitCost: unknown }
    >();
    for (const bal of stockBalances) {
      balancesByMaterialId.set(bal.materialId, bal);
    }

    const now = new Date();
    const computedMilestones = milestones.map((m) =>
      computeMilestoneMetrics(m as MilestoneCalcInput, tasks, now),
    );
    const progressSource = computedMilestones.length > 0 ? "MILESTONES" : "MANUAL";
    const weightedProgress = computeWeightedProjectProgress(computedMilestones);
    const budgetSummary = computeBudgetSummary(
      project.budget,
      allocations,
      expenses as ExpenseCalcInput[],
    );
    const taskSummary = computeTaskSummary(tasks, now);
    const contractValue =
      project.contractValue != null
        ? roundMoney(Number(project.contractValue))
        : null;
    const currency = project.currency ?? "VND";
    const costConfig = costConfigRow
      ? mapCostConfigRow(costConfigRow)
      : buildDefaultCostConfigData(projectId, "CUSTOM");
    const quotationSummary = computeQuotationOverviewSummary(
      quotations ?? [],
      contractValue,
      budgetSummary.totalBudget,
    );
    const expenseBreakdownBySource = computeExpenseBreakdownBySource(
      expenses as Array<{
        amount: unknown;
        status: string;
        sourceType?: string | null;
      }>,
    );
    const { overviewSummary: materialSummary } = computeProjectMaterialMetrics(
      materialPlans ?? [],
      balancesByMaterialId,
    );

    const projectData: ProjectData = {
      id: project.id,
      name: project.name,
      projectCode: project.projectCode,
      location: project.location,
      status: project.status,
      progress: weightedProgress ?? project.progress,
      budget: Number(project.budget),
      contractValue,
      currency,
      expectedPersonnel: project.expectedPersonnel,
      imageUrl: project.imageUrl ?? undefined,
      description: project.description,
      startDate: toIsoOrNull(project.startDate),
      plannedEndDate: toIsoOrNull(project.plannedEndDate),
      createdBy: project.createdBy,
      modifiedBy: project.modifiedBy,
      managerIds: project.managerIds,
      participantIds: project.participantIds,
    };

    return {
      project: projectData,
      progressSource,
      milestones: computedMilestones,
      budgetSummary,
      taskSummary,
      costConfig,
      quotationSummary,
      expenseBreakdownBySource,
      materialSummary,
    };
  }

  public async getMilestones(
    projectId: number,
    actorUserId?: number,
  ): Promise<{ data: MilestoneItemData[] }> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(projectId, "Project ID");
    await this.authz.assertProjectAccess(actor, projectId, "read");

    const [milestones, tasks] = await Promise.all([
      this.prisma.projectMilestone.findMany({
        where: { projectId },
        orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
      }),
      this.prisma.task.findMany({
        where: { projectId, milestoneId: { not: null } },
        select: { id: true, milestoneId: true, status: true, storyPoints: true },
      }),
    ]);

    const now = new Date();
    return {
      data: milestones.map((m) =>
        computeMilestoneMetrics(m as MilestoneCalcInput, tasks, now),
      ),
    };
  }

  public async createMilestone(
    projectId: number,
    data: CreateMilestoneData,
    actorUserId?: number,
  ): Promise<MilestoneItemData> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(projectId, "Project ID");
    await this.authz.assertProjectAccess(actor, projectId, "manage");
    const values = this.normalizeMilestonePayload(data, true);

    const created = await this.prisma.$transaction(async (db) => {
      const row = await db.projectMilestone.create({
        data: {
          projectId,
          code: values.code!,
          title: values.title!,
          description: values.description ?? null,
          sortOrder: values.sortOrder ?? 0,
          weight: values.weight ?? 25,
          plannedStartDate: values.plannedStartDate ?? null,
          plannedEndDate: values.plannedEndDate ?? null,
          actualStartDate: values.actualStartDate ?? null,
          actualEndDate: values.actualEndDate ?? null,
          status: values.status ?? "UPCOMING",
          progressMode: values.progressMode ?? "AUTO_FROM_TASKS",
          manualProgress: values.manualProgress ?? 0,
        },
      });
      await this.syncProjectProgress(projectId, db);
      return row;
    });

    return computeMilestoneMetrics(created as MilestoneCalcInput, []);
  }

  public async initDefaultMilestones(
    projectId: number,
    actorUserId?: number,
  ): Promise<{ data: MilestoneItemData[] }> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(projectId, "Project ID");
    await this.authz.assertProjectAccess(actor, projectId, "manage");

    const createdRows = await this.prisma.$transaction(async (db) => {
      const existingCount = await db.projectMilestone.count({
        where: { projectId },
      });
      if (existingCount > 0) {
        throw new BadRequestException("Project already has milestones");
      }

      const rows = [];
      for (const preset of DEFAULT_MILESTONES) {
        rows.push(
          await db.projectMilestone.create({
            data: {
              projectId,
              code: preset.code,
              title: preset.title,
              weight: preset.weight,
              sortOrder: preset.sortOrder,
              status: "UPCOMING",
              progressMode: "AUTO_FROM_TASKS",
              manualProgress: 0,
            },
          }),
        );
      }
      await this.syncProjectProgress(projectId, db);
      return rows;
    });

    const now = new Date();
    return {
      data: createdRows.map((m) =>
        computeMilestoneMetrics(m as MilestoneCalcInput, [], now),
      ),
    };
  }

  public async updateMilestone(
    milestoneId: number,
    data: UpdateMilestoneData,
    actorUserId?: number,
  ): Promise<MilestoneItemData> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(milestoneId, "Milestone ID");
    const values = this.normalizeMilestonePayload(data, false);

    const existing = await this.prisma.projectMilestone.findFirst({
      where: { id: milestoneId, project: { isDelete: false } },
    });
    if (!existing) {
      throw new NotFoundException("Milestone not found");
    }
    await this.authz.assertProjectAccess(actor, existing.projectId, "manage");

    const { updated, tasks } = await this.prisma.$transaction(async (db) => {
      const row = await db.projectMilestone.update({
        where: { id: milestoneId },
        data: values,
      });
      await this.syncProjectProgress(existing.projectId, db);
      const linkedTasks = await db.task.findMany({
        where: { projectId: existing.projectId, milestoneId },
        select: { id: true, milestoneId: true, status: true, storyPoints: true },
      });
      return { updated: row, tasks: linkedTasks };
    });

    return computeMilestoneMetrics(updated as MilestoneCalcInput, tasks);
  }

  public async deleteMilestone(
    milestoneId: number,
    actorUserId?: number,
  ): Promise<{ deleted: true; id: number }> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(milestoneId, "Milestone ID");

    const existing = await this.prisma.projectMilestone.findFirst({
      where: { id: milestoneId, project: { isDelete: false } },
      select: { id: true, projectId: true },
    });
    if (!existing) {
      throw new NotFoundException("Milestone not found");
    }
    await this.authz.assertProjectAccess(actor, existing.projectId, "manage");

    await this.prisma.$transaction(async (db) => {
      await db.projectMilestone.delete({ where: { id: milestoneId } });
      await this.syncProjectProgress(existing.projectId, db);
    });

    return { deleted: true, id: milestoneId };
  }

  public async getBudgetAllocations(
    projectId: number,
    actorUserId?: number,
  ): Promise<{ data: BudgetAllocationItemData[] }> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(projectId, "Project ID");
    await this.authz.assertProjectAccess(actor, projectId, "read");

    const [project, allocations, expenses] = await Promise.all([
      this.prisma.project.findUnique({
        where: { id: projectId, isDelete: false },
        select: { budget: true },
      }),
      this.prisma.projectBudgetAllocation.findMany({
        where: { projectId },
        orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
      }),
      this.prisma.projectExpense.findMany({
        where: { projectId },
        select: { allocationId: true, amount: true, status: true },
      }),
    ]);

    if (!project) {
      throw new NotFoundException("Project not found");
    }

    const summary = computeBudgetSummary(
      project.budget,
      allocations,
      expenses as ExpenseCalcInput[],
    );
    return { data: summary.allocations };
  }

  public async createBudgetAllocation(
    projectId: number,
    data: CreateBudgetAllocationData,
    actorUserId?: number,
  ): Promise<BudgetAllocationItemData> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(projectId, "Project ID");
    await this.authz.assertProjectAccess(actor, projectId, "manage");
    const values = this.normalizeAllocationPayload(data, true);

    const [project, created] = await Promise.all([
      this.prisma.project.findUnique({
        where: { id: projectId, isDelete: false },
        select: { budget: true },
      }),
      this.prisma.projectBudgetAllocation.create({
        data: {
          projectId,
          categoryCode: values.categoryCode!,
          name: values.name!,
          sortOrder: values.sortOrder ?? 0,
          allocatedAmount: values.allocatedAmount ?? 0,
          note: values.note ?? null,
        },
      }),
    ]);

    const summary = computeBudgetSummary(project?.budget ?? 0, [created], []);
    return summary.allocations[0];
  }

  public async initDefaultBudgetAllocations(
    projectId: number,
    actorUserId?: number,
  ): Promise<{ data: BudgetAllocationItemData[] }> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(projectId, "Project ID");
    await this.authz.assertProjectAccess(actor, projectId, "manage");

    const { totalBudget, rows } = await this.prisma.$transaction(async (db) => {
      const project = await db.project.findUnique({
        where: { id: projectId, isDelete: false },
        select: { budget: true },
      });
      if (!project) {
        throw new NotFoundException("Project not found");
      }
      const existingCount = await db.projectBudgetAllocation.count({
        where: { projectId },
      });
      if (existingCount > 0) {
        throw new BadRequestException("Project already has budget allocations");
      }

      const budget = roundMoney(Number(project.budget ?? 0));
      const structureAmount = roundMoney(budget * 0.48);
      const meFireAmount = roundMoney(budget * 0.27);
      const laborOpsAmount = roundMoney(budget - structureAmount - meFireAmount);

      const presets = [
        {
          categoryCode: "STRUCTURE",
          name: "Vật tư kết cấu & hoàn thiện",
          allocatedAmount: structureAmount,
          sortOrder: 1,
        },
        {
          categoryCode: "ME_FIRE",
          name: "Hệ thống cơ điện & PCCC (M&E)",
          allocatedAmount: meFireAmount,
          sortOrder: 2,
        },
        {
          categoryCode: "LABOR_OPS",
          name: "Nhân công & Vận hành hiện trường",
          allocatedAmount: laborOpsAmount,
          sortOrder: 3,
        },
      ];

      const created = [];
      for (const preset of presets) {
        created.push(
          await db.projectBudgetAllocation.create({
            data: { projectId, ...preset },
          }),
        );
      }
      return { totalBudget: budget, rows: created };
    });

    const summary = computeBudgetSummary(totalBudget, rows, []);
    return { data: summary.allocations };
  }

  public async updateBudgetAllocation(
    allocationId: number,
    data: UpdateBudgetAllocationData,
    actorUserId?: number,
  ): Promise<BudgetAllocationItemData> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(allocationId, "Budget allocation ID");
    const values = this.normalizeAllocationPayload(data, false);

    const existing = await this.prisma.projectBudgetAllocation.findFirst({
      where: { id: allocationId, project: { isDelete: false } },
      include: { project: { select: { budget: true } } },
    });
    if (!existing) {
      throw new NotFoundException("Budget allocation not found");
    }
    await this.authz.assertProjectAccess(actor, existing.projectId, "manage");

    const [updated, expenses] = await Promise.all([
      this.prisma.projectBudgetAllocation.update({
        where: { id: allocationId },
        data: values,
      }),
      this.prisma.projectExpense.findMany({
        where: { allocationId },
        select: { allocationId: true, amount: true, status: true },
      }),
    ]);

    const summary = computeBudgetSummary(
      existing.project.budget,
      [updated],
      expenses as ExpenseCalcInput[],
    );
    return summary.allocations[0];
  }

  public async deleteBudgetAllocation(
    allocationId: number,
    actorUserId?: number,
  ): Promise<{ deleted: true; id: number }> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(allocationId, "Budget allocation ID");

    const existing = await this.prisma.projectBudgetAllocation.findFirst({
      where: { id: allocationId, project: { isDelete: false } },
      select: { id: true, projectId: true },
    });
    if (!existing) {
      throw new NotFoundException("Budget allocation not found");
    }
    await this.authz.assertProjectAccess(actor, existing.projectId, "manage");

    const linkedExpenses = await this.prisma.projectExpense.count({
      where: { allocationId },
    });
    if (linkedExpenses > 0) {
      throw new BadRequestException(
        "Cannot delete budget allocation while expenses reference it",
      );
    }

    await this.prisma.projectBudgetAllocation.delete({
      where: { id: allocationId },
    });
    return { deleted: true, id: allocationId };
  }

  private async validateExpenseRelations(
    projectId: number,
    allocationId: number | undefined,
    milestoneId: number | null | undefined,
    receiptFileId: number | null | undefined,
  ): Promise<void> {
    if (allocationId !== undefined) {
      const allocation = await this.prisma.projectBudgetAllocation.findUnique({
        where: { id: allocationId },
        select: { id: true, projectId: true },
      });
      if (!allocation || allocation.projectId !== projectId) {
        throw new BadRequestException(
          "Budget allocation must belong to this project",
        );
      }
    }

    if (milestoneId != null) {
      const milestone = await this.prisma.projectMilestone.findUnique({
        where: { id: milestoneId },
        select: { id: true, projectId: true },
      });
      if (!milestone || milestone.projectId !== projectId) {
        throw new BadRequestException("Milestone must belong to this project");
      }
    }

    if (receiptFileId != null) {
      const file = await this.prisma.file.findUnique({
        where: { id: receiptFileId },
        select: { id: true, projectId: true },
      });
      if (!file) {
        throw new BadRequestException("Receipt file not found");
      }
      if (file.projectId != null && file.projectId !== projectId) {
        throw new BadRequestException(
          "Receipt file must belong to this project",
        );
      }
    }
  }

  public async getExpenses(
    projectId: number,
    query: ExpenseListQuery = {},
    actorUserId?: number,
  ): Promise<ExpenseListData> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(projectId, "Project ID");
    await this.authz.assertProjectAccess(actor, projectId, "read");

    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 50;
    if (
      !Number.isSafeInteger(page) ||
      page < 1 ||
      !Number.isInteger(pageSize) ||
      pageSize < 1 ||
      pageSize > 100 ||
      !Number.isSafeInteger((page - 1) * pageSize)
    ) {
      throw new BadRequestException(
        "Page must be a positive integer and pageSize must be from 1 to 100",
      );
    }

    if (query.allocationId !== undefined) {
      this.assertPositiveInt(query.allocationId, "allocationId");
    }
    if (query.milestoneId !== undefined) {
      this.assertPositiveInt(query.milestoneId, "milestoneId");
    }
    if (query.status !== undefined && !EXPENSE_STATUSES.includes(query.status)) {
      throw new BadRequestException("Invalid expense status");
    }

    const where: Prisma.ProjectExpenseWhereInput = {
      projectId,
      ...(query.allocationId !== undefined
        ? { allocationId: query.allocationId }
        : {}),
      ...(query.milestoneId !== undefined
        ? { milestoneId: query.milestoneId }
        : {}),
      ...(query.status !== undefined ? { status: query.status } : {}),
    };

    const [rows, total] = await Promise.all([
      this.prisma.projectExpense.findMany({
        where,
        skip: (page - 1) * pageSize,
        take: pageSize,
        orderBy: [{ spentDate: "desc" }, { id: "desc" }],
        include: {
          allocation: { select: { name: true, categoryCode: true } },
          milestone: { select: { code: true, title: true } },
        },
      }),
      this.prisma.projectExpense.count({ where }),
    ]);

    return {
      items: rows.map((row) => this.toExpenseItem(row)),
      total,
      page,
      pageSize,
    };
  }

  public async createExpense(
    projectId: number,
    data: CreateExpenseData,
    actorUserId?: number,
  ): Promise<ExpenseItemData> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(projectId, "Project ID");
    await this.authz.assertProjectAccess(actor, projectId, "manage");

    const values = this.normalizeExpensePayload(data, true);
    await this.validateExpenseRelations(
      projectId,
      values.allocationId,
      values.milestoneId,
      values.receiptFileId,
    );

    const created = await this.prisma.projectExpense.create({
      data: {
        projectId,
        allocationId: values.allocationId!,
        milestoneId: values.milestoneId ?? null,
        amount: values.amount!,
        status: values.status ?? "DRAFT",
        spentDate: values.spentDate!,
        vendor: values.vendor ?? null,
        description: values.description ?? null,
        receiptFileId: values.receiptFileId ?? null,
        createdBy: actor.userId,
      },
      include: {
        allocation: { select: { name: true, categoryCode: true } },
        milestone: { select: { code: true, title: true } },
      },
    });

    return this.toExpenseItem(created);
  }

  public async updateExpense(
    expenseId: number,
    data: UpdateExpenseData,
    actorUserId?: number,
  ): Promise<ExpenseItemData> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(expenseId, "Expense ID");
    const values = this.normalizeExpensePayload(data, false);

    const existing = await this.prisma.projectExpense.findFirst({
      where: { id: expenseId, project: { isDelete: false } },
      select: { id: true, projectId: true, isAutoGenerated: true },
    });
    if (!existing) {
      throw new NotFoundException("Expense not found");
    }
    await this.authz.assertProjectAccess(actor, existing.projectId, "manage");
    if (existing.isAutoGenerated) {
      throw new BadRequestException(
        "Khoản chi tự động từ chứng từ nguồn — vui lòng hủy phiếu gốc thay vì xóa/sửa trực tiếp",
      );
    }

    await this.validateExpenseRelations(
      existing.projectId,
      values.allocationId,
      values.milestoneId,
      values.receiptFileId,
    );

    const updated = await this.prisma.projectExpense.update({
      where: { id: expenseId },
      data: values,
      include: {
        allocation: { select: { name: true, categoryCode: true } },
        milestone: { select: { code: true, title: true } },
      },
    });

    return this.toExpenseItem(updated);
  }

  public async deleteExpense(
    expenseId: number,
    actorUserId?: number,
  ): Promise<{ deleted: true; id: number }> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(expenseId, "Expense ID");

    const existing = await this.prisma.projectExpense.findFirst({
      where: { id: expenseId, project: { isDelete: false } },
      select: { id: true, projectId: true, isAutoGenerated: true },
    });
    if (!existing) {
      throw new NotFoundException("Expense not found");
    }
    await this.authz.assertProjectAccess(actor, existing.projectId, "manage");
    if (existing.isAutoGenerated) {
      throw new BadRequestException(
        "Khoản chi tự động từ chứng từ nguồn — vui lòng hủy phiếu gốc thay vì xóa/sửa trực tiếp",
      );
    }

    await this.prisma.projectExpense.delete({ where: { id: expenseId } });
    return { deleted: true, id: expenseId };
  }
}
