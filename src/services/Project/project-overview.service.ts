import { randomBytes } from "node:crypto";
import {
  BadRequestException,
  ConflictException,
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
  OverviewPnlSnapshotData,
  PortfolioAlert,
  PortfolioProjectRow,
  PortfolioSummaryData,
  ProjectHealthStatus,
  ProjectOverviewData,
  ProjectPnlAlert,
  ProjectPnlCategoryVariance,
  ProjectPnlData,
  ProjectPnlMilestoneCost,
  ProjectPnlMonthlySpend,
  TaskSummaryData,
  UpdateBudgetAllocationData,
  UpdateExpenseData,
  UpdateMilestoneData,
  VoidExpenseResult,
} from "../../IService/IProjectOverviewService";
import {
  type AuthzActor,
  ResourceAuthzService,
} from "../Auth/resource-authz.service";
import { computeOverviewLaborSummary } from "../Labor/labor.service";
import {
  computeExpenseBreakdownBySource,
  computeProjectMaterialMetrics,
} from "../Material/material.service";
import {
  assertDirectorApprovalIfRequired,
  isActiveExpenseRow,
  isNormalExpenseRow,
  needsDirectorApprovalForAmount,
  resolveExpenseNetAmount,
  resolveExpenseVatAmount,
  voidAndReverseExpenseInTx,
  writeFinancialAuditLog,
} from "./financial-hardening.util";
import {
  buildDefaultCostConfigData,
  computeQuotationOverviewSummary,
  mapCostConfigRow,
  round1,
} from "./project-quotation.service";

const MAX_INT32 = 2147483647;
export const MAX_DECIMAL_18_2 = 999_999_999_999_999;
export const MAX_DECIMAL_14_4 = 999_999_999;

export function parseStrictNumber(value: unknown, label: string): number {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new BadRequestException(`${label} must be a finite number`);
    }
    return value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      throw new BadRequestException(`${label} must be a valid number`);
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) {
      throw new BadRequestException(`${label} must be a finite number`);
    }
    return parsed;
  }
  throw new BadRequestException(`${label} must be a valid number`);
}

export function parseStrictPositiveInt(value: unknown, label: string): number {
  const parsed = parseStrictNumber(value, label);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_INT32) {
    throw new BadRequestException(`${label} must be a positive integer`);
  }
  return parsed;
}

export function parseStrictOptionalString(
  value: unknown,
  label: string,
  maxLen?: number,
): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") {
    throw new BadRequestException(`${label} must be a string`);
  }
  if (value === "") return null;
  const trimmed = value.trim();
  if (!trimmed) {
    throw new BadRequestException(`${label} cannot be whitespace-only`);
  }
  if (maxLen && trimmed.length > maxLen) {
    throw new BadRequestException(
      `${label} must be at most ${maxLen} characters`,
    );
  }
  return trimmed;
}

export function generateDateStampedCode(prefix: string, now: Date = new Date()): string {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  const d = String(now.getUTCDate()).padStart(2, "0");
  const suffix = randomBytes(2).toString("hex").toUpperCase();
  return `${prefix}-${y}${m}${d}-${suffix}`;
}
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
  "VOIDED",
];
const MUTABLE_EXPENSE_STATUSES: readonly Exclude<ExpenseStatus, "VOIDED">[] = [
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
  subtotalNet?: unknown;
  vatAmount?: unknown;
  status: ExpenseStatus | string;
  entryType?: string | null;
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
  let disbursedVatTotal = 0;
  let approvedVatTotal = 0;
  let activeOrDraftCount = 0;

  for (const exp of expenses) {
    if (!isNormalExpenseRow(exp) || exp.status === "VOIDED") continue;
    activeOrDraftCount += 1;
    const amount = resolveExpenseNetAmount(exp);
    const vat = resolveExpenseVatAmount(exp);
    const bucket = totalsByAllocation.get(exp.allocationId) ?? {
      paid: 0,
      approved: 0,
      draft: 0,
    };
    if (exp.status === "PAID") {
      bucket.paid += amount;
      disbursedTotal += amount;
      disbursedVatTotal += vat;
    } else if (exp.status === "APPROVED") {
      bucket.approved += amount;
      approvedTotal += amount;
      approvedVatTotal += vat;
    } else if (exp.status === "DRAFT") {
      bucket.draft += amount;
    }
    totalsByAllocation.set(exp.allocationId, bucket);
  }

  disbursedTotal = roundMoney(disbursedTotal);
  approvedTotal = roundMoney(approvedTotal);
  disbursedVatTotal = roundMoney(disbursedVatTotal);
  approvedVatTotal = roundMoney(approvedVatTotal);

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
    disbursedVatTotal,
    approvedVatTotal,
    remainingBudget,
    disbursementPct,
    isOverAllocated: allocatedTotal > totalBudget,
    isOverBudget: disbursedTotal > totalBudget,
    hasAllocations: allocations.length > 0,
    hasExpenses: activeOrDraftCount > 0,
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

export type ExpenseSourceBucket =
  | "material"
  | "labor"
  | "subcontractor"
  | "manual";

export function classifyExpenseBucket(
  sourceType?: string | null,
): ExpenseSourceBucket {
  if (
    sourceType === "MATERIAL_PURCHASE" ||
    sourceType === "MATERIAL_ISSUE" ||
    sourceType === "MATERIAL_ADJUSTMENT"
  ) {
    return "material";
  }
  if (sourceType === "LABOR_TIMESHEET" || sourceType === "SALARY_ALLOCATION") {
    return "labor";
  }
  if (sourceType === "SUBCONTRACT_PAYMENT") {
    return "subcontractor";
  }
  return "manual";
}

export interface PnlExpenseCalcInput {
  allocationId: number;
  milestoneId?: number | null;
  amount: unknown;
  subtotalNet?: unknown;
  vatAmount?: unknown;
  status: ExpenseStatus | string;
  entryType?: string | null;
  sourceType?: string | null;
  spentDate?: Date | string | null;
}

export interface PnlSubcontractCalcInput {
  status: string;
  contractValue: unknown;
  acceptances?: ReadonlyArray<{
    status: string;
    grossAmount: unknown;
  }>;
}

export function computeProjectPnlMetrics(input: {
  project: {
    id: number;
    name: string;
    projectCode: string;
    progress: number;
    currency?: string | null;
    contractValue?: unknown;
    contractValueVat?: unknown;
    contractValueGross?: unknown;
    budget: unknown;
  };
  milestones: readonly MilestoneItemData[];
  budgetSummary: BudgetSummaryData;
  expenses: readonly PnlExpenseCalcInput[];
  subcontracts: readonly PnlSubcontractCalcInput[];
  overPlanMaterialCount?: number;
}): ProjectPnlData {
  const { project, milestones, budgetSummary, expenses, subcontracts } = input;
  const currency = project.currency ?? "VND";
  const contractValue =
    project.contractValue != null
      ? roundMoney(Number(project.contractValue))
      : null;
  const contractValueVat =
    project.contractValueVat != null
      ? roundMoney(Number(project.contractValueVat))
      : null;
  const contractValueGross =
    project.contractValueGross != null
      ? roundMoney(Number(project.contractValueGross))
      : null;
  const budgetBaseline = budgetSummary.totalBudget;
  const progress = clampProgress(project.progress);

  const costBySource = {
    material: { paid: 0, approved: 0 },
    labor: { paid: 0, approved: 0 },
    subcontractor: { paid: 0, approved: 0 },
    manual: { paid: 0, approved: 0 },
  };
  const milestoneCostMap = new Map<
    number,
    { paid: number; approved: number }
  >();
  const monthlyMap = new Map<
    string,
    { material: number; labor: number; subcontractor: number; manual: number }
  >();

  let actualCost = 0;
  let committedCost = 0;
  let actualVatTotal = 0;
  let committedVatTotal = 0;

  for (const exp of expenses) {
    if (!isActiveExpenseRow(exp)) continue;
    const amount = resolveExpenseNetAmount(exp);
    const vat = resolveExpenseVatAmount(exp);
    const bucket = classifyExpenseBucket(exp.sourceType);
    if (exp.status === "PAID") {
      actualCost += amount;
      actualVatTotal += vat;
      costBySource[bucket].paid += amount;
      if (exp.milestoneId != null) {
        const mb = milestoneCostMap.get(exp.milestoneId) ?? {
          paid: 0,
          approved: 0,
        };
        mb.paid += amount;
        milestoneCostMap.set(exp.milestoneId, mb);
      }
      if (exp.spentDate) {
        const d =
          exp.spentDate instanceof Date
            ? exp.spentDate
            : new Date(exp.spentDate);
        if (Number.isFinite(d.getTime())) {
          const monthKey = d.toISOString().slice(0, 7);
          const mBucket = monthlyMap.get(monthKey) ?? {
            material: 0,
            labor: 0,
            subcontractor: 0,
            manual: 0,
          };
          mBucket[bucket] += amount;
          monthlyMap.set(monthKey, mBucket);
        }
      }
    } else if (exp.status === "APPROVED") {
      committedCost += amount;
      committedVatTotal += vat;
      costBySource[bucket].approved += amount;
      if (exp.milestoneId != null) {
        const mb = milestoneCostMap.get(exp.milestoneId) ?? {
          paid: 0,
          approved: 0,
        };
        mb.approved += amount;
        milestoneCostMap.set(exp.milestoneId, mb);
      }
    }
  }

  actualCost = roundMoney(actualCost);
  committedCost = roundMoney(committedCost);
  actualVatTotal = roundMoney(actualVatTotal);
  committedVatTotal = roundMoney(committedVatTotal);
  for (const key of [
    "material",
    "labor",
    "subcontractor",
    "manual",
  ] as const) {
    costBySource[key].paid = roundMoney(costBySource[key].paid);
    costBySource[key].approved = roundMoney(costBySource[key].approved);
  }

  let subcontractRemaining = 0;
  for (const sub of subcontracts) {
    if (sub.status !== "ACTIVE") continue;
    const subVal = Number(sub.contractValue ?? 0);
    const acceptedGross = (sub.acceptances ?? []).reduce(
      (sum, acc) =>
        acc.status === "APPROVED" || acc.status === "PAID"
          ? sum + Number(acc.grossAmount ?? 0)
          : sum,
      0,
    );
    subcontractRemaining += Math.max(0, subVal - acceptedGross);
  }
  subcontractRemaining = roundMoney(subcontractRemaining);

  const totalExposure = roundMoney(
    actualCost + committedCost + subcontractRemaining,
  );
  const earnedValue = roundMoney(budgetBaseline * (progress / 100));
  const rawCpi =
    actualCost > 0 && budgetBaseline > 0 ? earnedValue / actualCost : null;
  const cpi = rawCpi != null ? roundMoney(rawCpi) : null;
  let eac: number | null;
  if (budgetBaseline <= 0) {
    eac = actualCost > 0 ? actualCost : null;
  } else if (rawCpi != null && rawCpi > 0) {
    eac = roundMoney(budgetBaseline / rawCpi);
  } else if (actualCost > 0) {
    // Budgeted project with 0% progress and non-zero spend: additive forecast (BAC + AC)
    eac = roundMoney(budgetBaseline + actualCost);
  } else {
    eac = null;
  }
  const costVariance = roundMoney(earnedValue - actualCost);

  const targetMargin =
    contractValue != null ? roundMoney(contractValue - budgetBaseline) : null;
  const targetMarginPct =
    contractValue && contractValue > 0 && targetMargin != null
      ? round1((targetMargin / contractValue) * 100)
      : null;
  const currentMargin =
    contractValue != null ? roundMoney(contractValue - actualCost) : null;
  const projectedMargin =
    contractValue != null && eac != null
      ? roundMoney(contractValue - eac)
      : contractValue != null
        ? roundMoney(contractValue - budgetBaseline)
        : null;
  const projectedMarginPct =
    contractValue && contractValue > 0 && projectedMargin != null
      ? round1((projectedMargin / contractValue) * 100)
      : null;

  let healthStatus: ProjectHealthStatus;
  if (budgetBaseline <= 0 && actualCost <= 0) {
    healthStatus = "NO_DATA";
  } else if (
    (cpi != null && cpi < 0.9) ||
    (contractValue != null && eac != null && eac > contractValue) ||
    (budgetBaseline > 0 && actualCost > budgetBaseline)
  ) {
    healthStatus = "AT_RISK";
  } else if (
    (cpi != null && cpi < 1.0) ||
    (budgetBaseline > 0 && totalExposure > budgetBaseline)
  ) {
    healthStatus = "WATCH";
  } else {
    healthStatus = "HEALTHY";
  }

  const categoryVariance: ProjectPnlCategoryVariance[] =
    budgetSummary.allocations.map((a) => ({
      allocationId: a.id,
      categoryCode: a.categoryCode,
      name: a.name,
      allocatedAmount: a.allocatedAmount,
      spentAmount: a.spentAmount,
      approvedAmount: a.approvedAmount,
      variance: roundMoney(a.allocatedAmount - a.spentAmount),
      utilizationPct: a.utilizationPct,
      isOverBudget: a.isOverBudget,
    }));

  const milestoneCostBreakdown: ProjectPnlMilestoneCost[] = milestones.map(
    (m) => {
      const mb = milestoneCostMap.get(m.id) ?? { paid: 0, approved: 0 };
      return {
        milestoneId: m.id,
        code: m.code,
        title: m.title,
        computedProgress: m.computedProgress,
        derivedStatus: m.derivedStatus,
        isOverdue: m.isOverdue,
        spentAmount: roundMoney(mb.paid),
        approvedAmount: roundMoney(mb.approved),
      };
    },
  );

  const monthlySpendSeries: ProjectPnlMonthlySpend[] = Array.from(
    monthlyMap.entries(),
  )
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, v]) => {
      const material = roundMoney(v.material);
      const labor = roundMoney(v.labor);
      const subcontractor = roundMoney(v.subcontractor);
      const manual = roundMoney(v.manual);
      return {
        month,
        material,
        labor,
        subcontractor,
        manual,
        total: roundMoney(material + labor + subcontractor + manual),
      };
    });

  const alerts: ProjectPnlAlert[] = [];
  if (cpi != null && cpi < 0.9) {
    alerts.push({
      severity: "danger",
      code: "CPI_CRITICAL",
      message: `Chỉ số hiệu quả chi phí CPI ở mức rủi ro cao (${cpi}) — chi phí thực tế đang vượt đáng kể giá trị hoàn thành.`,
    });
  } else if (cpi != null && cpi < 1.0) {
    alerts.push({
      severity: "warning",
      code: "CPI_WARNING",
      message: `Chỉ số hiệu quả chi phí CPI dưới 1.0 (${cpi}) — cần rà soát định mức và kiểm soát chi phí.`,
    });
  }

  if (projectedMargin != null && projectedMargin < 0) {
    alerts.push({
      severity: "danger",
      code: "NEGATIVE_PROJECTED_MARGIN",
      message: `Lợi nhuận dự phóng đang âm (${projectedMargin.toLocaleString("en-US")} ${currency}) — dự án có nguy cơ lỗ khi hoàn thành.`,
    });
  }

  if (budgetBaseline > 0 && actualCost > budgetBaseline) {
    alerts.push({
      severity: "danger",
      code: "OVER_BUDGET",
      message: "Chi phí thực chi đã vượt ngân sách dự toán tổng của dự án.",
    });
  } else if (budgetBaseline > 0 && totalExposure > budgetBaseline) {
    alerts.push({
      severity: "warning",
      code: "EXPOSURE_OVER_BUDGET",
      message:
        "Tổng cam kết chi phí (thực chi + chờ thanh toán + khoán còn lại) đã vượt ngân sách dự toán.",
    });
  }

  const overBudgetCategories = categoryVariance.filter((c) => c.isOverBudget);
  if (overBudgetCategories.length > 0) {
    const names = overBudgetCategories.map((c) => c.name).join(", ");
    alerts.push({
      severity: "warning",
      code: "OVER_BUDGET_CATEGORIES",
      message: `Có ${overBudgetCategories.length} hạng mục vượt dự toán phân bổ: ${names}.`,
    });
  }

  const overdueMilestones = milestones.filter((m) => m.isOverdue);
  if (overdueMilestones.length > 0) {
    const codes = overdueMilestones.map((m) => m.code).join(", ");
    alerts.push({
      severity: "warning",
      code: "OVERDUE_MILESTONES",
      message: `Có ${overdueMilestones.length} mốc tiến độ bị trễ hạn (${codes}).`,
    });
  }

  const overPlanCount = input.overPlanMaterialCount ?? 0;
  if (overPlanCount > 0) {
    alerts.push({
      severity: "warning",
      code: "OVER_PLAN_MATERIALS",
      message: `Có ${overPlanCount} vật tư xuất dùng vượt định mức kế hoạch.`,
    });
  }

  return {
    projectId: project.id,
    projectName: project.name,
    projectCode: project.projectCode,
    progress,
    currency,
    contractValue,
    contractValueVat,
    contractValueGross,
    budgetBaseline,
    actualCost,
    committedCost,
    actualVatTotal,
    committedVatTotal,
    subcontractRemaining,
    totalExposure,
    earnedValue,
    cpi,
    eac,
    costVariance,
    targetMargin,
    targetMarginPct,
    currentMargin,
    projectedMargin,
    projectedMarginPct,
    healthStatus,
    alerts,
    costBySource,
    categoryVariance,
    milestoneCostBreakdown,
    monthlySpendSeries,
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
      description = parseStrictOptionalString(
        data.description,
        "Milestone description",
      );
    }

    let sortOrder: number | undefined;
    if (data.sortOrder !== undefined) {
      const parsed = parseStrictNumber(data.sortOrder, "sortOrder");
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > MAX_INT32) {
        throw new BadRequestException("sortOrder must be a non-negative integer");
      }
      sortOrder = parsed;
    }

    let weight: number | undefined;
    if (data.weight !== undefined) {
      const parsed = parseStrictNumber(data.weight, "weight");
      if (parsed < 0 || parsed > 1000) {
        throw new BadRequestException("weight must be between 0 and 1000");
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
      const parsed = parseStrictNumber(data.manualProgress, "manualProgress");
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
      const parsed = parseStrictNumber(data.sortOrder, "sortOrder");
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > MAX_INT32) {
        throw new BadRequestException("sortOrder must be a non-negative integer");
      }
      sortOrder = parsed;
    }

    let allocatedAmount: number | undefined;
    if (data.allocatedAmount !== undefined) {
      const parsed = parseStrictNumber(data.allocatedAmount, "allocatedAmount");
      if (parsed < 0 || parsed > MAX_DECIMAL_18_2) {
        throw new BadRequestException(
          `allocatedAmount must be between 0 and ${MAX_DECIMAL_18_2}`,
        );
      }
      allocatedAmount = roundMoney(parsed);
    }

    let note: string | null | undefined;
    if (data.note !== undefined) {
      note = parseStrictOptionalString(data.note, "note");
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
      allocationId = parseStrictPositiveInt(data.allocationId, "allocationId");
    }

    let milestoneId: number | null | undefined;
    if (data.milestoneId !== undefined) {
      milestoneId =
        data.milestoneId === null
          ? null
          : parseStrictPositiveInt(data.milestoneId, "milestoneId");
    }

    let amount: number | undefined;
    if (data.amount !== undefined || (requireCore && data.subtotalNet === undefined)) {
      const parsed = parseStrictNumber(data.amount, "amount");
      if (parsed <= 0 || parsed > MAX_DECIMAL_18_2) {
        throw new BadRequestException(
          `Expense amount must be greater than 0 and at most ${MAX_DECIMAL_18_2}`,
        );
      }
      amount = roundMoney(parsed);
    }

    let subtotalNet: number | undefined;
    if (data.subtotalNet !== undefined) {
      const parsed = parseStrictNumber(data.subtotalNet, "subtotalNet");
      if (parsed <= 0 || parsed > MAX_DECIMAL_18_2) {
        throw new BadRequestException(
          `Expense subtotalNet must be greater than 0 and at most ${MAX_DECIMAL_18_2}`,
        );
      }
      subtotalNet = roundMoney(parsed);
      amount = subtotalNet;
    } else if (amount !== undefined) {
      subtotalNet = amount;
    }

    let vatAmount: number | undefined;
    if (data.vatAmount !== undefined) {
      const parsed = parseStrictNumber(data.vatAmount, "vatAmount");
      if (parsed < 0 || parsed > MAX_DECIMAL_18_2) {
        throw new BadRequestException(
          `Expense vatAmount must be between 0 and ${MAX_DECIMAL_18_2}`,
        );
      }
      vatAmount = roundMoney(parsed);
    }

    if (
      data.status !== undefined &&
      !MUTABLE_EXPENSE_STATUSES.includes(data.status as any)
    ) {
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
      vendor = parseStrictOptionalString(data.vendor, "vendor", 191);
    }

    let description: string | null | undefined;
    if (data.description !== undefined) {
      description = parseStrictOptionalString(data.description, "description");
    }

    let receiptFileId: number | null | undefined;
    if (data.receiptFileId !== undefined) {
      receiptFileId =
        data.receiptFileId === null
          ? null
          : parseStrictPositiveInt(data.receiptFileId, "receiptFileId");
    }

    return {
      ...(allocationId !== undefined ? { allocationId } : {}),
      ...(milestoneId !== undefined ? { milestoneId } : {}),
      ...(amount !== undefined ? { amount } : {}),
      ...(subtotalNet !== undefined ? { subtotalNet } : {}),
      ...(vatAmount !== undefined ? { vatAmount } : {}),
      ...(data.status !== undefined ? { status: data.status } : {}),
      ...(spentDate !== undefined ? { spentDate } : {}),
      ...(vendor !== undefined ? { vendor } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(receiptFileId !== undefined ? { receiptFileId } : {}),
    };
  }

  private async getProjectApprovalThreshold(
    projectId: number,
    db: any = this.prisma,
  ): Promise<number | null> {
    const row = db.projectCostConfig?.findUnique
      ? await db.projectCostConfig.findUnique({
          where: { projectId },
          select: { approvalRequiredAbove: true },
        })
      : null;
    return row?.approvalRequiredAbove != null
      ? roundMoney(Number(row.approvalRequiredAbove))
      : null;
  }

  private toExpenseItem(
    row: any,
    approvalRequiredAbove?: number | null,
  ): ExpenseItemData {
    const netAmount = resolveExpenseNetAmount(row);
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
      subtotalNet: netAmount,
      vatAmount: resolveExpenseVatAmount(row),
      status: row.status,
      entryType: row.entryType ?? "NORMAL",
      reversedExpenseId: row.reversedExpenseId ?? null,
      voidedAt: toIsoOrNull(row.voidedAt),
      voidedById: row.voidedById ?? null,
      voidReason: row.voidReason ?? null,
      needsDirectorApproval: needsDirectorApprovalForAmount(
        approvalRequiredAbove,
        netAmount,
      ),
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
      laborAssignments,
      laborSettlements,
      subcontracts,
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
          contractValueVat: true,
          contractValueGross: true,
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
          memberRoles: true,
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
          milestoneId: true,
          amount: true,
          subtotalNet: true,
          vatAmount: true,
          status: true,
          entryType: true,
          sourceType: true,
          spentDate: true,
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
      (this.prisma as any).projectLaborAssignment?.findMany
        ? (this.prisma as any).projectLaborAssignment.findMany({
            where: { projectId },
            select: {
              workerId: true,
              isActive: true,
              worker: { select: { workerType: true, isActive: true } },
            },
          })
        : Promise.resolve([]),
      (this.prisma as any).laborSettlement?.findMany
        ? (this.prisma as any).laborSettlement.findMany({
            where: { projectId },
            select: { status: true, totalAmount: true },
          })
        : Promise.resolve([]),
      (this.prisma as any).subcontract?.findMany
        ? (this.prisma as any).subcontract.findMany({
            where: { projectId },
            select: {
              status: true,
              contractValue: true,
              acceptances: {
                select: { status: true, grossAmount: true, netPayable: true },
              },
            },
          })
        : Promise.resolve([]),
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
    const contractValueVat =
      (project as any).contractValueVat != null
        ? roundMoney(Number((project as any).contractValueVat))
        : null;
    const contractValueGross =
      (project as any).contractValueGross != null
        ? roundMoney(Number((project as any).contractValueGross))
        : null;
    const currency = project.currency ?? "VND";
    const financialPermissions = this.authz.getProjectFinancialPermissions(
      actor,
      project,
    );
    const canViewMargin = financialPermissions.canViewContractValue;
    const costConfig = costConfigRow
      ? mapCostConfigRow(costConfigRow)
      : buildDefaultCostConfigData(projectId, "CUSTOM");
    const rawQuotationSummary = computeQuotationOverviewSummary(
      quotations ?? [],
      contractValue,
      budgetSummary.totalBudget,
    );
    const quotationSummary = canViewMargin
      ? rawQuotationSummary
      : {
          totalCount: rawQuotationSummary.totalCount,
          approvedCount: rawQuotationSummary.approvedCount,
          latestApprovedId: rawQuotationSummary.latestApprovedId,
          latestApprovedCode: rawQuotationSummary.latestApprovedCode,
        };
    const expenseBreakdownBySource = computeExpenseBreakdownBySource(
      expenses as Array<{
        amount: unknown;
        subtotalNet?: unknown;
        status: string;
        entryType?: string | null;
        sourceType?: string | null;
      }>,
    );
    const { overviewSummary: materialSummary } = computeProjectMaterialMetrics(
      materialPlans ?? [],
      balancesByMaterialId,
    );
    const laborSummary = computeOverviewLaborSummary(
      laborAssignments ?? [],
      laborSettlements ?? [],
      subcontracts ?? [],
    );
    const effectiveProgress = weightedProgress ?? project.progress;
    const pnl = computeProjectPnlMetrics({
      project: {
        id: project.id,
        name: project.name,
        projectCode: project.projectCode,
        progress: effectiveProgress,
        currency,
        contractValue,
        contractValueVat,
        contractValueGross,
        budget: project.budget,
      },
      milestones: computedMilestones,
      budgetSummary,
      expenses: expenses as PnlExpenseCalcInput[],
      subcontracts: (subcontracts ?? []) as PnlSubcontractCalcInput[],
      overPlanMaterialCount: materialSummary.overPlanCount,
    });
    const pnlSnapshot: OverviewPnlSnapshotData = canViewMargin
      ? {
          actualCost: pnl.actualCost,
          committedCost: pnl.committedCost,
          earnedValue: pnl.earnedValue,
          cpi: pnl.cpi,
          eac: pnl.eac,
          projectedMargin: pnl.projectedMargin,
          healthStatus: pnl.healthStatus,
        }
      : {
          actualCost: pnl.actualCost,
          committedCost: pnl.committedCost,
          healthStatus: pnl.healthStatus,
        };

    const projectData: ProjectData = {
      id: project.id,
      name: project.name,
      projectCode: project.projectCode,
      location: project.location,
      status: project.status,
      progress: effectiveProgress,
      budget: Number(project.budget),
      ...(canViewMargin
        ? { contractValue, contractValueVat, contractValueGross }
        : {}),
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
      memberRoles: this.authz.parseMemberRoles((project as any).memberRoles),
      financialPermissions,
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
      laborSummary,
      pnlSnapshot,
    };
  }

  public async getProjectPnl(
    projectId: number,
    actorUserId?: number,
  ): Promise<ProjectPnlData> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(projectId, "Project ID");
    await this.authz.assertProjectFinancialRole(
      actor,
      projectId,
      ["DIRECTOR", "PM", "QS", "ACCOUNTANT"],
      "Bạn không có quyền xem báo cáo P&L / EVM của dự án này",
    );

    const [
      project,
      milestones,
      allocations,
      expenses,
      tasks,
      subcontracts,
      materialPlans,
      siteLocation,
    ] = await Promise.all([
      this.prisma.project.findUnique({
        where: { id: projectId, isDelete: false },
        select: {
          id: true,
          name: true,
          projectCode: true,
          progress: true,
          budget: true,
          contractValue: true,
          contractValueVat: true,
          contractValueGross: true,
          currency: true,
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
          milestoneId: true,
          amount: true,
          subtotalNet: true,
          vatAmount: true,
          status: true,
          entryType: true,
          sourceType: true,
          spentDate: true,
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
      (this.prisma as any).subcontract?.findMany
        ? (this.prisma as any).subcontract.findMany({
            where: { projectId },
            select: {
              status: true,
              contractValue: true,
              acceptances: { select: { status: true, grossAmount: true } },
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
    const weightedProgress = computeWeightedProjectProgress(computedMilestones);
    const budgetSummary = computeBudgetSummary(
      project.budget,
      allocations,
      expenses as ExpenseCalcInput[],
    );
    const { overviewSummary: materialSummary } = computeProjectMaterialMetrics(
      materialPlans ?? [],
      balancesByMaterialId,
    );

    return computeProjectPnlMetrics({
      project: {
        id: project.id,
        name: project.name,
        projectCode: project.projectCode,
        progress: weightedProgress ?? project.progress,
        currency: project.currency ?? "VND",
        contractValue: project.contractValue,
        contractValueVat: (project as any).contractValueVat,
        contractValueGross: (project as any).contractValueGross,
        budget: project.budget,
      },
      milestones: computedMilestones,
      budgetSummary,
      expenses: expenses as PnlExpenseCalcInput[],
      subcontracts: (subcontracts ?? []) as PnlSubcontractCalcInput[],
      overPlanMaterialCount: materialSummary.overPlanCount,
    });
  }

  public async getPortfolioSummary(
    actorUserId?: number,
  ): Promise<PortfolioSummaryData> {
    const actor = await this.authz.loadActor(actorUserId);
    const accessFilter = await this.authz.getProjectAccessFilter(actor);

    const projects = await this.prisma.project.findMany({
      where: accessFilter,
      select: {
        id: true,
        projectCode: true,
        name: true,
        location: true,
        status: true,
        progress: true,
        budget: true,
        contractValue: true,
        contractValueVat: true,
        contractValueGross: true,
        currency: true,
        createdBy: true,
        managerIds: true,
        participantIds: true,
        memberRoles: true,
      },
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
    });

    if (projects.length === 0) {
      return {
        kpis: {
          totalProjects: 0,
          activeProjects: 0,
          averageProgress: 0,
          totalContractValue: 0,
          totalContractValueVat: 0,
          totalContractValueGross: 0,
          totalBudgetBaseline: 0,
          totalActualCost: 0,
          totalCommittedCost: 0,
          totalActualVat: 0,
          totalCommittedVat: 0,
          totalProjectedMargin: 0,
          atRiskProjectsCount: 0,
          overBudgetProjectsCount: 0,
          totalActiveWorkers: 0,
          totalLowStockItems: 0,
          totalOverPlanMaterials: 0,
          pendingApprovalCount: 0,
        },
        costBySource: { material: 0, labor: 0, subcontractor: 0, manual: 0 },
        taskSummary: {
          total: 0,
          todo: 0,
          inProgress: 0,
          inReview: 0,
          done: 0,
          overdue: 0,
        },
        projects: [],
        alerts: [],
      };
    }

    const projectIds = projects.map((p) => p.id);

    const [
      allMilestones,
      allAllocations,
      allExpenses,
      allTasks,
      allAssignments,
      allSettlements,
      allSubcontracts,
      allMaterialPlans,
      allSiteLocations,
      pendingMaterialTxs,
      pendingQuotations,
    ] = await Promise.all([
      this.prisma.projectMilestone.findMany({
        where: { projectId: { in: projectIds } },
        orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
      }),
      this.prisma.projectBudgetAllocation.findMany({
        where: { projectId: { in: projectIds } },
        orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
      }),
      this.prisma.projectExpense.findMany({
        where: { projectId: { in: projectIds } },
        select: {
          projectId: true,
          allocationId: true,
          milestoneId: true,
          amount: true,
          subtotalNet: true,
          vatAmount: true,
          status: true,
          entryType: true,
          sourceType: true,
          spentDate: true,
        },
      }),
      this.prisma.task.findMany({
        where: { projectId: { in: projectIds } },
        select: {
          id: true,
          projectId: true,
          milestoneId: true,
          status: true,
          storyPoints: true,
          dueDate: true,
        },
      }),
      (this.prisma as any).projectLaborAssignment?.findMany
        ? (this.prisma as any).projectLaborAssignment.findMany({
            where: { projectId: { in: projectIds }, isActive: true },
            select: {
              projectId: true,
              workerId: true,
              isActive: true,
              worker: { select: { isActive: true } },
            },
          })
        : Promise.resolve([]),
      (this.prisma as any).laborSettlement?.findMany
        ? (this.prisma as any).laborSettlement.findMany({
            where: { projectId: { in: projectIds }, status: "DRAFT" },
            select: { id: true, projectId: true, status: true },
          })
        : Promise.resolve([]),
      (this.prisma as any).subcontract?.findMany
        ? (this.prisma as any).subcontract.findMany({
            where: { projectId: { in: projectIds } },
            select: {
              projectId: true,
              status: true,
              contractValue: true,
              acceptances: { select: { status: true, grossAmount: true } },
            },
          })
        : Promise.resolve([]),
      (this.prisma as any).projectMaterialPlan?.findMany
        ? (this.prisma as any).projectMaterialPlan.findMany({
            where: { projectId: { in: projectIds } },
            include: {
              material: {
                select: { code: true, name: true, category: true, unit: true },
              },
            },
          })
        : Promise.resolve([]),
      (this.prisma as any).stockLocation?.findMany
        ? (this.prisma as any).stockLocation.findMany({
            where: { projectId: { in: projectIds } },
            select: { id: true, projectId: true },
          })
        : Promise.resolve([]),
      (this.prisma as any).materialTransaction?.findMany
        ? (this.prisma as any).materialTransaction.findMany({
            where: {
              projectId: { in: projectIds },
              status: { in: ["DRAFT", "APPROVED"] },
            },
            select: { id: true },
          })
        : Promise.resolve([]),
      (this.prisma as any).projectQuotation?.findMany
        ? (this.prisma as any).projectQuotation.findMany({
            where: {
              projectId: { in: projectIds },
              status: { in: ["DRAFT", "SENT"] },
            },
            select: { id: true, projectId: true },
          })
        : Promise.resolve([]),
    ]);

    const locationIds = (allSiteLocations ?? []).map((l: any) => l.id);
    const allBalances: Array<{
      locationId: number;
      materialId: number;
      qtyOnHand: unknown;
      avgUnitCost: unknown;
    }> =
      locationIds.length > 0 && (this.prisma as any).stockBalance?.findMany
        ? await (this.prisma as any).stockBalance.findMany({
            where: { locationId: { in: locationIds } },
            select: {
              locationId: true,
              materialId: true,
              qtyOnHand: true,
              avgUnitCost: true,
            },
          })
        : [];

    const groupByProject = <T extends { projectId: number }>(
      rows: readonly T[],
    ) => {
      const map = new Map<number, T[]>();
      for (const r of rows) {
        const list = map.get(r.projectId) ?? [];
        list.push(r);
        map.set(r.projectId, list);
      }
      return map;
    };

    const milestonesByProj = groupByProject(allMilestones as any[]);
    const allocationsByProj = groupByProject(allAllocations as any[]);
    const expensesByProj = groupByProject(allExpenses as any[]);
    const tasksByProj = groupByProject(allTasks as any[]);
    const assignmentsByProj = groupByProject(allAssignments as any[]);
    const subcontractsByProj = groupByProject(allSubcontracts as any[]);
    const plansByProj = groupByProject(allMaterialPlans as any[]);

    const locationIdByProj = new Map<number, number>();
    for (const loc of allSiteLocations ?? []) {
      if (loc.projectId != null) locationIdByProj.set(loc.projectId, loc.id);
    }
    const balancesByLocation = new Map<
      number,
      Map<number, { qtyOnHand: unknown; avgUnitCost: unknown }>
    >();
    for (const bal of allBalances) {
      let matMap = balancesByLocation.get(bal.locationId);
      if (!matMap) {
        matMap = new Map();
        balancesByLocation.set(bal.locationId, matMap);
      }
      matMap.set(bal.materialId, bal);
    }

    const now = new Date();
    const taskSummary = computeTaskSummary(allTasks, now);
    const globalCostBySource = computeExpenseBreakdownBySource(
      allExpenses as Array<{
        amount: unknown;
        subtotalNet?: unknown;
        status: string;
        entryType?: string | null;
        sourceType?: string | null;
      }>,
    );

    const uniqueActiveWorkerIds = new Set<number>();
    let activeProjects = 0;
    let progressSum = 0;
    let anyCanViewContractValue = false;
    let totalContractValue = 0;
    let totalContractValueVat = 0;
    let totalContractValueGross = 0;
    let totalBudgetBaseline = 0;
    let totalActualCost = 0;
    let totalCommittedCost = 0;
    let totalActualVat = 0;
    let totalCommittedVat = 0;
    let totalProjectedMargin = 0;
    let atRiskProjectsCount = 0;
    let overBudgetProjectsCount = 0;
    let totalLowStockItems = 0;
    let totalOverPlanMaterials = 0;

    let pendingApprovalCount =
      (allSettlements?.length ?? 0) +
      (pendingMaterialTxs?.length ?? 0) +
      (pendingQuotations?.length ?? 0);
    for (const exp of allExpenses) {
      if (isNormalExpenseRow(exp as any) && exp.status === "DRAFT") {
        pendingApprovalCount += 1;
      }
    }
    for (const sub of allSubcontracts ?? []) {
      for (const acc of sub.acceptances ?? []) {
        if (acc.status === "DRAFT") pendingApprovalCount += 1;
      }
    }

    const projectRows: PortfolioProjectRow[] = [];
    const alerts: PortfolioAlert[] = [];

    for (const p of projects) {
      const pMilestones = milestonesByProj.get(p.id) ?? [];
      const pAllocations = allocationsByProj.get(p.id) ?? [];
      const pExpenses = expensesByProj.get(p.id) ?? [];
      const pTasks = tasksByProj.get(p.id) ?? [];
      const pAssignments = assignmentsByProj.get(p.id) ?? [];
      const pSubcontracts = subcontractsByProj.get(p.id) ?? [];
      const pPlans = plansByProj.get(p.id) ?? [];
      const locId = locationIdByProj.get(p.id);
      const pBalances =
        (locId != null ? balancesByLocation.get(locId) : undefined) ??
        new Map<number, { qtyOnHand: unknown; avgUnitCost: unknown }>();

      const computedMilestones = pMilestones.map((m) =>
        computeMilestoneMetrics(m as MilestoneCalcInput, pTasks, now),
      );
      const effectiveProgress =
        computeWeightedProjectProgress(computedMilestones) ?? p.progress;
      const budgetSummary = computeBudgetSummary(
        p.budget,
        pAllocations,
        pExpenses as ExpenseCalcInput[],
      );
      const pTaskSummary = computeTaskSummary(pTasks, now);
      const { overviewSummary: pMatSummary } = computeProjectMaterialMetrics(
        pPlans,
        pBalances,
      );
      const pnl = computeProjectPnlMetrics({
        project: {
          id: p.id,
          name: p.name,
          projectCode: p.projectCode,
          progress: effectiveProgress,
          currency: p.currency ?? "VND",
          contractValue: p.contractValue,
          contractValueVat: (p as any).contractValueVat,
          contractValueGross: (p as any).contractValueGross,
          budget: p.budget,
        },
        milestones: computedMilestones,
        budgetSummary,
        expenses: pExpenses as PnlExpenseCalcInput[],
        subcontracts: pSubcontracts as PnlSubcontractCalcInput[],
        overPlanMaterialCount: pMatSummary.overPlanCount,
      });

      const perms = this.authz.getProjectFinancialPermissions(actor, p as any);
      const canViewMargin = perms.canViewContractValue;
      if (canViewMargin) anyCanViewContractValue = true;

      const projWorkerIds = new Set<number>();
      for (const a of pAssignments) {
        if (a.isActive && a.worker?.isActive !== false) {
          projWorkerIds.add(a.workerId);
          uniqueActiveWorkerIds.add(a.workerId);
        }
      }

      if (p.status !== "COMPLETED" && p.status !== "CANCELLED") {
        activeProjects += 1;
      }
      progressSum += effectiveProgress;
      if (canViewMargin) {
        if (pnl.contractValue != null) totalContractValue += pnl.contractValue;
        if (pnl.contractValueVat != null) {
          totalContractValueVat += pnl.contractValueVat;
        }
        if (pnl.contractValueGross != null) {
          totalContractValueGross += pnl.contractValueGross;
        }
        if (pnl.projectedMargin != null) {
          totalProjectedMargin += pnl.projectedMargin;
        }
      }
      totalBudgetBaseline += pnl.budgetBaseline;
      totalActualCost += pnl.actualCost;
      totalCommittedCost += pnl.committedCost;
      totalActualVat += pnl.actualVatTotal;
      totalCommittedVat += pnl.committedVatTotal;
      if (pnl.healthStatus === "AT_RISK") atRiskProjectsCount += 1;
      if (pnl.budgetBaseline > 0 && pnl.actualCost > pnl.budgetBaseline) {
        overBudgetProjectsCount += 1;
      }
      totalLowStockItems += pMatSummary.lowStockCount;
      totalOverPlanMaterials += pMatSummary.overPlanCount;

      const row: PortfolioProjectRow = {
        id: p.id,
        projectCode: p.projectCode,
        name: p.name,
        location: p.location,
        status: p.status,
        progress: effectiveProgress,
        ...(canViewMargin
          ? {
              contractValue: pnl.contractValue,
              contractValueVat: pnl.contractValueVat,
              contractValueGross: pnl.contractValueGross,
              projectedMargin: pnl.projectedMargin,
              cpi: pnl.cpi,
              eac: pnl.eac,
            }
          : {}),
        budget: pnl.budgetBaseline,
        actualCost: pnl.actualCost,
        committedCost: pnl.committedCost,
        actualVatTotal: pnl.actualVatTotal,
        healthStatus: pnl.healthStatus,
        activeWorkersCount: projWorkerIds.size,
        lowStockCount: pMatSummary.lowStockCount,
        overPlanCount: pMatSummary.overPlanCount,
        overdueTasksCount: pTaskSummary.overdue,
      };
      projectRows.push(row);

      if (pnl.budgetBaseline > 0 && pnl.actualCost > pnl.budgetBaseline) {
        alerts.push({
          projectId: p.id,
          projectCode: p.projectCode,
          projectName: p.name,
          severity: "danger",
          category: "BUDGET",
          message: `Dự án ${p.name} vượt ngân sách dự toán.`,
        });
      }
      if (canViewMargin) {
        if (pnl.cpi != null && pnl.cpi < 0.9) {
          alerts.push({
            projectId: p.id,
            projectCode: p.projectCode,
            projectName: p.name,
            severity: "danger",
            category: "EVM",
            message: `Dự án ${p.name} có CPI báo động (${pnl.cpi}).`,
          });
        } else if (pnl.cpi != null && pnl.cpi < 1.0) {
          alerts.push({
            projectId: p.id,
            projectCode: p.projectCode,
            projectName: p.name,
            severity: "warning",
            category: "EVM",
            message: `Dự án ${p.name} có CPI dưới chuẩn (${pnl.cpi}).`,
          });
        }
      }
      if (pMatSummary.overPlanCount > 0 || pMatSummary.lowStockCount > 0) {
        alerts.push({
          projectId: p.id,
          projectCode: p.projectCode,
          projectName: p.name,
          severity: pMatSummary.overPlanCount > 0 ? "warning" : "warning",
          category: "MATERIAL",
          message: `Dự án ${p.name}: ${pMatSummary.lowStockCount} vật tư sắp hết tồn, ${pMatSummary.overPlanCount} vượt định mức.`,
        });
      }
      const overdueMilestonesCount = computedMilestones.filter(
        (m) => m.isOverdue,
      ).length;
      if (overdueMilestonesCount > 0 || pTaskSummary.overdue > 0) {
        alerts.push({
          projectId: p.id,
          projectCode: p.projectCode,
          projectName: p.name,
          severity: overdueMilestonesCount > 0 ? "danger" : "warning",
          category: "SCHEDULE",
          message: `Dự án ${p.name}: ${overdueMilestonesCount} mốc tiến độ trễ hạn, ${pTaskSummary.overdue} công việc quá hạn.`,
        });
      }
    }

    alerts.sort((a, b) => {
      if (a.severity === b.severity) return 0;
      return a.severity === "danger" ? -1 : 1;
    });

    return {
      kpis: {
        totalProjects: projects.length,
        activeProjects,
        averageProgress: Math.round(progressSum / projects.length),
        ...(anyCanViewContractValue
          ? {
              totalContractValue: roundMoney(totalContractValue),
              totalContractValueVat: roundMoney(totalContractValueVat),
              totalContractValueGross: roundMoney(totalContractValueGross),
              totalProjectedMargin: roundMoney(totalProjectedMargin),
            }
          : {}),
        totalBudgetBaseline: roundMoney(totalBudgetBaseline),
        totalActualCost: roundMoney(totalActualCost),
        totalCommittedCost: roundMoney(totalCommittedCost),
        totalActualVat: roundMoney(totalActualVat),
        totalCommittedVat: roundMoney(totalCommittedVat),
        atRiskProjectsCount,
        overBudgetProjectsCount,
        totalActiveWorkers: uniqueActiveWorkerIds.size,
        totalLowStockItems,
        totalOverPlanMaterials,
        pendingApprovalCount,
      },
      costBySource: {
        material: globalCostBySource.material,
        labor: globalCostBySource.labor,
        subcontractor: globalCostBySource.subcontractor,
        manual: globalCostBySource.manual,
      },
      taskSummary,
      projects: projectRows,
      alerts,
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
        select: {
          allocationId: true,
          amount: true,
          subtotalNet: true,
          vatAmount: true,
          status: true,
          entryType: true,
        },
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
        select: {
          allocationId: true,
          amount: true,
          subtotalNet: true,
          vatAmount: true,
          status: true,
          entryType: true,
        },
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

    const [linkedExpenses, linkedSettlements, linkedSubcontracts] =
      await Promise.all([
        this.prisma.projectExpense.count({ where: { allocationId } }),
        (this.prisma as any).laborSettlement?.count
          ? (this.prisma as any).laborSettlement.count({
              where: { allocationId },
            })
          : Promise.resolve(0),
        (this.prisma as any).subcontract?.count
          ? (this.prisma as any).subcontract.count({ where: { allocationId } })
          : Promise.resolve(0),
      ]);
    if (
      linkedExpenses > 0 ||
      linkedSettlements > 0 ||
      linkedSubcontracts > 0
    ) {
      throw new BadRequestException(
        "Cannot delete budget allocation while expenses, labor settlements, or subcontracts reference it",
      );
    }

    await this.prisma.projectBudgetAllocation.delete({
      where: { id: allocationId },
    });
    return { deleted: true, id: allocationId };
  }

  private async validateExpenseRelations(
    actor: AuthzActor,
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
      await this.authz.assertProjectFileAccess(
        actor,
        projectId,
        receiptFileId,
        this.prisma,
        "Receipt file",
      );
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

    const [rows, total, approvalThreshold] = await Promise.all([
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
      this.getProjectApprovalThreshold(projectId),
    ]);

    return {
      items: rows.map((row) => this.toExpenseItem(row, approvalThreshold)),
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
    await this.authz.assertProjectFinancialRole(
      actor,
      projectId,
      ["DIRECTOR", "PM", "ACCOUNTANT"],
      "Bạn không có quyền tạo khoản chi cho dự án này",
    );

    const values = this.normalizeExpensePayload(data, true);
    await this.validateExpenseRelations(
      actor,
      projectId,
      values.allocationId,
      values.milestoneId,
      values.receiptFileId,
    );

    const targetStatus = values.status ?? "DRAFT";
    const netAmount = values.subtotalNet ?? values.amount!;
    const approvalThreshold = await this.getProjectApprovalThreshold(projectId);
    if (targetStatus === "APPROVED" || targetStatus === "PAID") {
      assertDirectorApprovalIfRequired({
        approvalRequiredAbove: approvalThreshold,
        netAmount,
        actor,
        message:
          "Khoản chi vượt ngưỡng phê duyệt — yêu cầu quyền Giám đốc (ADMIN) để duyệt hoặc thanh toán",
      });
    }

    const created = await this.prisma.$transaction(async (tx) => {
      const row = await tx.projectExpense.create({
        data: {
          projectId,
          allocationId: values.allocationId!,
          milestoneId: values.milestoneId ?? null,
          amount: netAmount,
          subtotalNet: netAmount,
          vatAmount: values.vatAmount ?? 0,
          status: targetStatus,
          entryType: "NORMAL",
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

      await writeFinancialAuditLog(tx, {
        projectId,
        entityType: "PROJECT_EXPENSE",
        entityId: row.id,
        action:
          targetStatus === "PAID"
            ? "CREATE_AND_PAY"
            : targetStatus === "APPROVED"
              ? "CREATE_AND_APPROVE"
              : "CREATE",
        actorId: actor.userId,
        beforeJson: null,
        afterJson: {
          id: row.id,
          allocationId: row.allocationId,
          amount: netAmount,
          subtotalNet: netAmount,
          vatAmount: values.vatAmount ?? 0,
          status: targetStatus,
        },
      });

      return row;
    });

    return this.toExpenseItem(created, approvalThreshold);
  }

  public async updateExpense(
    expenseId: number,
    data: UpdateExpenseData,
    actorUserId?: number,
    afterInTx?: (tx: any) => Promise<void>,
  ): Promise<ExpenseItemData> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(expenseId, "Expense ID");
    const values = this.normalizeExpensePayload(data, false);

    const existing = await this.prisma.projectExpense.findFirst({
      where: { id: expenseId, project: { isDelete: false } },
      select: {
        id: true,
        projectId: true,
        allocationId: true,
        amount: true,
        subtotalNet: true,
        vatAmount: true,
        status: true,
        entryType: true,
        isAutoGenerated: true,
      },
    });
    if (!existing) {
      throw new NotFoundException("Expense not found");
    }
    await this.authz.assertProjectFinancialRole(
      actor,
      existing.projectId,
      ["DIRECTOR", "PM", "ACCOUNTANT"],
      "Bạn không có quyền chỉnh sửa khoản chi của dự án này",
    );
    if (existing.isAutoGenerated) {
      throw new BadRequestException(
        "Khoản chi tự động từ chứng từ nguồn — vui lòng hủy phiếu gốc thay vì xóa/sửa trực tiếp",
      );
    }
    if (
      existing.status === "PAID" ||
      existing.status === "VOIDED" ||
      (existing as any).entryType === "REVERSAL"
    ) {
      throw new ConflictException(
        "Không thể chỉnh sửa khoản chi đã thanh toán (PAID), đã hủy (VOIDED) hoặc bút toán đảo — vui lòng sử dụng thao tác hủy bút toán (void)",
      );
    }

    await this.validateExpenseRelations(
      actor,
      existing.projectId,
      values.allocationId,
      values.milestoneId,
      values.receiptFileId,
    );

    const existingNet = resolveExpenseNetAmount(existing);
    const nextStatus = values.status ?? existing.status;
    const nextNetAmount =
      values.subtotalNet ?? values.amount ?? existingNet;
    const approvalThreshold = await this.getProjectApprovalThreshold(
      existing.projectId,
    );
    if (existing.status === "APPROVED") {
      assertDirectorApprovalIfRequired({
        approvalRequiredAbove: approvalThreshold,
        netAmount: Math.max(Math.abs(existingNet), Math.abs(nextNetAmount)),
        actor,
        message:
          "Khoản chi đã duyệt vượt ngưỡng phê duyệt — yêu cầu quyền Giám đốc (ADMIN) để chỉnh sửa hoặc thay đổi trạng thái",
      });
    } else if (nextStatus === "APPROVED" || nextStatus === "PAID") {
      assertDirectorApprovalIfRequired({
        approvalRequiredAbove: approvalThreshold,
        netAmount: nextNetAmount,
        actor,
        message:
          "Khoản chi vượt ngưỡng phê duyệt — yêu cầu quyền Giám đốc (ADMIN) để duyệt hoặc thanh toán",
      });
    }

    const action =
      values.status === "PAID"
        ? "PAY"
        : values.status === "APPROVED" && existing.status !== "APPROVED"
          ? "APPROVE"
          : "UPDATE";
    const updated = await this.prisma.$transaction(async (tx) => {
      const row = await tx.projectExpense.update({
        where: { id: expenseId },
        data: values,
        include: {
          allocation: { select: { name: true, categoryCode: true } },
          milestone: { select: { code: true, title: true } },
        },
      });

      await writeFinancialAuditLog(tx, {
        projectId: existing.projectId,
        entityType: "PROJECT_EXPENSE",
        entityId: expenseId,
        action,
        actorId: actor.userId,
        beforeJson: {
          allocationId: existing.allocationId,
          amount: roundMoney(Number(existing.amount ?? 0)),
          subtotalNet: existingNet,
          vatAmount: resolveExpenseVatAmount(existing),
          status: existing.status,
        },
        afterJson: {
          allocationId: row.allocationId,
          amount: roundMoney(Number(row.amount ?? 0)),
          subtotalNet: resolveExpenseNetAmount(row),
          vatAmount: resolveExpenseVatAmount(row),
          status: row.status,
        },
      });
      if (afterInTx) await afterInTx(tx);
      return row;
    });

    return this.toExpenseItem(updated, approvalThreshold);
  }

  public async voidExpense(
    projectId: number,
    expenseId: number,
    reasonInput: unknown,
    actorUserId?: number,
    afterInTx?: (tx: any) => Promise<void>,
  ): Promise<VoidExpenseResult> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(projectId, "Project ID");
    this.assertPositiveInt(expenseId, "Expense ID");

    if (typeof reasonInput !== "string" || !reasonInput.trim()) {
      throw new BadRequestException("Void reason is required");
    }
    const reason = reasonInput.trim();
    if (reason.length > 1000) {
      throw new BadRequestException("Void reason must be at most 1000 characters");
    }

    await this.authz.assertProjectFinancialRole(
      actor,
      projectId,
      ["DIRECTOR", "PM", "ACCOUNTANT"],
      "Bạn không có quyền hủy bút toán khoản chi của dự án này",
    );

    const existing = await this.prisma.projectExpense.findFirst({
      where: { id: expenseId, projectId, project: { isDelete: false } },
    });
    if (!existing) {
      throw new NotFoundException("Expense not found");
    }
    if (existing.isAutoGenerated) {
      throw new BadRequestException(
        "Khoản chi tự động từ chứng từ nguồn — vui lòng hủy phiếu gốc thay vì hủy trực tiếp khoản chi",
      );
    }
    if (
      existing.status === "VOIDED" ||
      (existing as any).entryType === "REVERSAL"
    ) {
      throw new ConflictException(
        "Khoản chi đã được hủy (VOIDED) hoặc là bút toán đảo trước đó",
      );
    }

    const approvalThreshold = await this.getProjectApprovalThreshold(projectId);
    const netAmount = resolveExpenseNetAmount(existing);
    if (existing.status === "PAID" || existing.status === "APPROVED") {
      assertDirectorApprovalIfRequired({
        approvalRequiredAbove: approvalThreshold,
        netAmount,
        actor,
        message:
          "Khoản chi vượt ngưỡng phê duyệt — yêu cầu quyền Giám đốc (ADMIN) để hủy bút toán",
      });
    }

    const { voidedExpense, reversalExpense } = await this.prisma.$transaction(
      async (tx) => {
        const fresh = await tx.projectExpense.findFirst({
          where: { id: expenseId, projectId, project: { isDelete: false } },
        });
        if (!fresh) {
          throw new NotFoundException("Expense not found");
        }
        if (fresh.isAutoGenerated) {
          throw new BadRequestException(
            "Khoản chi tự động từ chứng từ nguồn — vui lòng hủy phiếu gốc thay vì hủy trực tiếp khoản chi",
          );
        }
        if (
          fresh.status === "VOIDED" ||
          (fresh as any).entryType === "REVERSAL"
        ) {
          throw new ConflictException(
            "Khoản chi đã được hủy (VOIDED) hoặc là bút toán đảo trước đó",
          );
        }
        const freshNet = resolveExpenseNetAmount(fresh);
        if (fresh.status === "PAID" || fresh.status === "APPROVED") {
          assertDirectorApprovalIfRequired({
            approvalRequiredAbove: approvalThreshold,
            netAmount: freshNet,
            actor,
            message:
              "Khoản chi vượt ngưỡng phê duyệt — yêu cầu quyền Giám đốc (ADMIN) để hủy bút toán",
          });
        }
        const res = await voidAndReverseExpenseInTx(tx, fresh, actor.userId, reason);
        if (afterInTx) await afterInTx(tx);
        return res;
      },
    );

    return {
      voidedExpense: this.toExpenseItem(voidedExpense, approvalThreshold),
      reversalExpense: this.toExpenseItem(reversalExpense, approvalThreshold),
    };
  }

  public async deleteExpense(
    expenseId: number,
    actorUserId?: number,
  ): Promise<{ deleted: true; id: number }> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(expenseId, "Expense ID");

    const existing = await this.prisma.projectExpense.findFirst({
      where: { id: expenseId, project: { isDelete: false } },
      select: {
        id: true,
        projectId: true,
        amount: true,
        subtotalNet: true,
        vatAmount: true,
        status: true,
        entryType: true,
        isAutoGenerated: true,
      },
    });
    if (!existing) {
      throw new NotFoundException("Expense not found");
    }
    await this.authz.assertProjectFinancialRole(
      actor,
      existing.projectId,
      ["DIRECTOR", "PM", "ACCOUNTANT"],
      "Bạn không có quyền xóa khoản chi của dự án này",
    );
    if (existing.isAutoGenerated) {
      throw new BadRequestException(
        "Khoản chi tự động từ chứng từ nguồn — vui lòng hủy phiếu gốc thay vì xóa/sửa trực tiếp",
      );
    }
    if (
      existing.status !== "DRAFT" ||
      (existing as any).entryType === "REVERSAL"
    ) {
      throw new ConflictException(
        "Chỉ có thể xóa khoản chi ở trạng thái nháp (DRAFT) — đối với khoản chi đã duyệt (APPROVED), đã thanh toán (PAID) hoặc đã hủy (VOIDED), vui lòng sử dụng thao tác hủy bút toán (voidExpense)",
      );
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.projectExpense.delete({ where: { id: expenseId } });
      await writeFinancialAuditLog(tx, {
        projectId: existing.projectId,
        entityType: "PROJECT_EXPENSE",
        entityId: expenseId,
        action: "DELETE",
        actorId: actor.userId,
        beforeJson: {
          id: existing.id,
          status: existing.status,
          amount: roundMoney(Number(existing.amount ?? 0)),
          subtotalNet: resolveExpenseNetAmount(existing),
          vatAmount: resolveExpenseVatAmount(existing),
        },
        afterJson: null,
      });
    });
    return { deleted: true, id: expenseId };
  }
}
