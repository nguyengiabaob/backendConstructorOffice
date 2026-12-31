import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import ExcelJS from "exceljs";
import { PrismaService } from "../../../shared/Database/prisma.service";
import type { IFileService } from "../../IService/IFileService";
import type {
  ApplyQuotationBaselineData,
  ApplyQuotationBaselineResult,
  BaselineAllocationMode,
  BaselineBudgetBasis,
  CloneProjectQuotationData,
  CreateProjectQuotationData,
  CreateQuotationTemplateData,
  ExportQuotationExcelResult,
  ImportQuotationItemsData,
  MaterialCostPolicy,
  OverviewQuotationSummaryData,
  ProjectCostConfigData,
  ProjectProfileCode,
  ProjectQuotationDetail,
  ProjectQuotationSummary,
  QuotationCategoryBreakdownItem,
  QuotationItemData,
  QuotationItemInput,
  QuotationPricingMode,
  QuotationSectionData,
  QuotationSectionInput,
  QuotationStatus,
  QuotationTemplateData,
  QuotationTemplatePayload,
  UpdateProjectCostConfigData,
  UpdateProjectQuotationData,
} from "../../IService/IProjectQuotationService";
import { FILE_SERVICE } from "../../TokenServices/Project.Token";
import { ResourceAuthzService } from "../Auth/resource-authz.service";
import {
  assertDirectorApprovalIfRequired,
  needsDirectorApprovalForAmount,
  writeFinancialAuditLog,
} from "./financial-hardening.util";
import {
  generateDateStampedCode,
  MAX_DECIMAL_14_4,
  MAX_DECIMAL_18_2,
  parseOptionalDate,
  parseStrictNumber,
  parseStrictOptionalString,
  parseStrictPositiveInt,
} from "./project-overview.service";
import {
  BUILT_IN_QUOTATION_TEMPLATES,
  findBuiltInTemplate,
  getBudgetCategoryName,
  MATERIAL_COST_POLICIES,
  PROJECT_PROFILE_CODES,
  PROJECT_PROFILE_PRESETS,
  QUOTATION_PRICING_MODES,
  QUOTATION_STATUSES,
} from "./project-quotation.presets";

const MAX_INT32 = 2147483647;
const XLSX_MIME_TYPE =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

const PRICING_MODE_LABELS: Readonly<Record<QuotationPricingMode, string>> = {
  DETAILED_BREAKDOWN: "Dự toán chi tiết (Vật liệu + Nhân công + Máy TC)",
  UNIT_RATE: "Đơn giá trọn hạng mục",
  AREA_PACKAGE: "Trọn gói theo diện tích (m2)",
};

function getAllowedQuotationFromStatuses(
  nextStatus: QuotationStatus,
): QuotationStatus[] {
  if (nextStatus === "SENT") return ["DRAFT"];
  if (nextStatus === "APPROVED") return ["DRAFT", "SENT"];
  if (nextStatus === "REJECTED") return ["DRAFT", "SENT"];
  if (nextStatus === "DRAFT") return ["SENT", "REJECTED"];
  return [];
}

export function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function round1(value: number): number {
  return Math.round((value + Number.EPSILON) * 10) / 10;
}

function round4(value: number): number {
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

export interface ComputedQuotationItem {
  code: string | null;
  name: string;
  unit: string;
  quantity: number;
  areaFactor: number;
  materialUnitPrice: number;
  laborUnitPrice: number;
  machineUnitPrice: number;
  unitPrice: number;
  lineTotal: number;
  budgetCategoryCode: string | null;
  materialCatalogId: number | null;
  sortOrder: number;
  note: string | null;
}

export interface ComputedQuotationSection {
  code: string;
  title: string;
  pricingMode: QuotationPricingMode | null;
  milestoneId: number | null;
  budgetCategoryCode: string | null;
  sortOrder: number;
  sectionTotal: number;
  items: ComputedQuotationItem[];
}

export interface ComputedQuotationTotals {
  sections: ComputedQuotationSection[];
  directCostTotal: number;
  overheadAmount: number;
  contingencyAmount: number;
  costBaseWithOverhead: number;
  profitAmount: number;
  subtotalBeforeVat: number;
  vatAmount: number;
  grandTotal: number;
  categoryBreakdown: QuotationCategoryBreakdownItem[];
}

export function computeQuotationTotals(input: {
  pricingMode: QuotationPricingMode;
  overheadPct: number;
  contingencyPct: number;
  profitPct: number;
  vatPct: number;
  sections: ReadonlyArray<{
    code?: string;
    title: string;
    pricingMode?: QuotationPricingMode | null;
    milestoneId?: number | null;
    budgetCategoryCode?: string | null;
    sortOrder?: number;
    items?: ReadonlyArray<{
      code?: string | null;
      name: string;
      unit: string;
      quantity?: unknown;
      areaFactor?: unknown;
      materialUnitPrice?: unknown;
      laborUnitPrice?: unknown;
      machineUnitPrice?: unknown;
      unitPrice?: unknown;
      budgetCategoryCode?: string | null;
      materialCatalogId?: number | null;
      sortOrder?: number;
      note?: string | null;
    }>;
  }>;
}): ComputedQuotationTotals {
  const categoryTotals = new Map<string, number>();

  const sections: ComputedQuotationSection[] = input.sections.map(
    (section, sectionIndex) => {
      const effectiveMode: QuotationPricingMode =
        section.pricingMode ?? input.pricingMode;
      const sectionCategory = section.budgetCategoryCode?.trim() || null;

      let sectionTotalAcc = 0;
      const items: ComputedQuotationItem[] = (section.items ?? []).map(
        (item, itemIndex) => {
          const quantity = round4(Number(item.quantity ?? 0));
          const areaFactor = round4(
            item.areaFactor === undefined || item.areaFactor === null
              ? 1
              : Number(item.areaFactor),
          );
          const materialUnitPrice = round2(Number(item.materialUnitPrice ?? 0));
          const laborUnitPrice = round2(Number(item.laborUnitPrice ?? 0));
          const machineUnitPrice = round2(Number(item.machineUnitPrice ?? 0));
          const rawUnitPrice = round2(Number(item.unitPrice ?? 0));

          let effectiveUnitPrice: number;
          let lineTotal: number;

          if (effectiveMode === "DETAILED_BREAKDOWN") {
            effectiveUnitPrice = round2(
              materialUnitPrice + laborUnitPrice + machineUnitPrice,
            );
            lineTotal = round2(quantity * effectiveUnitPrice);
          } else if (effectiveMode === "AREA_PACKAGE") {
            effectiveUnitPrice = rawUnitPrice;
            lineTotal = round2(quantity * areaFactor * effectiveUnitPrice);
          } else {
            effectiveUnitPrice = rawUnitPrice;
            lineTotal = round2(quantity * effectiveUnitPrice);
          }

          sectionTotalAcc += lineTotal;

          const itemCategory = item.budgetCategoryCode?.trim() || null;
          const bucketCode = itemCategory || sectionCategory || "GENERAL";
          categoryTotals.set(
            bucketCode,
            round2((categoryTotals.get(bucketCode) ?? 0) + lineTotal),
          );

          return {
            code: item.code?.trim() || null,
            name: item.name.trim(),
            unit: item.unit.trim(),
            quantity,
            areaFactor,
            materialUnitPrice,
            laborUnitPrice,
            machineUnitPrice,
            unitPrice: effectiveUnitPrice,
            lineTotal,
            budgetCategoryCode: itemCategory,
            materialCatalogId: item.materialCatalogId ?? null,
            sortOrder:
              item.sortOrder !== undefined ? item.sortOrder : itemIndex + 1,
            note: item.note?.trim() || null,
          };
        },
      );

      const sectionTotal = round2(sectionTotalAcc);
      const sectionCode =
        (section.code ?? "").trim() ||
        String(sectionIndex + 1).padStart(2, "0");
      return {
        code: sectionCode,
        title: section.title.trim(),
        pricingMode: section.pricingMode ?? null,
        milestoneId: section.milestoneId ?? null,
        budgetCategoryCode: sectionCategory,
        sortOrder:
          section.sortOrder !== undefined ? section.sortOrder : sectionIndex + 1,
        sectionTotal,
        items,
      };
    },
  );

  const directCostTotal = round2(
    sections.reduce((sum, section) => sum + section.sectionTotal, 0),
  );
  const overheadAmount = round2(directCostTotal * (input.overheadPct / 100));
  const contingencyAmount = round2(
    directCostTotal * (input.contingencyPct / 100),
  );
  const costBaseWithOverhead = round2(
    directCostTotal + overheadAmount + contingencyAmount,
  );
  const profitAmount = round2(costBaseWithOverhead * (input.profitPct / 100));
  const subtotalBeforeVat = round2(costBaseWithOverhead + profitAmount);
  const vatAmount = round2(subtotalBeforeVat * (input.vatPct / 100));
  const grandTotal = round2(subtotalBeforeVat + vatAmount);

  const categoryBreakdown: QuotationCategoryBreakdownItem[] = Array.from(
    categoryTotals.entries(),
  ).map(([categoryCode, amount]) => ({
    categoryCode,
    name: getBudgetCategoryName(categoryCode),
    amount: round2(amount),
    pct: directCostTotal > 0 ? round1((amount / directCostTotal) * 100) : 0,
  }));

  return {
    sections,
    directCostTotal,
    overheadAmount,
    contingencyAmount,
    costBaseWithOverhead,
    profitAmount,
    subtotalBeforeVat,
    vatAmount,
    grandTotal,
    categoryBreakdown,
  };
}

export function buildDefaultCostConfigData(
  projectId: number,
  profileCode: ProjectProfileCode = "CUSTOM",
): ProjectCostConfigData {
  const preset = PROJECT_PROFILE_PRESETS[profileCode];
  return {
    id: null,
    projectId,
    profileCode: preset.profileCode,
    defaultPricingMode: preset.defaultPricingMode,
    materialCostPolicy: preset.materialCostPolicy,
    enableCentralWarehouse: preset.enableCentralWarehouse,
    enableDailyAttendance: preset.enableDailyAttendance,
    enableSubcontract: preset.enableSubcontract,
    enableSalaryAllocation: preset.enableSalaryAllocation,
    defaultOverheadPct: preset.defaultOverheadPct,
    defaultContingencyPct: preset.defaultContingencyPct,
    defaultProfitPct: preset.defaultProfitPct,
    defaultVatPct: preset.defaultVatPct,
    otNormalMultiplier: preset.otNormalMultiplier,
    otWeekendMultiplier: preset.otWeekendMultiplier,
    otHolidayMultiplier: preset.otHolidayMultiplier,
    approvalRequiredAbove: null,
    createdAt: null,
    updatedAt: null,
  };
}

export function mapCostConfigRow(row: any): ProjectCostConfigData {
  return {
    id: row.id,
    projectId: row.projectId,
    profileCode: row.profileCode,
    defaultPricingMode: row.defaultPricingMode,
    materialCostPolicy: row.materialCostPolicy,
    enableCentralWarehouse: Boolean(row.enableCentralWarehouse),
    enableDailyAttendance: Boolean(row.enableDailyAttendance),
    enableSubcontract: Boolean(row.enableSubcontract),
    enableSalaryAllocation: Boolean(row.enableSalaryAllocation),
    defaultOverheadPct: round2(Number(row.defaultOverheadPct ?? 0)),
    defaultContingencyPct: round2(Number(row.defaultContingencyPct ?? 0)),
    defaultProfitPct: round2(Number(row.defaultProfitPct ?? 0)),
    defaultVatPct: round2(Number(row.defaultVatPct ?? 8)),
    otNormalMultiplier: round2(Number(row.otNormalMultiplier ?? 1.5)),
    otWeekendMultiplier: round2(Number(row.otWeekendMultiplier ?? 2.0)),
    otHolidayMultiplier: round2(Number(row.otHolidayMultiplier ?? 3.0)),
    approvalRequiredAbove:
      row.approvalRequiredAbove != null
        ? round2(Number(row.approvalRequiredAbove))
        : null,
    createdAt: toIsoOrNull(row.createdAt),
    updatedAt: toIsoOrNull(row.updatedAt),
  };
}

export function computeQuotationOverviewSummary(
  quotations: ReadonlyArray<{
    id: number;
    code: string;
    version: number;
    status: string;
    grandTotal: unknown;
    updatedAt?: Date | string;
  }>,
  contractValue: number | null,
  totalBudget: number,
): OverviewQuotationSummaryData {
  const approved = quotations.filter((q) => q.status === "APPROVED");
  const sortedApproved = [...approved].sort((a, b) => {
    const tA = a.updatedAt ? new Date(a.updatedAt).getTime() : 0;
    const tB = b.updatedAt ? new Date(b.updatedAt).getTime() : 0;
    if (tB !== tA) return tB - tA;
    if (b.version !== a.version) return b.version - a.version;
    return b.id - a.id;
  });
  const latestApproved = sortedApproved[0] ?? null;

  const targetMargin =
    contractValue != null ? round2(contractValue - totalBudget) : null;
  const targetMarginPct =
    contractValue != null && contractValue > 0
      ? round1(((contractValue - totalBudget) / contractValue) * 100)
      : null;

  return {
    totalCount: quotations.length,
    approvedCount: approved.length,
    latestApprovedId: latestApproved ? latestApproved.id : null,
    latestApprovedCode: latestApproved ? latestApproved.code : null,
    latestApprovedGrandTotal: latestApproved
      ? round2(Number(latestApproved.grandTotal ?? 0))
      : null,
    targetMargin,
    targetMarginPct,
  };
}

export async function buildQuotationWorkbookBuffer(params: {
  project: {
    name: string;
    projectCode: string;
    location: string;
    currency: string;
  };
  quotation: ProjectQuotationDetail;
}): Promise<Buffer> {
  const { project, quotation } = params;
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Constructor Office";
  workbook.created = new Date();

  const sheet = workbook.addWorksheet("Báo giá", {
    views: [{ state: "frozen", ySplit: 9 }],
  });

  const effectiveModes = quotation.sections.map(
    (s) => s.pricingMode ?? quotation.pricingMode,
  );
  const hasDetailed =
    effectiveModes.length > 0
      ? effectiveModes.includes("DETAILED_BREAKDOWN")
      : quotation.pricingMode === "DETAILED_BREAKDOWN";
  const hasArea =
    effectiveModes.length > 0
      ? effectiveModes.includes("AREA_PACKAGE")
      : quotation.pricingMode === "AREA_PACKAGE";

  const tableLayout: "DETAILED_AREA" | "DETAILED" | "AREA" | "UNIT" =
    hasDetailed && hasArea
      ? "DETAILED_AREA"
      : hasDetailed
        ? "DETAILED"
        : hasArea
          ? "AREA"
          : "UNIT";

  const headers =
    tableLayout === "DETAILED_AREA"
      ? [
          "STT",
          "Mã hiệu",
          "Nội dung công việc",
          "ĐVT",
          "Khối lượng",
          "Hệ số",
          "ĐG Vật tư",
          "ĐG Nhân công",
          "ĐG Máy TC",
          "Đơn giá tổng",
          "Thành tiền",
          "Nhóm NS",
          "Ghi chú",
        ]
      : tableLayout === "DETAILED"
        ? [
            "STT",
            "Mã hiệu",
            "Nội dung công việc",
            "ĐVT",
            "Khối lượng",
            "ĐG Vật tư",
            "ĐG Nhân công",
            "ĐG Máy TC",
            "Đơn giá tổng",
            "Thành tiền",
            "Nhóm NS",
            "Ghi chú",
          ]
        : tableLayout === "AREA"
          ? [
              "STT",
              "Mã hiệu",
              "Hạng mục / Khu vực",
              "ĐVT",
              "Diện tích / KL",
              "Hệ số",
              "Đơn giá",
              "Thành tiền",
              "Nhóm NS",
              "Ghi chú",
            ]
          : [
              "STT",
              "Mã hiệu",
              "Nội dung công việc",
              "ĐVT",
              "Khối lượng",
              "Đơn giá",
              "Thành tiền",
              "Nhóm NS",
              "Ghi chú",
            ];

  const colCount = headers.length;
  const amountColIndex =
    tableLayout === "DETAILED_AREA"
      ? 11
      : tableLayout === "DETAILED"
        ? 10
        : tableLayout === "AREA"
          ? 8
          : 7;

  // Title banner
  sheet.mergeCells(1, 1, 1, colCount);
  const titleCell = sheet.getCell(1, 1);
  titleCell.value = `BẢNG BÁO GIÁ THI CÔNG XÂY DỰNG (${project.currency || "VND"})`;
  titleCell.font = { bold: true, size: 15, color: { argb: "FFFFFFFF" } };
  titleCell.fill = {
    type: "pattern",
    pattern: "solid",
    fgColor: { argb: "FF1E3A5F" },
  };
  titleCell.alignment = { vertical: "middle", horizontal: "center" };
  sheet.getRow(1).height = 30;

  // Metadata block
  const metaRows: Array<[string, string, string, string]> = [
    [
      "Dự án:",
      `${project.name} (${project.projectCode})`,
      "Mã báo giá:",
      `${quotation.code} (v${quotation.version})`,
    ],
    [
      "Địa điểm:",
      project.location || "",
      "Hình thức tính giá:",
      PRICING_MODE_LABELS[quotation.pricingMode],
    ],
    [
      "Tiêu đề báo giá:",
      quotation.title,
      "Trạng thái:",
      quotation.isVariationOrder
        ? `${quotation.status} (Phát sinh VO)`
        : quotation.status,
    ],
    [
      "Khách hàng:",
      [quotation.clientName, quotation.clientPhone].filter(Boolean).join(" - "),
      "Hiệu lực đến:",
      quotation.validUntil ? quotation.validUntil.slice(0, 10) : "",
    ],
    ["Địa chỉ KH:", quotation.clientAddress || "", "Ghi chú:", quotation.note || ""],
  ];

  const midCol = Math.max(4, Math.floor(colCount / 2) + 1);
  metaRows.forEach(([l1, v1, l2, v2], idx) => {
    const rowNum = idx + 3;
    sheet.getCell(rowNum, 1).value = l1;
    sheet.getCell(rowNum, 1).font = { bold: true, size: 10 };
    sheet.mergeCells(rowNum, 2, rowNum, midCol - 1);
    sheet.getCell(rowNum, 2).value = v1;

    sheet.getCell(rowNum, midCol).value = l2;
    sheet.getCell(rowNum, midCol).font = { bold: true, size: 10 };
    if (midCol + 1 <= colCount) {
      sheet.mergeCells(rowNum, midCol + 1, rowNum, colCount);
      sheet.getCell(rowNum, midCol + 1).value = v2;
    }
  });

  // Table header row (row 9)
  const headerRow = sheet.getRow(9);
  headers.forEach((label, idx) => {
    const cell = headerRow.getCell(idx + 1);
    cell.value = label;
    cell.font = { bold: true, size: 10, color: { argb: "FFFFFFFF" } };
    cell.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FF2B547E" },
    };
    cell.alignment = {
      vertical: "middle",
      horizontal: "center",
      wrapText: true,
    };
    cell.border = {
      top: { style: "thin" },
      bottom: { style: "thin" },
      left: { style: "thin" },
      right: { style: "thin" },
    };
  });
  headerRow.height = 24;

  const thinBorder: Partial<ExcelJS.Borders> = {
    top: { style: "thin", color: { argb: "FFD0D7DE" } },
    bottom: { style: "thin", color: { argb: "FFD0D7DE" } },
    left: { style: "thin", color: { argb: "FFD0D7DE" } },
    right: { style: "thin", color: { argb: "FFD0D7DE" } },
  };

  const colLetter = (index1Based: number): string => {
    let n = index1Based;
    let out = "";
    while (n > 0) {
      const rem = (n - 1) % 26;
      out = String.fromCharCode(65 + rem) + out;
      n = Math.floor((n - 1) / 26);
    }
    return out;
  };
  const amountCol = colLetter(amountColIndex);
  const sectionRowNumbers: number[] = [];

  let currentRow = 10;
  for (const section of quotation.sections) {
    const secRowNum = currentRow++;
    sectionRowNumbers.push(secRowNum);
    const secRow = sheet.getRow(secRowNum);
    secRow.getCell(1).value = section.code;
    secRow.getCell(3).value = section.title;
    secRow.getCell(amountColIndex).numFmt = "#,##0";
    if (section.budgetCategoryCode) {
      secRow.getCell(amountColIndex + 1).value = getBudgetCategoryName(
        section.budgetCategoryCode,
      );
    }
    for (let c = 1; c <= colCount; c++) {
      const cell = secRow.getCell(c);
      cell.font = { bold: true, size: 10 };
      cell.fill = {
        type: "pattern",
        pattern: "solid",
        fgColor: { argb: "FFE8EEF5" },
      };
      cell.border = thinBorder;
    }
    secRow.height = 21;

    const firstItemRow = currentRow;
    section.items.forEach((item, itemIdx) => {
      const rowNum = currentRow++;
      const row = sheet.getRow(rowNum);
      const categoryLabel = getBudgetCategoryName(
        item.budgetCategoryCode || section.budgetCategoryCode || "GENERAL",
      );
      const effectiveMode = section.pricingMode ?? quotation.pricingMode;
      const displayedAreaFactor =
        effectiveMode === "AREA_PACKAGE" ? item.areaFactor : 1;

      if (tableLayout === "DETAILED_AREA") {
        row.getCell(1).value = itemIdx + 1;
        row.getCell(2).value = item.code || "";
        row.getCell(3).value = item.name;
        row.getCell(4).value = item.unit;
        row.getCell(5).value = item.quantity;
        row.getCell(6).value = displayedAreaFactor;
        row.getCell(7).value = item.materialUnitPrice;
        row.getCell(8).value = item.laborUnitPrice;
        row.getCell(9).value = item.machineUnitPrice;
        row.getCell(10).value =
          effectiveMode === "DETAILED_BREAKDOWN"
            ? { formula: `G${rowNum}+H${rowNum}+I${rowNum}`, result: item.unitPrice }
            : item.unitPrice;
        row.getCell(11).value =
          effectiveMode === "AREA_PACKAGE"
            ? { formula: `E${rowNum}*F${rowNum}*J${rowNum}`, result: item.lineTotal }
            : { formula: `E${rowNum}*J${rowNum}`, result: item.lineTotal };
        row.getCell(12).value = categoryLabel;
        row.getCell(13).value = item.note || "";
        row.getCell(5).numFmt = "#,##0.####";
        row.getCell(6).numFmt = "0.00";
        for (const col of [7, 8, 9, 10, 11]) {
          row.getCell(col).numFmt = "#,##0";
        }
      } else if (tableLayout === "DETAILED") {
        row.getCell(1).value = itemIdx + 1;
        row.getCell(2).value = item.code || "";
        row.getCell(3).value = item.name;
        row.getCell(4).value = item.unit;
        row.getCell(5).value = item.quantity;
        row.getCell(6).value = item.materialUnitPrice;
        row.getCell(7).value = item.laborUnitPrice;
        row.getCell(8).value = item.machineUnitPrice;
        row.getCell(9).value =
          effectiveMode === "DETAILED_BREAKDOWN"
            ? { formula: `F${rowNum}+G${rowNum}+H${rowNum}`, result: item.unitPrice }
            : item.unitPrice;
        row.getCell(10).value = {
          formula: `E${rowNum}*I${rowNum}`,
          result: item.lineTotal,
        };
        row.getCell(11).value = categoryLabel;
        row.getCell(12).value = item.note || "";
        row.getCell(5).numFmt = "#,##0.####";
        for (const col of [6, 7, 8, 9, 10]) {
          row.getCell(col).numFmt = "#,##0";
        }
      } else if (tableLayout === "AREA") {
        row.getCell(1).value = itemIdx + 1;
        row.getCell(2).value = item.code || "";
        row.getCell(3).value = item.name;
        row.getCell(4).value = item.unit;
        row.getCell(5).value = item.quantity;
        row.getCell(6).value = displayedAreaFactor;
        row.getCell(7).value = item.unitPrice;
        row.getCell(8).value =
          effectiveMode === "AREA_PACKAGE"
            ? { formula: `E${rowNum}*F${rowNum}*G${rowNum}`, result: item.lineTotal }
            : { formula: `E${rowNum}*G${rowNum}`, result: item.lineTotal };
        row.getCell(9).value = categoryLabel;
        row.getCell(10).value = item.note || "";
        row.getCell(5).numFmt = "#,##0.####";
        row.getCell(6).numFmt = "0.00";
        row.getCell(7).numFmt = "#,##0";
        row.getCell(8).numFmt = "#,##0";
      } else {
        row.getCell(1).value = itemIdx + 1;
        row.getCell(2).value = item.code || "";
        row.getCell(3).value = item.name;
        row.getCell(4).value = item.unit;
        row.getCell(5).value = item.quantity;
        row.getCell(6).value = item.unitPrice;
        row.getCell(7).value = {
          formula: `E${rowNum}*F${rowNum}`,
          result: item.lineTotal,
        };
        row.getCell(8).value = categoryLabel;
        row.getCell(9).value = item.note || "";
        row.getCell(5).numFmt = "#,##0.####";
        row.getCell(6).numFmt = "#,##0";
        row.getCell(7).numFmt = "#,##0";
      }

      row.getCell(1).alignment = { horizontal: "center" };
      row.getCell(4).alignment = { horizontal: "center" };
      for (let c = 1; c <= colCount; c++) {
        row.getCell(c).border = thinBorder;
      }
    });

    const lastItemRow = currentRow - 1;
    secRow.getCell(amountColIndex).value =
      section.items.length > 0
        ? {
            formula: `SUM(${amountCol}${firstItemRow}:${amountCol}${lastItemRow})`,
            result: section.sectionTotal,
          }
        : 0;
  }

  // Summary block with live Excel formulas
  currentRow += 1;
  const rDirect = currentRow;
  const rOverhead = currentRow + 1;
  const rContingency = currentRow + 2;
  const rProfit = currentRow + 3;
  const rSubtotal = currentRow + 4;
  const rVat = currentRow + 5;

  const directFormula =
    sectionRowNumbers.length > 0
      ? `SUM(${sectionRowNumbers.map((r) => `${amountCol}${r}`).join(",")})`
      : null;

  const summaryRows: Array<{
    label: string;
    value: ExcelJS.CellValue;
    highlight?: boolean;
  }> = [
    {
      label: "Tổng chi phí trực tiếp",
      value: directFormula
        ? { formula: directFormula, result: quotation.directCostTotal }
        : quotation.directCostTotal,
    },
    {
      label: `Chi phí chung (${quotation.overheadPct}%)`,
      value: {
        formula: `ROUND(${amountCol}${rDirect}*${quotation.overheadPct}/100,2)`,
        result: quotation.overheadAmount,
      },
    },
    {
      label: `Chi phí dự phòng (${quotation.contingencyPct}%)`,
      value: {
        formula: `ROUND(${amountCol}${rDirect}*${quotation.contingencyPct}/100,2)`,
        result: quotation.contingencyAmount,
      },
    },
    {
      label: `Lợi nhuận dự kiến (${quotation.profitPct}%)`,
      value: {
        formula: `ROUND((${amountCol}${rDirect}+${amountCol}${rOverhead}+${amountCol}${rContingency})*${quotation.profitPct}/100,2)`,
        result: quotation.profitAmount,
      },
    },
    {
      label: "Cộng trước thuế VAT",
      value: {
        formula: `${amountCol}${rDirect}+${amountCol}${rOverhead}+${amountCol}${rContingency}+${amountCol}${rProfit}`,
        result: quotation.subtotalBeforeVat,
      },
    },
    {
      label: `Thuế GTGT / VAT (${quotation.vatPct}%)`,
      value: {
        formula: `ROUND(${amountCol}${rSubtotal}*${quotation.vatPct}/100,2)`,
        result: quotation.vatAmount,
      },
    },
    {
      label: "TỔNG CỘNG THANH TOÁN (ĐÃ GỒM VAT)",
      value: {
        formula: `${amountCol}${rSubtotal}+${amountCol}${rVat}`,
        result: quotation.grandTotal,
      },
      highlight: true,
    },
  ];

  const labelStartCol = Math.max(1, amountColIndex - 3);
  for (const s of summaryRows) {
    const r = sheet.getRow(currentRow++);
    sheet.mergeCells(r.number, labelStartCol, r.number, amountColIndex - 1);
    const labelCell = r.getCell(labelStartCol);
    labelCell.value = s.label;
    labelCell.font = { bold: Boolean(s.highlight) || s.label.startsWith("Cộng") || s.label.startsWith("Tổng"), size: s.highlight ? 11 : 10 };
    labelCell.alignment = { horizontal: "right" };

    const valCell = r.getCell(amountColIndex);
    valCell.value = s.value;
    valCell.numFmt = "#,##0";
    valCell.font = { bold: Boolean(s.highlight) || s.label.startsWith("Cộng") || s.label.startsWith("Tổng"), size: s.highlight ? 11 : 10 };

    if (s.highlight) {
      for (let c = labelStartCol; c <= amountColIndex; c++) {
        r.getCell(c).fill = {
          type: "pattern",
          pattern: "solid",
          fgColor: { argb: "FFD9E8F5" },
        };
      }
      r.height = 24;
    }
    for (let c = labelStartCol; c <= amountColIndex; c++) {
      r.getCell(c).border = thinBorder;
    }
  }

  // Column widths
  const widths =
    tableLayout === "DETAILED_AREA"
      ? [7, 12, 40, 10, 13, 10, 15, 15, 15, 16, 18, 26, 22]
      : tableLayout === "DETAILED"
        ? [7, 12, 42, 10, 13, 15, 15, 15, 16, 18, 26, 22]
        : tableLayout === "AREA"
          ? [7, 12, 42, 10, 14, 10, 16, 18, 26, 22]
          : [7, 12, 44, 10, 13, 16, 18, 26, 22];
  widths.forEach((w, idx) => {
    sheet.getColumn(idx + 1).width = w;
  });

  const arrayBuffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(arrayBuffer);
}

@Injectable()
export class ProjectQuotationService {
  private readonly authz: ResourceAuthzService;

  constructor(
    private readonly prisma: PrismaService,
    @Optional()
    @Inject(FILE_SERVICE)
    private readonly fileService?: IFileService,
    @Optional() authz?: ResourceAuthzService,
  ) {
    this.authz = authz ?? new ResourceAuthzService(prisma);
  }

  private assertPositiveInt(value: unknown, label: string): number {
    return parseStrictPositiveInt(value, label);
  }

  private parsePct(value: unknown, label: string, max = 100): number {
    const parsed = parseStrictNumber(value, label);
    if (parsed < 0 || parsed > max) {
      throw new BadRequestException(`${label} must be between 0 and ${max}`);
    }
    return round2(parsed);
  }

  private parseMultiplier(value: unknown, label: string): number {
    const parsed = parseStrictNumber(value, label);
    if (parsed < 1 || parsed > 10) {
      throw new BadRequestException(`${label} must be between 1 and 10`);
    }
    return round2(parsed);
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

  private parseNonNegativeDecimal4(value: unknown, label: string): number {
    const parsed = parseStrictNumber(value, label);
    if (parsed < 0 || parsed > MAX_DECIMAL_14_4) {
      throw new BadRequestException(
        `${label} must be between 0 and ${MAX_DECIMAL_14_4}`,
      );
    }
    return round4(parsed);
  }

  private parseAreaFactor(value: unknown, label: string): number {
    const parsed = parseStrictNumber(value, label);
    if (parsed < 0.0001 || parsed > 999) {
      throw new BadRequestException(`${label} must be between 0.0001 and 999`);
    }
    return round4(parsed);
  }

  private assertProfileCode(value: unknown): ProjectProfileCode {
    if (
      typeof value !== "string" ||
      !PROJECT_PROFILE_CODES.includes(value as ProjectProfileCode)
    ) {
      throw new BadRequestException("Invalid profileCode");
    }
    return value as ProjectProfileCode;
  }

  private assertPricingMode(value: unknown): QuotationPricingMode {
    if (
      typeof value !== "string" ||
      !QUOTATION_PRICING_MODES.includes(value as QuotationPricingMode)
    ) {
      throw new BadRequestException("Invalid pricingMode");
    }
    return value as QuotationPricingMode;
  }

  private assertMaterialCostPolicy(value: unknown): MaterialCostPolicy {
    if (
      typeof value !== "string" ||
      !MATERIAL_COST_POLICIES.includes(value as MaterialCostPolicy)
    ) {
      throw new BadRequestException("Invalid materialCostPolicy");
    }
    return value as MaterialCostPolicy;
  }

  private assertQuotationStatus(value: unknown): QuotationStatus {
    if (
      typeof value !== "string" ||
      !QUOTATION_STATUSES.includes(value as QuotationStatus)
    ) {
      throw new BadRequestException("Invalid quotation status");
    }
    return value as QuotationStatus;
  }

  private normalizeSectionsInput(
    sections: unknown,
  ): QuotationSectionInput[] {
    if (!Array.isArray(sections)) {
      throw new BadRequestException("sections must be an array");
    }
    return sections.map((rawSection, sIdx) => {
      if (!rawSection || typeof rawSection !== "object" || Array.isArray(rawSection)) {
        throw new BadRequestException(`Section at index ${sIdx} is invalid`);
      }
      const s = rawSection as QuotationSectionInput;
      let sectionCode: string;
      if (
        s.code === undefined ||
        s.code === null ||
        (typeof s.code === "string" && !s.code.trim())
      ) {
        sectionCode = String(sIdx + 1).padStart(2, "0");
      } else if (typeof s.code !== "string" || s.code.trim().length > 50) {
        throw new BadRequestException(
          `Section code at index ${sIdx} must be 1 to 50 characters`,
        );
      } else {
        sectionCode = s.code.trim();
      }
      if (typeof s.title !== "string" || !s.title.trim() || s.title.trim().length > 191) {
        throw new BadRequestException(
          `Section title at index ${sIdx} must be 1 to 191 characters`,
        );
      }
      const pricingMode =
        s.pricingMode === undefined || s.pricingMode === null
          ? null
          : this.assertPricingMode(s.pricingMode);

      let milestoneId: number | null = null;
      if (s.milestoneId !== undefined && s.milestoneId !== null) {
        milestoneId = this.assertPositiveInt(s.milestoneId, "milestoneId");
      }

      const budgetCategoryCode =
        parseStrictOptionalString(
          s.budgetCategoryCode,
          "budgetCategoryCode",
          50,
        ) ?? null;

      const sortOrder =
        s.sortOrder !== undefined
          ? (() => {
              const n = parseStrictNumber(s.sortOrder, "Section sortOrder");
              if (!Number.isInteger(n) || n < 0 || n > MAX_INT32) {
                throw new BadRequestException("Section sortOrder must be a non-negative integer");
              }
              return n;
            })()
          : sIdx + 1;

      const rawItems = s.items ?? [];
      if (!Array.isArray(rawItems)) {
        throw new BadRequestException(`Section items at index ${sIdx} must be an array`);
      }
      const items: QuotationItemInput[] = rawItems.map((rawItem, iIdx) => {
        if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) {
          throw new BadRequestException(
            `Item at section ${sIdx}, index ${iIdx} is invalid`,
          );
        }
        const item = rawItem as QuotationItemInput;
        if (
          typeof item.name !== "string" ||
          !item.name.trim() ||
          item.name.trim().length > 191
        ) {
          throw new BadRequestException(
            `Item name at section ${sIdx}, index ${iIdx} must be 1 to 191 characters`,
          );
        }
        if (
          typeof item.unit !== "string" ||
          !item.unit.trim() ||
          item.unit.trim().length > 50
        ) {
          throw new BadRequestException(
            `Item unit at section ${sIdx}, index ${iIdx} must be 1 to 50 characters`,
          );
        }
        const itemCode =
          parseStrictOptionalString(item.code, "Item code", 50) ?? null;
        const itemCategory =
          parseStrictOptionalString(
            item.budgetCategoryCode,
            "Item budgetCategoryCode",
            50,
          ) ?? null;
        let materialCatalogId: number | null = null;
        if (
          item.materialCatalogId !== undefined &&
          item.materialCatalogId !== null
        ) {
          materialCatalogId = this.assertPositiveInt(
            item.materialCatalogId,
            "materialCatalogId",
          );
        }
        const note = parseStrictOptionalString(item.note, "Item note") ?? null;

        const itemSortOrder =
          item.sortOrder !== undefined
            ? (() => {
                const n = parseStrictNumber(item.sortOrder, "Item sortOrder");
                if (!Number.isInteger(n) || n < 0 || n > MAX_INT32) {
                  throw new BadRequestException("Item sortOrder must be a non-negative integer");
                }
                return n;
              })()
            : iIdx + 1;

        return {
          code: itemCode,
          name: item.name.trim(),
          unit: item.unit.trim(),
          quantity:
            item.quantity !== undefined && item.quantity !== null
              ? this.parseNonNegativeDecimal4(item.quantity, "quantity")
              : 0,
          areaFactor:
            item.areaFactor !== undefined && item.areaFactor !== null
              ? this.parseAreaFactor(item.areaFactor, "areaFactor")
              : 1,
          materialUnitPrice:
            item.materialUnitPrice !== undefined &&
            item.materialUnitPrice !== null
              ? this.parseNonNegativeMoney(
                  item.materialUnitPrice,
                  "materialUnitPrice",
                )
              : 0,
          laborUnitPrice:
            item.laborUnitPrice !== undefined && item.laborUnitPrice !== null
              ? this.parseNonNegativeMoney(item.laborUnitPrice, "laborUnitPrice")
              : 0,
          machineUnitPrice:
            item.machineUnitPrice !== undefined &&
            item.machineUnitPrice !== null
              ? this.parseNonNegativeMoney(
                  item.machineUnitPrice,
                  "machineUnitPrice",
                )
              : 0,
          unitPrice:
            item.unitPrice !== undefined && item.unitPrice !== null
              ? this.parseNonNegativeMoney(item.unitPrice, "unitPrice")
              : 0,
          budgetCategoryCode: itemCategory,
          materialCatalogId,
          sortOrder: itemSortOrder,
          note,
        };
      });

      return {
        code: sectionCode,
        title: s.title.trim(),
        pricingMode,
        milestoneId,
        budgetCategoryCode,
        sortOrder,
        items,
      };
    });
  }

  private async validateSectionMilestones(
    projectId: number,
    sections: ReadonlyArray<QuotationSectionInput>,
    db: any = this.prisma,
  ): Promise<void> {
    const milestoneIds = Array.from(
      new Set(
        sections
          .map((s) => s.milestoneId)
          .filter((id): id is number => id != null),
      ),
    );
    if (milestoneIds.length === 0) return;

    const existing = await db.projectMilestone.findMany({
      where: { projectId, id: { in: milestoneIds } },
      select: { id: true },
    });
    if (existing.length !== milestoneIds.length) {
      throw new BadRequestException(
        "One or more section milestoneId values do not belong to this project",
      );
    }
  }

  private async validateItemMaterials(
    sections: ReadonlyArray<QuotationSectionInput>,
    db: any = this.prisma,
  ): Promise<void> {
    if (!db.materialCatalog?.findMany) return;
    const materialIds = Array.from(
      new Set(
        sections.flatMap((s) =>
          (s.items ?? [])
            .map((it) => it.materialCatalogId)
            .filter((id): id is number => id != null),
        ),
      ),
    );
    if (materialIds.length === 0) return;

    const existing = await db.materialCatalog.findMany({
      where: { id: { in: materialIds } },
      select: { id: true },
    });
    if (existing.length !== materialIds.length) {
      throw new BadRequestException(
        "One or more item materialCatalogId values do not exist in MaterialCatalog",
      );
    }
  }

  private async validateParentQuotation(
    projectId: number,
    parentQuotationId: unknown,
    isVariationOrder: boolean,
    selfQuotationId?: number,
    db: any = this.prisma,
  ): Promise<number | null> {
    if (parentQuotationId === undefined || parentQuotationId === null) {
      return null;
    }
    if (!isVariationOrder) {
      throw new BadRequestException(
        "parentQuotationId can only be set on variation orders / addenda (isVariationOrder=true)",
      );
    }
    const parsedId = parseStrictPositiveInt(
      parentQuotationId,
      "parentQuotationId",
    );
    if (selfQuotationId !== undefined && parsedId === selfQuotationId) {
      throw new BadRequestException(
        "parentQuotationId cannot reference the quotation itself",
      );
    }
    if (!db.projectQuotation?.findUnique) {
      return parsedId;
    }

    const MAX_PARENT_DEPTH = 32;
    const visited = new Set<number>(
      selfQuotationId !== undefined ? [selfQuotationId] : [],
    );
    let currentId: number | null = parsedId;
    let depth = 0;

    while (currentId !== null) {
      if (visited.has(currentId)) {
        throw new BadRequestException(
          "parentQuotationId creates a circular quotation hierarchy",
        );
      }
      if (depth >= MAX_PARENT_DEPTH) {
        throw new BadRequestException(
          "Quotation parent hierarchy exceeds maximum allowed depth",
        );
      }
      visited.add(currentId);

      const node: {
        id: number;
        projectId: number;
        parentQuotationId?: number | null;
      } | null = await db.projectQuotation.findUnique({
        where: { id: currentId },
        select: { id: true, projectId: true, parentQuotationId: true },
      });
      if (!node || node.projectId !== projectId) {
        if (depth === 0) {
          throw new BadRequestException(
            "parentQuotationId must reference an existing quotation in the same project",
          );
        }
        break;
      }

      currentId = node.parentQuotationId ?? null;
      depth += 1;
    }

    return parsedId;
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

  private async assertMaterialPolicyChangeAllowed(
    projectId: number,
    currentPolicy: MaterialCostPolicy,
    nextPolicy: MaterialCostPolicy | undefined,
  ): Promise<void> {
    if (!nextPolicy || nextPolicy === currentPolicy) return;
    if (!(this.prisma as any).materialTransaction?.count) return;
    const postedCount = await (this.prisma as any).materialTransaction.count({
      where: { projectId, status: "POSTED" },
    });
    if (postedCount > 0) {
      throw new ConflictException({
        statusCode: 409,
        code: "MATERIAL_POLICY_LOCKED",
        message:
          "Không thể thay đổi chính sách hạch toán vật tư vì dự án đã có phiếu vật tư ghi sổ (POSTED)",
      });
    }
  }

  private toQuotationSummary(
    row: any,
    approvalRequiredAbove?: number | null,
  ): ProjectQuotationSummary {
    const subtotalBeforeVat = round2(Number(row.subtotalBeforeVat ?? 0));
    return {
      id: row.id,
      projectId: row.projectId,
      parentQuotationId: row.parentQuotationId ?? null,
      code: row.code,
      version: row.version,
      title: row.title,
      clientName: row.clientName ?? null,
      clientPhone: row.clientPhone ?? null,
      clientAddress: row.clientAddress ?? null,
      pricingMode: row.pricingMode,
      status: row.status,
      isVariationOrder: Boolean(row.isVariationOrder),
      overheadPct: round2(Number(row.overheadPct ?? 0)),
      contingencyPct: round2(Number(row.contingencyPct ?? 0)),
      profitPct: round2(Number(row.profitPct ?? 0)),
      vatPct: round2(Number(row.vatPct ?? 8)),
      directCostTotal: round2(Number(row.directCostTotal ?? 0)),
      subtotalBeforeVat,
      vatAmount: round2(Number(row.vatAmount ?? 0)),
      grandTotal: round2(Number(row.grandTotal ?? 0)),
      validUntil: toIsoOrNull(row.validUntil),
      appliedToBudgetAt: toIsoOrNull(row.appliedToBudgetAt),
      exportedFileId: row.exportedFileId ?? null,
      note: row.note ?? null,
      createdBy: row.createdBy,
      approvedBy: row.approvedBy ?? null,
      createdAt: toIso(row.createdAt),
      updatedAt: toIso(row.updatedAt),
      needsDirectorApproval: needsDirectorApprovalForAmount(
        approvalRequiredAbove,
        subtotalBeforeVat,
      ),
      ...(row._count?.sections !== undefined
        ? { sectionCount: row._count.sections }
        : {}),
    };
  }

  private toQuotationDetail(
    row: any,
    approvalRequiredAbove?: number | null,
  ): ProjectQuotationDetail {
    const rawSections: any[] = Array.isArray(row.sections) ? row.sections : [];
    const overheadPct = round2(Number(row.overheadPct ?? 0));
    const contingencyPct = round2(Number(row.contingencyPct ?? 0));
    const profitPct = round2(Number(row.profitPct ?? 0));
    const vatPct = round2(Number(row.vatPct ?? 8));

    const computed = computeQuotationTotals({
      pricingMode: row.pricingMode,
      overheadPct,
      contingencyPct,
      profitPct,
      vatPct,
      sections: rawSections,
    });

    const sections: QuotationSectionData[] = rawSections.map((sec, sIdx) => {
      const compSec = computed.sections[sIdx];
      const rawItems: any[] = Array.isArray(sec.items) ? sec.items : [];
      const items: QuotationItemData[] = rawItems.map((it, iIdx) => {
        const compItem = compSec?.items[iIdx];
        return {
          id: it.id,
          sectionId: it.sectionId ?? sec.id,
          code: it.code ?? null,
          name: it.name,
          unit: it.unit,
          quantity: compItem ? compItem.quantity : round4(Number(it.quantity ?? 0)),
          areaFactor: compItem
            ? compItem.areaFactor
            : round4(Number(it.areaFactor ?? 1)),
          materialUnitPrice: compItem
            ? compItem.materialUnitPrice
            : round2(Number(it.materialUnitPrice ?? 0)),
          laborUnitPrice: compItem
            ? compItem.laborUnitPrice
            : round2(Number(it.laborUnitPrice ?? 0)),
          machineUnitPrice: compItem
            ? compItem.machineUnitPrice
            : round2(Number(it.machineUnitPrice ?? 0)),
          unitPrice: compItem
            ? compItem.unitPrice
            : round2(Number(it.unitPrice ?? 0)),
          lineTotal: compItem
            ? compItem.lineTotal
            : round2(Number(it.lineTotal ?? 0)),
          budgetCategoryCode: it.budgetCategoryCode ?? null,
          materialCatalogId: it.materialCatalogId ?? null,
          sortOrder: it.sortOrder ?? iIdx + 1,
          note: it.note ?? null,
        };
      });

      return {
        id: sec.id,
        quotationId: sec.quotationId ?? row.id,
        code: sec.code,
        title: sec.title,
        pricingMode: sec.pricingMode ?? null,
        milestoneId: sec.milestoneId ?? null,
        budgetCategoryCode: sec.budgetCategoryCode ?? null,
        sortOrder: sec.sortOrder ?? sIdx + 1,
        sectionTotal: compSec
          ? compSec.sectionTotal
          : round2(Number(sec.sectionTotal ?? 0)),
        items,
      };
    });

    return {
      ...this.toQuotationSummary(row, approvalRequiredAbove),
      directCostTotal: computed.directCostTotal,
      overheadAmount: computed.overheadAmount,
      contingencyAmount: computed.contingencyAmount,
      profitAmount: computed.profitAmount,
      subtotalBeforeVat: computed.subtotalBeforeVat,
      vatAmount: computed.vatAmount,
      grandTotal: computed.grandTotal,
      needsDirectorApproval: needsDirectorApprovalForAmount(
        approvalRequiredAbove,
        computed.subtotalBeforeVat,
      ),
      sections,
      categoryBreakdown: computed.categoryBreakdown,
    };
  }

  private toTemplateData(row: any): QuotationTemplateData {
    const rawData =
      row.templateData && typeof row.templateData === "object"
        ? (row.templateData as QuotationTemplatePayload)
        : { sections: [] };
    return {
      id: row.id,
      code: row.code,
      name: row.name,
      profileCode: row.profileCode,
      pricingMode: row.pricingMode,
      description: row.description ?? null,
      templateData: {
        ...rawData,
        sections: Array.isArray(rawData.sections) ? rawData.sections : [],
      },
      isSystem: Boolean(row.isSystem),
      createdBy: row.createdBy ?? null,
      createdAt: toIso(row.createdAt),
      updatedAt: toIso(row.updatedAt),
    };
  }

  // =========================================================================
  // COST CONFIG ENDPOINTS
  // =========================================================================

  public async getCostConfig(
    projectId: number,
    actorUserId?: number,
  ): Promise<ProjectCostConfigData> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(projectId, "Project ID");
    await this.authz.assertProjectAccess(actor, projectId, "read");

    const row = await (this.prisma as any).projectCostConfig.findUnique({
      where: { projectId },
    });
    if (!row) {
      return buildDefaultCostConfigData(projectId, "CUSTOM");
    }
    return mapCostConfigRow(row);
  }

  public async updateCostConfig(
    projectId: number,
    data: UpdateProjectCostConfigData,
    actorUserId?: number,
  ): Promise<ProjectCostConfigData> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(projectId, "Project ID");
    this.authz.assertAdmin(actor);
    await this.authz.assertProjectAccess(actor, projectId, "read");

    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new BadRequestException("Cost config data is required");
    }

    const existingRow = await (this.prisma as any).projectCostConfig.findUnique({
      where: { projectId },
    });
    const currentConfig = existingRow
      ? mapCostConfigRow(existingRow)
      : buildDefaultCostConfigData(projectId, "CUSTOM");

    const patch: Record<string, unknown> = {};
    if (data.profileCode !== undefined) {
      patch.profileCode = this.assertProfileCode(data.profileCode);
    }
    if (data.defaultPricingMode !== undefined) {
      patch.defaultPricingMode = this.assertPricingMode(data.defaultPricingMode);
    }
    if (data.materialCostPolicy !== undefined) {
      const nextPolicy = this.assertMaterialCostPolicy(data.materialCostPolicy);
      await this.assertMaterialPolicyChangeAllowed(
        projectId,
        currentConfig.materialCostPolicy,
        nextPolicy,
      );
      patch.materialCostPolicy = nextPolicy;
    }
    for (const boolKey of [
      "enableCentralWarehouse",
      "enableDailyAttendance",
      "enableSubcontract",
      "enableSalaryAllocation",
    ] as const) {
      if (data[boolKey] !== undefined) {
        if (typeof data[boolKey] !== "boolean") {
          throw new BadRequestException(`${boolKey} must be a boolean`);
        }
        patch[boolKey] = data[boolKey];
      }
    }
    if (data.defaultOverheadPct !== undefined) {
      patch.defaultOverheadPct = this.parsePct(
        data.defaultOverheadPct,
        "defaultOverheadPct",
      );
    }
    if (data.defaultContingencyPct !== undefined) {
      patch.defaultContingencyPct = this.parsePct(
        data.defaultContingencyPct,
        "defaultContingencyPct",
      );
    }
    if (data.defaultProfitPct !== undefined) {
      patch.defaultProfitPct = this.parsePct(
        data.defaultProfitPct,
        "defaultProfitPct",
      );
    }
    if (data.defaultVatPct !== undefined) {
      patch.defaultVatPct = this.parsePct(data.defaultVatPct, "defaultVatPct");
    }
    if (data.otNormalMultiplier !== undefined) {
      patch.otNormalMultiplier = this.parseMultiplier(
        data.otNormalMultiplier,
        "otNormalMultiplier",
      );
    }
    if (data.otWeekendMultiplier !== undefined) {
      patch.otWeekendMultiplier = this.parseMultiplier(
        data.otWeekendMultiplier,
        "otWeekendMultiplier",
      );
    }
    if (data.otHolidayMultiplier !== undefined) {
      patch.otHolidayMultiplier = this.parseMultiplier(
        data.otHolidayMultiplier,
        "otHolidayMultiplier",
      );
    }
    if (data.approvalRequiredAbove !== undefined) {
      patch.approvalRequiredAbove =
        data.approvalRequiredAbove === null
          ? null
          : this.parseNonNegativeMoney(
              data.approvalRequiredAbove,
              "approvalRequiredAbove",
            );
    }

    const baseDefaults = PROJECT_PROFILE_PRESETS.CUSTOM;
    const mapped = await (this.prisma as any).$transaction(async (tx: any) => {
      const saved = await tx.projectCostConfig.upsert({
        where: { projectId },
        create: {
          projectId,
          ...baseDefaults,
          ...patch,
        },
        update: patch,
      });
      const result = mapCostConfigRow(saved);
      await writeFinancialAuditLog(tx, {
        projectId,
        entityType: "PROJECT_COST_CONFIG",
        entityId: saved.id ?? projectId,
        action: "UPDATE",
        actorId: actor.userId,
        beforeJson: currentConfig,
        afterJson: result,
      });
      return result;
    });
    return mapped;
  }

  public async applyCostConfigProfile(
    projectId: number,
    profileCode: unknown,
    actorUserId?: number,
  ): Promise<ProjectCostConfigData> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(projectId, "Project ID");
    this.authz.assertAdmin(actor);
    await this.authz.assertProjectAccess(actor, projectId, "read");

    const code = this.assertProfileCode(profileCode);
    const preset = PROJECT_PROFILE_PRESETS[code];

    const existingRow = await (this.prisma as any).projectCostConfig.findUnique({
      where: { projectId },
    });
    const currentConfig = existingRow
      ? mapCostConfigRow(existingRow)
      : buildDefaultCostConfigData(projectId, "CUSTOM");

    await this.assertMaterialPolicyChangeAllowed(
      projectId,
      currentConfig.materialCostPolicy,
      preset.materialCostPolicy,
    );

    const mapped = await (this.prisma as any).$transaction(async (tx: any) => {
      const saved = await tx.projectCostConfig.upsert({
        where: { projectId },
        create: {
          projectId,
          ...preset,
        },
        update: {
          ...preset,
        },
      });
      const result = mapCostConfigRow(saved);
      await writeFinancialAuditLog(tx, {
        projectId,
        entityType: "PROJECT_COST_CONFIG",
        entityId: saved.id ?? projectId,
        action: "APPLY_PROFILE",
        actorId: actor.userId,
        beforeJson: currentConfig,
        afterJson: result,
        reason: `Applied profile ${code}`,
      });
      return result;
    });
    return mapped;
  }

  // =========================================================================
  // QUOTATION TEMPLATES
  // =========================================================================

  public async listQuotationTemplates(
    actorUserId?: number,
  ): Promise<{ data: QuotationTemplateData[] }> {
    await this.authz.loadActor(actorUserId);
    const dbRows: any[] = await (this.prisma as any).quotationTemplate.findMany({
      orderBy: [{ isSystem: "desc" }, { id: "asc" }],
    });
    const dbTemplates = dbRows.map((row) => this.toTemplateData(row));
    const dbCodes = new Set(dbTemplates.map((t) => t.code));
    const builtIns = BUILT_IN_QUOTATION_TEMPLATES.filter(
      (t) => !dbCodes.has(t.code),
    );
    return { data: [...builtIns, ...dbTemplates] };
  }

  private async generateTemplateCode(): Promise<string> {
    for (let attempt = 0; attempt < 20; attempt++) {
      const candidate = generateDateStampedCode("TPL");
      if (findBuiltInTemplate(candidate)) continue;
      const exists = await (this.prisma as any).quotationTemplate.findUnique({
        where: { code: candidate },
        select: { id: true },
      });
      if (!exists) return candidate;
    }
    return generateDateStampedCode("TPL");
  }

  public async createQuotationTemplate(
    data: CreateQuotationTemplateData,
    actorUserId?: number,
  ): Promise<QuotationTemplateData> {
    const actor = await this.authz.loadActor(actorUserId);
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new BadRequestException("Quotation template data is required");
    }
    let code: string;
    if (
      data.code === undefined ||
      data.code === null ||
      (typeof data.code === "string" && !data.code.trim())
    ) {
      code = await this.generateTemplateCode();
    } else if (typeof data.code !== "string" || data.code.trim().length > 80) {
      throw new BadRequestException("Template code must be 1 to 80 characters");
    } else {
      code = data.code.trim();
    }
    if (
      typeof data.name !== "string" ||
      !data.name.trim() ||
      data.name.trim().length > 191
    ) {
      throw new BadRequestException("Template name must be 1 to 191 characters");
    }
    if (findBuiltInTemplate(code)) {
      throw new ConflictException("Template code conflicts with a system template");
    }

    const profileCode =
      data.profileCode !== undefined
        ? this.assertProfileCode(data.profileCode)
        : "CUSTOM";
    const pricingMode =
      data.pricingMode !== undefined
        ? this.assertPricingMode(data.pricingMode)
        : "DETAILED_BREAKDOWN";

    const description =
      parseStrictOptionalString(data.description, "description") ?? null;

    if (
      !data.templateData ||
      typeof data.templateData !== "object" ||
      Array.isArray(data.templateData)
    ) {
      throw new BadRequestException("templateData object is required");
    }

    const normalizedSections = this.normalizeSectionsInput(
      data.templateData.sections ?? [],
    );
    const templateData: QuotationTemplatePayload = {
      ...(data.templateData.overheadPct !== undefined
        ? {
            overheadPct: this.parsePct(
              data.templateData.overheadPct,
              "overheadPct",
            ),
          }
        : {}),
      ...(data.templateData.contingencyPct !== undefined
        ? {
            contingencyPct: this.parsePct(
              data.templateData.contingencyPct,
              "contingencyPct",
            ),
          }
        : {}),
      ...(data.templateData.profitPct !== undefined
        ? {
            profitPct: this.parsePct(data.templateData.profitPct, "profitPct"),
          }
        : {}),
      ...(data.templateData.vatPct !== undefined
        ? { vatPct: this.parsePct(data.templateData.vatPct, "vatPct") }
        : {}),
      sections: normalizedSections,
    };

    try {
      const created = await (this.prisma as any).quotationTemplate.create({
        data: {
          code,
          name: data.name.trim(),
          profileCode,
          pricingMode,
          description,
          templateData: templateData as unknown as Prisma.InputJsonValue,
          isSystem: false,
          createdBy: actor.userId,
        },
      });
      return this.toTemplateData(created);
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        throw new ConflictException("Quotation template code already exists");
      }
      throw error;
    }
  }

  public async deleteQuotationTemplate(
    templateId: number,
    actorUserId?: number,
  ): Promise<{ deleted: true; id: number }> {
    const actor = await this.authz.loadActor(actorUserId);
    if (!Number.isSafeInteger(templateId) || templateId > MAX_INT32) {
      throw new BadRequestException("Invalid template ID");
    }
    if (templateId <= 0) {
      throw new BadRequestException("System quotation templates cannot be deleted");
    }

    const existing = await (this.prisma as any).quotationTemplate.findUnique({
      where: { id: templateId },
    });
    if (!existing) {
      throw new NotFoundException("Quotation template not found");
    }
    if (existing.isSystem) {
      throw new BadRequestException("System quotation templates cannot be deleted");
    }
    if (actor.role !== "ADMIN" && existing.createdBy !== actor.userId) {
      throw new ForbiddenException(
        "Only the creator or an admin can delete this quotation template",
      );
    }

    await (this.prisma as any).quotationTemplate.delete({
      where: { id: templateId },
    });
    return { deleted: true, id: templateId };
  }

  // =========================================================================
  // PROJECT QUOTATIONS CRUD & WORKFLOWS
  // =========================================================================

  private async loadQuotationWithSections(
    quotationId: number,
    db: any = this.prisma,
  ) {
    const quotation = await db.projectQuotation.findUnique({
      where: { id: quotationId },
      include: {
        sections: {
          orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
          include: {
            items: {
              orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
            },
          },
        },
      },
    });
    if (!quotation) {
      throw new NotFoundException("Quotation not found");
    }
    return quotation;
  }

  private async generateQuotationCode(
    projectId: number,
    db: any = this.prisma,
  ): Promise<string> {
    const [project, count] = await Promise.all([
      db.project.findUnique({
        where: { id: projectId },
        select: { projectCode: true },
      }),
      db.projectQuotation.count({ where: { projectId } }),
    ]);
    const prefix = (project?.projectCode || `PRJ${projectId}`)
      .replace(/[^A-Za-z0-9_-]/g, "")
      .slice(0, 20);
    for (let attempt = 1; attempt <= 20; attempt++) {
      const seq = String(count + attempt).padStart(3, "0");
      const candidate = `BG-${prefix}-${seq}`;
      const exists = await db.projectQuotation.findUnique({
        where: { code: candidate },
        select: { id: true },
      });
      if (!exists) return candidate;
    }
    return `BG-${prefix}-${Date.now()}`;
  }

  public async listQuotations(
    projectId: number,
    actorUserId?: number,
  ): Promise<{ data: ProjectQuotationSummary[] }> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(projectId, "Project ID");
    await this.authz.assertProjectFinancialRole(
      actor,
      projectId,
      ["DIRECTOR", "PM", "QS", "ACCOUNTANT"],
      "Bạn không có quyền xem báo giá / BOQ của dự án này",
    );

    const [rows, approvalThreshold] = await Promise.all([
      (this.prisma as any).projectQuotation.findMany({
        where: { projectId },
        orderBy: [{ version: "desc" }, { id: "desc" }],
        include: {
          _count: { select: { sections: true } },
        },
      }),
      this.getProjectApprovalThreshold(projectId),
    ]);
    return {
      data: (rows as any[]).map((r) =>
        this.toQuotationSummary(r, approvalThreshold),
      ),
    };
  }

  public async getQuotation(
    quotationId: number,
    actorUserId?: number,
  ): Promise<ProjectQuotationDetail> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(quotationId, "Quotation ID");

    const quotation = await this.loadQuotationWithSections(quotationId);
    await this.authz.assertProjectFinancialRole(
      actor,
      quotation.projectId,
      ["DIRECTOR", "PM", "QS", "ACCOUNTANT"],
      "Bạn không có quyền xem báo giá / BOQ của dự án này",
    );
    const approvalThreshold = await this.getProjectApprovalThreshold(
      quotation.projectId,
    );
    return this.toQuotationDetail(quotation, approvalThreshold);
  }

  public async createQuotation(
    projectId: number,
    data: CreateProjectQuotationData,
    actorUserId?: number,
  ): Promise<ProjectQuotationDetail> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(projectId, "Project ID");
    await this.authz.assertProjectFinancialRole(
      actor,
      projectId,
      ["DIRECTOR", "PM", "QS"],
      "Bạn không có quyền tạo báo giá / BOQ cho dự án này",
    );

    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new BadRequestException("Quotation data is required");
    }
    if (
      typeof data.title !== "string" ||
      !data.title.trim() ||
      data.title.trim().length > 191
    ) {
      throw new BadRequestException("Quotation title must be 1 to 191 characters");
    }

    let template: QuotationTemplateData | null = null;
    if (data.templateCode !== undefined && data.templateCode !== "") {
      if (typeof data.templateCode !== "string") {
        throw new BadRequestException("templateCode must be a string");
      }
      const trimmedCode = data.templateCode.trim();
      const dbTpl = await (this.prisma as any).quotationTemplate.findUnique({
        where: { code: trimmedCode },
      });
      if (dbTpl) {
        template = this.toTemplateData(dbTpl);
      } else {
        const builtIn = findBuiltInTemplate(trimmedCode);
        if (!builtIn) {
          throw new NotFoundException(
            `Quotation template "${trimmedCode}" not found`,
          );
        }
        template = builtIn;
      }
    }

    const costConfigRow = await (this.prisma as any).projectCostConfig.findUnique({
      where: { projectId },
    });
    const costConfig = costConfigRow
      ? mapCostConfigRow(costConfigRow)
      : buildDefaultCostConfigData(projectId, "CUSTOM");

    const pricingMode: QuotationPricingMode =
      data.pricingMode !== undefined
        ? this.assertPricingMode(data.pricingMode)
        : template?.pricingMode ?? costConfig.defaultPricingMode;

    const overheadPct =
      data.overheadPct !== undefined
        ? this.parsePct(data.overheadPct, "overheadPct")
        : template?.templateData.overheadPct ?? costConfig.defaultOverheadPct;
    const contingencyPct =
      data.contingencyPct !== undefined
        ? this.parsePct(data.contingencyPct, "contingencyPct")
        : template?.templateData.contingencyPct ??
          costConfig.defaultContingencyPct;
    const profitPct =
      data.profitPct !== undefined
        ? this.parsePct(data.profitPct, "profitPct")
        : template?.templateData.profitPct ?? costConfig.defaultProfitPct;
    const vatPct =
      data.vatPct !== undefined
        ? this.parsePct(data.vatPct, "vatPct")
        : template?.templateData.vatPct ?? costConfig.defaultVatPct;

    const isVariationOrder = Boolean(data.isVariationOrder ?? false);
    const validUntil = parseOptionalDate(data.validUntil, "validUntil") ?? null;

    const rawSections =
      data.sections !== undefined
        ? this.normalizeSectionsInput(data.sections)
        : this.normalizeSectionsInput(template?.templateData.sections ?? []);

    const computed = computeQuotationTotals({
      pricingMode,
      overheadPct,
      contingencyPct,
      profitPct,
      vatPct,
      sections: rawSections,
    });

    const clientName =
      parseStrictOptionalString(data.clientName, "clientName", 191) ?? null;
    const clientPhone =
      parseStrictOptionalString(data.clientPhone, "clientPhone", 50) ?? null;
    const clientAddress =
      parseStrictOptionalString(data.clientAddress, "clientAddress", 191) ??
      null;
    const note = parseStrictOptionalString(data.note, "note") ?? null;

    let explicitCode: string | undefined;
    if (data.code !== undefined && data.code !== null) {
      if (typeof data.code !== "string") {
        throw new BadRequestException("Quotation code must be a string");
      }
      const trimmed = data.code.trim();
      if (trimmed.length > 80) {
        throw new BadRequestException("Quotation code must be 1 to 80 characters");
      }
      if (trimmed) {
        explicitCode = trimmed;
      }
    }

    try {
      const created = await (this.prisma as any).$transaction(async (tx: any) => {
        const parentQuotationId = await this.validateParentQuotation(
          projectId,
          data.parentQuotationId,
          isVariationOrder,
          undefined,
          tx,
        );
        await this.validateSectionMilestones(projectId, rawSections, tx);
        await this.validateItemMaterials(rawSections, tx);
        const code =
          explicitCode ?? (await this.generateQuotationCode(projectId, tx));

        const row = await tx.projectQuotation.create({
          data: {
            projectId,
            parentQuotationId,
            code,
            version: 1,
            title: data.title.trim(),
            clientName,
            clientPhone,
            clientAddress,
            pricingMode,
            status: "DRAFT",
            isVariationOrder,
            overheadPct,
            contingencyPct,
            profitPct,
            vatPct,
            directCostTotal: computed.directCostTotal,
            subtotalBeforeVat: computed.subtotalBeforeVat,
            vatAmount: computed.vatAmount,
            grandTotal: computed.grandTotal,
            validUntil,
            note,
            createdBy: actor.userId,
            sections: {
              create: computed.sections.map((section) => ({
                code: section.code,
                title: section.title,
                pricingMode: section.pricingMode,
                milestoneId: section.milestoneId,
                budgetCategoryCode: section.budgetCategoryCode,
                sortOrder: section.sortOrder,
                sectionTotal: section.sectionTotal,
                items: {
                  create: section.items.map((item) => ({
                    code: item.code,
                    name: item.name,
                    unit: item.unit,
                    quantity: item.quantity,
                    areaFactor: item.areaFactor,
                    materialUnitPrice: item.materialUnitPrice,
                    laborUnitPrice: item.laborUnitPrice,
                    machineUnitPrice: item.machineUnitPrice,
                    unitPrice: item.unitPrice,
                    lineTotal: item.lineTotal,
                    budgetCategoryCode: item.budgetCategoryCode,
                    materialCatalogId: item.materialCatalogId,
                    sortOrder: item.sortOrder,
                    note: item.note,
                  })),
                },
              })),
            },
          },
          include: {
            sections: {
              orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
              include: {
                items: {
                  orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
                },
              },
            },
          },
        });
        await writeFinancialAuditLog(tx, {
          projectId,
          entityType: "PROJECT_QUOTATION",
          entityId: row.id,
          action: "CREATE",
          actorId: actor.userId,
          beforeJson: null,
          afterJson: {
            id: row.id,
            code: row.code,
            status: row.status,
            subtotalBeforeVat: computed.subtotalBeforeVat,
            vatAmount: computed.vatAmount,
            grandTotal: computed.grandTotal,
          },
        });
        return row;
      });

      return this.toQuotationDetail(created, costConfig.approvalRequiredAbove);
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        throw new ConflictException("Quotation code already exists");
      }
      throw error;
    }
  }

  public async updateQuotation(
    quotationId: number,
    data: UpdateProjectQuotationData,
    actorUserId?: number,
  ): Promise<ProjectQuotationDetail> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(quotationId, "Quotation ID");
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new BadRequestException("Quotation update data is required");
    }

    const existing = await this.loadQuotationWithSections(quotationId);
    await this.authz.assertProjectFinancialRole(
      actor,
      existing.projectId,
      ["DIRECTOR", "PM", "QS"],
      "Bạn không có quyền chỉnh sửa báo giá / BOQ của dự án này",
    );

    if (
      (existing.status !== "DRAFT" && existing.status !== "SENT") ||
      existing.appliedToBudgetAt != null
    ) {
      throw new BadRequestException(
        "Chỉ có thể chỉnh sửa báo giá ở trạng thái DRAFT hoặc SENT chưa áp dụng vào ngân sách dự án",
      );
    }

    let title = existing.title;
    if (data.title !== undefined) {
      if (
        typeof data.title !== "string" ||
        !data.title.trim() ||
        data.title.trim().length > 191
      ) {
        throw new BadRequestException(
          "Quotation title must be 1 to 191 characters",
        );
      }
      title = data.title.trim();
    }

    const clientName =
      data.clientName !== undefined
        ? (parseStrictOptionalString(data.clientName, "clientName", 191) ?? null)
        : (existing.clientName ?? null);
    const clientPhone =
      data.clientPhone !== undefined
        ? (parseStrictOptionalString(data.clientPhone, "clientPhone", 50) ?? null)
        : (existing.clientPhone ?? null);
    const clientAddress =
      data.clientAddress !== undefined
        ? (parseStrictOptionalString(
            data.clientAddress,
            "clientAddress",
            191,
          ) ?? null)
        : (existing.clientAddress ?? null);
    const note =
      data.note !== undefined
        ? (parseStrictOptionalString(data.note, "note") ?? null)
        : (existing.note ?? null);

    const pricingMode: QuotationPricingMode =
      data.pricingMode !== undefined
        ? this.assertPricingMode(data.pricingMode)
        : existing.pricingMode;
    const isVariationOrder =
      data.isVariationOrder !== undefined
        ? Boolean(data.isVariationOrder)
        : Boolean(existing.isVariationOrder);
    const overheadPct =
      data.overheadPct !== undefined
        ? this.parsePct(data.overheadPct, "overheadPct")
        : round2(Number(existing.overheadPct ?? 0));
    const contingencyPct =
      data.contingencyPct !== undefined
        ? this.parsePct(data.contingencyPct, "contingencyPct")
        : round2(Number(existing.contingencyPct ?? 0));
    const profitPct =
      data.profitPct !== undefined
        ? this.parsePct(data.profitPct, "profitPct")
        : round2(Number(existing.profitPct ?? 0));
    const vatPct =
      data.vatPct !== undefined
        ? this.parsePct(data.vatPct, "vatPct")
        : round2(Number(existing.vatPct ?? 8));
    const validUntil =
      data.validUntil !== undefined
        ? parseOptionalDate(data.validUntil, "validUntil") ?? null
        : existing.validUntil;

    const replacingSections = data.sections !== undefined;
    const normalizedSections: QuotationSectionInput[] = replacingSections
      ? this.normalizeSectionsInput(data.sections)
      : (existing.sections ?? []).map((s: any) => ({
          code: s.code,
          title: s.title,
          pricingMode: s.pricingMode ?? null,
          milestoneId: s.milestoneId ?? null,
          budgetCategoryCode: s.budgetCategoryCode ?? null,
          sortOrder: s.sortOrder,
          items: (s.items ?? []).map((it: any) => ({
            code: it.code ?? null,
            name: it.name,
            unit: it.unit,
            quantity: Number(it.quantity ?? 0),
            areaFactor: Number(it.areaFactor ?? 1),
            materialUnitPrice: Number(it.materialUnitPrice ?? 0),
            laborUnitPrice: Number(it.laborUnitPrice ?? 0),
            machineUnitPrice: Number(it.machineUnitPrice ?? 0),
            unitPrice: Number(it.unitPrice ?? 0),
            budgetCategoryCode: it.budgetCategoryCode ?? null,
            materialCatalogId: it.materialCatalogId ?? null,
            sortOrder: it.sortOrder,
            note: it.note ?? null,
          })),
        }));

    const computed = computeQuotationTotals({
      pricingMode,
      overheadPct,
      contingencyPct,
      profitPct,
      vatPct,
      sections: normalizedSections,
    });

    const updated = await (this.prisma as any).$transaction(async (tx: any) => {
      const nextParentInput =
        data.parentQuotationId !== undefined
          ? data.parentQuotationId
          : (existing.parentQuotationId ?? null);
      const parentQuotationId =
        data.parentQuotationId !== undefined ||
        data.isVariationOrder !== undefined
          ? await this.validateParentQuotation(
              existing.projectId,
              nextParentInput,
              isVariationOrder,
              quotationId,
              tx,
            )
          : (existing.parentQuotationId ?? null);
      if (replacingSections) {
        await this.validateSectionMilestones(
          existing.projectId,
          normalizedSections,
          tx,
        );
        await this.validateItemMaterials(normalizedSections, tx);
        await tx.quotationSection.deleteMany({
          where: { quotationId },
        });
      } else if (
        data.pricingMode !== undefined &&
        data.pricingMode !== existing.pricingMode
      ) {
        // Re-persist section/item lineTotals when quotation-level pricingMode changes
        await tx.quotationSection.deleteMany({
          where: { quotationId },
        });
      }

      const shouldWriteSections =
        replacingSections ||
        (data.pricingMode !== undefined &&
          data.pricingMode !== existing.pricingMode);

      const row = await tx.projectQuotation.update({
        where: { id: quotationId },
        data: {
          title,
          clientName,
          clientPhone,
          clientAddress,
          pricingMode,
          isVariationOrder,
          parentQuotationId,
          overheadPct,
          contingencyPct,
          profitPct,
          vatPct,
          directCostTotal: computed.directCostTotal,
          subtotalBeforeVat: computed.subtotalBeforeVat,
          vatAmount: computed.vatAmount,
          grandTotal: computed.grandTotal,
          validUntil,
          note,
          ...(shouldWriteSections
            ? {
                sections: {
                  create: computed.sections.map((section) => ({
                    code: section.code,
                    title: section.title,
                    pricingMode: section.pricingMode,
                    milestoneId: section.milestoneId,
                    budgetCategoryCode: section.budgetCategoryCode,
                    sortOrder: section.sortOrder,
                    sectionTotal: section.sectionTotal,
                    items: {
                      create: section.items.map((item) => ({
                        code: item.code,
                        name: item.name,
                        unit: item.unit,
                        quantity: item.quantity,
                        areaFactor: item.areaFactor,
                        materialUnitPrice: item.materialUnitPrice,
                        laborUnitPrice: item.laborUnitPrice,
                        machineUnitPrice: item.machineUnitPrice,
                        unitPrice: item.unitPrice,
                        lineTotal: item.lineTotal,
                        budgetCategoryCode: item.budgetCategoryCode,
                        materialCatalogId: item.materialCatalogId,
                        sortOrder: item.sortOrder,
                        note: item.note,
                      })),
                    },
                  })),
                },
              }
            : {}),
        },
        include: {
          sections: {
            orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
            include: {
              items: {
                orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
              },
            },
          },
        },
      });
      await writeFinancialAuditLog(tx, {
        projectId: existing.projectId,
        entityType: "PROJECT_QUOTATION",
        entityId: quotationId,
        action: "UPDATE",
        actorId: actor.userId,
        beforeJson: {
          title: existing.title,
          subtotalBeforeVat: round2(Number(existing.subtotalBeforeVat ?? 0)),
          vatAmount: round2(Number(existing.vatAmount ?? 0)),
          grandTotal: round2(Number(existing.grandTotal ?? 0)),
        },
        afterJson: {
          title,
          subtotalBeforeVat: computed.subtotalBeforeVat,
          vatAmount: computed.vatAmount,
          grandTotal: computed.grandTotal,
        },
      });
      return row;
    });

    const approvalThreshold = await this.getProjectApprovalThreshold(
      existing.projectId,
    );
    return this.toQuotationDetail(updated, approvalThreshold);
  }

  public async updateQuotationStatus(
    quotationId: number,
    statusInput: unknown,
    actorUserId?: number,
    afterInTx?: (tx: any) => Promise<void>,
  ): Promise<ProjectQuotationDetail> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(quotationId, "Quotation ID");
    const nextStatus = this.assertQuotationStatus(statusInput);

    const existing = await this.loadQuotationWithSections(quotationId);
    if (nextStatus === "APPROVED" || nextStatus === "REJECTED") {
      await this.authz.assertProjectFinancialRole(
        actor,
        existing.projectId,
        ["DIRECTOR", "PM", "ACCOUNTANT"],
        "Bạn không có quyền duyệt hoặc từ chối báo giá của dự án này",
      );
    } else {
      await this.authz.assertProjectFinancialRole(
        actor,
        existing.projectId,
        ["DIRECTOR", "PM", "QS"],
        "Bạn không có quyền cập nhật trạng thái báo giá của dự án này",
      );
    }

    if (existing.appliedToBudgetAt != null) {
      throw new BadRequestException(
        "Không thể thay đổi trạng thái báo giá đã áp dụng vào ngân sách dự án",
      );
    }

    const allowedFrom = getAllowedQuotationFromStatuses(nextStatus);
    if (!allowedFrom.includes(existing.status as QuotationStatus)) {
      throw new BadRequestException(
        `Không thể chuyển trạng thái báo giá từ ${existing.status} sang ${nextStatus}`,
      );
    }

    const approvalThreshold = await this.getProjectApprovalThreshold(
      existing.projectId,
    );
    const subtotalBeforeVat = round2(Number(existing.subtotalBeforeVat ?? 0));
    if (nextStatus === "APPROVED") {
      assertDirectorApprovalIfRequired({
        approvalRequiredAbove: approvalThreshold,
        netAmount: subtotalBeforeVat,
        actor,
        message:
          "Báo giá vượt ngưỡng phê duyệt — yêu cầu quyền Giám đốc (ADMIN) để phê duyệt",
      });
    }

    const updated = await (this.prisma as any).$transaction(async (tx: any) => {
      const claimed = await tx.projectQuotation.updateMany({
        where: {
          id: quotationId,
          status: { in: allowedFrom },
          appliedToBudgetAt: null,
        },
        data: {
          status: nextStatus,
          approvedBy:
            nextStatus === "APPROVED"
              ? actor.userId
              : nextStatus === "DRAFT" || nextStatus === "REJECTED"
                ? null
                : existing.approvedBy,
        },
      });
      if (claimed.count !== 1) {
        throw new BadRequestException(
          `Không thể chuyển trạng thái báo giá sang ${nextStatus}`,
        );
      }
      await writeFinancialAuditLog(tx, {
        projectId: existing.projectId,
        entityType: "PROJECT_QUOTATION",
        entityId: quotationId,
        action: `STATUS_${nextStatus}`,
        actorId: actor.userId,
        beforeJson: { status: existing.status, subtotalBeforeVat },
        afterJson: { status: nextStatus, subtotalBeforeVat },
      });
      if (afterInTx) await afterInTx(tx);
      return this.loadQuotationWithSections(quotationId, tx);
    });

    return this.toQuotationDetail(updated, approvalThreshold);
  }

  public async cloneQuotation(
    quotationId: number,
    data: CloneProjectQuotationData = {},
    actorUserId?: number,
  ): Promise<ProjectQuotationDetail> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(quotationId, "Quotation ID");

    const source = await this.loadQuotationWithSections(quotationId);
    await this.authz.assertProjectFinancialRole(
      actor,
      source.projectId,
      ["DIRECTOR", "PM", "QS"],
      "Bạn không có quyền nhân bản báo giá của dự án này",
    );

    const baseCode = source.code.replace(/-V\d+$/i, "");
    const nextVersion = Number(source.version ?? 1) + 1;

    const cloned = await (this.prisma as any).$transaction(async (tx: any) => {
      // Never mark an already-applied quotation as SUPERSEDED; keep applied baseline quotations APPROVED
      if (data?.markPreviousSuperseded === true && source.appliedToBudgetAt == null) {
        await tx.projectQuotation.updateMany({
          where: { id: source.id, appliedToBudgetAt: null },
          data: { status: "SUPERSEDED" },
        });
      }

      let candidateCode = `${baseCode}-V${nextVersion}`;
      for (let suffix = 1; suffix <= 20; suffix++) {
        const collision = await tx.projectQuotation.findUnique({
          where: { code: candidateCode },
          select: { id: true },
        });
        if (!collision) break;
        candidateCode = `${baseCode}-V${nextVersion}-${suffix}`;
      }

      const sourceSections: any[] = Array.isArray(source.sections)
        ? source.sections
        : [];
      const computed = computeQuotationTotals({
        pricingMode: source.pricingMode,
        overheadPct: round2(Number(source.overheadPct ?? 0)),
        contingencyPct: round2(Number(source.contingencyPct ?? 0)),
        profitPct: round2(Number(source.profitPct ?? 0)),
        vatPct: round2(Number(source.vatPct ?? 8)),
        sections: sourceSections,
      });

      const title =
        typeof data?.title === "string" && data.title.trim()
          ? data.title.trim().slice(0, 191)
          : source.title;

      return tx.projectQuotation.create({
        data: {
          projectId: source.projectId,
          parentQuotationId: source.parentQuotationId ?? null,
          code: candidateCode,
          version: nextVersion,
          title,
          clientName: source.clientName,
          clientPhone: source.clientPhone,
          clientAddress: source.clientAddress,
          pricingMode: source.pricingMode,
          status: "DRAFT",
          isVariationOrder: Boolean(source.isVariationOrder),
          overheadPct: round2(Number(source.overheadPct ?? 0)),
          contingencyPct: round2(Number(source.contingencyPct ?? 0)),
          profitPct: round2(Number(source.profitPct ?? 0)),
          vatPct: round2(Number(source.vatPct ?? 8)),
          directCostTotal: computed.directCostTotal,
          subtotalBeforeVat: computed.subtotalBeforeVat,
          vatAmount: computed.vatAmount,
          grandTotal: computed.grandTotal,
          validUntil: source.validUntil,
          appliedToBudgetAt: null,
          exportedFileId: null,
          note: source.note,
          createdBy: actor.userId,
          approvedBy: null,
          sections: {
            create: computed.sections.map((section) => ({
              code: section.code,
              title: section.title,
              pricingMode: section.pricingMode,
              milestoneId: section.milestoneId,
              budgetCategoryCode: section.budgetCategoryCode,
              sortOrder: section.sortOrder,
              sectionTotal: section.sectionTotal,
              items: {
                create: section.items.map((item) => ({
                  code: item.code,
                  name: item.name,
                  unit: item.unit,
                  quantity: item.quantity,
                  areaFactor: item.areaFactor,
                  materialUnitPrice: item.materialUnitPrice,
                  laborUnitPrice: item.laborUnitPrice,
                  machineUnitPrice: item.machineUnitPrice,
                  unitPrice: item.unitPrice,
                  lineTotal: item.lineTotal,
                  budgetCategoryCode: item.budgetCategoryCode,
                  materialCatalogId: item.materialCatalogId,
                  sortOrder: item.sortOrder,
                  note: item.note,
                })),
              },
            })),
          },
        },
        include: {
          sections: {
            orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
            include: {
              items: {
                orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
              },
            },
          },
        },
      });
    });

    return this.toQuotationDetail(cloned);
  }

  public async applyBaseline(
    quotationId: number,
    data: ApplyQuotationBaselineData = {},
    actorUserId?: number,
  ): Promise<ApplyQuotationBaselineResult> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(quotationId, "Quotation ID");

    const budgetBasis: BaselineBudgetBasis =
      data?.budgetBasis ?? "DIRECT_COST";
    if (
      budgetBasis !== "DIRECT_COST" &&
      budgetBasis !== "SUBTOTAL_BEFORE_VAT"
    ) {
      throw new BadRequestException(
        "budgetBasis must be DIRECT_COST or SUBTOTAL_BEFORE_VAT",
      );
    }

    const allocationMode: BaselineAllocationMode =
      data?.allocationMode ?? "MERGE";
    if (allocationMode !== "REPLACE" && allocationMode !== "MERGE") {
      throw new BadRequestException(
        "allocationMode must be REPLACE or MERGE",
      );
    }

    const quotation = await this.loadQuotationWithSections(quotationId);
    await this.authz.assertProjectFinancialRole(
      actor,
      quotation.projectId,
      ["DIRECTOR", "PM", "ACCOUNTANT"],
      "Bạn không có quyền áp dụng báo giá vào ngân sách dự án",
    );

    if (quotation.status !== "APPROVED") {
      throw new BadRequestException(
        "Only APPROVED quotations can be applied to the project budget baseline",
      );
    }
    if (quotation.appliedToBudgetAt != null) {
      throw new BadRequestException(
        "This quotation has already been applied to the project budget baseline",
      );
    }

    const computed = computeQuotationTotals({
      pricingMode: quotation.pricingMode,
      overheadPct: round2(Number(quotation.overheadPct ?? 0)),
      contingencyPct: round2(Number(quotation.contingencyPct ?? 0)),
      profitPct: round2(Number(quotation.profitPct ?? 0)),
      vatPct: round2(Number(quotation.vatPct ?? 8)),
      sections: quotation.sections ?? [],
    });

    // SUBTOTAL_BEFORE_VAT uses costBaseWithOverhead (direct + overhead + contingency, excluding profit)
    // so allocations sum transparently to Project.budget and targetMargin preserves true contractor profit
    const budgetTarget =
      budgetBasis === "SUBTOTAL_BEFORE_VAT"
        ? computed.costBaseWithOverhead
        : computed.directCostTotal;

    const categoryAmounts = new Map<string, number>();
    for (const bucket of computed.categoryBreakdown) {
      categoryAmounts.set(bucket.categoryCode, round2(bucket.amount));
    }

    if (budgetBasis === "SUBTOTAL_BEFORE_VAT") {
      const indirectTotal = round2(
        computed.costBaseWithOverhead - computed.directCostTotal,
      );
      if (indirectTotal > 0) {
        categoryAmounts.set(
          "CONTINGENCY",
          round2((categoryAmounts.get("CONTINGENCY") ?? 0) + indirectTotal),
        );
      }
    }

    const result = await (this.prisma as any).$transaction(async (tx: any) => {
      const appliedAt = new Date();
      const claimed = await tx.projectQuotation.updateMany({
        where: {
          id: quotationId,
          status: "APPROVED",
          appliedToBudgetAt: null,
        },
        data: { appliedToBudgetAt: appliedAt },
      });
      if (claimed.count !== 1) {
        throw new BadRequestException(
          "This quotation is not APPROVED or has already been applied to the project budget baseline",
        );
      }

      const project = await tx.project.findUnique({
        where: { id: quotation.projectId, isDelete: false },
        select: {
          id: true,
          budget: true,
          contractValue: true,
          contractValueVat: true,
          contractValueGross: true,
          currency: true,
        },
      });
      if (!project) {
        throw new NotFoundException("Project not found");
      }

      // P0.2: Project.contractValue stores net pre-VAT selling total; VAT & gross are tracked separately.
      const isVO = Boolean(quotation.isVariationOrder);
      const nextContractValue = isVO
        ? round2(Number(project.contractValue ?? 0) + computed.subtotalBeforeVat)
        : computed.subtotalBeforeVat;
      const nextContractValueVat = isVO
        ? round2(Number(project.contractValueVat ?? 0) + computed.vatAmount)
        : computed.vatAmount;
      const nextContractValueGross = isVO
        ? round2(Number(project.contractValueGross ?? 0) + computed.grandTotal)
        : computed.grandTotal;
      const nextBudget = isVO
        ? round2(Number(project.budget ?? 0) + budgetTarget)
        : budgetTarget;

      const updatedProject = await tx.project.update({
        where: { id: project.id },
        data: {
          contractValue: nextContractValue,
          contractValueVat: nextContractValueVat,
          contractValueGross: nextContractValueGross,
          budget: nextBudget,
          modifiedBy: actor.userId,
        },
        select: {
          id: true,
          budget: true,
          contractValue: true,
          contractValueVat: true,
          contractValueGross: true,
          currency: true,
        },
      });

      const existingAllocations: any[] =
        await tx.projectBudgetAllocation.findMany({
          where: { projectId: project.id },
          orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
        });

      const [existingExpenses, existingSettlements, existingSubcontracts] =
        await Promise.all([
          tx.projectExpense.findMany({
            where: { projectId: project.id },
            select: { allocationId: true },
          }),
          tx.laborSettlement?.findMany
            ? tx.laborSettlement.findMany({
                where: { projectId: project.id },
                select: { allocationId: true },
              })
            : Promise.resolve([]),
          tx.subcontract?.findMany
            ? tx.subcontract.findMany({
                where: { projectId: project.id },
                select: { allocationId: true },
              })
            : Promise.resolve([]),
        ]);
      const protectedAllocationIds = new Set<number>();
      for (const exp of existingExpenses) {
        protectedAllocationIds.add(exp.allocationId);
      }
      for (const stl of existingSettlements) {
        protectedAllocationIds.add(stl.allocationId);
      }
      for (const sub of existingSubcontracts) {
        protectedAllocationIds.add(sub.allocationId);
      }

      const existingByCode = new Map<string, any>();
      for (const alloc of existingAllocations) {
        if (!existingByCode.has(alloc.categoryCode)) {
          existingByCode.set(alloc.categoryCode, alloc);
        }
      }

      let allocationsCreated = 0;
      let allocationsUpdated = 0;

      if (allocationMode === "REPLACE" && !isVO) {
        for (const alloc of existingAllocations) {
          if (
            !categoryAmounts.has(alloc.categoryCode) &&
            !protectedAllocationIds.has(alloc.id)
          ) {
            await tx.projectBudgetAllocation.delete({
              where: { id: alloc.id },
            });
          }
        }
      }

      let nextSortOrder =
        existingAllocations.reduce(
          (max, a) => Math.max(max, Number(a.sortOrder ?? 0)),
          0,
        ) + 1;

      for (const [categoryCode, amount] of categoryAmounts.entries()) {
        const existing = existingByCode.get(categoryCode);
        if (existing) {
          const nextAmount = isVO
            ? round2(Number(existing.allocatedAmount ?? 0) + amount)
            : round2(amount);
          await tx.projectBudgetAllocation.update({
            where: { id: existing.id },
            data: {
              allocatedAmount: nextAmount,
              name: existing.name || getBudgetCategoryName(categoryCode),
            },
          });
          allocationsUpdated += 1;
        } else {
          await tx.projectBudgetAllocation.create({
            data: {
              projectId: project.id,
              categoryCode,
              name: getBudgetCategoryName(categoryCode),
              sortOrder: nextSortOrder++,
              allocatedAmount: round2(amount),
              note: `Đồng bộ từ báo giá ${quotation.code}`,
            },
          });
          allocationsCreated += 1;
        }
      }

      // Sync linked MaterialCatalog items into ProjectMaterialPlan plannedQty
      if (tx.projectMaterialPlan?.upsert) {
        const materialPlanAgg = new Map<
          number,
          { qty: number; unitPrice: number; milestoneId: number | null; categoryCode: string | null }
        >();
        for (const section of computed.sections) {
          for (const item of section.items) {
            if (item.materialCatalogId == null) continue;
            const prev = materialPlanAgg.get(item.materialCatalogId);
            const itemPrice =
              item.materialUnitPrice > 0
                ? item.materialUnitPrice
                : item.unitPrice;
            if (prev) {
              prev.qty = round4(prev.qty + item.quantity);
              if (itemPrice > 0) prev.unitPrice = itemPrice;
            } else {
              materialPlanAgg.set(item.materialCatalogId, {
                qty: item.quantity,
                unitPrice: itemPrice,
                milestoneId: section.milestoneId ?? null,
                categoryCode:
                  item.budgetCategoryCode || section.budgetCategoryCode || null,
              });
            }
          }
        }

        if (materialPlanAgg.size > 0) {
          const allProjectAllocs: any[] =
            await tx.projectBudgetAllocation.findMany({
              where: { projectId: project.id },
              select: { id: true, categoryCode: true },
            });
          const allocIdByCode = new Map<string, number>();
          for (const a of allProjectAllocs) {
            if (!allocIdByCode.has(a.categoryCode)) {
              allocIdByCode.set(a.categoryCode, a.id);
            }
          }

          for (const [materialId, agg] of materialPlanAgg.entries()) {
            const existingPlan = tx.projectMaterialPlan.findUnique
              ? await tx.projectMaterialPlan.findUnique({
                  where: {
                    projectId_materialId: { projectId: project.id, materialId },
                  },
                })
              : null;
            const nextPlannedQty = isVO
              ? round4(Number(existingPlan?.plannedQty ?? 0) + agg.qty)
              : agg.qty;
            const allocationId =
              (agg.categoryCode ? allocIdByCode.get(agg.categoryCode) : null) ??
              null;

            await tx.projectMaterialPlan.upsert({
              where: {
                projectId_materialId: { projectId: project.id, materialId },
              },
              create: {
                projectId: project.id,
                materialId,
                milestoneId: agg.milestoneId,
                allocationId,
                plannedQty: nextPlannedQty,
                plannedUnitPrice: agg.unitPrice,
              },
              update: {
                plannedQty: nextPlannedQty,
                ...(agg.unitPrice > 0 ? { plannedUnitPrice: agg.unitPrice } : {}),
                ...(agg.milestoneId != null
                  ? { milestoneId: agg.milestoneId }
                  : {}),
                ...(allocationId != null ? { allocationId } : {}),
              },
            });
          }
        }
      }

      const updatedQuotation = await tx.projectQuotation.update({
        where: { id: quotation.id },
        data: {
          appliedToBudgetAt: appliedAt,
          directCostTotal: computed.directCostTotal,
          subtotalBeforeVat: computed.subtotalBeforeVat,
          vatAmount: computed.vatAmount,
          grandTotal: computed.grandTotal,
        },
        include: {
          sections: {
            orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
            include: {
              items: {
                orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
              },
            },
          },
        },
      });

      await writeFinancialAuditLog(tx, {
        projectId: project.id,
        entityType: "PROJECT_QUOTATION",
        entityId: quotation.id,
        action: "APPLY_BASELINE",
        actorId: actor.userId,
        beforeJson: {
          budget: round2(Number(project.budget ?? 0)),
          contractValue:
            project.contractValue != null
              ? round2(Number(project.contractValue))
              : null,
          contractValueVat:
            project.contractValueVat != null
              ? round2(Number(project.contractValueVat))
              : null,
          contractValueGross:
            project.contractValueGross != null
              ? round2(Number(project.contractValueGross))
              : null,
        },
        afterJson: {
          budget: nextBudget,
          contractValue: nextContractValue,
          contractValueVat: nextContractValueVat,
          contractValueGross: nextContractValueGross,
          budgetBasis,
          allocationMode,
          isVariationOrder: isVO,
        },
      });

      const approvalThreshold = await this.getProjectApprovalThreshold(
        project.id,
        tx,
      );

      return {
        quotation: this.toQuotationDetail(updatedQuotation, approvalThreshold),
        project: {
          id: updatedProject.id,
          budget: round2(Number(updatedProject.budget ?? 0)),
          contractValue:
            updatedProject.contractValue != null
              ? round2(Number(updatedProject.contractValue))
              : null,
          contractValueVat:
            updatedProject.contractValueVat != null
              ? round2(Number(updatedProject.contractValueVat))
              : null,
          contractValueGross:
            updatedProject.contractValueGross != null
              ? round2(Number(updatedProject.contractValueGross))
              : null,
          currency: updatedProject.currency ?? "VND",
        },
        allocationsCreated,
        allocationsUpdated,
      };
    });

    return result;
  }

  public async exportQuotationExcel(
    quotationId: number,
    actorUserId?: number,
  ): Promise<ExportQuotationExcelResult> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(quotationId, "Quotation ID");

    const quotationRow = await this.loadQuotationWithSections(quotationId);
    await this.authz.assertProjectFinancialRole(
      actor,
      quotationRow.projectId,
      ["DIRECTOR", "PM", "QS", "ACCOUNTANT"],
      "Bạn không có quyền xuất Excel báo giá của dự án này",
    );

    if (!this.fileService) {
      throw new BadRequestException("File storage service is not available");
    }

    const project = await this.prisma.project.findUnique({
      where: { id: quotationRow.projectId, isDelete: false },
      select: {
        id: true,
        name: true,
        projectCode: true,
        location: true,
        currency: true,
      },
    });
    if (!project) {
      throw new NotFoundException("Project not found");
    }

    const detail = this.toQuotationDetail(quotationRow);
    const buffer = await buildQuotationWorkbookBuffer({
      project: {
        name: project.name,
        projectCode: project.projectCode,
        location: project.location,
        currency: project.currency ?? "VND",
      },
      quotation: detail,
    });

    const safeCode = detail.code.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);
    const fileName = `${safeCode}_v${detail.version}.xlsx`;
    const priorExportedFileId = quotationRow.exportedFileId ?? null;

    const savedFile = await this.fileService.createFile(
      {
        projectId: project.id,
        fileName,
        originalName: fileName,
        mimeType: XLSX_MIME_TYPE,
        size: buffer.length,
        description: `Xuất báo giá ${detail.code} (v${detail.version}) - ${detail.title}`,
        folder: "quotations",
      },
      undefined,
      {
        originalname: fileName,
        mimetype: XLSX_MIME_TYPE,
        size: buffer.length,
        buffer,
      },
      actor.userId,
    );

    // Mark exported file read-only for ONLYOFFICE Mode A and supersede any prior exported file.
    if ((this.prisma as any).file?.update) {
      await (this.prisma as any).file
        .update({
          where: { id: savedFile.id },
          data: {
            isReadOnly: true,
            isSuperseded: false,
            previewMetaJson: {
              quotationExport: true,
              quotationId: detail.id,
              quotationCode: detail.code,
            },
          },
        })
        .catch(() => undefined);
    }
    if (
      priorExportedFileId != null &&
      priorExportedFileId !== savedFile.id &&
      (this.prisma as any).file?.updateMany
    ) {
      await (this.prisma as any).file
        .updateMany({
          where: { id: priorExportedFileId },
          data: { isSuperseded: true, isReadOnly: true },
        })
        .catch(() => undefined);
    }

    await (this.prisma as any).projectQuotation.update({
      where: { id: detail.id },
      data: { exportedFileId: savedFile.id },
    });

    return {
      fileId: savedFile.id,
      fileName: savedFile.fileName,
      quotationId: detail.id,
      exportedAt: new Date().toISOString(),
    };
  }

  public async importQuotationItems(
    projectId: number,
    quotationId: number,
    data: ImportQuotationItemsData,
    actorUserId?: number,
  ): Promise<ProjectQuotationDetail> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(projectId, "Project ID");
    this.assertPositiveInt(quotationId, "Quotation ID");
    await this.authz.assertProjectFinancialRole(
      actor,
      projectId,
      ["DIRECTOR", "PM", "QS"],
      "Bạn không có quyền import hạng mục BOQ vào báo giá của dự án này",
    );

    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new BadRequestException("Import payload is required");
    }
    const mode = data.mode;
    if (mode !== "REPLACE" && mode !== "APPEND") {
      throw new BadRequestException("mode must be REPLACE or APPEND");
    }
    if (!Array.isArray(data.sections) || data.sections.length === 0) {
      throw new BadRequestException("sections must be a non-empty array");
    }

    const existing = await this.loadQuotationWithSections(quotationId);
    if (existing.projectId !== projectId) {
      throw new NotFoundException("Quotation not found in this project");
    }
    if (
      existing.status === "APPROVED" ||
      existing.appliedToBudgetAt != null
    ) {
      throw new ConflictException(
        "Không thể import hạng mục vào báo giá đã phê duyệt (APPROVED) hoặc đã áp dụng ngân sách",
      );
    }
    if (existing.status !== "DRAFT" && existing.status !== "SENT") {
      throw new BadRequestException(
        "Chỉ có thể import hạng mục vào báo giá ở trạng thái DRAFT hoặc SENT",
      );
    }

    const incomingSections = this.normalizeSectionsInput(data.sections);
    const existingSections: QuotationSectionInput[] = (
      existing.sections ?? []
    ).map((s: any) => ({
      code: s.code,
      title: s.title,
      pricingMode: s.pricingMode ?? null,
      milestoneId: s.milestoneId ?? null,
      budgetCategoryCode: s.budgetCategoryCode ?? null,
      sortOrder: s.sortOrder,
      items: (s.items ?? []).map((it: any) => ({
        code: it.code ?? null,
        name: it.name,
        unit: it.unit,
        quantity: Number(it.quantity ?? 0),
        areaFactor: Number(it.areaFactor ?? 1),
        materialUnitPrice: Number(it.materialUnitPrice ?? 0),
        laborUnitPrice: Number(it.laborUnitPrice ?? 0),
        machineUnitPrice: Number(it.machineUnitPrice ?? 0),
        unitPrice: Number(it.unitPrice ?? 0),
        budgetCategoryCode: it.budgetCategoryCode ?? null,
        materialCatalogId: it.materialCatalogId ?? null,
        sortOrder: it.sortOrder,
        note: it.note ?? null,
      })),
    }));

    const maxExistingSort = existingSections.reduce(
      (max, s) => Math.max(max, Number(s.sortOrder ?? 0)),
      0,
    );
    const combinedSections: QuotationSectionInput[] =
      mode === "REPLACE"
        ? incomingSections
        : [
            ...existingSections,
            ...incomingSections.map((s, idx) => ({
              ...s,
              sortOrder: maxExistingSort + idx + 1,
            })),
          ];

    const overheadPct = round2(Number(existing.overheadPct ?? 0));
    const contingencyPct = round2(Number(existing.contingencyPct ?? 0));
    const profitPct = round2(Number(existing.profitPct ?? 0));
    const vatPct = round2(Number(existing.vatPct ?? 8));

    const computed = computeQuotationTotals({
      pricingMode: existing.pricingMode,
      overheadPct,
      contingencyPct,
      profitPct,
      vatPct,
      sections: combinedSections,
    });

    const updated = await (this.prisma as any).$transaction(async (tx: any) => {
      await this.validateSectionMilestones(projectId, combinedSections, tx);
      await this.validateItemMaterials(combinedSections, tx);
      await tx.quotationSection.deleteMany({ where: { quotationId } });

      const saved = await tx.projectQuotation.update({
        where: { id: quotationId },
        data: {
          directCostTotal: computed.directCostTotal,
          subtotalBeforeVat: computed.subtotalBeforeVat,
          vatAmount: computed.vatAmount,
          grandTotal: computed.grandTotal,
          sections: {
            create: computed.sections.map((section) => ({
              code: section.code,
              title: section.title,
              pricingMode: section.pricingMode,
              milestoneId: section.milestoneId,
              budgetCategoryCode: section.budgetCategoryCode,
              sortOrder: section.sortOrder,
              sectionTotal: section.sectionTotal,
              items: {
                create: section.items.map((item) => ({
                  code: item.code,
                  name: item.name,
                  unit: item.unit,
                  quantity: item.quantity,
                  areaFactor: item.areaFactor,
                  materialUnitPrice: item.materialUnitPrice,
                  laborUnitPrice: item.laborUnitPrice,
                  machineUnitPrice: item.machineUnitPrice,
                  unitPrice: item.unitPrice,
                  lineTotal: item.lineTotal,
                  budgetCategoryCode: item.budgetCategoryCode,
                  materialCatalogId: item.materialCatalogId,
                  sortOrder: item.sortOrder,
                  note: item.note,
                })),
              },
            })),
          },
        },
        include: {
          sections: {
            orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
            include: {
              items: {
                orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
              },
            },
          },
        },
      });

      await writeFinancialAuditLog(tx, {
        projectId,
        entityType: "PROJECT_QUOTATION",
        entityId: quotationId,
        action: "IMPORT_ITEMS",
        actorId: actor.userId,
        beforeJson: {
          sectionCount: existingSections.length,
          directCostTotal: round2(Number(existing.directCostTotal ?? 0)),
          subtotalBeforeVat: round2(Number(existing.subtotalBeforeVat ?? 0)),
          grandTotal: round2(Number(existing.grandTotal ?? 0)),
        },
        afterJson: {
          mode,
          importedSectionCount: incomingSections.length,
          sectionCount: computed.sections.length,
          directCostTotal: computed.directCostTotal,
          subtotalBeforeVat: computed.subtotalBeforeVat,
          grandTotal: computed.grandTotal,
        },
      });

      return saved;
    });

    const approvalThreshold = await this.getProjectApprovalThreshold(projectId);
    return this.toQuotationDetail(updated, approvalThreshold);
  }

  public async deleteQuotation(
    quotationId: number,
    actorUserId?: number,
  ): Promise<{ deleted: true; id: number }> {
    const actor = await this.authz.loadActor(actorUserId);
    this.assertPositiveInt(quotationId, "Quotation ID");

    const existing = await (this.prisma as any).projectQuotation.findUnique({
      where: { id: quotationId },
      select: {
        id: true,
        projectId: true,
        code: true,
        status: true,
        appliedToBudgetAt: true,
      },
    });
    if (!existing) {
      throw new NotFoundException("Quotation not found");
    }
    await this.authz.assertProjectFinancialRole(
      actor,
      existing.projectId,
      ["DIRECTOR", "PM"],
      "Bạn không có quyền xóa báo giá của dự án này",
    );

    if (existing.appliedToBudgetAt != null) {
      throw new BadRequestException(
        "Cannot delete a quotation that has already been applied to the project budget baseline",
      );
    }

    await (this.prisma as any).$transaction(async (tx: any) => {
      await tx.projectQuotation.delete({
        where: { id: quotationId },
      });
      await writeFinancialAuditLog(tx, {
        projectId: existing.projectId,
        entityType: "PROJECT_QUOTATION",
        entityId: quotationId,
        action: "DELETE",
        actorId: actor.userId,
        beforeJson: { id: existing.id, code: existing.code, status: existing.status },
        afterJson: null,
      });
    });
    return { deleted: true, id: quotationId };
  }
}
