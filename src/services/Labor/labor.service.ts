import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { PrismaService } from "../../../shared/Database/prisma.service";
import type {
  AttendanceListQuery,
  AttendanceStatus,
  AttendanceUpsertInput,
  CreateLaborSettlementData,
  CreateProjectLaborAssignmentData,
  CreateSubcontractAcceptanceData,
  CreateSubcontractData,
  CreateWorkerData,
  DailyAttendanceItem,
  LaborPayModel,
  LaborSettlementItem,
  OtType,
  OverviewLaborSummaryData,
  ProjectLaborAssignmentItem,
  ProjectLaborKpis,
  ProjectLaborSummaryData,
  SettlementStatus,
  SubcontractAcceptanceItem,
  SubcontractItem,
  SubcontractPricingType,
  SubcontractStatus,
  UpdateProjectLaborAssignmentData,
  UpdateSubcontractData,
  UpdateWorkerData,
  WorkerItem,
  WorkerListQuery,
  WorkerType,
} from "../../IService/ILaborService";
import type { ProjectCostConfigData } from "../../IService/IProjectQuotationService";
import { ResourceAuthzService } from "../Auth/resource-authz.service";
import { round4 } from "../Material/material.service";
import {
  assertDirectorApprovalIfRequired,
  needsDirectorApprovalForAmount,
  voidAndReverseExpenseInTx,
  writeFinancialAuditLog,
} from "../Project/financial-hardening.util";
import {
  MAX_DECIMAL_14_4,
  MAX_DECIMAL_18_2,
  parseOptionalDate,
  parseStrictNumber,
  parseStrictOptionalString,
  parseStrictPositiveInt,
} from "../Project/project-overview.service";
import {
  buildDefaultCostConfigData,
  mapCostConfigRow,
  round1,
  round2,
} from "../Project/project-quotation.service";

const MAX_INT32 = 2147483647;

const WORKER_TYPES: readonly WorkerType[] = [
  "INTERNAL_STAFF",
  "DAILY_WORKER",
  "SUBCONTRACTOR_LEAD",
];
const LABOR_PAY_MODELS: readonly LaborPayModel[] = [
  "DAILY_WAGE",
  "MONTHLY_ALLOCATED",
];
const ATTENDANCE_STATUSES: readonly AttendanceStatus[] = [
  "PRESENT",
  "LATE",
  "HALF_DAY",
  "ABSENT",
  "LEAVE",
];
const OT_TYPES: readonly OtType[] = ["NORMAL", "WEEKEND", "HOLIDAY"];
const TARGET_SETTLEMENT_STATUSES: readonly Exclude<SettlementStatus, "DRAFT">[] =
  ["APPROVED", "PAID", "CANCELLED"];
const SUBCONTRACT_PRICING_TYPES: readonly SubcontractPricingType[] = [
  "LUMP_SUM",
  "UNIT_RATE",
];
const SUBCONTRACT_STATUSES: readonly SubcontractStatus[] = [
  "ACTIVE",
  "COMPLETED",
  "TERMINATED",
];

const SETTLED_ATTENDANCE_LOCK_MSG =
  "Ngày công đã chốt bảng lương — hãy hủy bảng chốt công trước khi chỉnh sửa";

function toIso(value: Date | string | null | undefined): string {
  if (!value) return new Date().toISOString();
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
}

function toIsoOrNull(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
}

function toDateOnlyString(value: Date | string): string {
  const d = value instanceof Date ? value : new Date(value);
  return d.toISOString().slice(0, 10);
}

function toUtcDateOnly(date: Date): Date {
  return new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()),
  );
}

function parseMonthRange(month?: string): {
  month: string;
  start: Date;
  endExclusive: Date;
} {
  const now = new Date();
  const normalized =
    month && month.trim()
      ? month.trim()
      : `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;

  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(normalized);
  if (!match) {
    throw new BadRequestException("month must be in YYYY-MM format");
  }
  const year = Number(match[1]);
  const monthIdx = Number(match[2]) - 1;
  const start = new Date(Date.UTC(year, monthIdx, 1));
  const endExclusive = new Date(Date.UTC(year, monthIdx + 1, 1));
  return { month: normalized, start, endExclusive };
}

export function computeAttendanceCost(input: {
  status: AttendanceStatus;
  workUnits?: number | null;
  otHours?: number | null;
  otType?: OtType | null;
  allowanceAmount?: number | null;
  projectDailyRate: number;
  dailyAllowance?: number;
  otNormalMultiplier?: number;
  otWeekendMultiplier?: number;
  otHolidayMultiplier?: number;
}): {
  workUnits: number;
  otHours: number;
  otType: OtType;
  allowanceAmount: number;
  computedCost: number;
} {
  const otType: OtType = input.otType ?? "NORMAL";
  if (input.status === "ABSENT" || input.status === "LEAVE") {
    return {
      workUnits: 0,
      otHours: 0,
      otType,
      allowanceAmount: 0,
      computedCost: 0,
    };
  }

  const defaultUnits = input.status === "HALF_DAY" ? 0.5 : 1;
  const workUnits = round2(
    input.workUnits !== undefined && input.workUnits !== null
      ? Number(input.workUnits)
      : defaultUnits,
  );
  const otHours = round2(
    input.otHours !== undefined && input.otHours !== null
      ? Number(input.otHours)
      : 0,
  );
  const allowanceAmount = round2(
    input.allowanceAmount !== undefined && input.allowanceAmount !== null
      ? Number(input.allowanceAmount)
      : Number(input.dailyAllowance ?? 0),
  );
  const dailyRate = round2(Number(input.projectDailyRate ?? 0));

  const otNormal = Number(input.otNormalMultiplier ?? 1.5);
  const otWeekend = Number(input.otWeekendMultiplier ?? 2.0);
  const otHoliday = Number(input.otHolidayMultiplier ?? 3.0);
  const otMultiplier =
    otType === "HOLIDAY"
      ? otHoliday
      : otType === "WEEKEND"
        ? otWeekend
        : otNormal;

  const computedCost = round2(
    workUnits * dailyRate +
      otHours * (dailyRate / 8) * otMultiplier +
      allowanceAmount,
  );

  return {
    workUnits,
    otHours,
    otType,
    allowanceAmount,
    computedCost,
  };
}

export function computeMonthlyPeriodFraction(
  periodStart: Date,
  periodEnd: Date,
): number {
  const startUtc = toUtcDateOnly(periodStart).getTime();
  const endUtc = toUtcDateOnly(periodEnd).getTime();
  const daysInPeriod = Math.floor((endUtc - startUtc) / 86400000) + 1;
  if (daysInPeriod >= 28 && daysInPeriod <= 31) {
    return 1;
  }
  return daysInPeriod / 30;
}

function getAllowedSettlementFromStatuses(
  target: Exclude<SettlementStatus, "DRAFT">,
): SettlementStatus[] {
  if (target === "APPROVED") return ["DRAFT"];
  if (target === "PAID") return ["APPROVED"];
  return ["DRAFT", "APPROVED", "PAID"];
}

export function computeSubcontractAcceptanceAmounts(input: {
  pricingType: SubcontractPricingType;
  contractValue: number;
  unitPrice: number | null;
  retentionPct: number;
  acceptedQty?: number | null;
  acceptedPct?: number | null;
  grossAmount?: number | null;
}): {
  acceptedQty: number | null;
  acceptedPct: number | null;
  grossAmount: number;
  retentionAmount: number;
  netPayable: number;
} {
  let grossAmount: number;
  let acceptedQty: number | null = null;
  let acceptedPct: number | null = null;

  if (input.pricingType === "UNIT_RATE") {
    const qty = parseStrictNumber(input.acceptedQty, "acceptedQty");
    if (qty <= 0 || qty > MAX_DECIMAL_14_4) {
      throw new BadRequestException(
        `acceptedQty must be greater than 0 and at most ${MAX_DECIMAL_14_4} for UNIT_RATE subcontract`,
      );
    }
    const unitPrice = Number(input.unitPrice);
    if (!Number.isFinite(unitPrice) || unitPrice <= 0) {
      throw new BadRequestException(
        "Subcontract unitPrice > 0 is required for UNIT_RATE acceptance",
      );
    }
    acceptedQty = round4(qty);
    grossAmount = round2(acceptedQty * unitPrice);
    if (grossAmount > MAX_DECIMAL_18_2) {
      throw new BadRequestException(
        `grossAmount must be at most ${MAX_DECIMAL_18_2}`,
      );
    }
    if (input.contractValue > 0) {
      acceptedPct = Math.min(
        100,
        round2((grossAmount / input.contractValue) * 100),
      );
    }
  } else {
    if (input.acceptedPct !== undefined && input.acceptedPct !== null) {
      const pct = parseStrictNumber(input.acceptedPct, "acceptedPct");
      if (pct <= 0 || pct > 100) {
        throw new BadRequestException("acceptedPct must be between 0 and 100");
      }
      acceptedPct = round2(pct);
      grossAmount = round2(input.contractValue * (acceptedPct / 100));
    } else {
      const gross = parseStrictNumber(input.grossAmount, "grossAmount");
      if (gross <= 0 || gross > MAX_DECIMAL_18_2) {
        throw new BadRequestException(
          "grossAmount or acceptedPct must be greater than 0 for LUMP_SUM subcontract",
        );
      }
      grossAmount = round2(gross);
      if (input.contractValue > 0) {
        acceptedPct = Math.min(
          100,
          round2((grossAmount / input.contractValue) * 100),
        );
      }
    }
  }

  const retentionPct = Number(input.retentionPct ?? 0);
  const retentionAmount = round2(grossAmount * (retentionPct / 100));
  const netPayable = round2(grossAmount - retentionAmount);

  return {
    acceptedQty,
    acceptedPct,
    grossAmount,
    retentionAmount,
    netPayable,
  };
}

export function computeSubcontractRollup(
  contractValue: number,
  acceptances: ReadonlyArray<{
    status: string;
    grossAmount: unknown;
    retentionAmount: unknown;
    netPayable: unknown;
  }>,
): {
  totalAcceptedGross: number;
  totalRetention: number;
  totalNetPaid: number;
  remainingContractValue: number;
  completionPct: number;
} {
  let totalAcceptedGross = 0;
  let totalRetention = 0;
  let totalNetPaid = 0;

  for (const acc of acceptances) {
    if (acc.status === "APPROVED" || acc.status === "PAID") {
      totalAcceptedGross += Number(acc.grossAmount ?? 0);
      totalRetention += Number(acc.retentionAmount ?? 0);
    }
    if (acc.status === "PAID") {
      totalNetPaid += Number(acc.netPayable ?? 0);
    }
  }

  totalAcceptedGross = round2(totalAcceptedGross);
  totalRetention = round2(totalRetention);
  totalNetPaid = round2(totalNetPaid);
  const remainingContractValue = round2(
    Math.max(0, contractValue - totalAcceptedGross),
  );
  const completionPct =
    contractValue > 0
      ? round1(Math.min(100, (totalAcceptedGross / contractValue) * 100))
      : 0;

  return {
    totalAcceptedGross,
    totalRetention,
    totalNetPaid,
    remainingContractValue,
    completionPct,
  };
}

export function computeOverviewLaborSummary(
  assignments: ReadonlyArray<{
    workerId: number;
    isActive: boolean;
    worker?: { workerType?: string | null; isActive?: boolean } | null;
  }>,
  settlements: ReadonlyArray<{
    status: string;
    totalAmount: unknown;
  }>,
  subcontracts: ReadonlyArray<{
    status: string;
    acceptances?: ReadonlyArray<{
      status: string;
      netPayable: unknown;
    }>;
  }>,
): OverviewLaborSummaryData {
  const activeWorkerIds = new Set<number>();
  const internalIds = new Set<number>();
  const dailyIds = new Set<number>();

  for (const a of assignments) {
    if (!a.isActive || a.worker?.isActive === false) continue;
    activeWorkerIds.add(a.workerId);
    const wt = a.worker?.workerType;
    if (wt === "INTERNAL_STAFF") internalIds.add(a.workerId);
    else if (wt === "DAILY_WORKER") dailyIds.add(a.workerId);
  }

  let settledLaborPaid = 0;
  for (const s of settlements) {
    if (s.status === "PAID") {
      settledLaborPaid += Number(s.totalAmount ?? 0);
    }
  }

  let subcontractorCount = 0;
  let subcontractAcceptedPaid = 0;
  for (const sub of subcontracts) {
    if (sub.status === "ACTIVE") subcontractorCount += 1;
    for (const acc of sub.acceptances ?? []) {
      if (acc.status === "PAID") {
        subcontractAcceptedPaid += Number(acc.netPayable ?? 0);
      }
    }
  }

  return {
    activeWorkersCount: activeWorkerIds.size,
    internalStaffCount: internalIds.size,
    dailyWorkersCount: dailyIds.size,
    subcontractorCount,
    settledLaborPaid: round2(settledLaborPaid),
    subcontractAcceptedPaid: round2(subcontractAcceptedPaid),
  };
}

@Injectable()
export class LaborService {
  private readonly authz: ResourceAuthzService;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() authz?: ResourceAuthzService,
  ) {
    this.authz = authz ?? new ResourceAuthzService(prisma);
  }

  private assertPositiveInt(value: unknown, label: string): number {
    return parseStrictPositiveInt(value, label);
  }

  private parseRequiredString(
    value: unknown,
    label: string,
    maxLen = 191,
  ): string {
    if (typeof value !== "string" || !value.trim()) {
      throw new BadRequestException(`${label} is required`);
    }
    const trimmed = value.trim();
    if (trimmed.length > maxLen) {
      throw new BadRequestException(`${label} must be at most ${maxLen} characters`);
    }
    return trimmed;
  }

  private parseOptionalString(
    value: unknown,
    label: string,
    maxLen?: number,
  ): string | null | undefined {
    return parseStrictOptionalString(value, label, maxLen);
  }

  private parseNonNegativeNumber(
    value: unknown,
    label: string,
    max = MAX_DECIMAL_18_2,
  ): number {
    const parsed = parseStrictNumber(value, label);
    if (parsed < 0) {
      throw new BadRequestException(`${label} must be a non-negative number`);
    }
    if (parsed > max) {
      throw new BadRequestException(`${label} must be at most ${max}`);
    }
    return round2(parsed);
  }

  private parseNonNegativeQty(value: unknown, label: string): number {
    const parsed = parseStrictNumber(value, label);
    if (parsed < 0 || parsed > MAX_DECIMAL_14_4) {
      throw new BadRequestException(
        `${label} must be between 0 and ${MAX_DECIMAL_14_4}`,
      );
    }
    return round4(parsed);
  }

  private async getProjectCostConfig(
    projectId: number,
    db: any = this.prisma,
  ): Promise<ProjectCostConfigData> {
    const row = db.projectCostConfig?.findUnique
      ? await db.projectCostConfig.findUnique({ where: { projectId } })
      : null;
    return row
      ? mapCostConfigRow(row)
      : buildDefaultCostConfigData(projectId, "CUSTOM");
  }

  private async resolveLaborAllocationId(
    projectId: number,
    providedAllocationId: number | null | undefined,
    db: any,
  ): Promise<number> {
    if (providedAllocationId !== undefined && providedAllocationId !== null) {
      const id = this.assertPositiveInt(providedAllocationId, "allocationId");
      const found = await db.projectBudgetAllocation.findUnique({
        where: { id },
        select: { id: true, projectId: true },
      });
      if (!found || found.projectId !== projectId) {
        throw new BadRequestException(
          "Budget allocation does not belong to this project",
        );
      }
      return found.id;
    }

    const existing = await db.projectBudgetAllocation.findMany({
      where: { projectId },
      orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
      select: { id: true, categoryCode: true, sortOrder: true },
    });
    const laborOps = existing.find((a: any) => a.categoryCode === "LABOR_OPS");
    if (laborOps) {
      return laborOps.id;
    }

    const maxSort = existing.reduce(
      (max: number, a: any) => Math.max(max, Number(a.sortOrder ?? 0)),
      0,
    );
    const created = await db.projectBudgetAllocation.create({
      data: {
        projectId,
        categoryCode: "LABOR_OPS",
        name: "Nhân công & Vận hành hiện trường",
        sortOrder: maxSort + 1,
        allocatedAmount: 0,
      },
      select: { id: true },
    });
    return created.id;
  }

  private async assertMilestoneOnProject(
    projectId: number,
    milestoneId: number | null | undefined,
    db: any = this.prisma,
  ): Promise<number | null> {
    if (milestoneId === undefined || milestoneId === null) return null;
    const id = this.assertPositiveInt(milestoneId, "milestoneId");
    const ms = await db.projectMilestone.findUnique({
      where: { id },
      select: { id: true, projectId: true },
    });
    if (!ms || ms.projectId !== projectId) {
      throw new BadRequestException("Milestone does not belong to this project");
    }
    return id;
  }

  private async assertProjectFile(
    actor: { userId: number; role: "USER" | "ADMIN" },
    projectId: number,
    fileId: number | null | undefined,
    label: string,
    db: any = this.prisma,
  ): Promise<number | null> {
    if (fileId === undefined || fileId === null) return null;
    const id = this.assertPositiveInt(fileId, label);
    await this.authz.assertProjectFileAccess(actor, projectId, id, db, label);
    return id;
  }

  private mapWorker(
    row: any,
    options?: { accessibleProjectIds?: Set<number> | null; maskSalary?: boolean },
  ): WorkerItem {
    const accessible = options?.accessibleProjectIds ?? null;
    const maskSalary = options?.maskSalary ?? false;
    const projectMap = new Map<number, string>();
    for (const a of row.assignments ?? []) {
      if (
        a.isActive &&
        a.project &&
        !a.project.isDelete &&
        (accessible === null || accessible.has(a.project.id))
      ) {
        projectMap.set(a.project.id, a.project.name);
      }
    }
    return {
      id: row.id,
      code: row.code,
      fullName: row.fullName,
      phone: row.phone ?? null,
      trade: row.trade ?? null,
      department: row.department ?? null,
      workerType: row.workerType,
      defaultDailyRate: round2(Number(row.defaultDailyRate ?? 0)),
      monthlySalary: maskSalary ? 0 : round2(Number(row.monthlySalary ?? 0)),
      userId: row.userId ?? null,
      isActive: Boolean(row.isActive),
      note: row.note ?? null,
      activeProjectsCount: projectMap.size,
      activeProjectNames: Array.from(projectMap.values()),
      createdAt: toIso(row.createdAt),
      updatedAt: toIso(row.updatedAt),
    };
  }

  private mapAssignment(row: any): ProjectLaborAssignmentItem {
    return {
      id: row.id,
      projectId: row.projectId,
      workerId: row.workerId,
      workerCode: row.worker?.code ?? "",
      workerFullName: row.worker?.fullName ?? "",
      workerPhone: row.worker?.phone ?? null,
      workerTrade: row.worker?.trade ?? null,
      workerType: row.worker?.workerType ?? "DAILY_WORKER",
      workerMonthlySalary: round2(Number(row.worker?.monthlySalary ?? 0)),
      teamName: row.teamName ?? null,
      roleOnProject: row.roleOnProject ?? null,
      payModel: row.payModel,
      projectDailyRate: round2(Number(row.projectDailyRate ?? 0)),
      dailyAllowance: round2(Number(row.dailyAllowance ?? 0)),
      monthlyAllocationPct: round2(Number(row.monthlyAllocationPct ?? 100)),
      startDate: toIsoOrNull(row.startDate),
      endDate: toIsoOrNull(row.endDate),
      isActive: Boolean(row.isActive),
      createdAt: toIso(row.createdAt),
      updatedAt: toIso(row.updatedAt),
    };
  }

  private mapAttendance(row: any): DailyAttendanceItem {
    return {
      id: row.id,
      projectId: row.projectId,
      assignmentId: row.assignmentId,
      workerId: row.assignment?.workerId ?? 0,
      workerCode: row.assignment?.worker?.code ?? "",
      workerFullName: row.assignment?.worker?.fullName ?? "",
      milestoneId: row.milestoneId ?? null,
      milestoneCode: row.milestone?.code ?? null,
      milestoneTitle: row.milestone?.title ?? null,
      workDate: toDateOnlyString(row.workDate),
      status: row.status,
      workUnits: round2(Number(row.workUnits ?? 0)),
      otHours: round2(Number(row.otHours ?? 0)),
      otType: row.otType ?? "NORMAL",
      allowanceAmount: round2(Number(row.allowanceAmount ?? 0)),
      computedCost: round2(Number(row.computedCost ?? 0)),
      checkIn: row.checkIn ?? null,
      checkOut: row.checkOut ?? null,
      note: row.note ?? null,
      settlementId: row.settlementId ?? null,
      createdBy: row.createdBy,
      createdAt: toIso(row.createdAt),
      updatedAt: toIso(row.updatedAt),
    };
  }

  private mapSettlement(
    row: any,
    costConfig: ProjectCostConfigData,
  ): LaborSettlementItem {
    const totalAmount = round2(Number(row.totalAmount ?? 0));
    const needsDirectorApproval = needsDirectorApprovalForAmount(
      costConfig.approvalRequiredAbove,
      totalAmount,
    );
    return {
      id: row.id,
      code: row.code,
      projectId: row.projectId,
      allocationId: row.allocationId,
      allocationName: row.allocation?.name ?? "",
      allocationCategoryCode: row.allocation?.categoryCode ?? "",
      settlementType: row.settlementType,
      periodStart: toDateOnlyString(row.periodStart),
      periodEnd: toDateOnlyString(row.periodEnd),
      totalWorkUnits: round2(Number(row.totalWorkUnits ?? 0)),
      totalAmount,
      status: row.status,
      requiresDirectorApproval: needsDirectorApproval,
      needsDirectorApproval,
      note: row.note ?? null,
      createdBy: row.createdBy,
      approvedBy: row.approvedBy ?? null,
      createdAt: toIso(row.createdAt),
      updatedAt: toIso(row.updatedAt),
    };
  }

  private mapAcceptance(
    row: any,
    costConfig: ProjectCostConfigData,
  ): SubcontractAcceptanceItem {
    const grossAmount = round2(Number(row.grossAmount ?? 0));
    const netPayable = round2(Number(row.netPayable ?? 0));
    const approvalBase = Math.max(grossAmount, netPayable);
    const needsDirectorApproval = needsDirectorApprovalForAmount(
      costConfig.approvalRequiredAbove,
      approvalBase,
    );
    return {
      id: row.id,
      subcontractId: row.subcontractId,
      milestoneId: row.milestoneId ?? null,
      milestoneCode: row.milestone?.code ?? null,
      milestoneTitle: row.milestone?.title ?? null,
      acceptanceDate: toDateOnlyString(row.acceptanceDate),
      acceptedQty:
        row.acceptedQty != null ? round4(Number(row.acceptedQty)) : null,
      acceptedPct:
        row.acceptedPct != null ? round2(Number(row.acceptedPct)) : null,
      grossAmount,
      retentionAmount: round2(Number(row.retentionAmount ?? 0)),
      netPayable,
      status: row.status,
      requiresDirectorApproval: needsDirectorApproval,
      needsDirectorApproval,
      acceptanceFileId: row.acceptanceFileId ?? null,
      note: row.note ?? null,
      createdBy: row.createdBy,
      approvedBy: row.approvedBy ?? null,
      createdAt: toIso(row.createdAt),
      updatedAt: toIso(row.updatedAt),
    };
  }

  private mapSubcontract(
    row: any,
    costConfig: ProjectCostConfigData,
  ): SubcontractItem {
    const contractValue = round2(Number(row.contractValue ?? 0));
    const rawAcceptances = row.acceptances ?? [];
    const acceptances = rawAcceptances.map((a: any) =>
      this.mapAcceptance(a, costConfig),
    );
    const rollup = computeSubcontractRollup(contractValue, rawAcceptances);

    return {
      id: row.id,
      code: row.code,
      projectId: row.projectId,
      workerId: row.workerId ?? null,
      workerFullName: row.worker?.fullName ?? null,
      subcontractorName: row.subcontractorName,
      scopeTitle: row.scopeTitle,
      allocationId: row.allocationId,
      allocationName: row.allocation?.name ?? "",
      allocationCategoryCode: row.allocation?.categoryCode ?? "",
      milestoneId: row.milestoneId ?? null,
      milestoneCode: row.milestone?.code ?? null,
      milestoneTitle: row.milestone?.title ?? null,
      pricingType: row.pricingType,
      unit: row.unit ?? null,
      contractQty:
        row.contractQty != null ? round4(Number(row.contractQty)) : null,
      unitPrice: row.unitPrice != null ? round2(Number(row.unitPrice)) : null,
      contractValue,
      retentionPct: round2(Number(row.retentionPct ?? 5)),
      status: row.status,
      contractFileId: row.contractFileId ?? null,
      note: row.note ?? null,
      ...rollup,
      acceptances,
      createdBy: row.createdBy,
      createdAt: toIso(row.createdAt),
      updatedAt: toIso(row.updatedAt),
    };
  }

  private generateCode(prefix: string): string {
    const stamp = Date.now().toString(36).toUpperCase();
    const rand = Math.floor(100 + Math.random() * 900);
    return `${prefix}-${stamp}-${rand}`;
  }

  private handleUniqueError(err: any, message: string): never {
    if (err?.code === "P2002") {
      throw new ConflictException(message);
    }
    throw err;
  }

  // ==================== WORKERS ====================

  public async listWorkers(
    query: WorkerListQuery,
    actorUserId?: number,
  ): Promise<{ data: WorkerItem[] }> {
    const actor = await this.authz.loadActor(actorUserId);
    if (
      query?.workerType !== undefined &&
      !WORKER_TYPES.includes(query.workerType)
    ) {
      throw new BadRequestException("Invalid workerType");
    }

    const search = query?.search?.trim();
    const activeOnly = query?.activeOnly ?? true;
    const where: any = {};
    if (activeOnly) where.isActive = true;
    if (query?.workerType) where.workerType = query.workerType;
    if (search) {
      where.OR = [
        { code: { contains: search } },
        { fullName: { contains: search } },
        { phone: { contains: search } },
        { trade: { contains: search } },
        { department: { contains: search } },
      ];
    }

    const [accessibleProjects, rows] = await Promise.all([
      this.authz.getAccessibleProjectIds(actor),
      this.prisma.worker.findMany({
        where,
        include: {
          assignments: {
            where: { isActive: true },
            include: {
              project: { select: { id: true, name: true, isDelete: true } },
            },
          },
        },
        orderBy: [{ isActive: "desc" }, { fullName: "asc" }, { id: "asc" }],
      }),
    ]);

    const accessibleProjectIds =
      accessibleProjects === "ALL" ? null : new Set(accessibleProjects);
    const maskSalary = actor.role !== "ADMIN";
    return {
      data: rows.map((r) =>
        this.mapWorker(r, {
          accessibleProjectIds,
          maskSalary,
        }),
      ),
    };
  }

  public async createWorker(
    data: CreateWorkerData,
    actorUserId?: number,
  ): Promise<WorkerItem> {
    const actor = await this.authz.loadActor(actorUserId);
    this.authz.assertAdmin(actor);
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new BadRequestException("Worker data is required");
    }
    if (data.isActive !== undefined && typeof data.isActive !== "boolean") {
      throw new BadRequestException("isActive must be a boolean");
    }

    const fullName = this.parseRequiredString(data.fullName, "fullName");
    const code =
      data.code !== undefined &&
      data.code !== null &&
      typeof data.code === "string" &&
      data.code.trim()
        ? this.parseRequiredString(data.code, "code", 64)
        : data.code !== undefined &&
            data.code !== null &&
            typeof data.code !== "string"
          ? this.parseRequiredString(data.code, "code", 64)
          : this.generateCode("WKR");

    const workerType: WorkerType = data.workerType ?? "DAILY_WORKER";
    if (!WORKER_TYPES.includes(workerType)) {
      throw new BadRequestException("Invalid workerType");
    }

    const defaultDailyRate =
      data.defaultDailyRate !== undefined
        ? this.parseNonNegativeNumber(data.defaultDailyRate, "defaultDailyRate")
        : 0;
    const monthlySalary =
      data.monthlySalary !== undefined
        ? this.parseNonNegativeNumber(data.monthlySalary, "monthlySalary")
        : 0;

    let userId: number | null = null;
    if (data.userId !== undefined && data.userId !== null) {
      userId = this.assertPositiveInt(data.userId, "userId");
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { id: true },
      });
      if (!user) {
        throw new BadRequestException("Referenced user not found");
      }
    }

    try {
      const created = await this.prisma.worker.create({
        data: {
          code,
          fullName,
          phone: this.parseOptionalString(data.phone, "phone", 50) ?? null,
          trade: this.parseOptionalString(data.trade, "trade", 191) ?? null,
          department:
            this.parseOptionalString(data.department, "department", 191) ??
            null,
          workerType,
          defaultDailyRate,
          monthlySalary,
          userId,
          isActive: data.isActive ?? true,
          note: this.parseOptionalString(data.note, "note") ?? null,
        },
        include: {
          assignments: {
            where: { isActive: true },
            include: {
              project: { select: { id: true, name: true, isDelete: true } },
            },
          },
        },
      });
      return this.mapWorker(created);
    } catch (err) {
      this.handleUniqueError(err, "Worker code or linked user already exists");
    }
  }

  public async updateWorker(
    id: number,
    data: UpdateWorkerData,
    actorUserId?: number,
  ): Promise<WorkerItem> {
    const actor = await this.authz.loadActor(actorUserId);
    this.authz.assertAdmin(actor);
    this.assertPositiveInt(id, "Worker ID");
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new BadRequestException("Worker update data is required");
    }

    const existing = await this.prisma.worker.findUnique({ where: { id } });
    if (!existing) {
      throw new NotFoundException("Worker not found");
    }

    const patch: any = {};
    if (data.code !== undefined) {
      patch.code = this.parseRequiredString(data.code, "code", 64);
    }
    if (data.fullName !== undefined) {
      patch.fullName = this.parseRequiredString(data.fullName, "fullName");
    }
    if (data.phone !== undefined) {
      patch.phone = this.parseOptionalString(data.phone, "phone", 50);
    }
    if (data.trade !== undefined) {
      patch.trade = this.parseOptionalString(data.trade, "trade", 191);
    }
    if (data.department !== undefined) {
      patch.department = this.parseOptionalString(
        data.department,
        "department",
        191,
      );
    }
    if (data.workerType !== undefined) {
      if (!WORKER_TYPES.includes(data.workerType)) {
        throw new BadRequestException("Invalid workerType");
      }
      patch.workerType = data.workerType;
    }
    if (data.defaultDailyRate !== undefined) {
      patch.defaultDailyRate = this.parseNonNegativeNumber(
        data.defaultDailyRate,
        "defaultDailyRate",
      );
    }
    if (data.monthlySalary !== undefined) {
      patch.monthlySalary = this.parseNonNegativeNumber(
        data.monthlySalary,
        "monthlySalary",
      );
    }
    if (data.userId !== undefined) {
      if (data.userId === null) {
        patch.userId = null;
      } else {
        const uid = this.assertPositiveInt(data.userId, "userId");
        const user = await this.prisma.user.findUnique({
          where: { id: uid },
          select: { id: true },
        });
        if (!user) {
          throw new BadRequestException("Referenced user not found");
        }
        patch.userId = uid;
      }
    }
    if (data.isActive !== undefined) {
      if (typeof data.isActive !== "boolean") {
        throw new BadRequestException("isActive must be a boolean");
      }
      if (data.isActive === false && actor.role !== "ADMIN") {
        throw new ForbiddenException(
          "Admin role required to deactivate workers",
        );
      }
      patch.isActive = data.isActive;
    }
    if (data.note !== undefined) {
      patch.note = this.parseOptionalString(data.note, "note");
    }

    try {
      const updated = await this.prisma.$transaction(async (tx) => {
        if (patch.isActive === false) {
          await tx.projectLaborAssignment.updateMany({
            where: { workerId: id, isActive: true },
            data: { isActive: false },
          });
        }
        return tx.worker.update({
          where: { id },
          data: patch,
          include: {
            assignments: {
              where: { isActive: true },
              include: {
                project: { select: { id: true, name: true, isDelete: true } },
              },
            },
          },
        });
      });
      const accessibleProjects = await this.authz.getAccessibleProjectIds(actor);
      const accessibleProjectIds =
        accessibleProjects === "ALL" ? null : new Set(accessibleProjects);
      return this.mapWorker(updated, {
        accessibleProjectIds,
        maskSalary: actor.role !== "ADMIN",
      });
    } catch (err) {
      this.handleUniqueError(err, "Worker code or linked user already exists");
    }
  }

  public async deleteWorker(
    id: number,
    actorUserId?: number,
  ): Promise<{ deleted: true; id: number; deactivated?: boolean }> {
    const actor = await this.authz.loadActor(actorUserId);
    this.authz.assertAdmin(actor);
    this.assertPositiveInt(id, "Worker ID");

    const existing = await this.prisma.worker.findUnique({ where: { id } });
    if (!existing) {
      throw new NotFoundException("Worker not found");
    }

    const [assignmentCount, subcontractCount] = await Promise.all([
      this.prisma.projectLaborAssignment.count({ where: { workerId: id } }),
      this.prisma.subcontract.count({ where: { workerId: id } }),
    ]);

    if (assignmentCount > 0 || subcontractCount > 0) {
      await this.prisma.$transaction(async (tx) => {
        await tx.projectLaborAssignment.updateMany({
          where: { workerId: id, isActive: true },
          data: { isActive: false },
        });
        await tx.worker.update({
          where: { id },
          data: { isActive: false },
        });
      });
      return { deleted: true, id, deactivated: true };
    }

    await this.prisma.worker.delete({ where: { id } });
    return { deleted: true, id };
  }

  // ==================== PROJECT SUMMARY ====================

  public async getProjectSummary(
    projectId: number,
    month?: string,
    actorUserId?: number,
  ): Promise<ProjectLaborSummaryData> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(projectId, "Project ID");
    await this.authz.assertProjectAccess(actor, projectId, "read");

    const { month: monthKey, start, endExclusive } = parseMonthRange(month);

    const [costConfig, assignments, monthAttendances, settlements, subcontracts] =
      await Promise.all([
        this.getProjectCostConfig(projectId),
        this.prisma.projectLaborAssignment.findMany({
          where: { projectId },
          include: { worker: true },
          orderBy: [{ isActive: "desc" }, { id: "asc" }],
        }),
        this.prisma.dailyAttendance.findMany({
          where: {
            projectId,
            workDate: { gte: start, lt: endExclusive },
          },
          select: {
            workUnits: true,
            computedCost: true,
            settlementId: true,
          },
        }),
        this.prisma.laborSettlement.findMany({
          where: { projectId },
          include: {
            allocation: { select: { name: true, categoryCode: true } },
          },
          orderBy: [{ periodEnd: "desc" }, { id: "desc" }],
        }),
        this.prisma.subcontract.findMany({
          where: { projectId },
          include: {
            worker: { select: { fullName: true } },
            allocation: { select: { name: true, categoryCode: true } },
            milestone: { select: { code: true, title: true } },
            acceptances: {
              include: {
                milestone: { select: { code: true, title: true } },
              },
              orderBy: [{ acceptanceDate: "desc" }, { id: "desc" }],
            },
          },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        }),
      ]);

    const mappedAssignments = assignments.map((a) => this.mapAssignment(a));
    const mappedSettlements = settlements.map((s) =>
      this.mapSettlement(s, costConfig),
    );
    const mappedSubcontracts = subcontracts.map((s) =>
      this.mapSubcontract(s, costConfig),
    );

    const overviewLabor = computeOverviewLaborSummary(
      assignments,
      settlements,
      subcontracts,
    );

    let monthWorkUnits = 0;
    let monthAttendanceCost = 0;
    let unsettledAttendanceCost = 0;
    for (const att of monthAttendances) {
      monthWorkUnits += Number(att.workUnits ?? 0);
      const cost = Number(att.computedCost ?? 0);
      monthAttendanceCost += cost;
      if (att.settlementId == null) {
        unsettledAttendanceCost += cost;
      }
    }

    let settledLaborApproved = 0;
    for (const s of settlements) {
      if (s.status === "APPROVED") {
        settledLaborApproved += Number(s.totalAmount ?? 0);
      }
    }

    let subcontractTotalValue = 0;
    let subcontractCommittedRemaining = 0;
    for (const sub of mappedSubcontracts) {
      if (sub.status !== "TERMINATED") {
        subcontractTotalValue += sub.contractValue;
      }
      if (sub.status === "ACTIVE") {
        subcontractCommittedRemaining += sub.remainingContractValue;
      }
    }

    const kpis: ProjectLaborKpis = {
      activeWorkersCount: overviewLabor.activeWorkersCount,
      internalStaffCount: overviewLabor.internalStaffCount,
      dailyWorkersCount: overviewLabor.dailyWorkersCount,
      subcontractorCount: overviewLabor.subcontractorCount,
      monthWorkUnits: round2(monthWorkUnits),
      monthAttendanceCost: round2(monthAttendanceCost),
      unsettledAttendanceCost: round2(unsettledAttendanceCost),
      settledLaborPaid: overviewLabor.settledLaborPaid,
      settledLaborApproved: round2(settledLaborApproved),
      subcontractTotalValue: round2(subcontractTotalValue),
      subcontractAcceptedPaid: overviewLabor.subcontractAcceptedPaid,
      subcontractCommittedRemaining: round2(subcontractCommittedRemaining),
    };

    return {
      projectId,
      month: monthKey,
      costConfig,
      kpis,
      assignments: mappedAssignments,
      settlements: mappedSettlements,
      subcontracts: mappedSubcontracts,
    };
  }

  // ==================== ASSIGNMENTS ====================

  public async createAssignment(
    projectId: number,
    data: CreateProjectLaborAssignmentData,
    actorUserId?: number,
  ): Promise<ProjectLaborAssignmentItem> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(projectId, "Project ID");
    await this.authz.assertProjectAccess(actor, projectId, "manage");

    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new BadRequestException("Assignment data is required");
    }

    const workerId = this.assertPositiveInt(data.workerId, "workerId");
    const worker = await this.prisma.worker.findUnique({
      where: { id: workerId },
    });
    if (!worker) {
      throw new NotFoundException("Worker not found");
    }
    if (worker.isActive === false) {
      throw new BadRequestException("Cannot assign an inactive worker");
    }

    const payModel: LaborPayModel =
      data.payModel ??
      (worker.workerType === "INTERNAL_STAFF"
        ? "MONTHLY_ALLOCATED"
        : "DAILY_WAGE");
    if (!LABOR_PAY_MODELS.includes(payModel)) {
      throw new BadRequestException("Invalid payModel");
    }

    const projectDailyRate =
      data.projectDailyRate !== undefined
        ? this.parseNonNegativeNumber(data.projectDailyRate, "projectDailyRate")
        : round2(Number(worker.defaultDailyRate ?? 0));
    const dailyAllowance =
      data.dailyAllowance !== undefined
        ? this.parseNonNegativeNumber(data.dailyAllowance, "dailyAllowance")
        : 0;
    const monthlyAllocationPct =
      data.monthlyAllocationPct !== undefined
        ? this.parseNonNegativeNumber(
            data.monthlyAllocationPct,
            "monthlyAllocationPct",
            100,
          )
        : 100;

    const startDate = parseOptionalDate(data.startDate, "startDate") ?? null;
    const endDate = parseOptionalDate(data.endDate, "endDate") ?? null;
    if (
      startDate &&
      endDate &&
      toUtcDateOnly(endDate).getTime() < toUtcDateOnly(startDate).getTime()
    ) {
      throw new BadRequestException("endDate must be on or after startDate");
    }
    if (data.isActive !== undefined && typeof data.isActive !== "boolean") {
      throw new BadRequestException("isActive must be a boolean");
    }
    const isActive = data.isActive ?? true;

    if (isActive) {
      const existingActive = await this.prisma.projectLaborAssignment.findMany({
        where: { projectId, workerId, isActive: true },
        select: { id: true },
      });
      if (existingActive.length > 0) {
        throw new BadRequestException(
          "Nhân sự này đã có phân công đang hoạt động trong dự án",
        );
      }
    }

    const created = await this.prisma.projectLaborAssignment.create({
      data: {
        projectId,
        workerId,
        teamName:
          this.parseOptionalString(data.teamName, "teamName", 191) ?? null,
        roleOnProject:
          this.parseOptionalString(data.roleOnProject, "roleOnProject", 191) ??
          null,
        payModel,
        projectDailyRate,
        dailyAllowance,
        monthlyAllocationPct,
        startDate,
        endDate,
        isActive,
      },
      include: { worker: true },
    });

    return this.mapAssignment(created);
  }

  public async updateAssignment(
    assignmentId: number,
    data: UpdateProjectLaborAssignmentData,
    actorUserId?: number,
  ): Promise<ProjectLaborAssignmentItem> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(assignmentId, "Assignment ID");
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new BadRequestException("Assignment update data is required");
    }

    const existing = await this.prisma.projectLaborAssignment.findUnique({
      where: { id: assignmentId },
      include: { worker: { select: { id: true, isActive: true } } },
    });
    if (!existing) {
      throw new NotFoundException("Labor assignment not found");
    }
    await this.authz.assertProjectAccess(actor, existing.projectId, "manage");

    const patch: any = {};
    if (data.teamName !== undefined) {
      patch.teamName = this.parseOptionalString(data.teamName, "teamName", 191);
    }
    if (data.roleOnProject !== undefined) {
      patch.roleOnProject = this.parseOptionalString(
        data.roleOnProject,
        "roleOnProject",
        191,
      );
    }
    if (data.payModel !== undefined) {
      if (!LABOR_PAY_MODELS.includes(data.payModel)) {
        throw new BadRequestException("Invalid payModel");
      }
      patch.payModel = data.payModel;
    }
    if (data.projectDailyRate !== undefined) {
      patch.projectDailyRate = this.parseNonNegativeNumber(
        data.projectDailyRate,
        "projectDailyRate",
      );
    }
    if (data.dailyAllowance !== undefined) {
      patch.dailyAllowance = this.parseNonNegativeNumber(
        data.dailyAllowance,
        "dailyAllowance",
      );
    }
    if (data.monthlyAllocationPct !== undefined) {
      patch.monthlyAllocationPct = this.parseNonNegativeNumber(
        data.monthlyAllocationPct,
        "monthlyAllocationPct",
        100,
      );
    }
    if (data.startDate !== undefined) {
      patch.startDate = parseOptionalDate(data.startDate, "startDate");
    }
    if (data.endDate !== undefined) {
      patch.endDate = parseOptionalDate(data.endDate, "endDate");
    }
    if (data.isActive !== undefined) {
      if (typeof data.isActive !== "boolean") {
        throw new BadRequestException("isActive must be a boolean");
      }
      patch.isActive = data.isActive;
    }

    const nextStart =
      patch.startDate !== undefined ? patch.startDate : existing.startDate;
    const nextEnd =
      patch.endDate !== undefined ? patch.endDate : existing.endDate;
    if (
      nextStart &&
      nextEnd &&
      toUtcDateOnly(new Date(nextEnd)).getTime() <
        toUtcDateOnly(new Date(nextStart)).getTime()
    ) {
      throw new BadRequestException("endDate must be on or after startDate");
    }

    const nextIsActive =
      patch.isActive !== undefined ? patch.isActive : existing.isActive;
    if (nextIsActive) {
      if ((existing as any).worker?.isActive === false) {
        throw new BadRequestException(
          "Không thể kích hoạt lại phân công cho nhân sự đã ngưng hoạt động",
        );
      }
      const duplicates = await this.prisma.projectLaborAssignment.findMany({
        where: {
          projectId: existing.projectId,
          workerId: existing.workerId,
          isActive: true,
        },
        select: { id: true },
      });
      if (duplicates.some((d) => d.id !== assignmentId)) {
        throw new BadRequestException(
          "Nhân sự này đã có phân công đang hoạt động trong dự án",
        );
      }
    }

    const updated = await this.prisma.projectLaborAssignment.update({
      where: { id: assignmentId },
      data: patch,
      include: { worker: true },
    });

    return this.mapAssignment(updated);
  }

  public async deleteAssignment(
    assignmentId: number,
    actorUserId?: number,
  ): Promise<{ deleted: true; id: number; deactivated?: boolean }> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(assignmentId, "Assignment ID");

    const existing = await this.prisma.projectLaborAssignment.findUnique({
      where: { id: assignmentId },
      include: { worker: { select: { id: true, isActive: true } } },
    });
    if (!existing) {
      throw new NotFoundException("Labor assignment not found");
    }
    await this.authz.assertProjectAccess(actor, existing.projectId, "manage");

    const attendanceCount = await this.prisma.dailyAttendance.count({
      where: { assignmentId },
    });
    if (attendanceCount > 0) {
      await this.prisma.projectLaborAssignment.update({
        where: { id: assignmentId },
        data: { isActive: false },
      });
      return { deleted: true, id: assignmentId, deactivated: true };
    }

    await this.prisma.projectLaborAssignment.delete({
      where: { id: assignmentId },
    });
    return { deleted: true, id: assignmentId };
  }

  // ==================== ATTENDANCE ====================

  public async listAttendance(
    projectId: number,
    query: AttendanceListQuery,
    actorUserId?: number,
  ): Promise<{ data: DailyAttendanceItem[] }> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(projectId, "Project ID");
    await this.authz.assertProjectAccess(actor, projectId, "read");

    const { start, endExclusive } = parseMonthRange(query?.month);
    const where: any = {
      projectId,
      workDate: { gte: start, lt: endExclusive },
    };
    if (query?.assignmentId !== undefined) {
      where.assignmentId = this.assertPositiveInt(
        Number(query.assignmentId),
        "assignmentId",
      );
    }

    const rows = await this.prisma.dailyAttendance.findMany({
      where,
      include: {
        assignment: { include: { worker: true } },
        milestone: { select: { code: true, title: true } },
      },
      orderBy: [{ workDate: "asc" }, { assignmentId: "asc" }],
    });

    return { data: rows.map((r) => this.mapAttendance(r)) };
  }

  public async upsertAttendance(
    projectId: number,
    body: { records?: AttendanceUpsertInput[] } | AttendanceUpsertInput,
    actorUserId?: number,
  ): Promise<{ data: DailyAttendanceItem[] }> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(projectId, "Project ID");
    await this.authz.assertProjectAccess(actor, projectId, "write");

    if (!body || typeof body !== "object") {
      throw new BadRequestException("Attendance payload is required");
    }

    const rawRecords: AttendanceUpsertInput[] = Array.isArray(
      (body as any).records,
    )
      ? (body as any).records
      : [body as AttendanceUpsertInput];

    if (rawRecords.length === 0) {
      throw new BadRequestException("At least one attendance record is required");
    }

    const costConfig = await this.getProjectCostConfig(projectId);

    const saved = await this.prisma.$transaction(async (tx) => {
      const results: any[] = [];
      for (let i = 0; i < rawRecords.length; i++) {
        const rec = rawRecords[i];
        if (!rec || typeof rec !== "object" || Array.isArray(rec)) {
          throw new BadRequestException(`records[${i}] is invalid`);
        }

        const assignmentId = this.assertPositiveInt(
          rec.assignmentId,
          `records[${i}].assignmentId`,
        );
        const assignment = await tx.projectLaborAssignment.findUnique({
          where: { id: assignmentId },
          include: { worker: true },
        });
        if (!assignment || assignment.projectId !== projectId) {
          throw new BadRequestException(
            `Assignment #${assignmentId} does not belong to this project`,
          );
        }

        const parsedDate = parseOptionalDate(
          rec.workDate,
          `records[${i}].workDate`,
        );
        if (!parsedDate) {
          throw new BadRequestException(`records[${i}].workDate is required`);
        }
        const workDate = toUtcDateOnly(parsedDate);

        if (
          assignment.startDate &&
          workDate.getTime() <
            toUtcDateOnly(new Date(assignment.startDate)).getTime()
        ) {
          throw new BadRequestException(
            `Ngày chấm công nằm trước ngày bắt đầu phân công của nhân sự #${assignmentId}`,
          );
        }
        if (
          assignment.endDate &&
          workDate.getTime() >
            toUtcDateOnly(new Date(assignment.endDate)).getTime()
        ) {
          throw new BadRequestException(
            `Ngày chấm công vượt quá ngày kết thúc phân công của nhân sự #${assignmentId}`,
          );
        }

        const status: AttendanceStatus = rec.status ?? "PRESENT";
        if (!ATTENDANCE_STATUSES.includes(status)) {
          throw new BadRequestException(`records[${i}].status is invalid`);
        }

        const otType: OtType = rec.otType ?? "NORMAL";
        if (!OT_TYPES.includes(otType)) {
          throw new BadRequestException(`records[${i}].otType is invalid`);
        }

        if (rec.workUnits !== undefined && rec.workUnits !== null) {
          this.parseNonNegativeNumber(
            rec.workUnits,
            `records[${i}].workUnits`,
            5,
          );
        }
        if (rec.otHours !== undefined && rec.otHours !== null) {
          this.parseNonNegativeNumber(rec.otHours, `records[${i}].otHours`, 24);
        }
        if (rec.allowanceAmount !== undefined && rec.allowanceAmount !== null) {
          this.parseNonNegativeNumber(
            rec.allowanceAmount,
            `records[${i}].allowanceAmount`,
          );
        }

        const milestoneId = await this.assertMilestoneOnProject(
          projectId,
          rec.milestoneId,
          tx,
        );

        const existing = await tx.dailyAttendance.findUnique({
          where: {
            assignmentId_workDate: { assignmentId, workDate },
          },
          select: { id: true, settlementId: true },
        });
        if (existing && existing.settlementId != null) {
          throw new BadRequestException(SETTLED_ATTENDANCE_LOCK_MSG);
        }

        const calc = computeAttendanceCost({
          status,
          workUnits: rec.workUnits,
          otHours: rec.otHours,
          otType,
          allowanceAmount: rec.allowanceAmount,
          projectDailyRate: Number(assignment.projectDailyRate ?? 0),
          dailyAllowance: Number(assignment.dailyAllowance ?? 0),
          otNormalMultiplier: costConfig.otNormalMultiplier,
          otWeekendMultiplier: costConfig.otWeekendMultiplier,
          otHolidayMultiplier: costConfig.otHolidayMultiplier,
        });

        const checkIn =
          this.parseOptionalString(rec.checkIn, `records[${i}].checkIn`, 32) ??
          null;
        const checkOut =
          this.parseOptionalString(
            rec.checkOut,
            `records[${i}].checkOut`,
            32,
          ) ?? null;
        const note =
          this.parseOptionalString(rec.note, `records[${i}].note`, 191) ?? null;

        const row = await tx.dailyAttendance.upsert({
          where: {
            assignmentId_workDate: { assignmentId, workDate },
          },
          create: {
            projectId,
            assignmentId,
            milestoneId,
            workDate,
            status,
            workUnits: calc.workUnits,
            otHours: calc.otHours,
            otType: calc.otType,
            allowanceAmount: calc.allowanceAmount,
            computedCost: calc.computedCost,
            checkIn,
            checkOut,
            note,
            createdBy: actor.userId,
          },
          update: {
            milestoneId,
            status,
            workUnits: calc.workUnits,
            otHours: calc.otHours,
            otType: calc.otType,
            allowanceAmount: calc.allowanceAmount,
            computedCost: calc.computedCost,
            checkIn,
            checkOut,
            note,
          },
          include: {
            assignment: { include: { worker: true } },
            milestone: { select: { code: true, title: true } },
          },
        });
        results.push(row);
      }
      return results;
    });

    return { data: saved.map((r) => this.mapAttendance(r)) };
  }

  public async deleteAttendance(
    attendanceId: number,
    actorUserId?: number,
  ): Promise<{ deleted: true; id: number }> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(attendanceId, "Attendance ID");

    const existing = await this.prisma.dailyAttendance.findUnique({
      where: { id: attendanceId },
    });
    if (!existing) {
      throw new NotFoundException("Attendance record not found");
    }
    await this.authz.assertProjectAccess(actor, existing.projectId, "write");

    if (existing.settlementId != null) {
      throw new BadRequestException(SETTLED_ATTENDANCE_LOCK_MSG);
    }

    await this.prisma.dailyAttendance.delete({ where: { id: attendanceId } });
    return { deleted: true, id: attendanceId };
  }

  // ==================== SETTLEMENTS ====================

  public async listSettlements(
    projectId: number,
    actorUserId?: number,
  ): Promise<{ data: LaborSettlementItem[] }> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(projectId, "Project ID");
    await this.authz.assertProjectAccess(actor, projectId, "read");

    const [costConfig, rows] = await Promise.all([
      this.getProjectCostConfig(projectId),
      this.prisma.laborSettlement.findMany({
        where: { projectId },
        include: {
          allocation: { select: { name: true, categoryCode: true } },
        },
        orderBy: [{ periodEnd: "desc" }, { id: "desc" }],
      }),
    ]);

    return { data: rows.map((r) => this.mapSettlement(r, costConfig)) };
  }

  public async createSettlement(
    projectId: number,
    data: CreateLaborSettlementData,
    actorUserId?: number,
  ): Promise<LaborSettlementItem> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(projectId, "Project ID");
    await this.authz.assertProjectFinancialRole(
      actor,
      projectId,
      ["DIRECTOR", "PM", "ACCOUNTANT"],
      "Bạn không có quyền tạo bảng chốt công / phân bổ lương của dự án này",
    );

    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new BadRequestException("Settlement data is required");
    }

    const settlementType: LaborPayModel = data.settlementType ?? "DAILY_WAGE";
    if (!LABOR_PAY_MODELS.includes(settlementType)) {
      throw new BadRequestException("Invalid settlementType");
    }

    const rawStart = parseOptionalDate(data.periodStart, "periodStart");
    const rawEnd = parseOptionalDate(data.periodEnd, "periodEnd");
    if (!rawStart || !rawEnd) {
      throw new BadRequestException("periodStart and periodEnd are required");
    }
    const periodStart = toUtcDateOnly(rawStart);
    const periodEnd = toUtcDateOnly(rawEnd);
    if (periodEnd.getTime() < periodStart.getTime()) {
      throw new BadRequestException("periodEnd must be on or after periodStart");
    }

    const assignmentIds =
      Array.isArray(data.assignmentIds) && data.assignmentIds.length > 0
        ? data.assignmentIds.map((id, idx) =>
            this.assertPositiveInt(id, `assignmentIds[${idx}]`),
          )
        : undefined;

    let code: string;
    if (data.code === undefined || data.code === null) {
      code = this.generateCode(
        settlementType === "MONTHLY_ALLOCATED" ? "SAL" : "STL",
      );
    } else if (typeof data.code !== "string") {
      throw new BadRequestException("code must be a string");
    } else if (!data.code.trim()) {
      code = this.generateCode(
        settlementType === "MONTHLY_ALLOCATED" ? "SAL" : "STL",
      );
    } else {
      code = this.parseRequiredString(data.code, "code", 64);
    }
    const note = this.parseOptionalString(data.note, "note") ?? null;

    const costConfig = await this.getProjectCostConfig(projectId);

    try {
      const created = await this.prisma.$transaction(async (tx) => {
        const allocationId = await this.resolveLaborAllocationId(
          projectId,
          data.allocationId,
          tx,
        );

        if (settlementType === "DAILY_WAGE") {
          const whereAtt: any = {
            projectId,
            settlementId: null,
            workDate: { gte: periodStart, lte: periodEnd },
            assignment: { payModel: "DAILY_WAGE" },
          };
          if (assignmentIds) {
            whereAtt.assignmentId = { in: assignmentIds };
          }
          const rawAttendances = await tx.dailyAttendance.findMany({
            where: whereAtt,
            select: {
              id: true,
              workUnits: true,
              computedCost: true,
              assignment: { select: { payModel: true } },
            },
          });
          const attendances = rawAttendances.filter(
            (a: any) =>
              !a.assignment || a.assignment.payModel === "DAILY_WAGE",
          );
          if (attendances.length === 0) {
            throw new BadRequestException(
              "Không có ngày công chưa chốt nào trong kỳ đã chọn",
            );
          }

          const totalWorkUnits = round2(
            attendances.reduce(
              (sum, a) => sum + Number(a.workUnits ?? 0),
              0,
            ),
          );
          const totalAmount = round2(
            attendances.reduce(
              (sum, a) => sum + Number(a.computedCost ?? 0),
              0,
            ),
          );

          const settlement = await tx.laborSettlement.create({
            data: {
              code,
              projectId,
              allocationId,
              settlementType,
              periodStart,
              periodEnd,
              totalWorkUnits,
              totalAmount,
              status: "DRAFT",
              note,
              createdBy: actor.userId,
            },
            include: {
              allocation: { select: { name: true, categoryCode: true } },
            },
          });

          const ids = attendances.map((a) => a.id);
          const locked = await tx.dailyAttendance.updateMany({
            where: { id: { in: ids }, settlementId: null },
            data: { settlementId: settlement.id },
          });
          if (locked.count !== ids.length) {
            throw new BadRequestException(
              "Một số ngày công đã được chốt bởi bảng lương khác, vui lòng thử lại",
            );
          }

          return settlement;
        }

        // MONTHLY_ALLOCATED: reject overlapping non-cancelled payroll periods on the same project
        const existingMonthlySettlements = await tx.laborSettlement.findMany({
          where: {
            projectId,
            settlementType: "MONTHLY_ALLOCATED",
            status: { not: "CANCELLED" },
            periodStart: { lte: periodEnd },
            periodEnd: { gte: periodStart },
          },
          select: {
            id: true,
            settlementType: true,
            status: true,
            periodStart: true,
            periodEnd: true,
          },
        });
        const hasOverlap = existingMonthlySettlements.some((s: any) => {
          if (s.settlementType !== "MONTHLY_ALLOCATED") return false;
          if (s.status === "CANCELLED") return false;
          const sStart = toUtcDateOnly(new Date(s.periodStart)).getTime();
          const sEnd = toUtcDateOnly(new Date(s.periodEnd)).getTime();
          return sStart <= periodEnd.getTime() && sEnd >= periodStart.getTime();
        });
        if (hasOverlap) {
          throw new BadRequestException(
            "Đã tồn tại bảng phân bổ lương tháng trùng kỳ trên dự án này",
          );
        }

        const whereAssign: any = {
          projectId,
          isActive: true,
          payModel: "MONTHLY_ALLOCATED",
          worker: { isActive: true },
        };
        if (assignmentIds) {
          whereAssign.id = { in: assignmentIds };
        }
        const rawAssignments = await tx.projectLaborAssignment.findMany({
          where: whereAssign,
          include: { worker: true },
        });
        const eligibleAssignments = rawAssignments.filter((a: any) => {
          if (a.worker?.isActive === false) return false;
          const aStart = a.startDate
            ? toUtcDateOnly(new Date(a.startDate)).getTime()
            : null;
          const aEnd = a.endDate
            ? toUtcDateOnly(new Date(a.endDate)).getTime()
            : null;
          if (aStart !== null && aStart > periodEnd.getTime()) return false;
          if (aEnd !== null && aEnd < periodStart.getTime()) return false;
          return true;
        });
        if (eligibleAssignments.length === 0) {
          throw new BadRequestException(
            "Không có nhân sự hưởng lương tháng đủ điều kiện trong kỳ đã chọn",
          );
        }

        const totalAmount = round2(
          eligibleAssignments.reduce((sum, a) => {
            const salary = Number(a.worker?.monthlySalary ?? 0);
            const pct = Number(a.monthlyAllocationPct ?? 100);
            const effStartMs = a.startDate
              ? Math.max(
                  periodStart.getTime(),
                  toUtcDateOnly(new Date(a.startDate)).getTime(),
                )
              : periodStart.getTime();
            const effEndMs = a.endDate
              ? Math.min(
                  periodEnd.getTime(),
                  toUtcDateOnly(new Date(a.endDate)).getTime(),
                )
              : periodEnd.getTime();
            const periodFraction = computeMonthlyPeriodFraction(
              new Date(effStartMs),
              new Date(effEndMs),
            );
            return sum + salary * (pct / 100) * periodFraction;
          }, 0),
        );

        const row = await tx.laborSettlement.create({
          data: {
            code,
            projectId,
            allocationId,
            settlementType,
            periodStart,
            periodEnd,
            totalWorkUnits: eligibleAssignments.length,
            totalAmount,
            status: "DRAFT",
            note,
            createdBy: actor.userId,
          },
          include: {
            allocation: { select: { name: true, categoryCode: true } },
          },
        });
        await writeFinancialAuditLog(tx, {
          projectId,
          entityType: "LABOR_SETTLEMENT",
          entityId: row.id,
          action: "CREATE",
          actorId: actor.userId,
          beforeJson: null,
          afterJson: {
            id: row.id,
            code: row.code,
            settlementType: row.settlementType,
            totalAmount: round2(Number(row.totalAmount ?? 0)),
            status: row.status,
          },
        });
        return row;
      });

      return this.mapSettlement(created, costConfig);
    } catch (err) {
      this.handleUniqueError(err, "Settlement code already exists");
    }
  }

  public async updateSettlementStatus(
    settlementId: number,
    status: Exclude<SettlementStatus, "DRAFT">,
    actorUserId?: number,
    afterInTx?: (tx: any) => Promise<void>,
  ): Promise<LaborSettlementItem> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(settlementId, "Settlement ID");
    if (!TARGET_SETTLEMENT_STATUSES.includes(status)) {
      throw new BadRequestException(
        "status must be APPROVED, PAID, or CANCELLED",
      );
    }

    const existing = await this.prisma.laborSettlement.findUnique({
      where: { id: settlementId },
    });
    if (!existing) {
      throw new NotFoundException("Labor settlement not found");
    }
    await this.authz.assertProjectFinancialRole(
      actor,
      existing.projectId,
      ["DIRECTOR", "PM", "ACCOUNTANT"],
      "Bạn không có quyền cập nhật trạng thái bảng chốt công của dự án này",
    );

    const costConfig = await this.getProjectCostConfig(existing.projectId);
    const totalAmount = round2(Number(existing.totalAmount ?? 0));
    const requiresDirector = needsDirectorApprovalForAmount(
      costConfig.approvalRequiredAbove,
      totalAmount,
    );
    if (status === "APPROVED" || status === "PAID") {
      assertDirectorApprovalIfRequired({
        approvalRequiredAbove: costConfig.approvalRequiredAbove,
        netAmount: totalAmount,
        actor,
        message:
          "Bảng chốt công vượt ngưỡng phê duyệt — yêu cầu quyền Giám đốc (ADMIN) để duyệt hoặc thanh toán",
      });
    }
    if (
      status === "CANCELLED" &&
      (existing.status === "PAID" || requiresDirector) &&
      actor.role !== "ADMIN"
    ) {
      throw new ForbiddenException({
        statusCode: 403,
        code: "DIRECTOR_APPROVAL_REQUIRED",
        message:
          "Chỉ Giám đốc (ADMIN) mới có quyền hủy bảng chốt công đã thanh toán hoặc vượt ngưỡng phê duyệt",
      });
    }

    const allowedFrom = getAllowedSettlementFromStatuses(status);
    if (!allowedFrom.includes(existing.status as SettlementStatus)) {
      throw new BadRequestException(
        `Không thể chuyển trạng thái bảng chốt công từ ${existing.status} sang ${status}`,
      );
    }

    const sourceType =
      existing.settlementType === "MONTHLY_ALLOCATED"
        ? "SALARY_ALLOCATION"
        : "LABOR_TIMESHEET";

    const updated = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.laborSettlement.updateMany({
        where: { id: existing.id, status: { in: allowedFrom } },
        data: {
          status,
          ...(status === "APPROVED" || status === "PAID"
            ? { approvedBy: existing.approvedBy ?? actor.userId }
            : {}),
        },
      });
      if (claimed.count !== 1) {
        throw new BadRequestException(
          `Không thể chuyển trạng thái bảng chốt công sang ${status}`,
        );
      }

      if (status === "CANCELLED") {
        // P0.1: Void & reverse auto-generated ProjectExpense instead of hard delete.
        const linkedExpenses = await tx.projectExpense.findMany({
          where: {
            sourceType,
            sourceRefId: existing.id,
            isAutoGenerated: true,
            entryType: "NORMAL",
            status: { not: "VOIDED" },
          },
        });
        for (const exp of linkedExpenses) {
          await voidAndReverseExpenseInTx(
            tx,
            exp,
            actor.userId,
            `Hủy bảng chốt công ${existing.code}`,
          );
        }
        await tx.dailyAttendance.updateMany({
          where: { settlementId: existing.id },
          data: { settlementId: null },
        });
        await writeFinancialAuditLog(tx, {
          projectId: existing.projectId,
          entityType: "LABOR_SETTLEMENT",
          entityId: existing.id,
          action: "STATUS_CANCELLED",
          actorId: actor.userId,
          beforeJson: { status: existing.status, totalAmount },
          afterJson: {
            status: "CANCELLED",
            voidedExpenseIds: linkedExpenses.map((e) => e.id),
          },
        });
        if (afterInTx) await afterInTx(tx);
        return tx.laborSettlement.findUnique({
          where: { id: existing.id },
          include: {
            allocation: { select: { name: true, categoryCode: true } },
          },
        });
      }

      const description =
        (existing.settlementType === "MONTHLY_ALLOCATED"
          ? "Phân bổ lương "
          : "Chốt bảng công ") + existing.code;

      await tx.projectExpense.upsert({
        where: {
          sourceType_sourceRefId_entryType: {
            sourceType,
            sourceRefId: existing.id,
            entryType: "NORMAL",
          },
        },
        create: {
          projectId: existing.projectId,
          allocationId: existing.allocationId,
          milestoneId: null,
          amount: totalAmount,
          subtotalNet: totalAmount,
          vatAmount: 0,
          status,
          entryType: "NORMAL",
          spentDate: existing.periodEnd,
          vendor: null,
          description,
          receiptFileId: null,
          sourceType,
          sourceRefId: existing.id,
          isAutoGenerated: true,
          createdBy: actor.userId,
        },
        update: {
          allocationId: existing.allocationId,
          amount: totalAmount,
          subtotalNet: totalAmount,
          vatAmount: 0,
          status,
          spentDate: existing.periodEnd,
          description,
          isAutoGenerated: true,
        },
      });

      await writeFinancialAuditLog(tx, {
        projectId: existing.projectId,
        entityType: "LABOR_SETTLEMENT",
        entityId: existing.id,
        action: `STATUS_${status}`,
        actorId: actor.userId,
        beforeJson: { status: existing.status, totalAmount },
        afterJson: { status, totalAmount },
      });
      if (afterInTx) await afterInTx(tx);

      return tx.laborSettlement.findUnique({
        where: { id: existing.id },
        include: {
          allocation: { select: { name: true, categoryCode: true } },
        },
      });
    });

    return this.mapSettlement(updated, costConfig);
  }

  // ==================== SUBCONTRACTS & ACCEPTANCES ====================

  public async listSubcontracts(
    projectId: number,
    actorUserId?: number,
  ): Promise<{ data: SubcontractItem[] }> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(projectId, "Project ID");
    await this.authz.assertProjectAccess(actor, projectId, "read");

    const [costConfig, rows] = await Promise.all([
      this.getProjectCostConfig(projectId),
      this.prisma.subcontract.findMany({
        where: { projectId },
        include: {
          worker: { select: { fullName: true } },
          allocation: { select: { name: true, categoryCode: true } },
          milestone: { select: { code: true, title: true } },
          acceptances: {
            include: {
              milestone: { select: { code: true, title: true } },
            },
            orderBy: [{ acceptanceDate: "desc" }, { id: "desc" }],
          },
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      }),
    ]);

    return { data: rows.map((r) => this.mapSubcontract(r, costConfig)) };
  }

  public async createSubcontract(
    projectId: number,
    data: CreateSubcontractData,
    actorUserId?: number,
  ): Promise<SubcontractItem> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(projectId, "Project ID");
    await this.authz.assertProjectAccess(actor, projectId, "manage");

    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new BadRequestException("Subcontract data is required");
    }

    const subcontractorName = this.parseRequiredString(
      data.subcontractorName,
      "subcontractorName",
    );
    const scopeTitle = this.parseRequiredString(data.scopeTitle, "scopeTitle");
    const pricingType: SubcontractPricingType = data.pricingType ?? "LUMP_SUM";
    if (!SUBCONTRACT_PRICING_TYPES.includes(pricingType)) {
      throw new BadRequestException("Invalid pricingType");
    }

    const status: SubcontractStatus = data.status ?? "ACTIVE";
    if (!SUBCONTRACT_STATUSES.includes(status)) {
      throw new BadRequestException("Invalid subcontract status");
    }

    const retentionPct =
      data.retentionPct !== undefined
        ? this.parseNonNegativeNumber(data.retentionPct, "retentionPct", 100)
        : 5;

    let contractQty: number | null = null;
    if (data.contractQty !== undefined && data.contractQty !== null) {
      contractQty = this.parseNonNegativeQty(data.contractQty, "contractQty");
    }

    let unitPrice: number | null = null;
    if (data.unitPrice !== undefined && data.unitPrice !== null) {
      unitPrice = this.parseNonNegativeNumber(data.unitPrice, "unitPrice");
    }

    let contractValue: number;
    if (pricingType === "UNIT_RATE") {
      if (
        contractQty == null ||
        contractQty <= 0 ||
        unitPrice == null ||
        unitPrice <= 0
      ) {
        throw new BadRequestException(
          "UNIT_RATE subcontract requires contractQty > 0 and unitPrice > 0",
        );
      }
      contractValue = round2(contractQty * unitPrice);
      if (contractValue <= 0 || contractValue > MAX_DECIMAL_18_2) {
        throw new BadRequestException(
          `contractValue must be greater than 0 and at most ${MAX_DECIMAL_18_2}`,
        );
      }
    } else {
      const val = parseStrictNumber(data.contractValue, "contractValue");
      if (val <= 0 || val > MAX_DECIMAL_18_2) {
        throw new BadRequestException(
          `contractValue must be greater than 0 and at most ${MAX_DECIMAL_18_2}`,
        );
      }
      contractValue = round2(val);
    }

    let workerId: number | null = null;
    if (data.workerId !== undefined && data.workerId !== null) {
      workerId = this.assertPositiveInt(data.workerId, "workerId");
      const worker = await this.prisma.worker.findUnique({
        where: { id: workerId },
        select: { id: true },
      });
      if (!worker) {
        throw new BadRequestException("Referenced worker not found");
      }
    }

    const code =
      data.code !== undefined &&
      data.code !== null &&
      typeof data.code === "string" &&
      data.code.trim()
        ? this.parseRequiredString(data.code, "code", 64)
        : data.code !== undefined &&
            data.code !== null &&
            typeof data.code !== "string"
          ? this.parseRequiredString(data.code, "code", 64)
          : this.generateCode(`SUB-${projectId}`);

    const costConfig = await this.getProjectCostConfig(projectId);

    try {
      const created = await this.prisma.$transaction(async (tx) => {
        const allocationId = await this.resolveLaborAllocationId(
          projectId,
          data.allocationId,
          tx,
        );
        const milestoneId = await this.assertMilestoneOnProject(
          projectId,
          data.milestoneId,
          tx,
        );
        const contractFileId = await this.assertProjectFile(
          actor,
          projectId,
          data.contractFileId,
          "contractFileId",
          tx,
        );

        return tx.subcontract.create({
          data: {
            code,
            projectId,
            workerId,
            subcontractorName,
            scopeTitle,
            allocationId,
            milestoneId,
            pricingType,
            unit: this.parseOptionalString(data.unit, "unit", 50) ?? null,
            contractQty,
            unitPrice,
            contractValue,
            retentionPct,
            status,
            contractFileId,
            note: this.parseOptionalString(data.note, "note") ?? null,
            createdBy: actor.userId,
          },
          include: {
            worker: { select: { fullName: true } },
            allocation: { select: { name: true, categoryCode: true } },
            milestone: { select: { code: true, title: true } },
            acceptances: {
              include: {
                milestone: { select: { code: true, title: true } },
              },
            },
          },
        });
      });

      return this.mapSubcontract(created, costConfig);
    } catch (err) {
      this.handleUniqueError(err, "Subcontract code already exists");
    }
  }

  public async updateSubcontract(
    subcontractId: number,
    data: UpdateSubcontractData,
    actorUserId?: number,
  ): Promise<SubcontractItem> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(subcontractId, "Subcontract ID");
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new BadRequestException("Subcontract update data is required");
    }

    const existing = await this.prisma.subcontract.findUnique({
      where: { id: subcontractId },
      include: {
        acceptances: { select: { id: true, status: true, grossAmount: true } },
      },
    });
    if (!existing) {
      throw new NotFoundException("Subcontract not found");
    }
    await this.authz.assertProjectAccess(actor, existing.projectId, "manage");

    const patch: any = {};
    if (data.code !== undefined) {
      patch.code = this.parseRequiredString(data.code, "code", 64);
    }
    if (data.subcontractorName !== undefined) {
      patch.subcontractorName = this.parseRequiredString(
        data.subcontractorName,
        "subcontractorName",
      );
    }
    if (data.scopeTitle !== undefined) {
      patch.scopeTitle = this.parseRequiredString(
        data.scopeTitle,
        "scopeTitle",
      );
    }
    if (data.workerId !== undefined) {
      if (data.workerId === null) {
        patch.workerId = null;
      } else {
        const wid = this.assertPositiveInt(data.workerId, "workerId");
        const w = await this.prisma.worker.findUnique({
          where: { id: wid },
          select: { id: true },
        });
        if (!w) throw new BadRequestException("Referenced worker not found");
        patch.workerId = wid;
      }
    }
    if (data.allocationId !== undefined && data.allocationId !== null) {
      patch.allocationId = await this.resolveLaborAllocationId(
        existing.projectId,
        data.allocationId,
        this.prisma,
      );
    }
    if (data.milestoneId !== undefined) {
      patch.milestoneId = await this.assertMilestoneOnProject(
        existing.projectId,
        data.milestoneId,
      );
    }
    if (data.contractFileId !== undefined) {
      patch.contractFileId = await this.assertProjectFile(
        actor,
        existing.projectId,
        data.contractFileId,
        "contractFileId",
      );
    }
    if (data.pricingType !== undefined) {
      if (!SUBCONTRACT_PRICING_TYPES.includes(data.pricingType)) {
        throw new BadRequestException("Invalid pricingType");
      }
      patch.pricingType = data.pricingType;
    }
    if (data.unit !== undefined) {
      patch.unit = this.parseOptionalString(data.unit, "unit", 50);
    }
    if (data.contractQty !== undefined) {
      patch.contractQty =
        data.contractQty === null
          ? null
          : this.parseNonNegativeQty(data.contractQty, "contractQty");
    }
    if (data.unitPrice !== undefined) {
      patch.unitPrice =
        data.unitPrice === null
          ? null
          : this.parseNonNegativeNumber(data.unitPrice, "unitPrice");
    }
    if (data.retentionPct !== undefined) {
      patch.retentionPct = this.parseNonNegativeNumber(
        data.retentionPct,
        "retentionPct",
        100,
      );
    }
    if (data.status !== undefined) {
      if (!SUBCONTRACT_STATUSES.includes(data.status)) {
        throw new BadRequestException("Invalid subcontract status");
      }
      patch.status = data.status;
    }
    if (data.note !== undefined) {
      patch.note = this.parseOptionalString(data.note, "note");
    }

    const nextPricingType: SubcontractPricingType =
      patch.pricingType ?? existing.pricingType;
    const nextQty =
      patch.contractQty !== undefined
        ? patch.contractQty
        : existing.contractQty != null
          ? Number(existing.contractQty)
          : null;
    const nextUnitPrice =
      patch.unitPrice !== undefined
        ? patch.unitPrice
        : existing.unitPrice != null
          ? Number(existing.unitPrice)
          : null;

    if (nextPricingType === "UNIT_RATE") {
      if (
        nextQty == null ||
        nextQty <= 0 ||
        nextUnitPrice == null ||
        nextUnitPrice <= 0
      ) {
        throw new BadRequestException(
          "UNIT_RATE subcontract requires contractQty > 0 and unitPrice > 0",
        );
      }
      const nextVal = round2(nextQty * nextUnitPrice);
      if (nextVal <= 0 || nextVal > MAX_DECIMAL_18_2) {
        throw new BadRequestException(
          `contractValue must be greater than 0 and at most ${MAX_DECIMAL_18_2}`,
        );
      }
      patch.contractValue = nextVal;
    } else if (data.contractValue !== undefined) {
      const val = parseStrictNumber(data.contractValue, "contractValue");
      if (val <= 0 || val > MAX_DECIMAL_18_2) {
        throw new BadRequestException(
          `contractValue must be greater than 0 and at most ${MAX_DECIMAL_18_2}`,
        );
      }
      patch.contractValue = round2(val);
    }

    if (patch.contractValue !== undefined) {
      const committedAcceptedGross = round2(
        ((existing as any).acceptances ?? []).reduce(
          (sum: number, acc: any) =>
            acc.status === "APPROVED" || acc.status === "PAID"
              ? sum + Number(acc.grossAmount ?? 0)
              : sum,
          0,
        ),
      );
      if (patch.contractValue + 0.01 < committedAcceptedGross) {
        throw new BadRequestException(
          `Không thể giảm giá trị hợp đồng (${patch.contractValue}) thấp hơn tổng giá trị đã nghiệm thu (${committedAcceptedGross})`,
        );
      }
    }

    const costConfig = await this.getProjectCostConfig(existing.projectId);

    try {
      const updated = await this.prisma.subcontract.update({
        where: { id: subcontractId },
        data: patch,
        include: {
          worker: { select: { fullName: true } },
          allocation: { select: { name: true, categoryCode: true } },
          milestone: { select: { code: true, title: true } },
          acceptances: {
            include: {
              milestone: { select: { code: true, title: true } },
            },
            orderBy: [{ acceptanceDate: "desc" }, { id: "desc" }],
          },
        },
      });
      return this.mapSubcontract(updated, costConfig);
    } catch (err) {
      this.handleUniqueError(err, "Subcontract code already exists");
    }
  }

  public async deleteSubcontract(
    subcontractId: number,
    actorUserId?: number,
  ): Promise<{ deleted: true; id: number }> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(subcontractId, "Subcontract ID");

    const existing = await this.prisma.subcontract.findUnique({
      where: { id: subcontractId },
      include: { acceptances: { select: { status: true } } },
    });
    if (!existing) {
      throw new NotFoundException("Subcontract not found");
    }
    await this.authz.assertProjectAccess(actor, existing.projectId, "manage");

    const hasCommittedAcceptance = (existing.acceptances ?? []).some(
      (a) => a.status === "APPROVED" || a.status === "PAID",
    );
    if (hasCommittedAcceptance) {
      throw new BadRequestException(
        "Không thể xóa hợp đồng khoán đã có đợt nghiệm thu được duyệt hoặc thanh toán",
      );
    }

    await this.prisma.subcontract.delete({ where: { id: subcontractId } });
    return { deleted: true, id: subcontractId };
  }

  public async createAcceptance(
    subcontractId: number,
    data: CreateSubcontractAcceptanceData,
    actorUserId?: number,
  ): Promise<SubcontractAcceptanceItem> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(subcontractId, "Subcontract ID");
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new BadRequestException("Acceptance data is required");
    }

    const subcontract = await this.prisma.subcontract.findUnique({
      where: { id: subcontractId },
      include: {
        acceptances: { select: { id: true, status: true, grossAmount: true } },
      },
    });
    if (!subcontract) {
      throw new NotFoundException("Subcontract not found");
    }
    await this.authz.assertProjectAccess(actor, subcontract.projectId, "write");

    if (subcontract.status !== "ACTIVE") {
      throw new BadRequestException(
        "Chỉ có thể tạo đợt nghiệm thu cho hợp đồng khoán đang hoạt động (ACTIVE)",
      );
    }

    const rawDate = parseOptionalDate(data.acceptanceDate, "acceptanceDate");
    if (!rawDate) {
      throw new BadRequestException("acceptanceDate is required");
    }
    const acceptanceDate = toUtcDateOnly(rawDate);

    const milestoneId = await this.assertMilestoneOnProject(
      subcontract.projectId,
      data.milestoneId,
    );
    const acceptanceFileId = await this.assertProjectFile(
      actor,
      subcontract.projectId,
      data.acceptanceFileId,
      "acceptanceFileId",
    );

    const contractValue = round2(Number(subcontract.contractValue ?? 0));
    const calc = computeSubcontractAcceptanceAmounts({
      pricingType: subcontract.pricingType as SubcontractPricingType,
      contractValue,
      unitPrice:
        subcontract.unitPrice != null ? Number(subcontract.unitPrice) : null,
      retentionPct: round2(Number(subcontract.retentionPct ?? 0)),
      acceptedQty: data.acceptedQty,
      acceptedPct: data.acceptedPct,
      grossAmount: data.grossAmount,
    });

    const existingApprovedOrPaidGross = round2(
      (subcontract.acceptances ?? []).reduce(
        (sum, acc) =>
          acc.status === "APPROVED" || acc.status === "PAID"
            ? sum + Number(acc.grossAmount ?? 0)
            : sum,
        0,
      ),
    );
    if (existingApprovedOrPaidGross + calc.grossAmount > contractValue + 0.01) {
      throw new BadRequestException(
        `Tổng giá trị nghiệm thu vượt quá giá trị hợp đồng khoán (${contractValue})`,
      );
    }

    const costConfig = await this.getProjectCostConfig(subcontract.projectId);

    const created = await (this.prisma as any).$transaction(async (tx: any) => {
      const row = await tx.subcontractAcceptance.create({
        data: {
          subcontractId,
          milestoneId,
          acceptanceDate,
          acceptedQty: calc.acceptedQty,
          acceptedPct: calc.acceptedPct,
          grossAmount: calc.grossAmount,
          retentionAmount: calc.retentionAmount,
          netPayable: calc.netPayable,
          status: "DRAFT",
          acceptanceFileId,
          note: this.parseOptionalString(data.note, "note") ?? null,
          createdBy: actor.userId,
        },
        include: {
          milestone: { select: { code: true, title: true } },
        },
      });

      await writeFinancialAuditLog(tx, {
        projectId: subcontract.projectId,
        entityType: "SUBCONTRACT_ACCEPTANCE",
        entityId: row.id,
        action: "CREATE",
        actorId: actor.userId,
        beforeJson: null,
        afterJson: {
          id: row.id,
          subcontractId,
          grossAmount: calc.grossAmount,
          retentionAmount: calc.retentionAmount,
          netPayable: calc.netPayable,
          status: row.status,
        },
      });

      return row;
    });

    return this.mapAcceptance(created, costConfig);
  }

  public async updateAcceptanceStatus(
    acceptanceId: number,
    status: Exclude<SettlementStatus, "DRAFT">,
    actorUserId?: number,
    afterInTx?: (tx: any) => Promise<void>,
  ): Promise<SubcontractAcceptanceItem> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(acceptanceId, "Acceptance ID");
    if (!TARGET_SETTLEMENT_STATUSES.includes(status)) {
      throw new BadRequestException(
        "status must be APPROVED, PAID, or CANCELLED",
      );
    }

    const existing = await this.prisma.subcontractAcceptance.findUnique({
      where: { id: acceptanceId },
      include: {
        subcontract: {
          include: {
            acceptances: {
              select: { id: true, status: true, grossAmount: true },
            },
          },
        },
      },
    });
    if (!existing || !existing.subcontract) {
      throw new NotFoundException("Subcontract acceptance not found");
    }

    const subcontract = existing.subcontract;
    await this.authz.assertProjectFinancialRole(
      actor,
      subcontract.projectId,
      ["DIRECTOR", "PM", "ACCOUNTANT"],
      "Bạn không có quyền cập nhật trạng thái đợt nghiệm thu khoán của dự án này",
    );

    const costConfig = await this.getProjectCostConfig(subcontract.projectId);
    const grossAmount = round2(Number(existing.grossAmount ?? 0));
    const netPayable = round2(Number(existing.netPayable ?? 0));
    const approvalBase = Math.max(grossAmount, netPayable);
    const requiresDirector = needsDirectorApprovalForAmount(
      costConfig.approvalRequiredAbove,
      approvalBase,
    );
    if (status === "APPROVED" || status === "PAID") {
      assertDirectorApprovalIfRequired({
        approvalRequiredAbove: costConfig.approvalRequiredAbove,
        netAmount: approvalBase,
        actor,
        message:
          "Đợt nghiệm thu vượt ngưỡng phê duyệt — yêu cầu quyền Giám đốc (ADMIN) để duyệt hoặc thanh toán",
      });
    }
    if (
      status === "CANCELLED" &&
      (existing.status === "PAID" || requiresDirector) &&
      actor.role !== "ADMIN"
    ) {
      throw new ForbiddenException({
        statusCode: 403,
        code: "DIRECTOR_APPROVAL_REQUIRED",
        message:
          "Chỉ Giám đốc (ADMIN) mới có quyền hủy đợt nghiệm thu đã thanh toán hoặc vượt ngưỡng phê duyệt",
      });
    }

    const allowedFrom = getAllowedSettlementFromStatuses(status);
    if (!allowedFrom.includes(existing.status as SettlementStatus)) {
      throw new BadRequestException(
        `Không thể chuyển trạng thái nghiệm thu từ ${existing.status} sang ${status}`,
      );
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      // Lock parent Subcontract row inside transaction to serialize concurrent approvals against the 100% cap
      if (typeof (tx as any).$queryRaw === "function") {
        await (tx as any)
          .$queryRaw`SELECT id FROM Subcontract WHERE id = ${subcontract.id} FOR UPDATE`;
      }

      const freshSubcontract = await tx.subcontract.findUnique({
        where: { id: subcontract.id },
        include: {
          acceptances: {
            select: { id: true, status: true, grossAmount: true },
          },
        },
      });
      if (!freshSubcontract) {
        throw new NotFoundException("Subcontract not found");
      }

      if (status === "APPROVED" || status === "PAID") {
        if (freshSubcontract.status !== "ACTIVE") {
          throw new BadRequestException(
            "Chỉ có thể duyệt hoặc thanh toán nghiệm thu cho hợp đồng khoán đang hoạt động (ACTIVE)",
          );
        }
        const contractValue = round2(Number(freshSubcontract.contractValue ?? 0));
        const otherApprovedOrPaidGross = round2(
          (freshSubcontract.acceptances ?? []).reduce(
            (sum, acc) =>
              acc.id !== existing.id &&
              (acc.status === "APPROVED" || acc.status === "PAID")
                ? sum + Number(acc.grossAmount ?? 0)
                : sum,
            0,
          ),
        );
        if (otherApprovedOrPaidGross + grossAmount > contractValue + 0.01) {
          throw new BadRequestException(
            `Tổng giá trị nghiệm thu vượt quá giá trị hợp đồng khoán (${contractValue})`,
          );
        }
      }

      const claimed = await tx.subcontractAcceptance.updateMany({
        where: { id: existing.id, status: { in: allowedFrom } },
        data: {
          status,
          ...(status === "APPROVED" || status === "PAID"
            ? { approvedBy: existing.approvedBy ?? actor.userId }
            : {}),
        },
      });
      if (claimed.count !== 1) {
        throw new BadRequestException(
          `Không thể chuyển trạng thái nghiệm thu sang ${status}`,
        );
      }

      if (status === "CANCELLED") {
        // P0.1: Void & reverse auto-generated ProjectExpense instead of hard delete.
        const linkedExpenses = await tx.projectExpense.findMany({
          where: {
            sourceType: "SUBCONTRACT_PAYMENT",
            sourceRefId: existing.id,
            isAutoGenerated: true,
            entryType: "NORMAL",
            status: { not: "VOIDED" },
          },
        });
        for (const exp of linkedExpenses) {
          await voidAndReverseExpenseInTx(
            tx,
            exp,
            actor.userId,
            `Hủy nghiệm thu khoán ${freshSubcontract.code} (#${existing.id})`,
          );
        }
        await writeFinancialAuditLog(tx, {
          projectId: freshSubcontract.projectId,
          entityType: "SUBCONTRACT_ACCEPTANCE",
          entityId: existing.id,
          action: "STATUS_CANCELLED",
          actorId: actor.userId,
          beforeJson: { status: existing.status, grossAmount, netPayable },
          afterJson: {
            status: "CANCELLED",
            voidedExpenseIds: linkedExpenses.map((e) => e.id),
          },
        });
        if (afterInTx) await afterInTx(tx);
        return tx.subcontractAcceptance.findUnique({
          where: { id: existing.id },
          include: {
            milestone: { select: { code: true, title: true } },
          },
        });
      }

      const description = `Nghiệm thu khoán ${freshSubcontract.code}`;
      const milestoneId =
        existing.milestoneId ?? freshSubcontract.milestoneId ?? null;

      await tx.projectExpense.upsert({
        where: {
          sourceType_sourceRefId_entryType: {
            sourceType: "SUBCONTRACT_PAYMENT",
            sourceRefId: existing.id,
            entryType: "NORMAL",
          },
        },
        create: {
          projectId: freshSubcontract.projectId,
          allocationId: freshSubcontract.allocationId,
          milestoneId,
          amount: netPayable,
          subtotalNet: netPayable,
          vatAmount: 0,
          status,
          entryType: "NORMAL",
          spentDate: existing.acceptanceDate,
          vendor: freshSubcontract.subcontractorName,
          description,
          receiptFileId: existing.acceptanceFileId ?? null,
          sourceType: "SUBCONTRACT_PAYMENT",
          sourceRefId: existing.id,
          isAutoGenerated: true,
          createdBy: actor.userId,
        },
        update: {
          allocationId: freshSubcontract.allocationId,
          milestoneId,
          amount: netPayable,
          subtotalNet: netPayable,
          vatAmount: 0,
          status,
          spentDate: existing.acceptanceDate,
          vendor: freshSubcontract.subcontractorName,
          description,
          receiptFileId: existing.acceptanceFileId ?? null,
          isAutoGenerated: true,
        },
      });

      await writeFinancialAuditLog(tx, {
        projectId: freshSubcontract.projectId,
        entityType: "SUBCONTRACT_ACCEPTANCE",
        entityId: existing.id,
        action: `STATUS_${status}`,
        actorId: actor.userId,
        beforeJson: { status: existing.status, grossAmount, netPayable },
        afterJson: { status, grossAmount, netPayable },
      });
      if (afterInTx) await afterInTx(tx);

      return tx.subcontractAcceptance.findUnique({
        where: { id: existing.id },
        include: {
          milestone: { select: { code: true, title: true } },
        },
      });
    });

    return this.mapAcceptance(updated, costConfig);
  }
}
