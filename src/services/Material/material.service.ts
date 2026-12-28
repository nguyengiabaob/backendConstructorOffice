import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../../../shared/Database/prisma.service";
import type {
  CreateMaterialCatalogData,
  CreateMaterialTransactionData,
  CreateSupplierData,
  ExpenseBreakdownBySourceData,
  MaterialCatalogItem,
  MaterialCategoryBreakdown,
  MaterialTransactionData,
  MaterialTransactionListData,
  MaterialTransactionListQuery,
  MaterialTxStatus,
  MaterialTxType,
  OverviewMaterialSummaryData,
  ProjectMaterialKpis,
  ProjectMaterialRow,
  ProjectMaterialSummaryData,
  SupplierItem,
  UpdateMaterialCatalogData,
  UpdateSupplierData,
  UpsertProjectMaterialPlanData,
} from "../../IService/IMaterialService";
import type { MaterialCostPolicy } from "../../IService/IProjectQuotationService";
import {
  type AuthzActor,
  ResourceAuthzService,
} from "../Auth/resource-authz.service";
import {
  assertDirectorApprovalIfRequired,
  isActiveExpenseRow,
  needsDirectorApprovalForAmount,
  resolveExpenseNetAmount,
  voidAndReverseExpenseInTx,
  writeFinancialAuditLog,
} from "../Project/financial-hardening.util";
import {
  generateDateStampedCode,
  MAX_DECIMAL_14_4,
  MAX_DECIMAL_18_2,
  parseOptionalDate,
  parseStrictNumber,
  parseStrictOptionalString,
  parseStrictPositiveInt,
} from "../Project/project-overview.service";
import { getBudgetCategoryName } from "../Project/project-quotation.presets";
import { round1, round2 } from "../Project/project-quotation.service";

const MAX_INT32 = 2147483647;
const MATERIAL_TX_TYPES: readonly MaterialTxType[] = [
  "PURCHASE_IMPORT",
  "SITE_ISSUE",
  "SITE_RETURN",
  "ADJUSTMENT",
];
const MATERIAL_TX_STATUSES: readonly MaterialTxStatus[] = [
  "DRAFT",
  "APPROVED",
  "POSTED",
  "CANCELLED",
];

export function round4(value: number): number {
  return Math.round((value + Number.EPSILON) * 10000) / 10000;
}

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

export function computeMovingWeightedAverage(
  oldQty: number,
  oldAvgCost: number,
  addedQty: number,
  incomingUnitCost: number,
): { newQty: number; newAvgUnitCost: number } {
  const newQty = round4(oldQty + addedQty);
  if (newQty <= 0) {
    return { newQty: Math.max(0, newQty), newAvgUnitCost: round2(incomingUnitCost) };
  }
  const weighted =
    (oldQty * oldAvgCost + addedQty * incomingUnitCost) / newQty;
  return {
    newQty,
    newAvgUnitCost: round2(weighted),
  };
}

export function computePurchaseLandedCosts(input: {
  items: ReadonlyArray<{ quantity: number; unitCost: number }>;
  vatPct: number;
  freightCost: number;
}): {
  subtotalAmount: number;
  vatAmount: number;
  netTotal: number;
  totalAmount: number;
  lineTotals: number[];
  landedUnitCosts: number[];
} {
  const lineTotals = input.items.map((it) => round2(it.quantity * it.unitCost));
  const subtotalAmount = round2(lineTotals.reduce((sum, v) => sum + v, 0));
  const vatAmount = round2(subtotalAmount * (input.vatPct / 100));
  // P0.2: Pre-VAT net landed cost distributes ONLY freightCost; VAT is tracked separately.
  const netTotal = round2(subtotalAmount + input.freightCost);
  const totalAmount = round2(netTotal + vatAmount);

  const totalQty = input.items.reduce((sum, it) => sum + it.quantity, 0);
  const landedUnitCosts = input.items.map((it, idx) => {
    if (it.quantity <= 0) return 0;
    if (subtotalAmount > 0) {
      const share = input.freightCost * (lineTotals[idx] / subtotalAmount);
      return round2((lineTotals[idx] + share) / it.quantity);
    }
    if (totalQty > 0) {
      return round2(input.freightCost / totalQty);
    }
    return round2(it.unitCost);
  });

  return {
    subtotalAmount,
    vatAmount,
    netTotal,
    totalAmount,
    lineTotals,
    landedUnitCosts,
  };
}

export function computeProjectMaterialMetrics(
  plans: ReadonlyArray<{
    id: number;
    projectId: number;
    materialId: number;
    milestoneId: number | null;
    allocationId: number | null;
    plannedQty: unknown;
    plannedUnitPrice: unknown;
    purchasedQty: unknown;
    issuedQty: unknown;
    returnedQty: unknown;
    minStockThreshold: unknown;
    zone: string | null;
    cocqVerified: boolean;
    etaDate: Date | string | null;
    updatedAt?: Date | string;
    material: {
      code: string;
      name: string;
      category: string;
      unit: string;
    };
    milestone?: { code: string; title: string } | null;
    allocation?: { name: string } | null;
  }>,
  balancesByMaterialId: ReadonlyMap<
    number,
    { qtyOnHand: unknown; avgUnitCost: unknown }
  >,
): {
  items: ProjectMaterialRow[];
  kpis: ProjectMaterialKpis;
  categoryBreakdown: MaterialCategoryBreakdown[];
  overviewSummary: OverviewMaterialSummaryData;
} {
  let plannedTotalValue = 0;
  let stockOnHandValue = 0;
  let purchasedTotalValue = 0;
  let consumedTotalValue = 0;
  let lowStockCount = 0;
  let overPlanCount = 0;

  const categoryMap = new Map<
    string,
    {
      itemCount: number;
      plannedValue: number;
      stockValue: number;
      consumedValue: number;
    }
  >();

  const items: ProjectMaterialRow[] = plans.map((plan) => {
    const plannedQty = round4(Number(plan.plannedQty ?? 0));
    const plannedUnitPrice = round2(Number(plan.plannedUnitPrice ?? 0));
    const purchasedQty = round4(Number(plan.purchasedQty ?? 0));
    const issuedQty = round4(Number(plan.issuedQty ?? 0));
    const returnedQty = round4(Number(plan.returnedQty ?? 0));
    const minStockThreshold = round4(Number(plan.minStockThreshold ?? 0));

    const bal = balancesByMaterialId.get(plan.materialId);
    const qtyOnHand = round4(Number(bal?.qtyOnHand ?? 0));
    const avgUnitCost = round2(Number(bal?.avgUnitCost ?? 0));

    const plannedValue = round2(plannedQty * plannedUnitPrice);
    const netConsumedQty = round4(Math.max(0, issuedQty - returnedQty));
    const stockValue = round2(qtyOnHand * avgUnitCost);
    const effectivePurchasePrice =
      avgUnitCost > 0 ? avgUnitCost : plannedUnitPrice;
    const consumedValue = round2(netConsumedQty * effectivePurchasePrice);
    const purchasedValue = round2(purchasedQty * effectivePurchasePrice);

    const isLowStock = minStockThreshold > 0 && qtyOnHand <= minStockThreshold;
    const isOverPlan = plannedQty > 0 && netConsumedQty > plannedQty;
    const overPlanPct =
      plannedQty > 0 ? round1((netConsumedQty / plannedQty) * 100) : 0;

    plannedTotalValue += plannedValue;
    stockOnHandValue += stockValue;
    purchasedTotalValue += purchasedValue;
    consumedTotalValue += consumedValue;
    if (isLowStock) lowStockCount += 1;
    if (isOverPlan) overPlanCount += 1;

    const category = plan.material.category || "Khác";
    const catBucket = categoryMap.get(category) ?? {
      itemCount: 0,
      plannedValue: 0,
      stockValue: 0,
      consumedValue: 0,
    };
    catBucket.itemCount += 1;
    catBucket.plannedValue = round2(catBucket.plannedValue + plannedValue);
    catBucket.stockValue = round2(catBucket.stockValue + stockValue);
    catBucket.consumedValue = round2(catBucket.consumedValue + consumedValue);
    categoryMap.set(category, catBucket);

    return {
      planId: plan.id,
      projectId: plan.projectId,
      materialId: plan.materialId,
      code: plan.material.code,
      name: plan.material.name,
      category,
      unit: plan.material.unit,
      milestoneId: plan.milestoneId ?? null,
      milestoneCode: plan.milestone?.code ?? null,
      milestoneTitle: plan.milestone?.title ?? null,
      allocationId: plan.allocationId ?? null,
      allocationName: plan.allocation?.name ?? null,
      plannedQty,
      plannedUnitPrice,
      plannedValue,
      purchasedQty,
      issuedQty,
      returnedQty,
      netConsumedQty,
      qtyOnHand,
      avgUnitCost,
      stockValue,
      consumedValue,
      minStockThreshold,
      isLowStock,
      isOverPlan,
      overPlanPct,
      zone: plan.zone ?? null,
      cocqVerified: Boolean(plan.cocqVerified),
      etaDate: toIsoOrNull(plan.etaDate),
      updatedAt: toIso(plan.updatedAt),
    };
  });

  const kpis: ProjectMaterialKpis = {
    totalCatalogItems: items.length,
    plannedTotalValue: round2(plannedTotalValue),
    stockOnHandValue: round2(stockOnHandValue),
    purchasedTotalValue: round2(purchasedTotalValue),
    consumedTotalValue: round2(consumedTotalValue),
    lowStockCount,
    overPlanCount,
  };

  const categoryBreakdown: MaterialCategoryBreakdown[] = Array.from(
    categoryMap.entries(),
  ).map(([category, bucket]) => ({
    category,
    ...bucket,
  }));

  const overviewSummary: OverviewMaterialSummaryData = {
    itemCount: kpis.totalCatalogItems,
    plannedValue: kpis.plannedTotalValue,
    stockOnHandValue: kpis.stockOnHandValue,
    consumedValue: kpis.consumedTotalValue,
    lowStockCount: kpis.lowStockCount,
    overPlanCount: kpis.overPlanCount,
  };

  return { items, kpis, categoryBreakdown, overviewSummary };
}

export function computeExpenseBreakdownBySource(
  expenses: ReadonlyArray<{
    amount: unknown;
    subtotalNet?: unknown;
    status: string;
    entryType?: string | null;
    sourceType?: string | null;
  }>,
): ExpenseBreakdownBySourceData {
  let manual = 0;
  let material = 0;
  let labor = 0;
  let subcontractor = 0;

  for (const exp of expenses) {
    if (!isActiveExpenseRow(exp) || exp.status !== "PAID") continue;
    const amount = resolveExpenseNetAmount(exp);
    const source = exp.sourceType ?? "MANUAL";
    if (
      source === "MATERIAL_PURCHASE" ||
      source === "MATERIAL_ISSUE" ||
      source === "MATERIAL_ADJUSTMENT"
    ) {
      material += amount;
    } else if (source === "LABOR_TIMESHEET" || source === "SALARY_ALLOCATION") {
      labor += amount;
    } else if (source === "SUBCONTRACT_PAYMENT") {
      subcontractor += amount;
    } else {
      manual += amount;
    }
  }

  return {
    manual: round2(manual),
    material: round2(material),
    labor: round2(labor),
    subcontractor: round2(subcontractor),
  };
}

@Injectable()
export class MaterialService {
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

  private parseNonNegativeMoney(value: unknown, label: string): number {
    const parsed = parseStrictNumber(value, label);
    if (parsed < 0 || parsed > MAX_DECIMAL_18_2) {
      throw new BadRequestException(
        `${label} must be between 0 and ${MAX_DECIMAL_18_2}`,
      );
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

  private parseOptionalString(
    value: unknown,
    label: string,
    maxLen?: number,
  ): string | null | undefined {
    return parseStrictOptionalString(value, label, maxLen);
  }

  private async generateCatalogCode(): Promise<string> {
    for (let attempt = 0; attempt < 20; attempt++) {
      const candidate = generateDateStampedCode("MAT");
      const exists = await (this.prisma as any).materialCatalog.findUnique({
        where: { code: candidate },
        select: { id: true },
      });
      if (!exists) return candidate;
    }
    return generateDateStampedCode("MAT");
  }

  private async generateSupplierCode(): Promise<string> {
    for (let attempt = 0; attempt < 20; attempt++) {
      const candidate = generateDateStampedCode("SUP");
      const exists = await (this.prisma as any).supplier.findUnique({
        where: { code: candidate },
        select: { id: true },
      });
      if (!exists) return candidate;
    }
    return generateDateStampedCode("SUP");
  }

  private async recomputeStockAvgUnitCost(
    tx: any,
    locationId: number,
    materialId: number,
    currentQtyOnHand: number,
  ): Promise<number> {
    const postedTxs: any[] = await tx.materialTransaction.findMany({
      where: {
        locationId,
        status: "POSTED",
      },
      orderBy: [
        { transactionDate: "asc" },
        { postedAt: "asc" },
        { id: "asc" },
      ],
      include: {
        items: {
          orderBy: { id: "asc" },
        },
      },
    });

    // Enforce deterministic chronological order regardless of DB/mock ordering
    const sortedTxs = [...postedTxs].sort((a, b) => {
      const dA = a.transactionDate ? new Date(a.transactionDate).getTime() : 0;
      const dB = b.transactionDate ? new Date(b.transactionDate).getTime() : 0;
      if (dA !== dB) return dA - dB;
      const pA = a.postedAt ? new Date(a.postedAt).getTime() : 0;
      const pB = b.postedAt ? new Date(b.postedAt).getTime() : 0;
      if (pA !== pB) return pA - pB;
      return Number(a.id ?? 0) - Number(b.id ?? 0);
    });

    const purchaseTxIds = sortedTxs
      .filter((t) => t.type === "PURCHASE_IMPORT")
      .map((t) => t.id);
    const directPurchaseIds = new Set<number>();
    if (purchaseTxIds.length > 0 && tx.projectExpense?.findMany) {
      const directExpenses: Array<{ sourceRefId: number | null }> =
        await tx.projectExpense.findMany({
          where: {
            sourceType: "MATERIAL_PURCHASE",
            sourceRefId: { in: purchaseTxIds },
            isAutoGenerated: true,
            entryType: "NORMAL",
            status: { not: "VOIDED" },
          },
          select: { sourceRefId: true },
        });
      for (const exp of directExpenses) {
        if (exp.sourceRefId != null) directPurchaseIds.add(exp.sourceRefId);
      }
    }

    if (currentQtyOnHand > 0) {
      let runningQty = 0;
      let runningAvg = 0;

      for (const t of sortedTxs) {
        const txItems: any[] = Array.isArray(t.items) ? t.items : [];
        if (!txItems.some((it) => it.materialId === materialId)) continue;

        if (t.type === "PURCHASE_IMPORT") {
          // Direct-to-site purchases never enter warehouse stock
          if (directPurchaseIds.has(t.id)) continue;
          const calc = computePurchaseLandedCosts({
            items: txItems.map((it) => ({
              quantity: round4(Number(it.quantity ?? 0)),
              unitCost: round2(Number(it.unitCost ?? 0)),
            })),
            vatPct: round2(Number(t.vatPct ?? 0)),
            freightCost: round2(Number(t.freightCost ?? 0)),
          });
          txItems.forEach((it, idx) => {
            if (it.materialId !== materialId) return;
            const qty = round4(Number(it.quantity ?? 0));
            if (qty <= 0) return;
            const mwa = computeMovingWeightedAverage(
              runningQty,
              runningAvg,
              qty,
              calc.landedUnitCosts[idx],
            );
            runningQty = mwa.newQty;
            runningAvg = mwa.newAvgUnitCost;
          });
        } else if (t.type === "SITE_RETURN") {
          for (const it of txItems) {
            if (it.materialId !== materialId) continue;
            const qty = round4(Number(it.quantity ?? 0));
            const unitCost = round2(Number(it.unitCost ?? 0));
            if (qty <= 0) continue;
            const mwa = computeMovingWeightedAverage(
              runningQty,
              runningAvg,
              qty,
              unitCost,
            );
            runningQty = mwa.newQty;
            runningAvg = mwa.newAvgUnitCost;
          }
        } else if (t.type === "ADJUSTMENT") {
          for (const it of txItems) {
            if (it.materialId !== materialId) continue;
            const qty = round4(Number(it.quantity ?? 0));
            if (qty > 0) {
              const rawCost = round2(Number(it.unitCost ?? 0));
              const unitCost = rawCost > 0 ? rawCost : runningAvg;
              const mwa = computeMovingWeightedAverage(
                runningQty,
                runningAvg,
                qty,
                unitCost,
              );
              runningQty = mwa.newQty;
              runningAvg = mwa.newAvgUnitCost;
            } else if (qty < 0) {
              runningQty = round4(Math.max(0, runningQty + qty));
              if (runningQty <= 0) runningAvg = 0;
            }
          }
        } else if (t.type === "SITE_ISSUE") {
          for (const it of txItems) {
            if (it.materialId !== materialId) continue;
            const qty = round4(Number(it.quantity ?? 0));
            if (qty <= 0) continue;
            runningQty = round4(Math.max(0, runningQty - qty));
            if (runningQty <= 0) runningAvg = 0;
          }
        }
      }

      return runningQty > 0 ? round2(runningAvg) : 0;
    }

    // When qtyOnHand === 0, preserve weighted average landed cost from remaining direct-purchase imports
    // so ON_PURCHASE_DIRECT consumedValue stays accurate; returns 0 if none remain
    let directCost = 0;
    let directQty = 0;
    for (const t of sortedTxs) {
      if (t.type !== "PURCHASE_IMPORT" || !directPurchaseIds.has(t.id)) continue;
      const txItems: any[] = Array.isArray(t.items) ? t.items : [];
      if (!txItems.some((it) => it.materialId === materialId)) continue;
      const calc = computePurchaseLandedCosts({
        items: txItems.map((it) => ({
          quantity: round4(Number(it.quantity ?? 0)),
          unitCost: round2(Number(it.unitCost ?? 0)),
        })),
        vatPct: round2(Number(t.vatPct ?? 0)),
        freightCost: round2(Number(t.freightCost ?? 0)),
      });
      txItems.forEach((it, idx) => {
        if (it.materialId !== materialId) return;
        const qty = round4(Number(it.quantity ?? 0));
        if (qty <= 0) return;
        directQty = round4(directQty + qty);
        directCost += qty * calc.landedUnitCosts[idx];
      });
    }

    return directQty > 0 ? round2(directCost / directQty) : 0;
  }

  private toCatalogItem(row: any): MaterialCatalogItem {
    return {
      id: row.id,
      code: row.code,
      name: row.name,
      category: row.category,
      unit: row.unit,
      referencePrice: round2(Number(row.referencePrice ?? 0)),
      defaultBudgetCategoryCode: row.defaultBudgetCategoryCode ?? null,
      specs: row.specs ?? null,
      isActive: Boolean(row.isActive),
      createdAt: toIso(row.createdAt),
      updatedAt: toIso(row.updatedAt),
    };
  }

  private toSupplierItem(row: any): SupplierItem {
    return {
      id: row.id,
      code: row.code,
      name: row.name,
      taxCode: row.taxCode ?? null,
      contactName: row.contactName ?? null,
      phone: row.phone ?? null,
      email: row.email ?? null,
      address: row.address ?? null,
      isActive: Boolean(row.isActive),
      createdAt: toIso(row.createdAt),
      updatedAt: toIso(row.updatedAt),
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
      ? round2(Number(row.approvalRequiredAbove))
      : null;
  }

  private async lockInventoryRowsInOrder(
    db: any,
    projectId: number,
    locationId: number,
    materialIds: readonly number[],
  ): Promise<void> {
    if (typeof db.$queryRaw !== "function") return;
    // Deterministic ascending order on (materialId, locationId) prevents MWA race conditions & deadlocks.
    const sortedMaterialIds = Array.from(new Set(materialIds)).sort(
      (a, b) => a - b,
    );
    for (const materialId of sortedMaterialIds) {
      await db.$queryRaw`SELECT id FROM StockBalance WHERE locationId = ${locationId} AND materialId = ${materialId} FOR UPDATE`;
      await db.$queryRaw`SELECT id FROM ProjectMaterialPlan WHERE projectId = ${projectId} AND materialId = ${materialId} FOR UPDATE`;
    }
  }

  private toTransactionData(
    row: any,
    approvalRequiredAbove?: number | null,
  ): MaterialTransactionData {
    const rawItems: any[] = Array.isArray(row.items) ? row.items : [];
    const subtotalAmount = round2(Number(row.subtotalAmount ?? 0));
    const freightCost = round2(Number(row.freightCost ?? 0));
    const vatPct = round2(Number(row.vatPct ?? 0));
    const vatAmount =
      row.vatAmount !== undefined && row.vatAmount !== null
        ? round2(Number(row.vatAmount))
        : row.type === "PURCHASE_IMPORT"
          ? round2(subtotalAmount * (vatPct / 100))
          : 0;
    const netAmount =
      row.type === "PURCHASE_IMPORT"
        ? round2(subtotalAmount + freightCost)
        : subtotalAmount;
    return {
      id: row.id,
      code: row.code,
      type: row.type,
      status: row.status,
      projectId: row.projectId,
      locationId: row.locationId,
      locationCode: row.location?.code ?? "",
      locationName: row.location?.name ?? "",
      supplierId: row.supplierId ?? null,
      supplierName: row.supplier?.name ?? null,
      milestoneId: row.milestoneId ?? null,
      milestoneCode: row.milestone?.code ?? null,
      milestoneTitle: row.milestone?.title ?? null,
      allocationId: row.allocationId ?? null,
      allocationName: row.allocation?.name ?? null,
      transactionDate: toIso(row.transactionDate),
      vatPct,
      vatAmount,
      freightCost,
      subtotalAmount,
      netAmount,
      totalAmount: round2(Number(row.totalAmount ?? 0)),
      needsDirectorApproval: needsDirectorApprovalForAmount(
        approvalRequiredAbove,
        netAmount,
      ),
      invoiceFileId: row.invoiceFileId ?? null,
      note: row.note ?? null,
      createdBy: row.createdBy,
      approvedBy: row.approvedBy ?? null,
      postedAt: toIsoOrNull(row.postedAt),
      createdAt: toIso(row.createdAt),
      updatedAt: toIso(row.updatedAt),
      items: rawItems.map((it) => ({
        id: it.id,
        transactionId: it.transactionId ?? row.id,
        materialId: it.materialId,
        materialCode: it.material?.code ?? "",
        materialName: it.material?.name ?? "",
        unit: it.material?.unit ?? "",
        quantity: round4(Number(it.quantity ?? 0)),
        unitCost: round2(Number(it.unitCost ?? 0)),
        lineTotal: round2(Number(it.lineTotal ?? 0)),
        note: it.note ?? null,
      })),
    };
  }

  private async ensureProjectSiteLocation(
    projectId: number,
    db: any = this.prisma,
  ): Promise<{ id: number; code: string; name: string; type: "PROJECT_SITE" }> {
    const existing = await db.stockLocation.findUnique({
      where: { projectId },
    });
    if (existing) {
      return {
        id: existing.id,
        code: existing.code,
        name: existing.name,
        type: existing.type,
      };
    }

    const project = await db.project.findUnique({
      where: { id: projectId, isDelete: false },
      select: { id: true, name: true, projectCode: true, location: true },
    });
    if (!project) {
      throw new NotFoundException("Project not found");
    }

    const rawSuffix = (project.projectCode || String(projectId))
      .replace(/[^A-Za-z0-9._-]/g, "_")
      .slice(0, 60);
    let candidateCode = `SITE-${rawSuffix}`;
    const collision = await db.stockLocation.findUnique({
      where: { code: candidateCode },
      select: { id: true },
    });
    if (collision) {
      candidateCode = `SITE-${projectId}-${Date.now()}`;
    }

    const created = await db.stockLocation.create({
      data: {
        code: candidateCode,
        name: `Kho công trường ${project.name}`.slice(0, 191),
        type: "PROJECT_SITE",
        projectId,
        address: project.location || null,
        isActive: true,
      },
    });

    return {
      id: created.id,
      code: created.code,
      name: created.name,
      type: created.type,
    };
  }

  private async resolveExpenseAllocationId(
    projectId: number,
    explicitAllocationId: number | null | undefined,
    firstMaterialCategoryCode: string | null | undefined,
    db: any,
  ): Promise<number> {
    if (explicitAllocationId != null) {
      const existing = await db.projectBudgetAllocation.findUnique({
        where: { id: explicitAllocationId },
        select: { id: true, projectId: true },
      });
      if (!existing || existing.projectId !== projectId) {
        throw new BadRequestException(
          "Budget allocation must belong to this project",
        );
      }
      return existing.id;
    }

    const preferredCode = firstMaterialCategoryCode?.trim() || "STRUCTURE";
    const allocations: any[] = await db.projectBudgetAllocation.findMany({
      where: { projectId },
      orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
    });

    const matchPreferred = allocations.find(
      (a) => a.categoryCode === preferredCode,
    );
    if (matchPreferred) return matchPreferred.id;

    const matchStructure = allocations.find(
      (a) => a.categoryCode === "STRUCTURE",
    );
    if (matchStructure) return matchStructure.id;

    const nextSortOrder =
      allocations.reduce(
        (max, a) => Math.max(max, Number(a.sortOrder ?? 0)),
        0,
      ) + 1;
    const created = await db.projectBudgetAllocation.create({
      data: {
        projectId,
        categoryCode: "STRUCTURE",
        name: getBudgetCategoryName("STRUCTURE"),
        sortOrder: nextSortOrder,
        allocatedAmount: 0,
        note: "Tự động tạo khi ghi nhận phiếu vật tư",
      },
    });
    return created.id;
  }

  private async generateTransactionCode(
    projectId: number,
    type: MaterialTxType,
    db: any,
  ): Promise<string> {
    const prefixMap: Record<MaterialTxType, string> = {
      PURCHASE_IMPORT: "PN",
      SITE_ISSUE: "PX",
      SITE_RETURN: "PH",
      ADJUSTMENT: "DC",
    };
    const [project, count] = await Promise.all([
      db.project.findUnique({
        where: { id: projectId },
        select: { projectCode: true },
      }),
      db.materialTransaction.count({ where: { projectId, type } }),
    ]);
    const projSlug = (project?.projectCode || `P${projectId}`)
      .replace(/[^A-Za-z0-9_-]/g, "")
      .slice(0, 18);
    const typePrefix = prefixMap[type];

    for (let attempt = 1; attempt <= 20; attempt++) {
      const seq = String(count + attempt).padStart(4, "0");
      const candidate = `${typePrefix}-${projSlug}-${seq}`;
      const exists = await db.materialTransaction.findUnique({
        where: { code: candidate },
        select: { id: true },
      });
      if (!exists) return candidate;
    }
    return `${typePrefix}-${projSlug}-${Date.now()}`;
  }

  // =========================================================================
  // CATALOG ENDPOINTS
  // =========================================================================

  public async listCatalog(
    query: { search?: string; category?: string; activeOnly?: boolean } = {},
    actorUserId?: number,
  ): Promise<{ data: MaterialCatalogItem[] }> {
    await this.authz.loadActor(actorUserId);
    const term = typeof query.search === "string" ? query.search.trim() : "";
    const category =
      typeof query.category === "string" ? query.category.trim() : "";
    const activeOnly = query.activeOnly !== false;

    const rows: any[] = await (this.prisma as any).materialCatalog.findMany({
      where: {
        ...(activeOnly ? { isActive: true } : {}),
        ...(category ? { category } : {}),
        ...(term
          ? {
              OR: [
                { code: { contains: term } },
                { name: { contains: term } },
                { category: { contains: term } },
              ],
            }
          : {}),
      },
      orderBy: [{ category: "asc" }, { code: "asc" }],
    });
    return { data: rows.map((r) => this.toCatalogItem(r)) };
  }

  public async createCatalogItem(
    data: CreateMaterialCatalogData,
    actorUserId?: number,
  ): Promise<MaterialCatalogItem> {
    const actor = await this.authz.loadActor(actorUserId);
    await this.authz.assertManagerOrAdmin(actor);
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new BadRequestException("Material catalog data is required");
    }
    let code: string;
    if (
      data.code === undefined ||
      data.code === null ||
      (typeof data.code === "string" && !data.code.trim())
    ) {
      code = await this.generateCatalogCode();
    } else if (typeof data.code !== "string" || data.code.trim().length > 80) {
      throw new BadRequestException("Material code must be 1 to 80 characters");
    } else {
      code = data.code.trim();
    }
    if (
      typeof data.name !== "string" ||
      !data.name.trim() ||
      data.name.trim().length > 191
    ) {
      throw new BadRequestException("Material name must be 1 to 191 characters");
    }
    if (
      typeof data.category !== "string" ||
      !data.category.trim() ||
      data.category.trim().length > 100
    ) {
      throw new BadRequestException("Category must be 1 to 100 characters");
    }
    if (
      typeof data.unit !== "string" ||
      !data.unit.trim() ||
      data.unit.trim().length > 50
    ) {
      throw new BadRequestException("Unit must be 1 to 50 characters");
    }
    if (data.isActive !== undefined) {
      if (typeof data.isActive !== "boolean") {
        throw new BadRequestException("isActive must be a boolean");
      }
      if (data.isActive === false && actor.role !== "ADMIN") {
        throw new ForbiddenException(
          "Admin role required to deactivate material catalog items",
        );
      }
    }

    const referencePrice =
      data.referencePrice !== undefined
        ? this.parseNonNegativeMoney(data.referencePrice, "referencePrice")
        : 0;
    const defaultBudgetCategoryCode =
      this.parseOptionalString(
        data.defaultBudgetCategoryCode,
        "defaultBudgetCategoryCode",
        50,
      ) ?? null;
    const specs = this.parseOptionalString(data.specs, "specs") ?? null;

    try {
      const created = await (this.prisma as any).materialCatalog.create({
        data: {
          code,
          name: data.name.trim(),
          category: data.category.trim(),
          unit: data.unit.trim(),
          referencePrice,
          defaultBudgetCategoryCode,
          specs,
          isActive: data.isActive ?? true,
        },
      });
      return this.toCatalogItem(created);
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        throw new ConflictException("Material catalog code already exists");
      }
      throw error;
    }
  }

  public async updateCatalogItem(
    id: number,
    data: UpdateMaterialCatalogData,
    actorUserId?: number,
  ): Promise<MaterialCatalogItem> {
    const actor = await this.authz.loadActor(actorUserId);
    this.authz.assertAdmin(actor);
    this.assertPositiveInt(id, "Material catalog ID");
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new BadRequestException("Material catalog update data is required");
    }

    const existing = await (this.prisma as any).materialCatalog.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new NotFoundException("Material catalog item not found");
    }

    const patch: Record<string, unknown> = {};
    if (data.code !== undefined) {
      if (
        typeof data.code !== "string" ||
        !data.code.trim() ||
        data.code.trim().length > 80
      ) {
        throw new BadRequestException("Material code must be 1 to 80 characters");
      }
      patch.code = data.code.trim();
    }
    if (data.name !== undefined) {
      if (
        typeof data.name !== "string" ||
        !data.name.trim() ||
        data.name.trim().length > 191
      ) {
        throw new BadRequestException("Material name must be 1 to 191 characters");
      }
      patch.name = data.name.trim();
    }
    if (data.category !== undefined) {
      if (
        typeof data.category !== "string" ||
        !data.category.trim() ||
        data.category.trim().length > 100
      ) {
        throw new BadRequestException("Category must be 1 to 100 characters");
      }
      patch.category = data.category.trim();
    }
    if (data.unit !== undefined) {
      if (
        typeof data.unit !== "string" ||
        !data.unit.trim() ||
        data.unit.trim().length > 50
      ) {
        throw new BadRequestException("Unit must be 1 to 50 characters");
      }
      patch.unit = data.unit.trim();
    }
    if (data.referencePrice !== undefined) {
      patch.referencePrice = this.parseNonNegativeMoney(
        data.referencePrice,
        "referencePrice",
      );
    }
    if (data.defaultBudgetCategoryCode !== undefined) {
      patch.defaultBudgetCategoryCode = this.parseOptionalString(
        data.defaultBudgetCategoryCode,
        "defaultBudgetCategoryCode",
        50,
      );
    }
    if (data.specs !== undefined) {
      patch.specs = this.parseOptionalString(data.specs, "specs");
    }
    if (data.isActive !== undefined) {
      if (typeof data.isActive !== "boolean") {
        throw new BadRequestException("isActive must be a boolean");
      }
      if (data.isActive === false && actor.role !== "ADMIN") {
        throw new ForbiddenException(
          "Admin role required to deactivate material catalog items",
        );
      }
      patch.isActive = data.isActive;
    }

    try {
      const updated = await (this.prisma as any).materialCatalog.update({
        where: { id },
        data: patch,
      });
      return this.toCatalogItem(updated);
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        throw new ConflictException("Material catalog code already exists");
      }
      throw error;
    }
  }

  public async deleteCatalogItem(
    id: number,
    actorUserId?: number,
  ): Promise<{ deleted: true; id: number; deactivated?: boolean }> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(id, "Material catalog ID");
    if (actor.role !== "ADMIN") {
      throw new ForbiddenException(
        "Admin role required to delete material catalog items",
      );
    }

    const existing = await (this.prisma as any).materialCatalog.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new NotFoundException("Material catalog item not found");
    }

    const [planCount, balanceCount, txItemCount] = await Promise.all([
      (this.prisma as any).projectMaterialPlan.count({
        where: { materialId: id },
      }),
      (this.prisma as any).stockBalance.count({ where: { materialId: id } }),
      (this.prisma as any).materialTransactionItem.count({
        where: { materialId: id },
      }),
    ]);

    if (planCount + balanceCount + txItemCount > 0) {
      await (this.prisma as any).materialCatalog.update({
        where: { id },
        data: { isActive: false },
      });
      return { deleted: true, id, deactivated: true };
    }

    await (this.prisma as any).materialCatalog.delete({ where: { id } });
    return { deleted: true, id };
  }

  // =========================================================================
  // SUPPLIER ENDPOINTS
  // =========================================================================

  public async listSuppliers(
    query: { search?: string; activeOnly?: boolean } = {},
    actorUserId?: number,
  ): Promise<{ data: SupplierItem[] }> {
    await this.authz.loadActor(actorUserId);
    const term = typeof query.search === "string" ? query.search.trim() : "";
    const activeOnly = query.activeOnly !== false;

    const rows: any[] = await (this.prisma as any).supplier.findMany({
      where: {
        ...(activeOnly ? { isActive: true } : {}),
        ...(term
          ? {
              OR: [
                { code: { contains: term } },
                { name: { contains: term } },
                { phone: { contains: term } },
                { taxCode: { contains: term } },
              ],
            }
          : {}),
      },
      orderBy: [{ name: "asc" }, { id: "asc" }],
    });
    return { data: rows.map((r) => this.toSupplierItem(r)) };
  }

  public async createSupplier(
    data: CreateSupplierData,
    actorUserId?: number,
  ): Promise<SupplierItem> {
    const actor = await this.authz.loadActor(actorUserId);
    await this.authz.assertManagerOrAdmin(actor);
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new BadRequestException("Supplier data is required");
    }
    let code: string;
    if (
      data.code === undefined ||
      data.code === null ||
      (typeof data.code === "string" && !data.code.trim())
    ) {
      code = await this.generateSupplierCode();
    } else if (typeof data.code !== "string" || data.code.trim().length > 80) {
      throw new BadRequestException("Supplier code must be 1 to 80 characters");
    } else {
      code = data.code.trim();
    }
    if (
      typeof data.name !== "string" ||
      !data.name.trim() ||
      data.name.trim().length > 191
    ) {
      throw new BadRequestException("Supplier name must be 1 to 191 characters");
    }
    if (data.isActive !== undefined) {
      if (typeof data.isActive !== "boolean") {
        throw new BadRequestException("isActive must be a boolean");
      }
      if (data.isActive === false && actor.role !== "ADMIN") {
        throw new ForbiddenException(
          "Admin role required to deactivate suppliers",
        );
      }
    }

    try {
      const created = await (this.prisma as any).supplier.create({
        data: {
          code,
          name: data.name.trim(),
          taxCode: this.parseOptionalString(data.taxCode, "taxCode", 50) ?? null,
          contactName:
            this.parseOptionalString(data.contactName, "contactName", 191) ??
            null,
          phone: this.parseOptionalString(data.phone, "phone", 50) ?? null,
          email: this.parseOptionalString(data.email, "email", 191) ?? null,
          address:
            this.parseOptionalString(data.address, "address", 191) ?? null,
          isActive: data.isActive ?? true,
        },
      });
      return this.toSupplierItem(created);
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        throw new ConflictException("Supplier code already exists");
      }
      throw error;
    }
  }

  public async updateSupplier(
    id: number,
    data: UpdateSupplierData,
    actorUserId?: number,
  ): Promise<SupplierItem> {
    const actor = await this.authz.loadActor(actorUserId);
    this.authz.assertAdmin(actor);
    this.assertPositiveInt(id, "Supplier ID");
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new BadRequestException("Supplier update data is required");
    }

    const existing = await (this.prisma as any).supplier.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new NotFoundException("Supplier not found");
    }

    const patch: Record<string, unknown> = {};
    if (data.code !== undefined) {
      if (
        typeof data.code !== "string" ||
        !data.code.trim() ||
        data.code.trim().length > 80
      ) {
        throw new BadRequestException("Supplier code must be 1 to 80 characters");
      }
      patch.code = data.code.trim();
    }
    if (data.name !== undefined) {
      if (
        typeof data.name !== "string" ||
        !data.name.trim() ||
        data.name.trim().length > 191
      ) {
        throw new BadRequestException("Supplier name must be 1 to 191 characters");
      }
      patch.name = data.name.trim();
    }
    if (data.taxCode !== undefined) {
      patch.taxCode = this.parseOptionalString(data.taxCode, "taxCode", 50);
    }
    if (data.contactName !== undefined) {
      patch.contactName = this.parseOptionalString(
        data.contactName,
        "contactName",
        191,
      );
    }
    if (data.phone !== undefined) {
      patch.phone = this.parseOptionalString(data.phone, "phone", 50);
    }
    if (data.email !== undefined) {
      patch.email = this.parseOptionalString(data.email, "email", 191);
    }
    if (data.address !== undefined) {
      patch.address = this.parseOptionalString(data.address, "address", 191);
    }
    if (data.isActive !== undefined) {
      if (typeof data.isActive !== "boolean") {
        throw new BadRequestException("isActive must be a boolean");
      }
      if (data.isActive === false && actor.role !== "ADMIN") {
        throw new ForbiddenException(
          "Admin role required to deactivate suppliers",
        );
      }
      patch.isActive = data.isActive;
    }

    try {
      const updated = await (this.prisma as any).supplier.update({
        where: { id },
        data: patch,
      });
      return this.toSupplierItem(updated);
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        throw new ConflictException("Supplier code already exists");
      }
      throw error;
    }
  }

  public async deleteSupplier(
    id: number,
    actorUserId?: number,
  ): Promise<{ deleted: true; id: number; deactivated?: boolean }> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(id, "Supplier ID");
    if (actor.role !== "ADMIN") {
      throw new ForbiddenException("Admin role required to delete suppliers");
    }

    const existing = await (this.prisma as any).supplier.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new NotFoundException("Supplier not found");
    }

    const txCount = await (this.prisma as any).materialTransaction.count({
      where: { supplierId: id },
    });
    if (txCount > 0) {
      await (this.prisma as any).supplier.update({
        where: { id },
        data: { isActive: false },
      });
      return { deleted: true, id, deactivated: true };
    }

    await (this.prisma as any).supplier.delete({ where: { id } });
    return { deleted: true, id };
  }

  // =========================================================================
  // PROJECT MATERIALS SUMMARY & PLANS
  // =========================================================================

  public async getProjectSummary(
    projectId: number,
    actorUserId?: number,
  ): Promise<ProjectMaterialSummaryData> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(projectId, "Project ID");
    await this.authz.assertProjectAccess(actor, projectId, "read");

    const location = await this.ensureProjectSiteLocation(projectId);
    const [costConfig, plans, balances] = await Promise.all([
      (this.prisma as any).projectCostConfig.findUnique({
        where: { projectId },
        select: { materialCostPolicy: true },
      }),
      (this.prisma as any).projectMaterialPlan.findMany({
        where: { projectId },
        orderBy: [{ id: "asc" }],
        include: {
          material: {
            select: { code: true, name: true, category: true, unit: true },
          },
          milestone: { select: { code: true, title: true } },
          allocation: { select: { name: true } },
        },
      }),
      (this.prisma as any).stockBalance.findMany({
        where: { locationId: location.id },
        select: { materialId: true, qtyOnHand: true, avgUnitCost: true },
      }),
    ]);

    const balancesByMaterialId = new Map<
      number,
      { qtyOnHand: unknown; avgUnitCost: unknown }
    >();
    for (const bal of balances) {
      balancesByMaterialId.set(bal.materialId, bal);
    }

    const { items, kpis, categoryBreakdown } = computeProjectMaterialMetrics(
      plans,
      balancesByMaterialId,
    );

    const materialCostPolicy: MaterialCostPolicy =
      costConfig?.materialCostPolicy ?? "ON_PURCHASE_DIRECT";

    return {
      projectId,
      materialCostPolicy,
      location,
      kpis,
      items,
      categoryBreakdown,
    };
  }

  public async upsertProjectMaterialPlan(
    projectId: number,
    data: UpsertProjectMaterialPlanData,
    actorUserId?: number,
  ): Promise<ProjectMaterialRow> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(projectId, "Project ID");
    await this.authz.assertProjectFinancialRole(
      actor,
      projectId,
      ["DIRECTOR", "PM", "QS"],
      "Bạn không có quyền cập nhật kế hoạch định mức vật tư của dự án này",
    );

    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new BadRequestException("Material plan data is required");
    }

    const materialId = this.assertPositiveInt(data.materialId, "materialId");
    const material = await (this.prisma as any).materialCatalog.findUnique({
      where: { id: materialId },
    });
    if (!material) {
      throw new NotFoundException("Material catalog item not found");
    }

    let milestoneId: number | null | undefined;
    if (data.milestoneId !== undefined) {
      milestoneId =
        data.milestoneId === null
          ? null
          : this.assertPositiveInt(data.milestoneId, "milestoneId");
      if (milestoneId != null) {
        const ms = await this.prisma.projectMilestone.findUnique({
          where: { id: milestoneId },
          select: { id: true, projectId: true },
        });
        if (!ms || ms.projectId !== projectId) {
          throw new BadRequestException(
            "Milestone must belong to this project",
          );
        }
      }
    }

    let allocationId: number | null | undefined;
    if (data.allocationId !== undefined) {
      allocationId =
        data.allocationId === null
          ? null
          : this.assertPositiveInt(data.allocationId, "allocationId");
      if (allocationId != null) {
        const alloc = await this.prisma.projectBudgetAllocation.findUnique({
          where: { id: allocationId },
          select: { id: true, projectId: true },
        });
        if (!alloc || alloc.projectId !== projectId) {
          throw new BadRequestException(
            "Budget allocation must belong to this project",
          );
        }
      }
    }

    const plannedQty =
      data.plannedQty !== undefined
        ? this.parseNonNegativeQty(data.plannedQty, "plannedQty")
        : undefined;
    const plannedUnitPrice =
      data.plannedUnitPrice !== undefined
        ? this.parseNonNegativeMoney(data.plannedUnitPrice, "plannedUnitPrice")
        : undefined;
    const minStockThreshold =
      data.minStockThreshold !== undefined
        ? this.parseNonNegativeQty(data.minStockThreshold, "minStockThreshold")
        : undefined;
    const zone = this.parseOptionalString(data.zone, "zone", 191);
    const etaDate =
      data.etaDate !== undefined
        ? parseOptionalDate(data.etaDate, "etaDate")
        : undefined;
    if (
      data.cocqVerified !== undefined &&
      typeof data.cocqVerified !== "boolean"
    ) {
      throw new BadRequestException("cocqVerified must be a boolean");
    }

    const location = await this.ensureProjectSiteLocation(projectId);
    const savedPlan = await (this.prisma as any).projectMaterialPlan.upsert({
      where: { projectId_materialId: { projectId, materialId } },
      create: {
        projectId,
        materialId,
        milestoneId: milestoneId ?? null,
        allocationId: allocationId ?? null,
        plannedQty: plannedQty ?? 0,
        plannedUnitPrice:
          plannedUnitPrice ?? round2(Number(material.referencePrice ?? 0)),
        minStockThreshold: minStockThreshold ?? 0,
        zone: zone ?? null,
        cocqVerified: data.cocqVerified ?? false,
        etaDate: etaDate ?? null,
      },
      update: {
        ...(milestoneId !== undefined ? { milestoneId } : {}),
        ...(allocationId !== undefined ? { allocationId } : {}),
        ...(plannedQty !== undefined ? { plannedQty } : {}),
        ...(plannedUnitPrice !== undefined ? { plannedUnitPrice } : {}),
        ...(minStockThreshold !== undefined ? { minStockThreshold } : {}),
        ...(zone !== undefined ? { zone } : {}),
        ...(data.cocqVerified !== undefined
          ? { cocqVerified: data.cocqVerified }
          : {}),
        ...(etaDate !== undefined ? { etaDate } : {}),
      },
      include: {
        material: {
          select: { code: true, name: true, category: true, unit: true },
        },
        milestone: { select: { code: true, title: true } },
        allocation: { select: { name: true } },
      },
    });

    const bal = await (this.prisma as any).stockBalance.findUnique({
      where: {
        locationId_materialId: { locationId: location.id, materialId },
      },
      select: { materialId: true, qtyOnHand: true, avgUnitCost: true },
    });
    const balMap = new Map<
      number,
      { qtyOnHand: unknown; avgUnitCost: unknown }
    >();
    if (bal) balMap.set(materialId, bal);

    const { items } = computeProjectMaterialMetrics([savedPlan], balMap);
    return items[0];
  }

  public async deleteProjectMaterialPlan(
    projectId: number,
    planId: number,
    actorUserId?: number,
  ): Promise<{ deleted: true; id: number }> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(projectId, "Project ID");
    this.assertPositiveInt(planId, "Material plan ID");
    await this.authz.assertProjectAccess(actor, projectId, "manage");

    const plan = await (this.prisma as any).projectMaterialPlan.findUnique({
      where: { id: planId },
    });
    if (!plan || plan.projectId !== projectId) {
      throw new NotFoundException("Project material plan not found");
    }

    if (
      Number(plan.purchasedQty ?? 0) > 0 ||
      Number(plan.issuedQty ?? 0) > 0 ||
      Number(plan.returnedQty ?? 0) > 0
    ) {
      throw new BadRequestException(
        "Không thể xóa kế hoạch vật tư đã phát sinh giao dịch nhập/xuất/hoàn kho",
      );
    }

    const siteLocation = await (this.prisma as any).stockLocation.findUnique({
      where: { projectId },
      select: { id: true },
    });
    if (siteLocation) {
      const bal = await (this.prisma as any).stockBalance.findUnique({
        where: {
          locationId_materialId: {
            locationId: siteLocation.id,
            materialId: plan.materialId,
          },
        },
        select: { qtyOnHand: true },
      });
      if (Number(bal?.qtyOnHand ?? 0) > 0) {
        throw new BadRequestException(
          "Không thể xóa kế hoạch vật tư khi vẫn còn tồn kho thực tế",
        );
      }
    }

    const nonCancelledTxCount = await (
      this.prisma as any
    ).materialTransactionItem.count({
      where: {
        materialId: plan.materialId,
        transaction: {
          projectId,
          status: { in: ["DRAFT", "APPROVED", "POSTED"] },
        },
      },
    });
    if (nonCancelledTxCount > 0) {
      throw new BadRequestException(
        "Không thể xóa kế hoạch vật tư đang có phiếu vật tư chưa hủy tham chiếu",
      );
    }

    await (this.prisma as any).projectMaterialPlan.delete({
      where: { id: planId },
    });
    return { deleted: true, id: planId };
  }

  // =========================================================================
  // MATERIAL TRANSACTIONS (LIST, CREATE, POST, CANCEL)
  // =========================================================================

  public async listTransactions(
    projectId: number,
    query: MaterialTransactionListQuery = {},
    actorUserId?: number,
  ): Promise<MaterialTransactionListData> {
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
      pageSize > 100
    ) {
      throw new BadRequestException(
        "Page must be a positive integer and pageSize must be from 1 to 100",
      );
    }
    if (
      query.type !== undefined &&
      !MATERIAL_TX_TYPES.includes(query.type)
    ) {
      throw new BadRequestException("Invalid transaction type");
    }
    if (
      query.status !== undefined &&
      !MATERIAL_TX_STATUSES.includes(query.status)
    ) {
      throw new BadRequestException("Invalid transaction status");
    }
    if (query.milestoneId !== undefined) {
      this.assertPositiveInt(query.milestoneId, "milestoneId");
    }

    const where: Record<string, unknown> = {
      projectId,
      ...(query.type !== undefined ? { type: query.type } : {}),
      ...(query.status !== undefined ? { status: query.status } : {}),
      ...(query.milestoneId !== undefined
        ? { milestoneId: query.milestoneId }
        : {}),
    };

    const [rows, total, approvalThreshold] = await Promise.all([
      (this.prisma as any).materialTransaction.findMany({
        where,
        skip: (page - 1) * pageSize,
        take: pageSize,
        orderBy: [{ transactionDate: "desc" }, { id: "desc" }],
        include: {
          location: { select: { code: true, name: true } },
          supplier: { select: { name: true } },
          milestone: { select: { code: true, title: true } },
          allocation: { select: { name: true } },
          items: {
            orderBy: { id: "asc" },
            include: {
              material: { select: { code: true, name: true, unit: true } },
            },
          },
        },
      }),
      (this.prisma as any).materialTransaction.count({ where }),
      this.getProjectApprovalThreshold(projectId),
    ]);

    return {
      items: rows.map((r: any) => this.toTransactionData(r, approvalThreshold)),
      total,
      page,
      pageSize,
    };
  }

  private async loadFullTransaction(txId: number, db: any = this.prisma) {
    const row = await db.materialTransaction.findUnique({
      where: { id: txId },
      include: {
        location: { select: { id: true, code: true, name: true, type: true } },
        supplier: { select: { id: true, name: true } },
        milestone: { select: { id: true, code: true, title: true } },
        allocation: { select: { id: true, name: true } },
        items: {
          orderBy: { id: "asc" },
          include: {
            material: {
              select: {
                id: true,
                code: true,
                name: true,
                unit: true,
                referencePrice: true,
                defaultBudgetCategoryCode: true,
              },
            },
          },
        },
      },
    });
    if (!row) {
      throw new NotFoundException("Material transaction not found");
    }
    return row;
  }

  private async executePostInTx(
    db: any,
    txRecord: any,
    actor: AuthzActor,
  ): Promise<any> {
    const actorUserId = actor.userId;
    if (txRecord.status !== "DRAFT" && txRecord.status !== "APPROVED") {
      throw new BadRequestException(
        "Chỉ có thể ghi sổ (POST) phiếu ở trạng thái DRAFT hoặc APPROVED",
      );
    }
    const items: any[] = Array.isArray(txRecord.items) ? txRecord.items : [];
    if (items.length === 0) {
      throw new BadRequestException("Phiếu vật tư phải có ít nhất 1 dòng vật tư");
    }

    const costConfig = await db.projectCostConfig.findUnique({
      where: { projectId: txRecord.projectId },
      select: { materialCostPolicy: true, approvalRequiredAbove: true },
    });
    const policy: MaterialCostPolicy =
      costConfig?.materialCostPolicy ?? "ON_PURCHASE_DIRECT";
    const approvalRequiredAbove =
      costConfig?.approvalRequiredAbove != null
        ? round2(Number(costConfig.approvalRequiredAbove))
        : null;

    // Ensure ProjectMaterialPlan & StockBalance rows exist in deterministic materialId order,
    // then acquire FOR UPDATE locks before reading/updating balances and plans.
    const sortedMaterialIds = Array.from(
      new Set(items.map((it) => Number(it.materialId))),
    ).sort((a, b) => a - b);

    for (const materialId of sortedMaterialIds) {
      const sampleItem = items.find((it) => it.materialId === materialId);
      await db.projectMaterialPlan.upsert({
        where: {
          projectId_materialId: {
            projectId: txRecord.projectId,
            materialId,
          },
        },
        create: {
          projectId: txRecord.projectId,
          materialId,
          milestoneId: txRecord.milestoneId ?? null,
          allocationId: txRecord.allocationId ?? null,
          plannedQty: 0,
          plannedUnitPrice: round2(
            Number(sampleItem?.material?.referencePrice ?? sampleItem?.unitCost ?? 0),
          ),
        },
        update: {},
      });
      const existingBal = await db.stockBalance.findUnique({
        where: {
          locationId_materialId: {
            locationId: txRecord.locationId,
            materialId,
          },
        },
        select: { id: true },
      });
      if (!existingBal) {
        await db.stockBalance.create({
          data: {
            locationId: txRecord.locationId,
            materialId,
            qtyOnHand: 0,
            avgUnitCost: 0,
          },
        });
      }
    }

    await this.lockInventoryRowsInOrder(
      db,
      txRecord.projectId,
      txRecord.locationId,
      sortedMaterialIds,
    );

    const planCache = new Map<number, any>();
    for (const materialId of sortedMaterialIds) {
      const plan = await db.projectMaterialPlan.findUnique({
        where: {
          projectId_materialId: {
            projectId: txRecord.projectId,
            materialId,
          },
        },
      });
      planCache.set(materialId, plan);
    }

    const getOrCreateBalance = async (materialId: number) => {
      const existing = await db.stockBalance.findUnique({
        where: {
          locationId_materialId: {
            locationId: txRecord.locationId,
            materialId,
          },
        },
      });
      if (existing) return existing;
      return db.stockBalance.create({
        data: {
          locationId: txRecord.locationId,
          materialId,
          qtyOnHand: 0,
          avgUnitCost: 0,
        },
      });
    };

    // Pre-compute net amount for P0.3 approval threshold check before mutating transaction/stock state.
    const txType: MaterialTxType = txRecord.type;
    let precheckNetAmount = 0;
    if (txType === "PURCHASE_IMPORT") {
      const preCalc = computePurchaseLandedCosts({
        items: items.map((it) => ({
          quantity: round4(Number(it.quantity ?? 0)),
          unitCost: round2(Number(it.unitCost ?? 0)),
        })),
        vatPct: round2(Number(txRecord.vatPct ?? 0)),
        freightCost: round2(Number(txRecord.freightCost ?? 0)),
      });
      precheckNetAmount = preCalc.netTotal;
    } else if (txType === "SITE_ISSUE") {
      let acc = 0;
      for (const item of items) {
        const bal = await getOrCreateBalance(item.materialId);
        acc += round2(round4(Number(item.quantity ?? 0)) * round2(Number(bal.avgUnitCost ?? 0)));
      }
      precheckNetAmount = round2(acc);
    } else if (txType === "SITE_RETURN") {
      let acc = 0;
      for (const item of items) {
        const bal = await getOrCreateBalance(item.materialId);
        const plan = planCache.get(item.materialId);
        const rawCost = round2(Number(item.unitCost ?? 0));
        const balAvg = round2(Number(bal.avgUnitCost ?? 0));
        const planPrice = round2(Number(plan?.plannedUnitPrice ?? 0));
        const unitCost = rawCost > 0 ? rawCost : balAvg > 0 ? balAvg : planPrice;
        acc += round2(round4(Number(item.quantity ?? 0)) * unitCost);
      }
      precheckNetAmount = round2(acc);
    } else if (txType === "ADJUSTMENT") {
      let acc = 0;
      for (const item of items) {
        const bal = await getOrCreateBalance(item.materialId);
        const rawCost = round2(Number(item.unitCost ?? 0));
        const unitCost = rawCost > 0 ? rawCost : round2(Number(bal.avgUnitCost ?? 0));
        acc += round2(round4(Number(item.quantity ?? 0)) * unitCost);
      }
      precheckNetAmount = Math.abs(round2(acc));
    }

    assertDirectorApprovalIfRequired({
      approvalRequiredAbove,
      netAmount: precheckNetAmount,
      actor,
      message:
        "Phiếu vật tư vượt ngưỡng phê duyệt — yêu cầu quyền Giám đốc (ADMIN) để ghi sổ (POST)",
    });

    const now = new Date();
    const claimed = await db.materialTransaction.updateMany({
      where: {
        id: txRecord.id,
        status: { in: ["DRAFT", "APPROVED"] },
      },
      data: {
        status: "POSTED",
        postedAt: now,
        approvedBy: actorUserId,
      },
    });
    if (claimed.count !== 1) {
      throw new BadRequestException(
        "Chỉ có thể ghi sổ (POST) phiếu ở trạng thái DRAFT hoặc APPROVED",
      );
    }

    let subtotalAmount = 0;
    let vatAmount = 0;
    let totalAmount = 0;

    if (txType === "PURCHASE_IMPORT") {
      const vatPct = round2(Number(txRecord.vatPct ?? 0));
      const freightCost = round2(Number(txRecord.freightCost ?? 0));
      const purchaseCalc = computePurchaseLandedCosts({
        items: items.map((it) => ({
          quantity: round4(Number(it.quantity ?? 0)),
          unitCost: round2(Number(it.unitCost ?? 0)),
        })),
        vatPct,
        freightCost,
      });
      subtotalAmount = purchaseCalc.subtotalAmount;
      vatAmount = purchaseCalc.vatAmount;
      totalAmount = purchaseCalc.totalAmount;

      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const qty = round4(Number(item.quantity ?? 0));
        const unitCost = round2(Number(item.unitCost ?? 0));
        const lineTotal = purchaseCalc.lineTotals[i];
        const landedUnitCost = purchaseCalc.landedUnitCosts[i];

        await db.materialTransactionItem.update({
          where: { id: item.id },
          data: { unitCost, lineTotal },
        });

        // ON_PURCHASE_DIRECT delivers straight to site consumption without inflating warehouse qtyOnHand
        if (policy === "ON_SITE_ISSUE") {
          const bal = await getOrCreateBalance(item.materialId);
          const { newQty, newAvgUnitCost } = computeMovingWeightedAverage(
            round4(Number(bal.qtyOnHand ?? 0)),
            round2(Number(bal.avgUnitCost ?? 0)),
            qty,
            landedUnitCost,
          );
          await db.stockBalance.update({
            where: { id: bal.id },
            data: { qtyOnHand: newQty, avgUnitCost: newAvgUnitCost },
          });
        }

        const plan = planCache.get(item.materialId);
        const nextPurchased = round4(Number(plan.purchasedQty ?? 0) + qty);
        const nextIssued =
          policy === "ON_PURCHASE_DIRECT"
            ? round4(Number(plan.issuedQty ?? 0) + qty)
            : round4(Number(plan.issuedQty ?? 0));
        const updatedPlan = await db.projectMaterialPlan.update({
          where: { id: plan.id },
          data: {
            purchasedQty: nextPurchased,
            ...(policy === "ON_PURCHASE_DIRECT"
              ? { issuedQty: nextIssued }
              : {}),
          },
        });
        planCache.set(item.materialId, updatedPlan);
      }

      if (policy === "ON_PURCHASE_DIRECT") {
        const allocationId = await this.resolveExpenseAllocationId(
          txRecord.projectId,
          txRecord.allocationId,
          items[0]?.material?.defaultBudgetCategoryCode,
          db,
        );
        // P0.2: Post pre-VAT netTotal as expense amount/subtotalNet; store purchase vatAmount separately.
        const expenseNetAmount = purchaseCalc.netTotal;
        await db.projectExpense.upsert({
          where: {
            sourceType_sourceRefId_entryType: {
              sourceType: "MATERIAL_PURCHASE",
              sourceRefId: txRecord.id,
              entryType: "NORMAL",
            },
          },
          create: {
            projectId: txRecord.projectId,
            allocationId,
            milestoneId: txRecord.milestoneId ?? null,
            amount: expenseNetAmount,
            subtotalNet: expenseNetAmount,
            vatAmount,
            status: "PAID",
            entryType: "NORMAL",
            spentDate: txRecord.transactionDate,
            vendor: txRecord.supplier?.name ?? null,
            description: `Nhập vật tư ${txRecord.code}`,
            receiptFileId: txRecord.invoiceFileId ?? null,
            sourceType: "MATERIAL_PURCHASE",
            sourceRefId: txRecord.id,
            isAutoGenerated: true,
            createdBy: actorUserId,
          },
          update: {
            allocationId,
            milestoneId: txRecord.milestoneId ?? null,
            amount: expenseNetAmount,
            subtotalNet: expenseNetAmount,
            vatAmount,
            status: "PAID",
            spentDate: txRecord.transactionDate,
            vendor: txRecord.supplier?.name ?? null,
            description: `Nhập vật tư ${txRecord.code}`,
            receiptFileId: txRecord.invoiceFileId ?? null,
            isAutoGenerated: true,
          },
        });

        // Persist direct-purchase weighted avgUnitCost on StockBalance without inflating qtyOnHand
        // so consumedValue reflects actual pre-VAT landed purchase cost under ON_PURCHASE_DIRECT
        const uniqueDirectMaterialIds = Array.from(
          new Set(items.map((it) => it.materialId)),
        );
        for (const materialId of uniqueDirectMaterialIds) {
          const bal = await getOrCreateBalance(materialId);
          const currentQty = round4(Number(bal.qtyOnHand ?? 0));
          if (currentQty <= 0) {
            const directAvg = await this.recomputeStockAvgUnitCost(
              db,
              txRecord.locationId,
              materialId,
              0,
            );
            await db.stockBalance.update({
              where: { id: bal.id },
              data: { avgUnitCost: directAvg },
            });
          }
        }
      }
    } else if (txType === "SITE_ISSUE") {
      // Pre-validate aggregated stock across all items in this transaction
      const neededByMaterial = new Map<
        number,
        { qty: number; material: any }
      >();
      for (const item of items) {
        const prev = neededByMaterial.get(item.materialId) ?? {
          qty: 0,
          material: item.material,
        };
        prev.qty = round4(prev.qty + round4(Number(item.quantity ?? 0)));
        neededByMaterial.set(item.materialId, prev);
      }

      for (const [materialId, req] of neededByMaterial.entries()) {
        const bal = await getOrCreateBalance(materialId);
        const available = round4(Number(bal.qtyOnHand ?? 0));
        if (available < req.qty) {
          const matName = req.material?.name || `#${materialId}`;
          const matUnit = req.material?.unit || "";
          throw new BadRequestException(
            `Không đủ tồn kho cho vật tư "${matName}": tồn hiện tại ${available}${matUnit ? ` ${matUnit}` : ""}, yêu cầu xuất ${req.qty}${matUnit ? ` ${matUnit}` : ""}`,
          );
        }
      }

      let acc = 0;
      for (const item of items) {
        const qty = round4(Number(item.quantity ?? 0));
        const bal = await getOrCreateBalance(item.materialId);
        const avgCost = round2(Number(bal.avgUnitCost ?? 0));
        const lineTotal = round2(qty * avgCost);
        acc += lineTotal;

        await db.materialTransactionItem.update({
          where: { id: item.id },
          data: { unitCost: avgCost, lineTotal },
        });

        const dec = await db.stockBalance.updateMany({
          where: { id: bal.id, qtyOnHand: { gte: qty } },
          data: { qtyOnHand: { decrement: qty } },
        });
        if (dec.count !== 1) {
          const matName = item.material?.name || `#${item.materialId}`;
          throw new BadRequestException(
            `Không đủ tồn kho cho vật tư "${matName}" để xuất ${qty}`,
          );
        }

        const plan = planCache.get(item.materialId);
        const updatedPlan = await db.projectMaterialPlan.update({
          where: { id: plan.id },
          data: { issuedQty: round4(Number(plan.issuedQty ?? 0) + qty) },
        });
        planCache.set(item.materialId, updatedPlan);
      }

      subtotalAmount = round2(acc);
      totalAmount = subtotalAmount;

      if (policy === "ON_SITE_ISSUE") {
        const allocationId = await this.resolveExpenseAllocationId(
          txRecord.projectId,
          txRecord.allocationId,
          items[0]?.material?.defaultBudgetCategoryCode,
          db,
        );
        await db.projectExpense.upsert({
          where: {
            sourceType_sourceRefId_entryType: {
              sourceType: "MATERIAL_ISSUE",
              sourceRefId: txRecord.id,
              entryType: "NORMAL",
            },
          },
          create: {
            projectId: txRecord.projectId,
            allocationId,
            milestoneId: txRecord.milestoneId ?? null,
            amount: totalAmount,
            subtotalNet: totalAmount,
            vatAmount: 0,
            status: "PAID",
            entryType: "NORMAL",
            spentDate: txRecord.transactionDate,
            vendor: null,
            description: `Xuất thi công ${txRecord.code}`,
            receiptFileId: txRecord.invoiceFileId ?? null,
            sourceType: "MATERIAL_ISSUE",
            sourceRefId: txRecord.id,
            isAutoGenerated: true,
            createdBy: actorUserId,
          },
          update: {
            allocationId,
            milestoneId: txRecord.milestoneId ?? null,
            amount: totalAmount,
            subtotalNet: totalAmount,
            vatAmount: 0,
            status: "PAID",
            spentDate: txRecord.transactionDate,
            description: `Xuất thi công ${txRecord.code}`,
            receiptFileId: txRecord.invoiceFileId ?? null,
            isAutoGenerated: true,
          },
        });
      }
    } else if (txType === "SITE_RETURN") {
      // Over-return guard: returnedQty + qty must never exceed issuedQty
      const returnByMaterial = new Map<
        number,
        { qty: number; material: any }
      >();
      for (const item of items) {
        const prev = returnByMaterial.get(item.materialId) ?? {
          qty: 0,
          material: item.material,
        };
        prev.qty = round4(prev.qty + round4(Number(item.quantity ?? 0)));
        returnByMaterial.set(item.materialId, prev);
      }

      for (const [materialId, req] of returnByMaterial.entries()) {
        const plan = planCache.get(materialId);
        const issuedQty = round4(Number(plan?.issuedQty ?? 0));
        const returnedQty = round4(Number(plan?.returnedQty ?? 0));
        if (round4(returnedQty + req.qty) > issuedQty) {
          const matName = req.material?.name || `#${materialId}`;
          throw new BadRequestException(
            `Không thể hoàn kho vật tư "${matName}" vượt quá số lượng đã xuất công trường (đã xuất ${issuedQty}, đã hoàn ${returnedQty}, yêu cầu hoàn thêm ${req.qty})`,
          );
        }
      }

      let acc = 0;
      for (const item of items) {
        const qty = round4(Number(item.quantity ?? 0));
        const bal = await getOrCreateBalance(item.materialId);
        const plan = planCache.get(item.materialId);
        const rawCost = round2(Number(item.unitCost ?? 0));
        const balAvg = round2(Number(bal.avgUnitCost ?? 0));
        const planPrice = round2(Number(plan.plannedUnitPrice ?? 0));
        const resolvedUnitCost =
          rawCost > 0 ? rawCost : balAvg > 0 ? balAvg : planPrice;
        const lineTotal = round2(qty * resolvedUnitCost);
        acc += lineTotal;

        await db.materialTransactionItem.update({
          where: { id: item.id },
          data: { unitCost: resolvedUnitCost, lineTotal },
        });

        const { newQty, newAvgUnitCost } = computeMovingWeightedAverage(
          round4(Number(bal.qtyOnHand ?? 0)),
          balAvg,
          qty,
          resolvedUnitCost,
        );
        await db.stockBalance.update({
          where: { id: bal.id },
          data: { qtyOnHand: newQty, avgUnitCost: newAvgUnitCost },
        });

        const updatedPlan = await db.projectMaterialPlan.update({
          where: { id: plan.id },
          data: { returnedQty: round4(Number(plan.returnedQty ?? 0) + qty) },
        });
        planCache.set(item.materialId, updatedPlan);
      }

      subtotalAmount = round2(acc);
      totalAmount = subtotalAmount;

      // Under ON_PURCHASE_DIRECT, returning unused material to stock does not create a negative expense credit
      if (policy === "ON_SITE_ISSUE") {
        const allocationId = await this.resolveExpenseAllocationId(
          txRecord.projectId,
          txRecord.allocationId,
          items[0]?.material?.defaultBudgetCategoryCode,
          db,
        );
        const creditAmount = totalAmount > 0 ? round2(-totalAmount) : 0;
        await db.projectExpense.upsert({
          where: {
            sourceType_sourceRefId_entryType: {
              sourceType: "MATERIAL_ISSUE",
              sourceRefId: txRecord.id,
              entryType: "NORMAL",
            },
          },
          create: {
            projectId: txRecord.projectId,
            allocationId,
            milestoneId: txRecord.milestoneId ?? null,
            amount: creditAmount,
            subtotalNet: creditAmount,
            vatAmount: 0,
            status: "PAID",
            entryType: "NORMAL",
            spentDate: txRecord.transactionDate,
            vendor: null,
            description: `Hoàn kho vật tư ${txRecord.code}`,
            receiptFileId: txRecord.invoiceFileId ?? null,
            sourceType: "MATERIAL_ISSUE",
            sourceRefId: txRecord.id,
            isAutoGenerated: true,
            createdBy: actorUserId,
          },
          update: {
            allocationId,
            milestoneId: txRecord.milestoneId ?? null,
            amount: creditAmount,
            subtotalNet: creditAmount,
            vatAmount: 0,
            status: "PAID",
            spentDate: txRecord.transactionDate,
            description: `Hoàn kho vật tư ${txRecord.code}`,
            receiptFileId: txRecord.invoiceFileId ?? null,
            isAutoGenerated: true,
          },
        });
      }
    } else if (txType === "ADJUSTMENT") {
      let acc = 0;
      for (const item of items) {
        const qty = round4(Number(item.quantity ?? 0));
        if (qty === 0) {
          throw new BadRequestException(
            "Adjustment item quantity must be non-zero",
          );
        }
        const bal = await getOrCreateBalance(item.materialId);
        const oldQty = round4(Number(bal.qtyOnHand ?? 0));
        const oldAvg = round2(Number(bal.avgUnitCost ?? 0));
        const nextQty = round4(oldQty + qty);
        if (nextQty < 0) {
          const matName = item.material?.name || `#${item.materialId}`;
          throw new BadRequestException(
            `Không thể điều chỉnh giảm âm tồn kho cho vật tư "${matName}" (tồn hiện tại ${oldQty}, điều chỉnh ${qty})`,
          );
        }

        const rawCost = round2(Number(item.unitCost ?? 0));
        const unitCost = rawCost > 0 ? rawCost : oldAvg;
        const lineTotal = round2(qty * unitCost);
        acc += lineTotal;

        await db.materialTransactionItem.update({
          where: { id: item.id },
          data: { unitCost, lineTotal },
        });

        const nextAvg =
          nextQty <= 0
            ? 0
            : qty > 0
              ? computeMovingWeightedAverage(oldQty, oldAvg, qty, unitCost)
                  .newAvgUnitCost
              : oldAvg;
        await db.stockBalance.update({
          where: { id: bal.id },
          data: { qtyOnHand: nextQty, avgUnitCost: nextAvg },
        });
      }

      subtotalAmount = round2(acc);
      totalAmount = subtotalAmount;

      // P0.5: Stock loss (qty < 0 -> subtotalAmount < 0) posts positive expense; stock gain posts credit.
      const expenseVariance = round2(-subtotalAmount);
      if (expenseVariance !== 0) {
        const allocationId = await this.resolveExpenseAllocationId(
          txRecord.projectId,
          txRecord.allocationId,
          items[0]?.material?.defaultBudgetCategoryCode,
          db,
        );
        await db.projectExpense.upsert({
          where: {
            sourceType_sourceRefId_entryType: {
              sourceType: "MATERIAL_ADJUSTMENT",
              sourceRefId: txRecord.id,
              entryType: "NORMAL",
            },
          },
          create: {
            projectId: txRecord.projectId,
            allocationId,
            milestoneId: txRecord.milestoneId ?? null,
            amount: expenseVariance,
            subtotalNet: expenseVariance,
            vatAmount: 0,
            status: "PAID",
            entryType: "NORMAL",
            spentDate: txRecord.transactionDate,
            vendor: null,
            description: `Điều chỉnh tồn kho ${txRecord.code}`,
            receiptFileId: txRecord.invoiceFileId ?? null,
            sourceType: "MATERIAL_ADJUSTMENT",
            sourceRefId: txRecord.id,
            isAutoGenerated: true,
            createdBy: actorUserId,
          },
          update: {
            allocationId,
            milestoneId: txRecord.milestoneId ?? null,
            amount: expenseVariance,
            subtotalNet: expenseVariance,
            vatAmount: 0,
            status: "PAID",
            spentDate: txRecord.transactionDate,
            description: `Điều chỉnh tồn kho ${txRecord.code}`,
            receiptFileId: txRecord.invoiceFileId ?? null,
            isAutoGenerated: true,
          },
        });
      }
    }

    await db.materialTransaction.update({
      where: { id: txRecord.id },
      data: {
        vatAmount,
        subtotalAmount,
        totalAmount,
      },
    });

    await writeFinancialAuditLog(db, {
      projectId: txRecord.projectId,
      entityType: "MATERIAL_TRANSACTION",
      entityId: txRecord.id,
      action: "POST",
      actorId: actorUserId,
      beforeJson: { status: txRecord.status, code: txRecord.code, type: txType },
      afterJson: {
        status: "POSTED",
        code: txRecord.code,
        type: txType,
        subtotalAmount,
        vatAmount,
        totalAmount,
      },
    });

    return this.loadFullTransaction(txRecord.id, db);
  }

  public async createTransaction(
    projectId: number,
    data: CreateMaterialTransactionData,
    actorUserId?: number,
  ): Promise<MaterialTransactionData> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(projectId, "Project ID");
    const postImmediately = Boolean(data?.postImmediately);
    if (postImmediately) {
      await this.authz.assertProjectFinancialRole(
        actor,
        projectId,
        ["DIRECTOR", "PM", "ACCOUNTANT"],
        "Bạn không có quyền ghi sổ phiếu vật tư cho dự án này",
      );
    } else {
      await this.authz.assertProjectAccess(actor, projectId, "write");
    }

    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new BadRequestException("Transaction data is required");
    }
    if (!MATERIAL_TX_TYPES.includes(data.type)) {
      throw new BadRequestException("Invalid material transaction type");
    }

    const transactionDate = parseOptionalDate(
      data.transactionDate,
      "transactionDate",
    );
    if (!transactionDate) {
      throw new BadRequestException("transactionDate is required");
    }

    const vatPct =
      data.vatPct !== undefined
        ? (() => {
            const v = parseStrictNumber(data.vatPct, "vatPct");
            if (v < 0 || v > 100) {
              throw new BadRequestException("vatPct must be between 0 and 100");
            }
            return round2(v);
          })()
        : 0;
    const freightCost =
      data.freightCost !== undefined
        ? this.parseNonNegativeMoney(data.freightCost, "freightCost")
        : 0;

    if (!Array.isArray(data.items) || data.items.length === 0) {
      throw new BadRequestException(
        "Transaction must contain at least one material item",
      );
    }

    const normalizedItems = data.items.map((raw, idx) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new BadRequestException(`Item at index ${idx} is invalid`);
      }
      const materialId = this.assertPositiveInt(
        raw.materialId,
        `items[${idx}].materialId`,
      );
      const rawQty = parseStrictNumber(raw.quantity, `items[${idx}].quantity`);
      if (Math.abs(rawQty) > MAX_DECIMAL_14_4) {
        throw new BadRequestException(
          `items[${idx}].quantity must be within ${MAX_DECIMAL_14_4}`,
        );
      }
      const quantity = round4(rawQty);
      if (data.type === "ADJUSTMENT") {
        if (quantity === 0) {
          throw new BadRequestException(
            `items[${idx}].quantity must be non-zero for ADJUSTMENT`,
          );
        }
      } else if (quantity <= 0) {
        throw new BadRequestException(
          `items[${idx}].quantity must be greater than 0`,
        );
      }

      const unitCost =
        raw.unitCost !== undefined
          ? this.parseNonNegativeMoney(raw.unitCost, `items[${idx}].unitCost`)
          : 0;
      const note =
        this.parseOptionalString(raw.note, `items[${idx}].note`, 191) ?? null;

      return {
        materialId,
        quantity,
        unitCost,
        lineTotal: round2(quantity * unitCost),
        note,
      };
    });

    const supplierId =
      data.supplierId !== undefined && data.supplierId !== null
        ? this.assertPositiveInt(data.supplierId, "supplierId")
        : null;
    const milestoneId =
      data.milestoneId !== undefined && data.milestoneId !== null
        ? this.assertPositiveInt(data.milestoneId, "milestoneId")
        : null;
    const allocationId =
      data.allocationId !== undefined && data.allocationId !== null
        ? this.assertPositiveInt(data.allocationId, "allocationId")
        : null;
    const invoiceFileId =
      data.invoiceFileId !== undefined && data.invoiceFileId !== null
        ? this.assertPositiveInt(data.invoiceFileId, "invoiceFileId")
        : null;
    const note = this.parseOptionalString(data.note, "note") ?? null;

    let explicitCode: string | undefined;
    if (data.code !== undefined && data.code !== null) {
      if (typeof data.code !== "string") {
        throw new BadRequestException("Transaction code must be a string");
      }
      const trimmed = data.code.trim();
      if (trimmed.length > 80) {
        throw new BadRequestException(
          "Transaction code must be 1 to 80 characters",
        );
      }
      if (trimmed) {
        explicitCode = trimmed;
      }
    }

    try {
      const saved = await (this.prisma as any).$transaction(async (tx: any) => {
        // Validate materials exist
        const uniqueMaterialIds = Array.from(
          new Set(normalizedItems.map((i) => i.materialId)),
        );
        const existingMaterials = await tx.materialCatalog.findMany({
          where: { id: { in: uniqueMaterialIds } },
          select: { id: true },
        });
        if (existingMaterials.length !== uniqueMaterialIds.length) {
          throw new BadRequestException(
            "One or more materialId values do not exist in catalog",
          );
        }

        if (supplierId != null) {
          const sup = await tx.supplier.findUnique({
            where: { id: supplierId },
            select: { id: true },
          });
          if (!sup) {
            throw new BadRequestException("Supplier not found");
          }
        }

        if (milestoneId != null) {
          const ms = await tx.projectMilestone.findUnique({
            where: { id: milestoneId },
            select: { id: true, projectId: true },
          });
          if (!ms || ms.projectId !== projectId) {
            throw new BadRequestException(
              "Milestone must belong to this project",
            );
          }
        }

        if (allocationId != null) {
          const alloc = await tx.projectBudgetAllocation.findUnique({
            where: { id: allocationId },
            select: { id: true, projectId: true },
          });
          if (!alloc || alloc.projectId !== projectId) {
            throw new BadRequestException(
              "Budget allocation must belong to this project",
            );
          }
        }

        if (invoiceFileId != null) {
          await this.authz.assertProjectFileAccess(
            actor,
            projectId,
            invoiceFileId,
            tx,
            "Invoice file",
          );
        }

        let locationId: number;
        if (data.locationId !== undefined) {
          const requestedLocId = this.assertPositiveInt(
            data.locationId,
            "locationId",
          );
          const loc = await tx.stockLocation.findUnique({
            where: { id: requestedLocId },
            select: { id: true, projectId: true, type: true, isActive: true },
          });
          if (!loc) {
            throw new BadRequestException("Stock location not found");
          }
          if (loc.isActive === false) {
            throw new BadRequestException("Stock location is inactive");
          }
          if (loc.type === "PROJECT_SITE") {
            if (loc.projectId !== projectId) {
              throw new ForbiddenException(
                "Stock location belongs to another project",
              );
            }
          } else if (loc.type === "CENTRAL_WAREHOUSE") {
            const costConfig = await tx.projectCostConfig.findUnique({
              where: { projectId },
              select: { enableCentralWarehouse: true },
            });
            if (!costConfig?.enableCentralWarehouse) {
              throw new BadRequestException(
                "Central warehouse is not enabled for this project",
              );
            }
            await this.authz.assertProjectAccess(actor, projectId, "manage", tx);
          } else {
            throw new BadRequestException("Unsupported stock location type");
          }
          locationId = loc.id;
        } else {
          const siteLoc = await this.ensureProjectSiteLocation(projectId, tx);
          locationId = siteLoc.id;
        }

        const code =
          explicitCode ??
          (await this.generateTransactionCode(projectId, data.type, tx));

        let subtotalAmount = round2(
          normalizedItems.reduce((sum, it) => sum + it.lineTotal, 0),
        );
        let vatAmount = 0;
        let totalAmount = subtotalAmount;
        if (data.type === "PURCHASE_IMPORT") {
          const calc = computePurchaseLandedCosts({
            items: normalizedItems,
            vatPct,
            freightCost,
          });
          subtotalAmount = calc.subtotalAmount;
          vatAmount = calc.vatAmount;
          totalAmount = calc.totalAmount;
        }

        const created = await tx.materialTransaction.create({
          data: {
            code,
            type: data.type,
            status: "DRAFT",
            projectId,
            locationId,
            supplierId,
            milestoneId,
            allocationId,
            transactionDate,
            vatPct,
            vatAmount,
            freightCost,
            subtotalAmount,
            totalAmount,
            invoiceFileId,
            note,
            createdBy: actor.userId,
            items: {
              create: normalizedItems.map((it) => ({
                materialId: it.materialId,
                quantity: it.quantity,
                unitCost: it.unitCost,
                lineTotal: it.lineTotal,
                note: it.note,
              })),
            },
          },
        });

        const fullDraft = await this.loadFullTransaction(created.id, tx);
        if (postImmediately) {
          return this.executePostInTx(tx, fullDraft, actor);
        }
        return fullDraft;
      });

      const approvalThreshold = await this.getProjectApprovalThreshold(projectId);
      return this.toTransactionData(saved, approvalThreshold);
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        throw new ConflictException("Material transaction code already exists");
      }
      throw error;
    }
  }

  public async postTransaction(
    txId: number,
    actorUserId?: number,
    afterInTx?: (tx: any) => Promise<void>,
  ): Promise<MaterialTransactionData> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(txId, "Transaction ID");

    const existing = await this.loadFullTransaction(txId);
    await this.authz.assertProjectFinancialRole(
      actor,
      existing.projectId,
      ["DIRECTOR", "PM", "ACCOUNTANT"],
      "Bạn không có quyền ghi sổ phiếu vật tư của dự án này",
    );

    const posted = await (this.prisma as any).$transaction(async (tx: any) => {
      const fresh = await this.loadFullTransaction(txId, tx);
      const res = await this.executePostInTx(tx, fresh, actor);
      if (afterInTx) await afterInTx(tx);
      return res;
    });
    const approvalThreshold = await this.getProjectApprovalThreshold(
      existing.projectId,
    );
    return this.toTransactionData(posted, approvalThreshold);
  }

  public async cancelTransaction(
    txId: number,
    actorUserId?: number,
    afterInTx?: (tx: any) => Promise<void>,
  ): Promise<MaterialTransactionData> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(txId, "Transaction ID");

    const existing = await this.loadFullTransaction(txId);
    await this.authz.assertProjectFinancialRole(
      actor,
      existing.projectId,
      ["DIRECTOR", "PM", "ACCOUNTANT"],
      "Bạn không có quyền hủy phiếu vật tư của dự án này",
    );

    if (existing.status === "CANCELLED") {
      throw new BadRequestException("Phiếu vật tư đã được hủy trước đó");
    }

    const cancelled = await (this.prisma as any).$transaction(
      async (tx: any) => {
        const fresh = await this.loadFullTransaction(txId, tx);
        if (fresh.status === "CANCELLED") {
          throw new BadRequestException("Phiếu vật tư đã được hủy trước đó");
        }

        const currentStatus = fresh.status;
        if (currentStatus === "POSTED") {
          const approvalThreshold = await this.getProjectApprovalThreshold(
            fresh.projectId,
            tx,
          );
          const subtotalAmount = round2(Number(fresh.subtotalAmount ?? 0));
          const freightCost = round2(Number(fresh.freightCost ?? 0));
          const txNetAmount =
            fresh.type === "PURCHASE_IMPORT"
              ? round2(subtotalAmount + freightCost)
              : subtotalAmount;
          assertDirectorApprovalIfRequired({
            approvalRequiredAbove: approvalThreshold,
            netAmount: txNetAmount,
            actor,
            message:
              "Phiếu vật tư đã ghi sổ vượt ngưỡng phê duyệt — yêu cầu quyền Giám đốc (ADMIN) để hủy phiếu",
          });
        }
        const items: any[] = Array.isArray(fresh.items) ? fresh.items : [];
        if (currentStatus === "POSTED" && items.length > 0) {
          await this.lockInventoryRowsInOrder(
            tx,
            fresh.projectId,
            fresh.locationId,
            items.map((it) => Number(it.materialId)),
          );
        }

        const claimed = await tx.materialTransaction.updateMany({
          where: { id: txId, status: currentStatus },
          data: { status: "CANCELLED" },
        });
        if (claimed.count !== 1) {
          throw new BadRequestException(
            "Trạng thái phiếu vật tư đã thay đổi, không thể hủy",
          );
        }

        if (currentStatus === "DRAFT" || currentStatus === "APPROVED") {
          await writeFinancialAuditLog(tx, {
            projectId: fresh.projectId,
            entityType: "MATERIAL_TRANSACTION",
            entityId: fresh.id,
            action: "CANCEL",
            actorId: actor.userId,
            beforeJson: { status: currentStatus, code: fresh.code },
            afterJson: { status: "CANCELLED", code: fresh.code },
          });
          if (afterInTx) await afterInTx(tx);
          return this.loadFullTransaction(txId, tx);
        }

        // Reverse POSTED transaction
        const txType: MaterialTxType = fresh.type;

        // Check whether PURCHASE_IMPORT posted an ON_PURCHASE_DIRECT expense (never entered warehouse stock)
        const linkedExpenses: any[] = await tx.projectExpense.findMany({
          where: {
            sourceRefId: fresh.id,
            sourceType: {
              in: [
                "MATERIAL_PURCHASE",
                "MATERIAL_ISSUE",
                "MATERIAL_ADJUSTMENT",
              ],
            },
            isAutoGenerated: true,
            entryType: "NORMAL",
            status: { not: "VOIDED" },
          },
        });
        const hadDirectPurchaseExpense = linkedExpenses.some(
          (e) => e.sourceType === "MATERIAL_PURCHASE",
        );
        const isDirectPurchaseImport =
          txType === "PURCHASE_IMPORT" && hadDirectPurchaseExpense;

        // Guard against cancelling SITE_ISSUE or ON_PURCHASE_DIRECT PURCHASE_IMPORT when dependent SITE_RETURN exists
        if (txType === "SITE_ISSUE" || isDirectPurchaseImport) {
          const issuedReverseByMaterial = new Map<number, number>();
          for (const item of items) {
            const qty = round4(Number(item.quantity ?? 0));
            issuedReverseByMaterial.set(
              item.materialId,
              round4((issuedReverseByMaterial.get(item.materialId) ?? 0) + qty),
            );
          }
          for (const [materialId, reverseQty] of issuedReverseByMaterial.entries()) {
            const plan = await tx.projectMaterialPlan.findUnique({
              where: {
                projectId_materialId: {
                  projectId: fresh.projectId,
                  materialId,
                },
              },
            });
            if (
              plan &&
              round4(Number(plan.issuedQty ?? 0) - reverseQty) <
                round4(Number(plan.returnedQty ?? 0))
            ) {
              throw new BadRequestException(
                "Không thể hủy phiếu xuất/nhập vì đã có phiếu hoàn kho phụ thuộc — vui lòng hủy phiếu hoàn kho trước",
              );
            }
          }
        }

        if (!isDirectPurchaseImport) {
          // Aggregate net qty delta to reverse on StockBalance per material
          const balanceDeltaByMaterial = new Map<
            number,
            { delta: number; material: any; hasPositiveAdj: boolean }
          >();
          for (const item of items) {
            const qty = round4(Number(item.quantity ?? 0));
            const stockDelta =
              txType === "PURCHASE_IMPORT" || txType === "SITE_RETURN"
                ? -qty
                : txType === "SITE_ISSUE"
                  ? qty
                  : -qty; // ADJUSTMENT reversal
            const prev = balanceDeltaByMaterial.get(item.materialId) ?? {
              delta: 0,
              material: item.material,
              hasPositiveAdj: false,
            };
            prev.delta = round4(prev.delta + stockDelta);
            if (txType === "ADJUSTMENT" && qty > 0) {
              prev.hasPositiveAdj = true;
            }
            balanceDeltaByMaterial.set(item.materialId, prev);
          }

          // Validate reversal will not make qtyOnHand negative
          for (const [materialId, info] of balanceDeltaByMaterial.entries()) {
            if (info.delta < 0) {
              const bal = await tx.stockBalance.findUnique({
                where: {
                  locationId_materialId: {
                    locationId: fresh.locationId,
                    materialId,
                  },
                },
              });
              const currentQty = round4(Number(bal?.qtyOnHand ?? 0));
              if (round4(currentQty + info.delta) < 0) {
                const matName = info.material?.name || `#${materialId}`;
                throw new BadRequestException(
                  `Không thể hủy phiếu ${fresh.code} vì tồn kho "${matName}" hiện chỉ còn ${currentQty} (cần trừ ${Math.abs(info.delta)}) — vui lòng hủy hoặc hoàn các phiếu xuất liên quan trước`,
                );
              }
            }
          }

          // Apply stock balance reversals and deterministically replay chronological MWA avgUnitCost
          for (const [materialId, info] of balanceDeltaByMaterial.entries()) {
            const bal = await tx.stockBalance.findUnique({
              where: {
                locationId_materialId: {
                  locationId: fresh.locationId,
                  materialId,
                },
              },
            });
            if (bal) {
              const nextQty = round4(
                Math.max(0, Number(bal.qtyOnHand ?? 0) + info.delta),
              );
              const nextData: Record<string, unknown> = { qtyOnHand: nextQty };
              if (
                txType === "PURCHASE_IMPORT" ||
                txType === "SITE_RETURN" ||
                txType === "ADJUSTMENT" ||
                nextQty <= 0
              ) {
                nextData.avgUnitCost = await this.recomputeStockAvgUnitCost(
                  tx,
                  fresh.locationId,
                  materialId,
                  nextQty,
                );
              }
              await tx.stockBalance.update({
                where: { id: bal.id },
                data: nextData,
              });
            } else if (info.delta > 0) {
              const recomputedAvg = await this.recomputeStockAvgUnitCost(
                tx,
                fresh.locationId,
                materialId,
                info.delta,
              );
              await tx.stockBalance.create({
                data: {
                  locationId: fresh.locationId,
                  materialId,
                  qtyOnHand: info.delta,
                  avgUnitCost: recomputedAvg,
                },
              });
            }
          }
        }

        // Reverse ProjectMaterialPlan counters
        for (const item of items) {
          const qty = round4(Number(item.quantity ?? 0));
          const plan = await tx.projectMaterialPlan.findUnique({
            where: {
              projectId_materialId: {
                projectId: fresh.projectId,
                materialId: item.materialId,
              },
            },
          });
          if (!plan) continue;

          if (txType === "PURCHASE_IMPORT") {
            await tx.projectMaterialPlan.update({
              where: { id: plan.id },
              data: {
                purchasedQty: round4(
                  Math.max(0, Number(plan.purchasedQty ?? 0) - qty),
                ),
                ...(hadDirectPurchaseExpense
                  ? {
                      issuedQty: round4(
                        Math.max(0, Number(plan.issuedQty ?? 0) - qty),
                      ),
                    }
                  : {}),
              },
            });
          } else if (txType === "SITE_ISSUE") {
            await tx.projectMaterialPlan.update({
              where: { id: plan.id },
              data: {
                issuedQty: round4(
                  Math.max(0, Number(plan.issuedQty ?? 0) - qty),
                ),
              },
            });
          } else if (txType === "SITE_RETURN") {
            await tx.projectMaterialPlan.update({
              where: { id: plan.id },
              data: {
                returnedQty: round4(
                  Math.max(0, Number(plan.returnedQty ?? 0) - qty),
                ),
              },
            });
          }
        }

        // P0.1: Void linked auto-generated ProjectExpense rows & create REVERSAL contra-entries (no hard deletes).
        if (linkedExpenses.length > 0) {
          for (const exp of linkedExpenses) {
            await voidAndReverseExpenseInTx(
              tx,
              exp,
              actor.userId,
              `Hủy phiếu vật tư ${fresh.code}`,
            );
          }
        }

        await writeFinancialAuditLog(tx, {
          projectId: fresh.projectId,
          entityType: "MATERIAL_TRANSACTION",
          entityId: fresh.id,
          action: "CANCEL",
          actorId: actor.userId,
          beforeJson: {
            status: currentStatus,
            code: fresh.code,
            type: txType,
            subtotalAmount: round2(Number(fresh.subtotalAmount ?? 0)),
          },
          afterJson: {
            status: "CANCELLED",
            code: fresh.code,
            voidedExpenseIds: linkedExpenses.map((e) => e.id),
          },
        });

        // For cancelled ON_PURCHASE_DIRECT imports, recompute avgUnitCost from remaining direct imports when qtyOnHand === 0
        if (isDirectPurchaseImport) {
          const uniqueDirectMaterialIds = Array.from(
            new Set(items.map((it) => it.materialId)),
          );
          for (const materialId of uniqueDirectMaterialIds) {
            const bal = await tx.stockBalance.findUnique({
              where: {
                locationId_materialId: {
                  locationId: fresh.locationId,
                  materialId,
                },
              },
            });
            if (bal && round4(Number(bal.qtyOnHand ?? 0)) <= 0) {
              const recomputedAvg = await this.recomputeStockAvgUnitCost(
                tx,
                fresh.locationId,
                materialId,
                0,
              );
              await tx.stockBalance.update({
                where: { id: bal.id },
                data: { avgUnitCost: recomputedAvg },
              });
            }
          }
        }

        if (afterInTx) await afterInTx(tx);
        return this.loadFullTransaction(txId, tx);
      },
    );

    const approvalThreshold = await this.getProjectApprovalThreshold(
      existing.projectId,
    );
    return this.toTransactionData(cancelled, approvalThreshold);
  }
}
