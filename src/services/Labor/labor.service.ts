import {
  BadRequestException,
  ConflictException,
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
import { parseOptionalDate } from "../Project/project-overview.service";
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
    const qty = Number(input.acceptedQty);
    if (!Number.isFinite(qty) || qty <= 0) {
      throw new BadRequestException(
        "acceptedQty must be greater than 0 for UNIT_RATE subcontract",
      );
    }
    const unitPrice = Number(input.unitPrice);
    if (!Number.isFinite(unitPrice) || unitPrice < 0) {
      throw new BadRequestException(
        "Subcontract unitPrice is required for UNIT_RATE acceptance",
      );
    }
    acceptedQty = round4(qty);
    grossAmount = round2(acceptedQty * unitPrice);
  } else {
    if (input.acceptedPct !== undefined && input.acceptedPct !== null) {
      const pct = Number(input.acceptedPct);
      if (!Number.isFinite(pct) || pct <= 0 || pct > 100) {
        throw new BadRequestException("acceptedPct must be between 0 and 100");
      }
      acceptedPct = round2(pct);
      grossAmount = round2(input.contractValue * (acceptedPct / 100));
    } else {
      const gross = Number(input.grossAmount);
      if (!Number.isFinite(gross) || gross <= 0) {
        throw new BadRequestException(
          "grossAmount or acceptedPct must be greater than 0 for LUMP_SUM subcontract",
        );
      }
      grossAmount = round2(gross);
      if (input.contractValue > 0) {
        acceptedPct = round2((grossAmount / input.contractValue) * 100);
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
    worker?: { workerType?: string | null } | null;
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
    if (!a.isActive) continue;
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

  private assertPositiveInt(value: number, label: string): number {
    if (!Number.isSafeInteger(value) || value < 1 || value > MAX_INT32) {
      throw new BadRequestException(`${label} must be a positive integer`);
    }
    return value;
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
    if (value === undefined) return undefined;
    if (value === null || value === "") return null;
    if (typeof value !== "string") {
      throw new BadRequestException(`${label} must be a string`);
    }
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (maxLen && trimmed.length > maxLen) {
      throw new BadRequestException(`${label} must be at most ${maxLen} characters`);
    }
    return trimmed;
  }

  private parseNonNegativeNumber(
    value: unknown,
    label: string,
    max?: number,
  ): number {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0) {
      throw new BadRequestException(`${label} must be a non-negative number`);
    }
    if (max !== undefined && parsed > max) {
      throw new BadRequestException(`${label} must be at most ${max}`);
    }
    return round2(parsed);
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
      const id = this.assertPositiveInt(
        Number(providedAllocationId),
        "allocationId",
      );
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
    const id = this.assertPositiveInt(Number(milestoneId), "milestoneId");
    const ms = await db.projectMilestone.findUnique({
      where: { id },
      select: { id: true, projectId: true },
    });
    if (!ms || ms.projectId !== projectId) {
      throw new BadRequestException("Milestone does not belong to this project");
    }
    return id;
  }

  private async assertFileExists(
    fileId: number | null | undefined,
    db: any = this.prisma,
  ): Promise<number | null> {
    if (fileId === undefined || fileId === null) return null;
    const id = this.assertPositiveInt(Number(fileId), "fileId");
    const file = await db.file.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!file) {
      throw new BadRequestException("Referenced file not found");
    }
    return id;
  }

  private mapWorker(row: any): WorkerItem {
    const projectMap = new Map<number, string>();
    for (const a of row.assignments ?? []) {
      if (a.isActive && a.project && !a.project.isDelete) {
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
      monthlySalary: round2(Number(row.monthlySalary ?? 0)),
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
      requiresDirectorApproval: Boolean(
        costConfig.approvalRequiredAbove != null &&
          totalAmount >= costConfig.approvalRequiredAbove,
      ),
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
    const netPayable = round2(Number(row.netPayable ?? 0));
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
      grossAmount: round2(Number(row.grossAmount ?? 0)),
      retentionAmount: round2(Number(row.retentionAmount ?? 0)),
      netPayable,
      status: row.status,
      requiresDirectorApproval: Boolean(
        costConfig.approvalRequiredAbove != null &&
          netPayable >= costConfig.approvalRequiredAbove,
      ),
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
    await this.authz.loadActor(actorUserId);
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

    const rows = await this.prisma.worker.findMany({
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
    });

    return { data: rows.map((r) => this.mapWorker(r)) };
  }

  public async createWorker(
    data: CreateWorkerData,
    actorUserId?: number,
  ): Promise<WorkerItem> {
    await this.authz.loadActor(actorUserId);
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new BadRequestException("Worker data is required");
    }

    const fullName = this.parseRequiredString(data.fullName, "fullName");
    const code =
      data.code !== undefined && data.code.trim()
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
      userId = this.assertPositiveInt(Number(data.userId), "userId");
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
    await this.authz.loadActor(actorUserId);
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
        const uid = this.assertPositiveInt(Number(data.userId), "userId");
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
      patch.isActive = Boolean(data.isActive);
    }
    if (data.note !== undefined) {
      patch.note = this.parseOptionalString(data.note, "note");
    }

    try {
      const updated = await this.prisma.worker.update({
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
      return this.mapWorker(updated);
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
      await this.prisma.worker.update({
        where: { id },
        data: { isActive: false },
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

    const workerId = this.assertPositiveInt(Number(data.workerId), "workerId");
    const worker = await this.prisma.worker.findUnique({
      where: { id: workerId },
    });
    if (!worker) {
      throw new NotFoundException("Worker not found");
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
        isActive: data.isActive ?? true,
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
      patch.isActive = Boolean(data.isActive);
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
          Number(rec.assignmentId),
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
    await this.authz.assertProjectAccess(actor, projectId, "manage");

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
            this.assertPositiveInt(Number(id), `assignmentIds[${idx}]`),
          )
        : undefined;

    const code =
      data.code !== undefined && data.code.trim()
        ? this.parseRequiredString(data.code, "code", 64)
        : this.generateCode(
            settlementType === "MONTHLY_ALLOCATED" ? "SAL" : "STL",
          );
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
          };
          if (assignmentIds) {
            whereAtt.assignmentId = { in: assignmentIds };
          }
          const attendances = await tx.dailyAttendance.findMany({
            where: whereAtt,
            select: { id: true, workUnits: true, computedCost: true },
          });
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

          await tx.dailyAttendance.updateMany({
            where: { id: { in: attendances.map((a) => a.id) } },
            data: { settlementId: settlement.id },
          });

          return settlement;
        }

        // MONTHLY_ALLOCATED
        const whereAssign: any = {
          projectId,
          isActive: true,
          payModel: "MONTHLY_ALLOCATED",
        };
        if (assignmentIds) {
          whereAssign.id = { in: assignmentIds };
        }
        const assignments = await tx.projectLaborAssignment.findMany({
          where: whereAssign,
          include: { worker: true },
        });
        if (assignments.length === 0) {
          throw new BadRequestException(
            "Không có nhân sự hưởng lương tháng đang hoạt động trong dự án",
          );
        }

        const periodFraction = computeMonthlyPeriodFraction(
          periodStart,
          periodEnd,
        );
        const totalAmount = round2(
          assignments.reduce((sum, a) => {
            const salary = Number(a.worker?.monthlySalary ?? 0);
            const pct = Number(a.monthlyAllocationPct ?? 100);
            return sum + salary * (pct / 100) * periodFraction;
          }, 0),
        );

        return tx.laborSettlement.create({
          data: {
            code,
            projectId,
            allocationId,
            settlementType,
            periodStart,
            periodEnd,
            totalWorkUnits: assignments.length,
            totalAmount,
            status: "DRAFT",
            note,
            createdBy: actor.userId,
          },
          include: {
            allocation: { select: { name: true, categoryCode: true } },
          },
        });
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
    await this.authz.assertProjectAccess(actor, existing.projectId, "manage");

    if (
      existing.status === "CANCELLED" &&
      (status === "APPROVED" || status === "PAID")
    ) {
      throw new BadRequestException(
        "Cannot transition a CANCELLED settlement back to APPROVED or PAID",
      );
    }

    const costConfig = await this.getProjectCostConfig(existing.projectId);
    const sourceType =
      existing.settlementType === "MONTHLY_ALLOCATED"
        ? "SALARY_ALLOCATION"
        : "LABOR_TIMESHEET";

    const updated = await this.prisma.$transaction(async (tx) => {
      if (status === "CANCELLED") {
        await tx.projectExpense.deleteMany({
          where: {
            sourceType,
            sourceRefId: existing.id,
            isAutoGenerated: true,
          },
        });
        await tx.dailyAttendance.updateMany({
          where: { settlementId: existing.id },
          data: { settlementId: null },
        });
        return tx.laborSettlement.update({
          where: { id: existing.id },
          data: { status: "CANCELLED" },
          include: {
            allocation: { select: { name: true, categoryCode: true } },
          },
        });
      }

      const description =
        (existing.settlementType === "MONTHLY_ALLOCATED"
          ? "Phân bổ lương "
          : "Chốt bảng công ") + existing.code;
      const totalAmount = round2(Number(existing.totalAmount ?? 0));

      await tx.projectExpense.upsert({
        where: {
          sourceType_sourceRefId: {
            sourceType,
            sourceRefId: existing.id,
          },
        },
        create: {
          projectId: existing.projectId,
          allocationId: existing.allocationId,
          milestoneId: null,
          amount: totalAmount,
          status,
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
          status,
          spentDate: existing.periodEnd,
          description,
          isAutoGenerated: true,
        },
      });

      return tx.laborSettlement.update({
        where: { id: existing.id },
        data: {
          status,
          approvedBy: existing.approvedBy ?? actor.userId,
        },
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
      const q = Number(data.contractQty);
      if (!Number.isFinite(q) || q < 0) {
        throw new BadRequestException("contractQty must be non-negative");
      }
      contractQty = round4(q);
    }

    let unitPrice: number | null = null;
    if (data.unitPrice !== undefined && data.unitPrice !== null) {
      unitPrice = this.parseNonNegativeNumber(data.unitPrice, "unitPrice");
    }

    let contractValue: number;
    if (pricingType === "UNIT_RATE" && contractQty != null && unitPrice != null) {
      contractValue = round2(contractQty * unitPrice);
    } else {
      const val = Number(data.contractValue);
      if (!Number.isFinite(val) || val <= 0) {
        throw new BadRequestException("contractValue must be greater than 0");
      }
      contractValue = round2(val);
    }

    let workerId: number | null = null;
    if (data.workerId !== undefined && data.workerId !== null) {
      workerId = this.assertPositiveInt(Number(data.workerId), "workerId");
      const worker = await this.prisma.worker.findUnique({
        where: { id: workerId },
        select: { id: true },
      });
      if (!worker) {
        throw new BadRequestException("Referenced worker not found");
      }
    }

    const code =
      data.code !== undefined && data.code.trim()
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
        const contractFileId = await this.assertFileExists(
          data.contractFileId,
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
        const wid = this.assertPositiveInt(Number(data.workerId), "workerId");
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
      patch.contractFileId = await this.assertFileExists(data.contractFileId);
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
      if (data.contractQty === null) {
        patch.contractQty = null;
      } else {
        const q = Number(data.contractQty);
        if (!Number.isFinite(q) || q < 0) {
          throw new BadRequestException("contractQty must be non-negative");
        }
        patch.contractQty = round4(q);
      }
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

    if (
      nextPricingType === "UNIT_RATE" &&
      nextQty != null &&
      nextUnitPrice != null
    ) {
      patch.contractValue = round2(nextQty * nextUnitPrice);
    } else if (data.contractValue !== undefined) {
      const val = Number(data.contractValue);
      if (!Number.isFinite(val) || val <= 0) {
        throw new BadRequestException("contractValue must be greater than 0");
      }
      patch.contractValue = round2(val);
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
    });
    if (!subcontract) {
      throw new NotFoundException("Subcontract not found");
    }
    await this.authz.assertProjectAccess(actor, subcontract.projectId, "write");

    const rawDate = parseOptionalDate(data.acceptanceDate, "acceptanceDate");
    if (!rawDate) {
      throw new BadRequestException("acceptanceDate is required");
    }
    const acceptanceDate = toUtcDateOnly(rawDate);

    const milestoneId = await this.assertMilestoneOnProject(
      subcontract.projectId,
      data.milestoneId,
    );
    const acceptanceFileId = await this.assertFileExists(data.acceptanceFileId);

    const calc = computeSubcontractAcceptanceAmounts({
      pricingType: subcontract.pricingType as SubcontractPricingType,
      contractValue: round2(Number(subcontract.contractValue ?? 0)),
      unitPrice:
        subcontract.unitPrice != null ? Number(subcontract.unitPrice) : null,
      retentionPct: round2(Number(subcontract.retentionPct ?? 0)),
      acceptedQty: data.acceptedQty,
      acceptedPct: data.acceptedPct,
      grossAmount: data.grossAmount,
    });

    const costConfig = await this.getProjectCostConfig(subcontract.projectId);

    const created = await this.prisma.subcontractAcceptance.create({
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

    return this.mapAcceptance(created, costConfig);
  }

  public async updateAcceptanceStatus(
    acceptanceId: number,
    status: Exclude<SettlementStatus, "DRAFT">,
    actorUserId?: number,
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
      include: { subcontract: true },
    });
    if (!existing || !existing.subcontract) {
      throw new NotFoundException("Subcontract acceptance not found");
    }

    const subcontract = existing.subcontract;
    await this.authz.assertProjectAccess(
      actor,
      subcontract.projectId,
      "manage",
    );

    if (
      existing.status === "CANCELLED" &&
      (status === "APPROVED" || status === "PAID")
    ) {
      throw new BadRequestException(
        "Cannot transition a CANCELLED acceptance back to APPROVED or PAID",
      );
    }

    const costConfig = await this.getProjectCostConfig(subcontract.projectId);

    const updated = await this.prisma.$transaction(async (tx) => {
      if (status === "CANCELLED") {
        await tx.projectExpense.deleteMany({
          where: {
            sourceType: "SUBCONTRACT_PAYMENT",
            sourceRefId: existing.id,
            isAutoGenerated: true,
          },
        });
        return tx.subcontractAcceptance.update({
          where: { id: existing.id },
          data: { status: "CANCELLED" },
          include: {
            milestone: { select: { code: true, title: true } },
          },
        });
      }

      const netPayable = round2(Number(existing.netPayable ?? 0));
      const description = `Nghiệm thu khoán ${subcontract.code}`;
      const milestoneId = existing.milestoneId ?? subcontract.milestoneId ?? null;

      await tx.projectExpense.upsert({
        where: {
          sourceType_sourceRefId: {
            sourceType: "SUBCONTRACT_PAYMENT",
            sourceRefId: existing.id,
          },
        },
        create: {
          projectId: subcontract.projectId,
          allocationId: subcontract.allocationId,
          milestoneId,
          amount: netPayable,
          status,
          spentDate: existing.acceptanceDate,
          vendor: subcontract.subcontractorName,
          description,
          receiptFileId: existing.acceptanceFileId ?? null,
          sourceType: "SUBCONTRACT_PAYMENT",
          sourceRefId: existing.id,
          isAutoGenerated: true,
          createdBy: actor.userId,
        },
        update: {
          allocationId: subcontract.allocationId,
          milestoneId,
          amount: netPayable,
          status,
          spentDate: existing.acceptanceDate,
          vendor: subcontract.subcontractorName,
          description,
          receiptFileId: existing.acceptanceFileId ?? null,
          isAutoGenerated: true,
        },
      });

      return tx.subcontractAcceptance.update({
        where: { id: existing.id },
        data: {
          status,
          approvedBy: existing.approvedBy ?? actor.userId,
        },
        include: {
          milestone: { select: { code: true, title: true } },
        },
      });
    });

    return this.mapAcceptance(updated, costConfig);
  }
}
