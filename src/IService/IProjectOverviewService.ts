import type { ProjectData } from "./IProjectService";
import type {
  OverviewQuotationSummaryData,
  ProjectCostConfigData,
} from "./IProjectQuotationService";

export type MilestoneStatus = "UPCOMING" | "IN_PROGRESS" | "COMPLETED" | "DELAYED";
export type MilestoneProgressMode = "AUTO_FROM_TASKS" | "MANUAL";
export type ExpenseStatus = "DRAFT" | "APPROVED" | "PAID";
export type ProgressSource = "MILESTONES" | "MANUAL";

export interface MilestoneItemData {
  id: number;
  projectId: number;
  code: string;
  title: string;
  description: string | null;
  sortOrder: number;
  weight: number;
  plannedStartDate: string | null;
  plannedEndDate: string | null;
  actualStartDate: string | null;
  actualEndDate: string | null;
  status: MilestoneStatus;
  derivedStatus: MilestoneStatus;
  progressMode: MilestoneProgressMode;
  manualProgress: number;
  computedProgress: number;
  totalTasks: number;
  doneTasks: number;
  inProgressTasks: number;
  isOverdue: boolean;
}

export interface CreateMilestoneData {
  code: string;
  title: string;
  description?: string | null;
  sortOrder?: number;
  weight?: number;
  plannedStartDate?: string | null;
  plannedEndDate?: string | null;
  actualStartDate?: string | null;
  actualEndDate?: string | null;
  status?: MilestoneStatus;
  progressMode?: MilestoneProgressMode;
  manualProgress?: number;
}

export type UpdateMilestoneData = Partial<CreateMilestoneData>;

export interface BudgetAllocationItemData {
  id: number;
  projectId: number;
  categoryCode: string;
  name: string;
  sortOrder: number;
  allocatedAmount: number;
  spentAmount: number;
  approvedAmount: number;
  draftAmount: number;
  remainingAmount: number;
  allocationPct: number;
  utilizationPct: number;
  isOverBudget: boolean;
  note: string | null;
}

export interface CreateBudgetAllocationData {
  categoryCode: string;
  name: string;
  sortOrder?: number;
  allocatedAmount?: number;
  note?: string | null;
}

export type UpdateBudgetAllocationData = Partial<CreateBudgetAllocationData>;

export interface BudgetSummaryData {
  totalBudget: number;
  allocatedTotal: number;
  unallocatedBudget: number;
  disbursedTotal: number;
  approvedTotal: number;
  remainingBudget: number;
  disbursementPct: number;
  isOverAllocated: boolean;
  isOverBudget: boolean;
  hasAllocations: boolean;
  hasExpenses: boolean;
  allocations: BudgetAllocationItemData[];
}

export interface ExpenseItemData {
  id: number;
  projectId: number;
  allocationId: number;
  allocationName: string;
  allocationCategoryCode: string;
  milestoneId: number | null;
  milestoneCode: string | null;
  milestoneTitle: string | null;
  amount: number;
  status: ExpenseStatus;
  spentDate: string;
  vendor: string | null;
  description: string | null;
  receiptFileId: number | null;
  createdBy: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateExpenseData {
  allocationId: number;
  milestoneId?: number | null;
  amount: number;
  status?: ExpenseStatus;
  spentDate: string;
  vendor?: string | null;
  description?: string | null;
  receiptFileId?: number | null;
}

export type UpdateExpenseData = Partial<CreateExpenseData>;

export interface ExpenseListQuery {
  allocationId?: number;
  milestoneId?: number;
  status?: ExpenseStatus;
  page?: number;
  pageSize?: number;
}

export interface ExpenseListData {
  items: ExpenseItemData[];
  total: number;
  page: number;
  pageSize: number;
}

export interface TaskSummaryData {
  total: number;
  todo: number;
  inProgress: number;
  inReview: number;
  done: number;
  overdue: number;
}

export interface ProjectOverviewData {
  project: ProjectData;
  progressSource: ProgressSource;
  milestones: MilestoneItemData[];
  budgetSummary: BudgetSummaryData;
  taskSummary: TaskSummaryData;
  costConfig: ProjectCostConfigData;
  quotationSummary: OverviewQuotationSummaryData;
}
