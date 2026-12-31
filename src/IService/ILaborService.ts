import type { ProjectCostConfigData } from "./IProjectQuotationService";

export type WorkerType =
  | "INTERNAL_STAFF"
  | "DAILY_WORKER"
  | "SUBCONTRACTOR_LEAD";

export type LaborPayModel = "DAILY_WAGE" | "MONTHLY_ALLOCATED";

export type AttendanceStatus =
  | "PRESENT"
  | "LATE"
  | "HALF_DAY"
  | "ABSENT"
  | "LEAVE";

export type OtType = "NORMAL" | "WEEKEND" | "HOLIDAY";

export type SettlementStatus = "DRAFT" | "APPROVED" | "PAID" | "CANCELLED";

export type SubcontractPricingType = "LUMP_SUM" | "UNIT_RATE";

export type SubcontractStatus = "ACTIVE" | "COMPLETED" | "TERMINATED";

export interface WorkerListQuery {
  search?: string;
  workerType?: WorkerType;
  activeOnly?: boolean;
}

export interface WorkerItem {
  id: number;
  code: string;
  fullName: string;
  phone: string | null;
  trade: string | null;
  department: string | null;
  workerType: WorkerType;
  defaultDailyRate: number;
  monthlySalary: number;
  userId: number | null;
  isActive: boolean;
  note: string | null;
  activeProjectsCount: number;
  activeProjectNames: string[];
  createdAt: string;
  updatedAt: string;
}

export interface CreateWorkerData {
  code?: string;
  fullName: string;
  phone?: string | null;
  trade?: string | null;
  department?: string | null;
  workerType?: WorkerType;
  defaultDailyRate?: number;
  monthlySalary?: number;
  userId?: number | null;
  isActive?: boolean;
  note?: string | null;
}

export type UpdateWorkerData = Partial<CreateWorkerData>;

export interface ProjectLaborAssignmentItem {
  id: number;
  projectId: number;
  workerId: number;
  workerCode: string;
  workerFullName: string;
  workerPhone: string | null;
  workerTrade: string | null;
  workerType: WorkerType;
  workerMonthlySalary: number;
  teamName: string | null;
  roleOnProject: string | null;
  payModel: LaborPayModel;
  projectDailyRate: number;
  dailyAllowance: number;
  monthlyAllocationPct: number;
  startDate: string | null;
  endDate: string | null;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CreateProjectLaborAssignmentData {
  workerId: number;
  teamName?: string | null;
  roleOnProject?: string | null;
  payModel?: LaborPayModel;
  projectDailyRate?: number;
  dailyAllowance?: number;
  monthlyAllocationPct?: number;
  startDate?: string | null;
  endDate?: string | null;
  isActive?: boolean;
}

export type UpdateProjectLaborAssignmentData = Partial<
  Omit<CreateProjectLaborAssignmentData, "workerId">
>;

export interface DailyAttendanceItem {
  id: number;
  projectId: number;
  assignmentId: number;
  workerId: number;
  workerCode: string;
  workerFullName: string;
  milestoneId: number | null;
  milestoneCode: string | null;
  milestoneTitle: string | null;
  workDate: string;
  status: AttendanceStatus;
  workUnits: number;
  otHours: number;
  otType: OtType;
  allowanceAmount: number;
  computedCost: number;
  checkIn: string | null;
  checkOut: string | null;
  note: string | null;
  settlementId: number | null;
  createdBy: number;
  createdAt: string;
  updatedAt: string;
}

export interface AttendanceUpsertInput {
  assignmentId: number;
  milestoneId?: number | null;
  workDate: string;
  status?: AttendanceStatus;
  workUnits?: number;
  otHours?: number;
  otType?: OtType;
  allowanceAmount?: number;
  checkIn?: string | null;
  checkOut?: string | null;
  note?: string | null;
}

export interface AttendanceListQuery {
  month?: string;
  assignmentId?: number;
}

export interface LaborSettlementItem {
  id: number;
  code: string;
  projectId: number;
  allocationId: number;
  allocationName: string;
  allocationCategoryCode: string;
  settlementType: LaborPayModel;
  periodStart: string;
  periodEnd: string;
  totalWorkUnits: number;
  totalAmount: number;
  status: SettlementStatus;
  requiresDirectorApproval: boolean;
  needsDirectorApproval: boolean;
  note: string | null;
  createdBy: number;
  approvedBy: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateLaborSettlementData {
  code?: string;
  allocationId?: number | null;
  settlementType?: LaborPayModel;
  periodStart: string;
  periodEnd: string;
  assignmentIds?: number[];
  note?: string | null;
}

export interface UpdateSettlementStatusData {
  status: Exclude<SettlementStatus, "DRAFT">;
}

export interface SubcontractAcceptanceItem {
  id: number;
  subcontractId: number;
  milestoneId: number | null;
  milestoneCode: string | null;
  milestoneTitle: string | null;
  acceptanceDate: string;
  acceptedQty: number | null;
  acceptedPct: number | null;
  grossAmount: number;
  retentionAmount: number;
  netPayable: number;
  status: SettlementStatus;
  requiresDirectorApproval: boolean;
  needsDirectorApproval: boolean;
  acceptanceFileId: number | null;
  note: string | null;
  createdBy: number;
  approvedBy: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface SubcontractItem {
  id: number;
  code: string;
  projectId: number;
  workerId: number | null;
  workerFullName: string | null;
  subcontractorName: string;
  scopeTitle: string;
  allocationId: number;
  allocationName: string;
  allocationCategoryCode: string;
  milestoneId: number | null;
  milestoneCode: string | null;
  milestoneTitle: string | null;
  pricingType: SubcontractPricingType;
  unit: string | null;
  contractQty: number | null;
  unitPrice: number | null;
  contractValue: number;
  retentionPct: number;
  status: SubcontractStatus;
  contractFileId: number | null;
  note: string | null;
  totalAcceptedGross: number;
  totalRetention: number;
  totalNetPaid: number;
  remainingContractValue: number;
  completionPct: number;
  acceptances: SubcontractAcceptanceItem[];
  createdBy: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateSubcontractData {
  code?: string;
  workerId?: number | null;
  subcontractorName: string;
  scopeTitle: string;
  allocationId?: number | null;
  milestoneId?: number | null;
  pricingType?: SubcontractPricingType;
  unit?: string | null;
  contractQty?: number | null;
  unitPrice?: number | null;
  contractValue?: number;
  retentionPct?: number;
  status?: SubcontractStatus;
  contractFileId?: number | null;
  note?: string | null;
}

export type UpdateSubcontractData = Partial<CreateSubcontractData>;

export interface CreateSubcontractAcceptanceData {
  milestoneId?: number | null;
  acceptanceDate: string;
  acceptedQty?: number | null;
  acceptedPct?: number | null;
  grossAmount?: number | null;
  acceptanceFileId?: number | null;
  note?: string | null;
}

export interface ProjectLaborKpis {
  activeWorkersCount: number;
  internalStaffCount: number;
  dailyWorkersCount: number;
  subcontractorCount: number;
  monthWorkUnits: number;
  monthAttendanceCost: number;
  unsettledAttendanceCost: number;
  settledLaborPaid: number;
  settledLaborApproved: number;
  subcontractTotalValue: number;
  subcontractAcceptedPaid: number;
  subcontractCommittedRemaining: number;
}

export interface ProjectLaborSummaryData {
  projectId: number;
  month: string;
  costConfig: ProjectCostConfigData;
  kpis: ProjectLaborKpis;
  assignments: ProjectLaborAssignmentItem[];
  settlements: LaborSettlementItem[];
  subcontracts: SubcontractItem[];
}

export interface OverviewLaborSummaryData {
  activeWorkersCount: number;
  internalStaffCount: number;
  dailyWorkersCount: number;
  subcontractorCount: number;
  settledLaborPaid: number;
  subcontractAcceptedPaid: number;
}
