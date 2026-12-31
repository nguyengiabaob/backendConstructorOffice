import type { MaterialCostPolicy } from "./IProjectQuotationService";

export type StockLocationType = "CENTRAL_WAREHOUSE" | "PROJECT_SITE";
export type MaterialTxType =
  | "PURCHASE_IMPORT"
  | "SITE_ISSUE"
  | "SITE_RETURN"
  | "ADJUSTMENT";
export type MaterialTxStatus = "DRAFT" | "APPROVED" | "POSTED" | "CANCELLED";

export interface MaterialCatalogItem {
  id: number;
  code: string;
  name: string;
  category: string;
  unit: string;
  referencePrice: number;
  defaultBudgetCategoryCode: string | null;
  specs: string | null;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CreateMaterialCatalogData {
  code?: string;
  name: string;
  category: string;
  unit: string;
  referencePrice?: number;
  defaultBudgetCategoryCode?: string | null;
  specs?: string | null;
  isActive?: boolean;
}

export type UpdateMaterialCatalogData = Partial<CreateMaterialCatalogData>;

export interface SupplierItem {
  id: number;
  code: string;
  name: string;
  taxCode: string | null;
  contactName: string | null;
  phone: string | null;
  email: string | null;
  address: string | null;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CreateSupplierData {
  code?: string;
  name: string;
  taxCode?: string | null;
  contactName?: string | null;
  phone?: string | null;
  email?: string | null;
  address?: string | null;
  isActive?: boolean;
}

export type UpdateSupplierData = Partial<CreateSupplierData>;

export interface StockLocationSummary {
  id: number;
  code: string;
  name: string;
  type: StockLocationType;
}

export interface ProjectMaterialRow {
  planId: number;
  projectId: number;
  materialId: number;
  code: string;
  name: string;
  category: string;
  unit: string;
  milestoneId: number | null;
  milestoneCode: string | null;
  milestoneTitle: string | null;
  allocationId: number | null;
  allocationName: string | null;
  plannedQty: number;
  plannedUnitPrice: number;
  plannedValue: number;
  purchasedQty: number;
  issuedQty: number;
  returnedQty: number;
  netConsumedQty: number;
  qtyOnHand: number;
  avgUnitCost: number;
  stockValue: number;
  consumedValue: number;
  minStockThreshold: number;
  isLowStock: boolean;
  isOverPlan: boolean;
  overPlanPct: number;
  zone: string | null;
  cocqVerified: boolean;
  etaDate: string | null;
  updatedAt: string;
}

export interface MaterialCategoryBreakdown {
  category: string;
  itemCount: number;
  plannedValue: number;
  stockValue: number;
  consumedValue: number;
}

export interface ProjectMaterialKpis {
  totalCatalogItems: number;
  plannedTotalValue: number;
  stockOnHandValue: number;
  purchasedTotalValue: number;
  consumedTotalValue: number;
  lowStockCount: number;
  overPlanCount: number;
}

export interface ProjectMaterialSummaryData {
  projectId: number;
  materialCostPolicy: MaterialCostPolicy;
  location: StockLocationSummary;
  kpis: ProjectMaterialKpis;
  items: ProjectMaterialRow[];
  categoryBreakdown: MaterialCategoryBreakdown[];
}

export interface UpsertProjectMaterialPlanData {
  materialId: number;
  milestoneId?: number | null;
  allocationId?: number | null;
  plannedQty?: number;
  plannedUnitPrice?: number;
  minStockThreshold?: number;
  zone?: string | null;
  cocqVerified?: boolean;
  etaDate?: string | null;
}

export interface MaterialTransactionItemInput {
  materialId: number;
  quantity: number;
  unitCost?: number;
  note?: string | null;
}

export interface CreateMaterialTransactionData {
  code?: string;
  type: MaterialTxType;
  locationId?: number;
  supplierId?: number | null;
  milestoneId?: number | null;
  allocationId?: number | null;
  transactionDate: string;
  vatPct?: number;
  freightCost?: number;
  invoiceFileId?: number | null;
  note?: string | null;
  postImmediately?: boolean;
  items: MaterialTransactionItemInput[];
}

export interface MaterialTransactionItemData {
  id: number;
  transactionId: number;
  materialId: number;
  materialCode: string;
  materialName: string;
  unit: string;
  quantity: number;
  unitCost: number;
  lineTotal: number;
  note: string | null;
}

export interface MaterialTransactionData {
  id: number;
  code: string;
  type: MaterialTxType;
  status: MaterialTxStatus;
  projectId: number;
  locationId: number;
  locationCode: string;
  locationName: string;
  supplierId: number | null;
  supplierName: string | null;
  milestoneId: number | null;
  milestoneCode: string | null;
  milestoneTitle: string | null;
  allocationId: number | null;
  allocationName: string | null;
  transactionDate: string;
  vatPct: number;
  vatAmount: number;
  freightCost: number;
  subtotalAmount: number;
  netAmount: number;
  totalAmount: number;
  needsDirectorApproval?: boolean;
  invoiceFileId: number | null;
  note: string | null;
  createdBy: number;
  approvedBy: number | null;
  postedAt: string | null;
  createdAt: string;
  updatedAt: string;
  items: MaterialTransactionItemData[];
}

export interface MaterialTransactionListQuery {
  type?: MaterialTxType;
  status?: MaterialTxStatus;
  milestoneId?: number;
  page?: number;
  pageSize?: number;
}

export interface MaterialTransactionListData {
  items: MaterialTransactionData[];
  total: number;
  page: number;
  pageSize: number;
}

export interface ExpenseBreakdownBySourceData {
  manual: number;
  material: number;
  labor: number;
  subcontractor: number;
}

export interface OverviewMaterialSummaryData {
  itemCount: number;
  plannedValue: number;
  stockOnHandValue: number;
  consumedValue: number;
  lowStockCount: number;
  overPlanCount: number;
}
