export type ProjectProfileCode =
  | "TOWNHOUSE_TURNKEY"
  | "CIVIL_INDUSTRIAL"
  | "ME_INTERIOR"
  | "CUSTOM";

export type QuotationPricingMode =
  | "DETAILED_BREAKDOWN"
  | "UNIT_RATE"
  | "AREA_PACKAGE";

export type MaterialCostPolicy = "ON_PURCHASE_DIRECT" | "ON_SITE_ISSUE";

export type ExpenseSourceType =
  | "MANUAL"
  | "MATERIAL_PURCHASE"
  | "MATERIAL_ISSUE"
  | "MATERIAL_ADJUSTMENT"
  | "LABOR_TIMESHEET"
  | "SUBCONTRACT_PAYMENT"
  | "SALARY_ALLOCATION";

export type QuotationStatus =
  | "DRAFT"
  | "SENT"
  | "APPROVED"
  | "REJECTED"
  | "SUPERSEDED";

export type BaselineBudgetBasis = "DIRECT_COST" | "SUBTOTAL_BEFORE_VAT";
export type BaselineAllocationMode = "REPLACE" | "MERGE";

export interface ProjectCostConfigData {
  id: number | null;
  projectId: number;
  profileCode: ProjectProfileCode;
  defaultPricingMode: QuotationPricingMode;
  materialCostPolicy: MaterialCostPolicy;
  enableCentralWarehouse: boolean;
  enableDailyAttendance: boolean;
  enableSubcontract: boolean;
  enableSalaryAllocation: boolean;
  defaultOverheadPct: number;
  defaultContingencyPct: number;
  defaultProfitPct: number;
  defaultVatPct: number;
  otNormalMultiplier: number;
  otWeekendMultiplier: number;
  otHolidayMultiplier: number;
  approvalRequiredAbove: number | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface UpdateProjectCostConfigData {
  profileCode?: ProjectProfileCode;
  defaultPricingMode?: QuotationPricingMode;
  materialCostPolicy?: MaterialCostPolicy;
  enableCentralWarehouse?: boolean;
  enableDailyAttendance?: boolean;
  enableSubcontract?: boolean;
  enableSalaryAllocation?: boolean;
  defaultOverheadPct?: number;
  defaultContingencyPct?: number;
  defaultProfitPct?: number;
  defaultVatPct?: number;
  otNormalMultiplier?: number;
  otWeekendMultiplier?: number;
  otHolidayMultiplier?: number;
  approvalRequiredAbove?: number | null;
}

export interface ApplyCostConfigProfileData {
  profileCode: ProjectProfileCode;
}

export interface QuotationItemInput {
  code?: string | null;
  name: string;
  unit: string;
  quantity?: number;
  areaFactor?: number;
  materialUnitPrice?: number;
  laborUnitPrice?: number;
  machineUnitPrice?: number;
  unitPrice?: number;
  budgetCategoryCode?: string | null;
  materialCatalogId?: number | null;
  sortOrder?: number;
  note?: string | null;
}

export interface QuotationSectionInput {
  code?: string;
  title: string;
  pricingMode?: QuotationPricingMode | null;
  milestoneId?: number | null;
  budgetCategoryCode?: string | null;
  sortOrder?: number;
  items?: QuotationItemInput[];
}

export interface QuotationTemplatePayload {
  overheadPct?: number;
  contingencyPct?: number;
  profitPct?: number;
  vatPct?: number;
  sections: QuotationSectionInput[];
}

export interface QuotationTemplateData {
  id: number;
  code: string;
  name: string;
  profileCode: ProjectProfileCode;
  pricingMode: QuotationPricingMode;
  description: string | null;
  templateData: QuotationTemplatePayload;
  isSystem: boolean;
  createdBy: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateQuotationTemplateData {
  code?: string;
  name: string;
  profileCode?: ProjectProfileCode;
  pricingMode?: QuotationPricingMode;
  description?: string | null;
  templateData: QuotationTemplatePayload;
}

export interface QuotationItemData {
  id: number;
  sectionId: number;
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

export interface QuotationSectionData {
  id: number;
  quotationId: number;
  code: string;
  title: string;
  pricingMode: QuotationPricingMode | null;
  milestoneId: number | null;
  budgetCategoryCode: string | null;
  sortOrder: number;
  sectionTotal: number;
  items: QuotationItemData[];
}

export interface QuotationCategoryBreakdownItem {
  categoryCode: string;
  name: string;
  amount: number;
  pct: number;
}

export interface ProjectQuotationSummary {
  id: number;
  projectId: number;
  parentQuotationId: number | null;
  code: string;
  version: number;
  title: string;
  clientName: string | null;
  clientPhone: string | null;
  clientAddress: string | null;
  pricingMode: QuotationPricingMode;
  status: QuotationStatus;
  isVariationOrder: boolean;
  overheadPct: number;
  contingencyPct: number;
  profitPct: number;
  vatPct: number;
  directCostTotal: number;
  subtotalBeforeVat: number;
  vatAmount: number;
  grandTotal: number;
  validUntil: string | null;
  appliedToBudgetAt: string | null;
  exportedFileId: number | null;
  note: string | null;
  createdBy: number;
  approvedBy: number | null;
  createdAt: string;
  updatedAt: string;
  sectionCount?: number;
  needsDirectorApproval?: boolean;
}

export interface ProjectQuotationDetail extends ProjectQuotationSummary {
  overheadAmount: number;
  contingencyAmount: number;
  profitAmount: number;
  sections: QuotationSectionData[];
  categoryBreakdown: QuotationCategoryBreakdownItem[];
}

export interface CreateProjectQuotationData {
  code?: string;
  title: string;
  templateCode?: string;
  clientName?: string | null;
  clientPhone?: string | null;
  clientAddress?: string | null;
  pricingMode?: QuotationPricingMode;
  isVariationOrder?: boolean;
  parentQuotationId?: number | null;
  overheadPct?: number;
  contingencyPct?: number;
  profitPct?: number;
  vatPct?: number;
  validUntil?: string | null;
  note?: string | null;
  sections?: QuotationSectionInput[];
}

export interface UpdateProjectQuotationData {
  title?: string;
  clientName?: string | null;
  clientPhone?: string | null;
  clientAddress?: string | null;
  pricingMode?: QuotationPricingMode;
  isVariationOrder?: boolean;
  parentQuotationId?: number | null;
  overheadPct?: number;
  contingencyPct?: number;
  profitPct?: number;
  vatPct?: number;
  validUntil?: string | null;
  note?: string | null;
  sections?: QuotationSectionInput[];
}

export interface UpdateQuotationStatusData {
  status: QuotationStatus;
}

export interface CloneProjectQuotationData {
  title?: string;
  markPreviousSuperseded?: boolean;
}

export interface ApplyQuotationBaselineData {
  budgetBasis?: BaselineBudgetBasis;
  allocationMode?: BaselineAllocationMode;
}

export interface ApplyQuotationBaselineResult {
  quotation: ProjectQuotationDetail;
  project: {
    id: number;
    budget: number;
    contractValue: number | null;
    contractValueVat: number | null;
    contractValueGross: number | null;
    currency: string;
  };
  allocationsCreated: number;
  allocationsUpdated: number;
}

export type ImportQuotationItemsMode = "REPLACE" | "APPEND";

export interface ImportQuotationItemsData {
  mode: ImportQuotationItemsMode;
  sections: QuotationSectionInput[];
}

export interface ExportQuotationExcelResult {
  fileId: number;
  fileName: string;
  quotationId: number;
  exportedAt: string;
}

export interface OverviewQuotationSummaryData {
  totalCount: number;
  approvedCount: number;
  latestApprovedId: number | null;
  latestApprovedCode: string | null;
  latestApprovedGrandTotal?: number | null;
  targetMargin?: number | null;
  targetMarginPct?: number | null;
}
