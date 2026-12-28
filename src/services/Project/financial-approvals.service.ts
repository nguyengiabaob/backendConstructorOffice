import {
  BadRequestException,
  Injectable,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { PrismaService } from "../../../shared/Database/prisma.service";
import type {
  ApprovalDecisionAction,
  ApprovalDecisionData,
  ApprovalDecisionResult,
  PendingApprovalEntityType,
  PendingApprovalItem,
  PendingApprovalListData,
} from "../../IService/IProjectOverviewService";
import { ResourceAuthzService } from "../Auth/resource-authz.service";
import { LaborService } from "../Labor/labor.service";
import { MaterialService } from "../Material/material.service";
import {
  type FinancialAuditEntityType,
  needsDirectorApprovalForAmount,
  resolveExpenseNetAmount,
  resolveExpenseVatAmount,
  roundCurrency,
  writeFinancialAuditLog,
} from "./financial-hardening.util";
import {
  parseStrictOptionalString,
  parseStrictPositiveInt,
  ProjectOverviewService,
} from "./project-overview.service";
import { ProjectQuotationService } from "./project-quotation.service";

const VALID_ENTITY_TYPES: readonly PendingApprovalEntityType[] = [
  "QUOTATION",
  "EXPENSE",
  "MATERIAL_TRANSACTION",
  "LABOR_SETTLEMENT",
  "SUBCONTRACT_ACCEPTANCE",
];

const AUDIT_ENTITY_TYPE_MAP: Record<
  PendingApprovalEntityType,
  FinancialAuditEntityType
> = {
  QUOTATION: "PROJECT_QUOTATION",
  EXPENSE: "PROJECT_EXPENSE",
  MATERIAL_TRANSACTION: "MATERIAL_TRANSACTION",
  LABOR_SETTLEMENT: "LABOR_SETTLEMENT",
  SUBCONTRACT_ACCEPTANCE: "SUBCONTRACT_ACCEPTANCE",
};

function toIso(value: Date | string | null | undefined): string {
  if (!value) return new Date().toISOString();
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
}

@Injectable()
export class FinancialApprovalsService {
  private readonly authz: ResourceAuthzService;

  constructor(
    private readonly prisma: PrismaService,
    private readonly projectOverview: ProjectOverviewService,
    private readonly projectQuotation: ProjectQuotationService,
    private readonly materialService: MaterialService,
    private readonly laborService: LaborService,
    @Optional() authz?: ResourceAuthzService,
  ) {
    this.authz = authz ?? new ResourceAuthzService(prisma);
  }

  private parseEntityType(raw: unknown): PendingApprovalEntityType {
    if (typeof raw !== "string") {
      throw new BadRequestException("Invalid approval entityType");
    }
    const normalized = raw.trim().toUpperCase().replace(/-/g, "_");
    if (
      !(VALID_ENTITY_TYPES as readonly string[]).includes(normalized)
    ) {
      throw new BadRequestException(
        `Invalid approval entityType "${raw}". Allowed: ${VALID_ENTITY_TYPES.join(", ")}`,
      );
    }
    return normalized as PendingApprovalEntityType;
  }

  private parseAction(raw: unknown): ApprovalDecisionAction {
    if (typeof raw !== "string") {
      throw new BadRequestException("action must be APPROVE or REJECT");
    }
    const normalized = raw.trim().toUpperCase();
    if (normalized !== "APPROVE" && normalized !== "REJECT") {
      throw new BadRequestException("action must be APPROVE or REJECT");
    }
    return normalized as ApprovalDecisionAction;
  }

  public async listPendingApprovals(
    projectId: number | null,
    actorUserId?: number,
  ): Promise<PendingApprovalListData> {
    const actor = await this.authz.loadActor(actorUserId);

    let targetProjects: Array<{ id: number; name: string; projectCode: string }> =
      [];

    if (projectId != null) {
      const pid = parseStrictPositiveInt(projectId, "Project ID");
      await this.authz.assertProjectFinancialRole(
        actor,
        pid,
        ["DIRECTOR", "PM", "QS", "ACCOUNTANT"],
        "Bạn không có quyền xem danh sách chờ phê duyệt của dự án này",
      );
      const proj = await this.prisma.project.findUnique({
        where: { id: pid, isDelete: false },
        select: { id: true, name: true, projectCode: true },
      });
      if (!proj) throw new NotFoundException("Project not found");
      targetProjects = [proj];
    } else {
      const accessFilter = await this.authz.getProjectAccessFilter(actor);
      const accessible = await this.prisma.project.findMany({
        where: accessFilter,
        select: {
          id: true,
          name: true,
          projectCode: true,
          createdBy: true,
          managerIds: true,
          participantIds: true,
          memberRoles: true,
        },
      });
      targetProjects = accessible
        .filter((p) => {
          const role = this.authz.resolveProjectFinancialRole(actor, p as any);
          return role !== null && role !== "SITE_ENGINEER";
        })
        .map((p) => ({ id: p.id, name: p.name, projectCode: p.projectCode }));
    }

    if (targetProjects.length === 0) {
      return { items: [], total: 0 };
    }

    const projectIds = targetProjects.map((p) => p.id);
    const projectMap = new Map(targetProjects.map((p) => [p.id, p]));

    const [
      costConfigs,
      quotations,
      expenses,
      materialTxs,
      settlements,
      acceptances,
    ] = await Promise.all([
      (this.prisma as any).projectCostConfig?.findMany
        ? (this.prisma as any).projectCostConfig.findMany({
            where: { projectId: { in: projectIds } },
            select: { projectId: true, approvalRequiredAbove: true },
          })
        : Promise.resolve([]),
      (this.prisma as any).projectQuotation?.findMany
        ? (this.prisma as any).projectQuotation.findMany({
            where: {
              projectId: { in: projectIds },
              status: { in: ["DRAFT", "SENT"] },
            },
            select: {
              id: true,
              projectId: true,
              code: true,
              title: true,
              isVariationOrder: true,
              subtotalBeforeVat: true,
              vatAmount: true,
              status: true,
              createdAt: true,
            },
          })
        : Promise.resolve([]),
      this.prisma.projectExpense.findMany({
        where: {
          projectId: { in: projectIds },
          status: "DRAFT",
          entryType: "NORMAL",
        },
        select: {
          id: true,
          projectId: true,
          amount: true,
          subtotalNet: true,
          vatAmount: true,
          status: true,
          description: true,
          vendor: true,
          createdAt: true,
        },
      }),
      (this.prisma as any).materialTransaction?.findMany
        ? (this.prisma as any).materialTransaction.findMany({
            where: {
              projectId: { in: projectIds },
              status: { in: ["DRAFT", "APPROVED"] },
            },
            select: {
              id: true,
              projectId: true,
              code: true,
              type: true,
              status: true,
              subtotalAmount: true,
              freightCost: true,
              vatPct: true,
              vatAmount: true,
              createdAt: true,
            },
          })
        : Promise.resolve([]),
      (this.prisma as any).laborSettlement?.findMany
        ? (this.prisma as any).laborSettlement.findMany({
            where: {
              projectId: { in: projectIds },
              status: "DRAFT",
            },
            select: {
              id: true,
              projectId: true,
              code: true,
              settlementType: true,
              totalAmount: true,
              status: true,
              createdAt: true,
            },
          })
        : Promise.resolve([]),
      (this.prisma as any).subcontractAcceptance?.findMany
        ? (this.prisma as any).subcontractAcceptance.findMany({
            where: {
              status: "DRAFT",
              subcontract: { projectId: { in: projectIds } },
            },
            select: {
              id: true,
              grossAmount: true,
              netPayable: true,
              status: true,
              createdAt: true,
              subcontract: {
                select: {
                  projectId: true,
                  code: true,
                  subcontractorName: true,
                  scopeTitle: true,
                },
              },
            },
          })
        : Promise.resolve([]),
    ]);

    const thresholdByProject = new Map<number, number | null>();
    for (const cfg of costConfigs ?? []) {
      thresholdByProject.set(
        cfg.projectId,
        cfg.approvalRequiredAbove != null
          ? roundCurrency(Number(cfg.approvalRequiredAbove))
          : null,
      );
    }

    const items: PendingApprovalItem[] = [];

    for (const q of quotations ?? []) {
      const proj = projectMap.get(q.projectId);
      if (!proj) continue;
      const amountNet = roundCurrency(Number(q.subtotalBeforeVat ?? 0));
      const vatAmount = roundCurrency(Number(q.vatAmount ?? 0));
      items.push({
        entityType: "QUOTATION",
        entityId: q.id,
        projectId: proj.id,
        projectName: proj.name,
        projectCode: proj.projectCode,
        title: `${q.isVariationOrder ? "[VO] " : ""}${q.code} - ${q.title}`,
        amountNet,
        vatAmount,
        status: q.status,
        needsDirectorApproval: needsDirectorApprovalForAmount(
          thresholdByProject.get(proj.id),
          amountNet,
        ),
        createdAt: toIso(q.createdAt),
      });
    }

    for (const exp of expenses ?? []) {
      const proj = projectMap.get(exp.projectId);
      if (!proj) continue;
      const amountNet = resolveExpenseNetAmount(exp);
      const vatAmount = resolveExpenseVatAmount(exp);
      items.push({
        entityType: "EXPENSE",
        entityId: exp.id,
        projectId: proj.id,
        projectName: proj.name,
        projectCode: proj.projectCode,
        title:
          exp.description?.trim() ||
          (exp.vendor ? `Khoản chi - ${exp.vendor}` : `Khoản chi #${exp.id}`),
        amountNet,
        vatAmount,
        status: exp.status,
        needsDirectorApproval: needsDirectorApprovalForAmount(
          thresholdByProject.get(proj.id),
          amountNet,
        ),
        createdAt: toIso(exp.createdAt),
      });
    }

    for (const tx of materialTxs ?? []) {
      const proj = projectMap.get(tx.projectId);
      if (!proj) continue;
      const subtotal = roundCurrency(Number(tx.subtotalAmount ?? 0));
      const freight = roundCurrency(Number(tx.freightCost ?? 0));
      const amountNet =
        tx.type === "PURCHASE_IMPORT"
          ? roundCurrency(subtotal + freight)
          : subtotal;
      const vatAmount =
        tx.vatAmount != null
          ? roundCurrency(Number(tx.vatAmount))
          : tx.type === "PURCHASE_IMPORT"
            ? roundCurrency(subtotal * (Number(tx.vatPct ?? 0) / 100))
            : 0;
      items.push({
        entityType: "MATERIAL_TRANSACTION",
        entityId: tx.id,
        projectId: proj.id,
        projectName: proj.name,
        projectCode: proj.projectCode,
        title: `Phiếu vật tư ${tx.code} (${tx.type})`,
        amountNet,
        vatAmount,
        status: tx.status,
        needsDirectorApproval: needsDirectorApprovalForAmount(
          thresholdByProject.get(proj.id),
          amountNet,
        ),
        createdAt: toIso(tx.createdAt),
      });
    }

    for (const stl of settlements ?? []) {
      const proj = projectMap.get(stl.projectId);
      if (!proj) continue;
      const amountNet = roundCurrency(Number(stl.totalAmount ?? 0));
      items.push({
        entityType: "LABOR_SETTLEMENT",
        entityId: stl.id,
        projectId: proj.id,
        projectName: proj.name,
        projectCode: proj.projectCode,
        title: `Bảng chốt công ${stl.code}`,
        amountNet,
        vatAmount: 0,
        status: stl.status,
        needsDirectorApproval: needsDirectorApprovalForAmount(
          thresholdByProject.get(proj.id),
          amountNet,
        ),
        createdAt: toIso(stl.createdAt),
      });
    }

    for (const acc of acceptances ?? []) {
      const sub = acc.subcontract;
      if (!sub) continue;
      const proj = projectMap.get(sub.projectId);
      if (!proj) continue;
      const grossAmount = roundCurrency(Number(acc.grossAmount ?? 0));
      const netPayable = roundCurrency(Number(acc.netPayable ?? 0));
      const approvalBase = Math.max(grossAmount, netPayable);
      items.push({
        entityType: "SUBCONTRACT_ACCEPTANCE",
        entityId: acc.id,
        projectId: proj.id,
        projectName: proj.name,
        projectCode: proj.projectCode,
        title: `Nghiệm thu khoán ${sub.code} - ${sub.subcontractorName}`,
        amountNet: netPayable,
        vatAmount: 0,
        status: acc.status,
        needsDirectorApproval: needsDirectorApprovalForAmount(
          thresholdByProject.get(proj.id),
          approvalBase,
        ),
        createdAt: toIso(acc.createdAt),
      });
    }

    items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    return {
      items,
      total: items.length,
    };
  }

  public async decideApproval(
    projectId: number,
    entityTypeInput: string,
    entityId: number,
    data: ApprovalDecisionData,
    actorUserId?: number,
  ): Promise<ApprovalDecisionResult> {
    const actor = await this.authz.loadActor(actorUserId);
    const pid = parseStrictPositiveInt(projectId, "Project ID");
    const eid = parseStrictPositiveInt(entityId, "Entity ID");
    const entityType = this.parseEntityType(entityTypeInput);
    const action = this.parseAction(data?.action);
    const reason =
      parseStrictOptionalString(data?.reason, "reason", 1000) ?? null;

    await this.authz.assertProjectFinancialRole(
      actor,
      pid,
      ["DIRECTOR", "PM", "ACCOUNTANT"],
      "Bạn không có quyền phê duyệt hoặc từ chối chứng từ tài chính của dự án này",
    );

    let result: any;
    let nextStatus: string;
    const writeDecisionAuditInTx = async (tx: any) => {
      await writeFinancialAuditLog(tx, {
        projectId: pid,
        entityType: AUDIT_ENTITY_TYPE_MAP[entityType],
        entityId: eid,
        action: action === "APPROVE" ? "APPROVAL_APPROVE" : "APPROVAL_REJECT",
        actorId: actor.userId,
        beforeJson: null,
        afterJson: { entityType, entityId: eid, action, status: nextStatus },
        reason,
      });
    };

    if (entityType === "QUOTATION") {
      const row = await (this.prisma as any).projectQuotation.findUnique({
        where: { id: eid },
        select: { id: true, projectId: true },
      });
      if (!row || row.projectId !== pid) {
        throw new NotFoundException("Quotation not found in this project");
      }
      nextStatus = action === "APPROVE" ? "APPROVED" : "REJECTED";
      result = await this.projectQuotation.updateQuotationStatus(
        eid,
        nextStatus,
        actor.userId,
        writeDecisionAuditInTx,
      );
    } else if (entityType === "EXPENSE") {
      const row = await this.prisma.projectExpense.findUnique({
        where: { id: eid },
        select: { id: true, projectId: true },
      });
      if (!row || row.projectId !== pid) {
        throw new NotFoundException("Expense not found in this project");
      }
      if (action === "APPROVE") {
        nextStatus = "APPROVED";
        result = await this.projectOverview.updateExpense(
          eid,
          { status: "APPROVED" },
          actor.userId,
          writeDecisionAuditInTx,
        );
      } else {
        nextStatus = "VOIDED";
        result = await this.projectOverview.voidExpense(
          pid,
          eid,
          reason || "Từ chối phê duyệt khoản chi",
          actor.userId,
          writeDecisionAuditInTx,
        );
      }
    } else if (entityType === "MATERIAL_TRANSACTION") {
      const row = await (this.prisma as any).materialTransaction.findUnique({
        where: { id: eid },
        select: { id: true, projectId: true },
      });
      if (!row || row.projectId !== pid) {
        throw new NotFoundException(
          "Material transaction not found in this project",
        );
      }
      if (action === "APPROVE") {
        nextStatus = "POSTED";
        result = await this.materialService.postTransaction(
          eid,
          actor.userId,
          writeDecisionAuditInTx,
        );
      } else {
        nextStatus = "CANCELLED";
        result = await this.materialService.cancelTransaction(
          eid,
          actor.userId,
          writeDecisionAuditInTx,
        );
      }
    } else if (entityType === "LABOR_SETTLEMENT") {
      const row = await (this.prisma as any).laborSettlement.findUnique({
        where: { id: eid },
        select: { id: true, projectId: true },
      });
      if (!row || row.projectId !== pid) {
        throw new NotFoundException(
          "Labor settlement not found in this project",
        );
      }
      nextStatus = action === "APPROVE" ? "APPROVED" : "CANCELLED";
      result = await this.laborService.updateSettlementStatus(
        eid,
        nextStatus as "APPROVED" | "CANCELLED",
        actor.userId,
        writeDecisionAuditInTx,
      );
    } else {
      const row = await (this.prisma as any).subcontractAcceptance.findUnique({
        where: { id: eid },
        include: { subcontract: { select: { projectId: true } } },
      });
      if (!row || row.subcontract?.projectId !== pid) {
        throw new NotFoundException(
          "Subcontract acceptance not found in this project",
        );
      }
      nextStatus = action === "APPROVE" ? "APPROVED" : "CANCELLED";
      result = await this.laborService.updateAcceptanceStatus(
        eid,
        nextStatus as "APPROVED" | "CANCELLED",
        actor.userId,
        writeDecisionAuditInTx,
      );
    }

    return {
      entityType,
      entityId: eid,
      projectId: pid,
      action,
      status: nextStatus,
      result,
    };
  }
}
