import type {
  MaterialCostPolicy,
  ProjectProfileCode,
  QuotationPricingMode,
  QuotationStatus,
  QuotationTemplateData,
} from "../../IService/IProjectQuotationService";

export const PROJECT_PROFILE_CODES: readonly ProjectProfileCode[] = [
  "TOWNHOUSE_TURNKEY",
  "CIVIL_INDUSTRIAL",
  "ME_INTERIOR",
  "CUSTOM",
];

export const QUOTATION_PRICING_MODES: readonly QuotationPricingMode[] = [
  "DETAILED_BREAKDOWN",
  "UNIT_RATE",
  "AREA_PACKAGE",
];

export const MATERIAL_COST_POLICIES: readonly MaterialCostPolicy[] = [
  "ON_PURCHASE_DIRECT",
  "ON_SITE_ISSUE",
];

export const QUOTATION_STATUSES: readonly QuotationStatus[] = [
  "DRAFT",
  "SENT",
  "APPROVED",
  "REJECTED",
  "SUPERSEDED",
];

export interface ProjectProfilePreset {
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
}

export const PROJECT_PROFILE_PRESETS: Readonly<
  Record<ProjectProfileCode, ProjectProfilePreset>
> = {
  TOWNHOUSE_TURNKEY: {
    profileCode: "TOWNHOUSE_TURNKEY",
    defaultPricingMode: "AREA_PACKAGE",
    materialCostPolicy: "ON_PURCHASE_DIRECT",
    enableCentralWarehouse: false,
    enableDailyAttendance: true,
    enableSubcontract: true,
    enableSalaryAllocation: false,
    defaultOverheadPct: 5,
    defaultContingencyPct: 3,
    defaultProfitPct: 12,
    defaultVatPct: 8,
    otNormalMultiplier: 1.5,
    otWeekendMultiplier: 2.0,
    otHolidayMultiplier: 3.0,
  },
  CIVIL_INDUSTRIAL: {
    profileCode: "CIVIL_INDUSTRIAL",
    defaultPricingMode: "DETAILED_BREAKDOWN",
    materialCostPolicy: "ON_SITE_ISSUE",
    enableCentralWarehouse: true,
    enableDailyAttendance: true,
    enableSubcontract: true,
    enableSalaryAllocation: true,
    defaultOverheadPct: 6,
    defaultContingencyPct: 5,
    defaultProfitPct: 10,
    defaultVatPct: 8,
    otNormalMultiplier: 1.5,
    otWeekendMultiplier: 2.0,
    otHolidayMultiplier: 3.0,
  },
  ME_INTERIOR: {
    profileCode: "ME_INTERIOR",
    defaultPricingMode: "UNIT_RATE",
    materialCostPolicy: "ON_SITE_ISSUE",
    enableCentralWarehouse: true,
    enableDailyAttendance: true,
    enableSubcontract: true,
    enableSalaryAllocation: false,
    defaultOverheadPct: 5,
    defaultContingencyPct: 3,
    defaultProfitPct: 15,
    defaultVatPct: 8,
    otNormalMultiplier: 1.5,
    otWeekendMultiplier: 2.0,
    otHolidayMultiplier: 3.0,
  },
  CUSTOM: {
    profileCode: "CUSTOM",
    defaultPricingMode: "DETAILED_BREAKDOWN",
    materialCostPolicy: "ON_PURCHASE_DIRECT",
    enableCentralWarehouse: false,
    enableDailyAttendance: true,
    enableSubcontract: true,
    enableSalaryAllocation: false,
    defaultOverheadPct: 0,
    defaultContingencyPct: 0,
    defaultProfitPct: 0,
    defaultVatPct: 8,
    otNormalMultiplier: 1.5,
    otWeekendMultiplier: 2.0,
    otHolidayMultiplier: 3.0,
  },
};

export const BUDGET_CATEGORY_NAMES: Readonly<Record<string, string>> = {
  STRUCTURE: "Vật tư kết cấu & hoàn thiện",
  ME_FIRE: "Hệ thống cơ điện & PCCC (M&E)",
  LABOR_OPS: "Nhân công & Vận hành hiện trường",
  MACHINE: "Máy thi công & Thiết bị",
  CONTINGENCY: "Chi phí chung & Dự phòng",
  GENERAL: "Hạng mục chung",
};

export function getBudgetCategoryName(categoryCode: string): string {
  return BUDGET_CATEGORY_NAMES[categoryCode] ?? categoryCode;
}

const SYSTEM_TEMPLATE_TIMESTAMP = "2026-01-01T00:00:00.000Z";

export const BUILT_IN_QUOTATION_TEMPLATES: readonly QuotationTemplateData[] = [
  {
    id: -1,
    code: "SYS_TOWNHOUSE",
    name: "Nhà phố / Biệt thự trọn gói",
    profileCode: "TOWNHOUSE_TURNKEY",
    pricingMode: "AREA_PACKAGE",
    description:
      "Mẫu báo giá theo diện tích m2 xây dựng trọn gói với hệ số móng 50%, thân 100%, mái 30% và hoàn thiện M&E.",
    isSystem: true,
    createdBy: null,
    createdAt: SYSTEM_TEMPLATE_TIMESTAMP,
    updatedAt: SYSTEM_TEMPLATE_TIMESTAMP,
    templateData: {
      overheadPct: 5,
      contingencyPct: 3,
      profitPct: 12,
      vatPct: 8,
      sections: [
        {
          code: "I",
          title: "Phần móng (hệ số 50%)",
          pricingMode: "AREA_PACKAGE",
          budgetCategoryCode: "STRUCTURE",
          sortOrder: 1,
          items: [
            {
              code: "M.01",
              name: "Thi công móng băng / móng cọc BTCT M250",
              unit: "m2",
              quantity: 80,
              areaFactor: 0.5,
              unitPrice: 5800000,
              budgetCategoryCode: "STRUCTURE",
              sortOrder: 1,
            },
          ],
        },
        {
          code: "II",
          title: "Phần thân (hệ số 100%)",
          pricingMode: "AREA_PACKAGE",
          budgetCategoryCode: "STRUCTURE",
          sortOrder: 2,
          items: [
            {
              code: "T.01",
              name: "Sàn tầng trệt kết cấu khung BTCT & tường bao",
              unit: "m2",
              quantity: 80,
              areaFactor: 1,
              unitPrice: 5800000,
              budgetCategoryCode: "STRUCTURE",
              sortOrder: 1,
            },
            {
              code: "T.02",
              name: "Sàn lầu 1 & lầu 2 hoàn thiện cơ bản",
              unit: "m2",
              quantity: 160,
              areaFactor: 1,
              unitPrice: 5800000,
              budgetCategoryCode: "STRUCTURE",
              sortOrder: 2,
            },
          ],
        },
        {
          code: "III",
          title: "Phần mái (hệ số 30%)",
          pricingMode: "AREA_PACKAGE",
          budgetCategoryCode: "STRUCTURE",
          sortOrder: 3,
          items: [
            {
              code: "R.01",
              name: "Mái BTCT chống thấm & cán nền hoàn thiện",
              unit: "m2",
              quantity: 80,
              areaFactor: 0.3,
              unitPrice: 5800000,
              budgetCategoryCode: "STRUCTURE",
              sortOrder: 1,
            },
          ],
        },
        {
          code: "IV",
          title: "Hoàn thiện & M&E",
          pricingMode: "AREA_PACKAGE",
          budgetCategoryCode: "ME_FIRE",
          sortOrder: 4,
          items: [
            {
              code: "ME.01",
              name: "Hệ thống điện nước âm tường, chiếu sáng & thiết bị vệ sinh",
              unit: "m2",
              quantity: 240,
              areaFactor: 1,
              unitPrice: 850000,
              budgetCategoryCode: "ME_FIRE",
              sortOrder: 1,
            },
            {
              code: "HT.01",
              name: "Sơn nước nội ngoại thất, lan can & hoàn thiện mặt tiền",
              unit: "m2",
              quantity: 240,
              areaFactor: 1,
              unitPrice: 650000,
              budgetCategoryCode: "LABOR_OPS",
              sortOrder: 2,
            },
          ],
        },
      ],
    },
  },
  {
    id: -2,
    code: "SYS_CIVIL",
    name: "Công trình dân dụng / Nhà xưởng",
    profileCode: "CIVIL_INDUSTRIAL",
    pricingMode: "DETAILED_BREAKDOWN",
    description:
      "Mẫu dự toán bóc tách đơn giá chi tiết Vật liệu + Nhân công + Máy thi công cho công trình dân dụng và nhà xưởng.",
    isSystem: true,
    createdBy: null,
    createdAt: SYSTEM_TEMPLATE_TIMESTAMP,
    updatedAt: SYSTEM_TEMPLATE_TIMESTAMP,
    templateData: {
      overheadPct: 6,
      contingencyPct: 5,
      profitPct: 10,
      vatPct: 8,
      sections: [
        {
          code: "I",
          title: "Chuẩn bị & Móng",
          pricingMode: "DETAILED_BREAKDOWN",
          budgetCategoryCode: "STRUCTURE",
          sortOrder: 1,
          items: [
            {
              code: "CV.01",
              name: "Đào đất hố móng, san lấp và vận chuyển đất thừa",
              unit: "m3",
              quantity: 350,
              materialUnitPrice: 0,
              laborUnitPrice: 45000,
              machineUnitPrice: 120000,
              budgetCategoryCode: "MACHINE",
              sortOrder: 1,
            },
            {
              code: "CV.02",
              name: "Bê tông lót móng đá 4x6 M100",
              unit: "m3",
              quantity: 45,
              materialUnitPrice: 1150000,
              laborUnitPrice: 220000,
              machineUnitPrice: 85000,
              budgetCategoryCode: "STRUCTURE",
              sortOrder: 2,
            },
            {
              code: "CV.03",
              name: "Đài móng & đà kiềng BTCT thương phẩm M300",
              unit: "m3",
              quantity: 120,
              materialUnitPrice: 2850000,
              laborUnitPrice: 620000,
              machineUnitPrice: 210000,
              budgetCategoryCode: "STRUCTURE",
              sortOrder: 3,
            },
          ],
        },
        {
          code: "II",
          title: "Kết cấu phần thân",
          pricingMode: "DETAILED_BREAKDOWN",
          budgetCategoryCode: "STRUCTURE",
          sortOrder: 2,
          items: [
            {
              code: "KC.01",
              name: "Cột, dầm, sàn BTCT M300 & cốt thép CB400-V",
              unit: "m3",
              quantity: 280,
              materialUnitPrice: 3150000,
              laborUnitPrice: 780000,
              machineUnitPrice: 240000,
              budgetCategoryCode: "STRUCTURE",
              sortOrder: 1,
            },
            {
              code: "KC.02",
              name: "Xây tường bao gạch không nung dày 200mm",
              unit: "m2",
              quantity: 650,
              materialUnitPrice: 260000,
              laborUnitPrice: 145000,
              machineUnitPrice: 20000,
              budgetCategoryCode: "STRUCTURE",
              sortOrder: 2,
            },
          ],
        },
        {
          code: "III",
          title: "Hệ thống M&E & PCCC",
          pricingMode: "DETAILED_BREAKDOWN",
          budgetCategoryCode: "ME_FIRE",
          sortOrder: 3,
          items: [
            {
              code: "ME.01",
              name: "Hệ thống điện động lực, tủ tổng MSB & chiếu sáng",
              unit: "hệ",
              quantity: 1,
              materialUnitPrice: 280000000,
              laborUnitPrice: 85000000,
              machineUnitPrice: 15000000,
              budgetCategoryCode: "ME_FIRE",
              sortOrder: 1,
            },
            {
              code: "ME.02",
              name: "Hệ thống PCCC Sprinkler & báo cháy tự động",
              unit: "hệ",
              quantity: 1,
              materialUnitPrice: 210000000,
              laborUnitPrice: 65000000,
              machineUnitPrice: 12000000,
              budgetCategoryCode: "ME_FIRE",
              sortOrder: 2,
            },
          ],
        },
        {
          code: "IV",
          title: "Hoàn thiện & Bàn giao",
          pricingMode: "DETAILED_BREAKDOWN",
          budgetCategoryCode: "LABOR_OPS",
          sortOrder: 4,
          items: [
            {
              code: "HT.01",
              name: "Trát tường, bả matit & sơn hoàn thiện 3 lớp",
              unit: "m2",
              quantity: 1300,
              materialUnitPrice: 95000,
              laborUnitPrice: 85000,
              machineUnitPrice: 10000,
              budgetCategoryCode: "LABOR_OPS",
              sortOrder: 1,
            },
            {
              code: "HT.02",
              name: "Vệ sinh công nghiệp, kiểm định & nghiệm thu bàn giao",
              unit: "gói",
              quantity: 1,
              materialUnitPrice: 12000000,
              laborUnitPrice: 25000000,
              machineUnitPrice: 8000000,
              budgetCategoryCode: "LABOR_OPS",
              sortOrder: 2,
            },
          ],
        },
      ],
    },
  },
  {
    id: -3,
    code: "SYS_ME_INTERIOR",
    name: "Thi công Cơ điện M&E / Nội thất",
    profileCode: "ME_INTERIOR",
    pricingMode: "UNIT_RATE",
    description:
      "Mẫu báo giá theo đơn giá trọn hạng mục cho gói thầu thi công Cơ điện M&E và hoàn thiện nội thất.",
    isSystem: true,
    createdBy: null,
    createdAt: SYSTEM_TEMPLATE_TIMESTAMP,
    updatedAt: SYSTEM_TEMPLATE_TIMESTAMP,
    templateData: {
      overheadPct: 5,
      contingencyPct: 3,
      profitPct: 15,
      vatPct: 8,
      sections: [
        {
          code: "I",
          title: "Hệ thống điện & Chiếu sáng",
          pricingMode: "UNIT_RATE",
          budgetCategoryCode: "ME_FIRE",
          sortOrder: 1,
          items: [
            {
              code: "EL.01",
              name: "Cung cấp & lắp đặt tủ điện phân phối DB",
              unit: "tủ",
              quantity: 4,
              unitPrice: 18500000,
              budgetCategoryCode: "ME_FIRE",
              sortOrder: 1,
            },
            {
              code: "EL.02",
              name: "Kéo dây điện, ống luồn PVC âm trần & công tắc ổ cắm",
              unit: "điểm",
              quantity: 120,
              unitPrice: 420000,
              budgetCategoryCode: "ME_FIRE",
              sortOrder: 2,
            },
            {
              code: "EL.03",
              name: "Đèn LED Panel 600x600 & Downlight âm trần",
              unit: "bộ",
              quantity: 85,
              unitPrice: 550000,
              budgetCategoryCode: "ME_FIRE",
              sortOrder: 3,
            },
          ],
        },
        {
          code: "II",
          title: "Cấp thoát nước & ĐHKK",
          pricingMode: "UNIT_RATE",
          budgetCategoryCode: "ME_FIRE",
          sortOrder: 2,
          items: [
            {
              code: "PL.01",
              name: "Hệ thống ống cấp nước PPR & thoát nước uPVC",
              unit: "m",
              quantity: 180,
              unitPrice: 280000,
              budgetCategoryCode: "ME_FIRE",
              sortOrder: 1,
            },
            {
              code: "AC.01",
              name: "Cung cấp & lắp đặt hệ thống điều hòa âm trần nối ống gió",
              unit: "bộ",
              quantity: 6,
              unitPrice: 38000000,
              budgetCategoryCode: "ME_FIRE",
              sortOrder: 2,
            },
          ],
        },
        {
          code: "III",
          title: "Hoàn thiện nội thất",
          pricingMode: "UNIT_RATE",
          budgetCategoryCode: "STRUCTURE",
          sortOrder: 3,
          items: [
            {
              code: "IN.01",
              name: "Trần thạch cao khung xương chìm Vĩnh Tường & sơn bả",
              unit: "m2",
              quantity: 220,
              unitPrice: 320000,
              budgetCategoryCode: "STRUCTURE",
              sortOrder: 1,
            },
            {
              code: "IN.02",
              name: "Vách ngăn gỗ công nghiệp MDF chống ẩm & kính cường lực",
              unit: "m2",
              quantity: 95,
              unitPrice: 1850000,
              budgetCategoryCode: "STRUCTURE",
              sortOrder: 2,
            },
          ],
        },
      ],
    },
  },
  {
    id: -4,
    code: "SYS_BLANK",
    name: "Báo giá trống tùy chỉnh",
    profileCode: "CUSTOM",
    pricingMode: "DETAILED_BREAKDOWN",
    description: "Khởi tạo báo giá trống với 1 hạng mục mẫu để nhập liệu tự do.",
    isSystem: true,
    createdBy: null,
    createdAt: SYSTEM_TEMPLATE_TIMESTAMP,
    updatedAt: SYSTEM_TEMPLATE_TIMESTAMP,
    templateData: {
      overheadPct: 0,
      contingencyPct: 0,
      profitPct: 0,
      vatPct: 8,
      sections: [
        {
          code: "I",
          title: "Hạng mục 1",
          pricingMode: null,
          budgetCategoryCode: "GENERAL",
          sortOrder: 1,
          items: [],
        },
      ],
    },
  },
];

export function findBuiltInTemplate(
  templateCode: string,
): QuotationTemplateData | undefined {
  return BUILT_IN_QUOTATION_TEMPLATES.find((t) => t.code === templateCode);
}
