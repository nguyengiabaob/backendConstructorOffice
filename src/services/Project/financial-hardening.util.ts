import { ConflictException, ForbiddenException } from "@nestjs/common";
import type { AuthzActor } from "../Auth/resource-authz.service";

export type FinancialAuditEntityType =
  | "PROJECT_COST_CONFIG"
  | "PROJECT_QUOTATION"
  | "PROJECT_EXPENSE"
  | "MATERIAL_TRANSACTION"
  | "LABOR_SETTLEMENT"
  | "SUBCONTRACT_ACCEPTANCE"
  | "PROJECT_MEMBER_ROLES";

export interface FinancialAuditEntry {
  projectId: number;
  entityType: FinancialAuditEntityType;
  entityId: number;
  action: string;
  actorId: number;
  beforeJson?: unknown;
  afterJson?: unknown;
  reason?: string | null;
}

export function roundCurrency(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function resolveExpenseNetAmount(exp: {
  subtotalNet?: unknown;
  amount?: unknown;
}): number {
  if (exp.subtotalNet !== undefined && exp.subtotalNet !== null) {
    return roundCurrency(Number(exp.subtotalNet));
  }
  return roundCurrency(Number(exp.amount ?? 0));
}

export function resolveExpenseVatAmount(exp: { vatAmount?: unknown }): number {
  return roundCurrency(Number(exp.vatAmount ?? 0));
}

/**
 * Canonical Phase 5A active-expense check:
 * Only NORMAL entries in APPROVED or PAID status count toward active budget/P&L totals.
 * VOIDED originals and REVERSAL contra-entries are excluded so voided pairs net to 0.
 */
export function isActiveExpenseRow(exp: {
  status?: string | null;
  entryType?: string | null;
}): boolean {
  const entryType = exp.entryType ?? "NORMAL";
  if (entryType !== "NORMAL") return false;
  return exp.status === "APPROVED" || exp.status === "PAID";
}

export function isNormalExpenseRow(exp: { entryType?: string | null }): boolean {
  return (exp.entryType ?? "NORMAL") === "NORMAL";
}

export function needsDirectorApprovalForAmount(
  approvalRequiredAbove: number | null | undefined,
  netAmount: number,
): boolean {
  if (approvalRequiredAbove == null) return false;
  const threshold = Number(approvalRequiredAbove);
  if (!Number.isFinite(threshold) || threshold <= 0) return false;
  return Math.abs(netAmount) >= threshold;
}

export function assertDirectorApprovalIfRequired(params: {
  approvalRequiredAbove: number | null | undefined;
  netAmount: number;
  actor: AuthzActor;
  message: string;
}): void {
  const { approvalRequiredAbove, netAmount, actor, message } = params;
  if (
    needsDirectorApprovalForAmount(approvalRequiredAbove, netAmount) &&
    actor.role !== "ADMIN"
  ) {
    throw new ForbiddenException({
      statusCode: 403,
      code: "DIRECTOR_APPROVAL_REQUIRED",
      message,
      threshold: Number(approvalRequiredAbove),
      amountNet: roundCurrency(netAmount),
    });
  }
}

export async function writeFinancialAuditLog(
  db: any,
  entry: FinancialAuditEntry,
): Promise<void> {
  if (!db?.financialAuditLog?.create) return;
  await db.financialAuditLog.create({
    data: {
      projectId: entry.projectId,
      entityType: entry.entityType,
      entityId: entry.entityId,
      action: entry.action,
      actorId: entry.actorId,
      beforeJson: entry.beforeJson ?? null,
      afterJson: entry.afterJson ?? null,
      reason: entry.reason ?? null,
    },
  });
}

/**
 * Atomically voids a NORMAL ProjectExpense and creates its negated REVERSAL contra-entry
 * plus a FinancialAuditLog record inside the caller's transaction.
 */
export async function voidAndReverseExpenseInTx(
  tx: any,
  original: any,
  actorUserId: number,
  reason: string,
): Promise<{ voidedExpense: any; reversalExpense: any }> {
  const now = new Date();
  const origAmount = roundCurrency(Number(original.amount ?? 0));
  const origNet = resolveExpenseNetAmount(original);
  const origVat = resolveExpenseVatAmount(original);

  if (tx.projectExpense.updateMany) {
    const claimed = await tx.projectExpense.updateMany({
      where: {
        id: original.id,
        status: { not: "VOIDED" },
        entryType: "NORMAL",
      },
      data: {
        status: "VOIDED",
        voidedAt: now,
        voidedById: actorUserId,
        voidReason: reason,
      },
    });
    if (claimed.count !== 1) {
      throw new ConflictException(
        "Khoản chi đã được hủy (VOIDED) hoặc là bút toán đảo trước đó",
      );
    }
  } else {
    if (
      original.status === "VOIDED" ||
      (original.entryType ?? "NORMAL") !== "NORMAL"
    ) {
      throw new ConflictException(
        "Khoản chi đã được hủy (VOIDED) hoặc là bút toán đảo trước đó",
      );
    }
    await tx.projectExpense.update({
      where: { id: original.id },
      data: {
        status: "VOIDED",
        voidedAt: now,
        voidedById: actorUserId,
        voidReason: reason,
      },
    });
  }

  const voidedExpense = tx.projectExpense.findUnique
    ? await tx.projectExpense.findUnique({
        where: { id: original.id },
        include: {
          allocation: { select: { name: true, categoryCode: true } },
          milestone: { select: { code: true, title: true } },
        },
      })
    : {
        ...original,
        status: "VOIDED",
        voidedAt: now,
        voidedById: actorUserId,
        voidReason: reason,
      };

  const reversalData = {
    projectId: original.projectId,
    allocationId: original.allocationId,
    milestoneId: original.milestoneId ?? null,
    amount: roundCurrency(-origAmount),
    subtotalNet: roundCurrency(-origNet),
    vatAmount: roundCurrency(-origVat),
    status: "VOIDED",
    entryType: "REVERSAL",
    reversedExpenseId: original.id,
    voidedAt: now,
    voidedById: actorUserId,
    voidReason: reason,
    spentDate: original.spentDate ?? now,
    vendor: original.vendor ?? null,
    description: `Đảo bút toán (VOID): ${original.description ?? `#${original.id}`}`,
    receiptFileId: original.receiptFileId ?? null,
    sourceType: original.sourceType ?? "MANUAL",
    sourceRefId: original.sourceRefId ?? null,
    isAutoGenerated: Boolean(original.isAutoGenerated),
    createdBy: actorUserId,
  };

  let reversalExpense: any;
  if (
    original.sourceRefId != null &&
    tx.projectExpense.upsert
  ) {
    reversalExpense = await tx.projectExpense.upsert({
      where: {
        sourceType_sourceRefId_entryType: {
          sourceType: original.sourceType ?? "MANUAL",
          sourceRefId: original.sourceRefId,
          entryType: "REVERSAL",
        },
      },
      create: reversalData,
      update: {
        amount: reversalData.amount,
        subtotalNet: reversalData.subtotalNet,
        vatAmount: reversalData.vatAmount,
        status: "VOIDED",
        reversedExpenseId: original.id,
        voidedAt: now,
        voidedById: actorUserId,
        voidReason: reason,
      },
      include: {
        allocation: { select: { name: true, categoryCode: true } },
        milestone: { select: { code: true, title: true } },
      },
    });
  } else {
    reversalExpense = await tx.projectExpense.create({
      data: reversalData,
      include: {
        allocation: { select: { name: true, categoryCode: true } },
        milestone: { select: { code: true, title: true } },
      },
    });
  }

  await writeFinancialAuditLog(tx, {
    projectId: original.projectId,
    entityType: "PROJECT_EXPENSE",
    entityId: original.id,
    action: "VOID",
    actorId: actorUserId,
    beforeJson: {
      id: original.id,
      status: original.status,
      amount: origAmount,
      subtotalNet: origNet,
      vatAmount: origVat,
      sourceType: original.sourceType ?? "MANUAL",
      sourceRefId: original.sourceRefId ?? null,
    },
    afterJson: {
      id: voidedExpense.id,
      status: "VOIDED",
      reversalExpenseId: reversalExpense.id,
      reversalAmount: reversalData.amount,
      reversalSubtotalNet: reversalData.subtotalNet,
    },
    reason,
  });

  return { voidedExpense, reversalExpense };
}
