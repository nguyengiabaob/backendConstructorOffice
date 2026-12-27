import "reflect-metadata";
import assert from "node:assert/strict";
import { BadRequestException, ForbiddenException } from "@nestjs/common";
import { PATH_METADATA } from "@nestjs/common/constants";
import { Prisma } from "@prisma/client";
import type { PrismaService } from "../../../shared/Database/prisma.service";
import { LaborController } from "../../controllers/labor.controller";
import {
  computeAttendanceCost,
  computeMonthlyPeriodFraction,
  computeSubcontractAcceptanceAmounts,
  LaborService,
} from "./labor.service";

function checkAttendanceAndAcceptanceMath() {
  // Normal day + 2h OT normal (1.5x) + allowance
  // dailyRate = 800,000 => hourly = 100,000 => 1*800,000 + 2*100,000*1.5 + 50,000 = 1,150,000
  const normal = computeAttendanceCost({
    status: "PRESENT",
    workUnits: 1,
    otHours: 2,
    otType: "NORMAL",
    allowanceAmount: 50000,
    projectDailyRate: 800000,
    otNormalMultiplier: 1.5,
    otWeekendMultiplier: 2.0,
    otHolidayMultiplier: 3.0,
  });
  assert.equal(normal.computedCost, 1150000);

  // Weekend OT (2.0x) with default HALF_DAY = 0.5 units and dailyAllowance fallback
  // 0.5*800,000 + 4*100,000*2.0 + 30,000 = 400,000 + 800,000 + 30,000 = 1,230,000
  const halfWeekend = computeAttendanceCost({
    status: "HALF_DAY",
    otHours: 4,
    otType: "WEEKEND",
    projectDailyRate: 800000,
    dailyAllowance: 30000,
    otWeekendMultiplier: 2.0,
  });
  assert.equal(halfWeekend.workUnits, 0.5);
  assert.equal(halfWeekend.allowanceAmount, 30000);
  assert.equal(halfWeekend.computedCost, 1230000);

  // Holiday OT (3.0x)
  const holiday = computeAttendanceCost({
    status: "PRESENT",
    workUnits: 1,
    otHours: 2,
    otType: "HOLIDAY",
    allowanceAmount: 0,
    projectDailyRate: 800000,
    otHolidayMultiplier: 3.0,
  });
  assert.equal(holiday.computedCost, 1400000);

  // ABSENT / LEAVE zero out everything
  const absent = computeAttendanceCost({
    status: "ABSENT",
    workUnits: 1,
    otHours: 3,
    allowanceAmount: 50000,
    projectDailyRate: 800000,
  });
  assert.deepEqual(
    {
      workUnits: absent.workUnits,
      otHours: absent.otHours,
      allowanceAmount: absent.allowanceAmount,
      computedCost: absent.computedCost,
    },
    { workUnits: 0, otHours: 0, allowanceAmount: 0, computedCost: 0 },
  );

  // Period fraction: full month (28-31 days) = 1, 15 days = 0.5
  assert.equal(
    computeMonthlyPeriodFraction(
      new Date("2026-07-01T00:00:00.000Z"),
      new Date("2026-07-31T00:00:00.000Z"),
    ),
    1,
  );
  assert.equal(
    computeMonthlyPeriodFraction(
      new Date("2026-02-01T00:00:00.000Z"),
      new Date("2026-02-28T00:00:00.000Z"),
    ),
    1,
  );
  assert.equal(
    computeMonthlyPeriodFraction(
      new Date("2026-07-01T00:00:00.000Z"),
      new Date("2026-07-15T00:00:00.000Z"),
    ),
    0.5,
  );

  // Subcontract UNIT_RATE acceptance with 5% retention
  const unitAcc = computeSubcontractAcceptanceAmounts({
    pricingType: "UNIT_RATE",
    contractValue: 50000000,
    unitPrice: 250000,
    retentionPct: 5,
    acceptedQty: 40,
  });
  assert.equal(unitAcc.grossAmount, 10000000);
  assert.equal(unitAcc.retentionAmount, 500000);
  assert.equal(unitAcc.netPayable, 9500000);

  // Subcontract LUMP_SUM acceptance by pct (30%) with 10% retention
  const lumpAcc = computeSubcontractAcceptanceAmounts({
    pricingType: "LUMP_SUM",
    contractValue: 200000000,
    unitPrice: null,
    retentionPct: 10,
    acceptedPct: 30,
  });
  assert.equal(lumpAcc.grossAmount, 60000000);
  assert.equal(lumpAcc.retentionAmount, 6000000);
  assert.equal(lumpAcc.netPayable, 54000000);
}

async function checkServiceWorkflows() {
  const workers: any[] = [];
  const assignments: any[] = [];
  const attendances: any[] = [];
  const settlements: any[] = [];
  const subcontracts: any[] = [];
  const acceptances: any[] = [];
  const allocations: any[] = [];
  const expenses: any[] = [];
  const milestones: any[] = [
    { id: 100, projectId: 10, code: "02", title: "Móng" },
  ];

  let nextId = 1;
  const projectRecord = {
    id: 10,
    name: "Villa Sunrise",
    createdBy: 7,
    managerIds: [],
    participantIds: [9],
    isDelete: false,
  };
  const costConfigRow = {
    id: 1,
    projectId: 10,
    profileCode: "TOWNHOUSE_TURNKEY",
    defaultPricingMode: "DETAILED_BREAKDOWN",
    materialCostPolicy: "ON_PURCHASE_DIRECT",
    enableCentralWarehouse: false,
    enableDailyAttendance: true,
    enableSubcontract: true,
    enableSalaryAllocation: true,
    defaultOverheadPct: new Prisma.Decimal("5"),
    defaultContingencyPct: new Prisma.Decimal("5"),
    defaultProfitPct: new Prisma.Decimal("10"),
    defaultVatPct: new Prisma.Decimal("8"),
    otNormalMultiplier: new Prisma.Decimal("1.5"),
    otWeekendMultiplier: new Prisma.Decimal("2.0"),
    otHolidayMultiplier: new Prisma.Decimal("3.0"),
    approvalRequiredAbove: new Prisma.Decimal("10000000"),
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const prisma: any = {
    user: {
      findUnique: async ({ where }: any) => {
        if (where.id === 1) return { id: 1, isActive: true, role: "ADMIN" };
        if (where.id === 7) return { id: 7, isActive: true, role: "USER" };
        if (where.id === 9) return { id: 9, isActive: true, role: "USER" };
        return null;
      },
    },
    project: {
      findUnique: async ({ where }: any) =>
        where.id === 10 ? projectRecord : null,
    },
    projectCostConfig: {
      findUnique: async ({ where }: any) =>
        where.projectId === 10 ? costConfigRow : null,
    },
    projectMilestone: {
      findUnique: async ({ where }: any) =>
        milestones.find((m) => m.id === where.id) ?? null,
    },
    file: {
      findUnique: async () => null,
    },
    projectBudgetAllocation: {
      findUnique: async ({ where }: any) =>
        allocations.find((a) => a.id === where.id) ?? null,
      findMany: async ({ where }: any) =>
        allocations.filter((a) => a.projectId === where.projectId),
      create: async ({ data }: any) => {
        const row = { id: nextId++, ...data };
        allocations.push(row);
        return row;
      },
    },
    worker: {
      findMany: async () =>
        workers.map((w) => ({
          ...w,
          assignments: assignments
            .filter((a) => a.workerId === w.id && a.isActive)
            .map((a) => ({ ...a, project: projectRecord })),
        })),
      findUnique: async ({ where }: any) =>
        workers.find((w) => w.id === where.id) ?? null,
      create: async ({ data }: any) => {
        const row = {
          id: nextId++,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        workers.push(row);
        return { ...row, assignments: [] };
      },
      update: async ({ where, data }: any) => {
        const w = workers.find((x) => x.id === where.id);
        Object.assign(w, data, { updatedAt: new Date() });
        return { ...w, assignments: [] };
      },
      delete: async ({ where }: any) => {
        const idx = workers.findIndex((x) => x.id === where.id);
        return workers.splice(idx, 1)[0];
      },
    },
    projectLaborAssignment: {
      findMany: async ({ where }: any) =>
        assignments
          .filter(
            (a) =>
              (where.projectId === undefined ||
                a.projectId === where.projectId) &&
              (where.isActive === undefined || a.isActive === where.isActive) &&
              (where.payModel === undefined || a.payModel === where.payModel) &&
              (where.id?.in === undefined || where.id.in.includes(a.id)),
          )
          .map((a) => ({
            ...a,
            worker: workers.find((w) => w.id === a.workerId),
          })),
      findUnique: async ({ where }: any) => {
        const a = assignments.find((x) => x.id === where.id);
        return a
          ? { ...a, worker: workers.find((w) => w.id === a.workerId) }
          : null;
      },
      count: async ({ where }: any) =>
        assignments.filter((a) => a.workerId === where.workerId).length,
      create: async ({ data }: any) => {
        const row = {
          id: nextId++,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        assignments.push(row);
        return {
          ...row,
          worker: workers.find((w) => w.id === row.workerId),
        };
      },
      update: async ({ where, data }: any) => {
        const a = assignments.find((x) => x.id === where.id);
        Object.assign(a, data, { updatedAt: new Date() });
        return { ...a, worker: workers.find((w) => w.id === a.workerId) };
      },
      delete: async ({ where }: any) => {
        const idx = assignments.findIndex((x) => x.id === where.id);
        return assignments.splice(idx, 1)[0];
      },
    },
    dailyAttendance: {
      findMany: async ({ where }: any) =>
        attendances
          .filter((att) => {
            if (where.projectId !== undefined && att.projectId !== where.projectId)
              return false;
            if (
              where.settlementId !== undefined &&
              att.settlementId !== where.settlementId
            )
              return false;
            if (where.assignmentId !== undefined) {
              if (typeof where.assignmentId === "number") {
                if (att.assignmentId !== where.assignmentId) return false;
              } else if (
                where.assignmentId.in &&
                !where.assignmentId.in.includes(att.assignmentId)
              ) {
                return false;
              }
            }
            if (where.workDate?.gte && att.workDate < where.workDate.gte)
              return false;
            if (where.workDate?.lte && att.workDate > where.workDate.lte)
              return false;
            if (where.workDate?.lt && att.workDate >= where.workDate.lt)
              return false;
            return true;
          })
          .map((att) => {
            const assign = assignments.find((a) => a.id === att.assignmentId);
            return {
              ...att,
              assignment: assign
                ? { ...assign, worker: workers.find((w) => w.id === assign.workerId) }
                : null,
              milestone: milestones.find((m) => m.id === att.milestoneId) ?? null,
            };
          }),
      findUnique: async ({ where }: any) => {
        if (where.id !== undefined) {
          return attendances.find((a) => a.id === where.id) ?? null;
        }
        if (where.assignmentId_workDate) {
          const { assignmentId, workDate } = where.assignmentId_workDate;
          return (
            attendances.find(
              (a) =>
                a.assignmentId === assignmentId &&
                a.workDate.getTime() === workDate.getTime(),
            ) ?? null
          );
        }
        return null;
      },
      count: async ({ where }: any) =>
        attendances.filter((a) => a.assignmentId === where.assignmentId).length,
      upsert: async ({ where, create, update }: any) => {
        const { assignmentId, workDate } = where.assignmentId_workDate;
        let row = attendances.find(
          (a) =>
            a.assignmentId === assignmentId &&
            a.workDate.getTime() === workDate.getTime(),
        );
        if (row) {
          Object.assign(row, update, { updatedAt: new Date() });
        } else {
          row = {
            id: nextId++,
            settlementId: null,
            createdAt: new Date(),
            updatedAt: new Date(),
            ...create,
          };
          attendances.push(row);
        }
        const assign = assignments.find((a) => a.id === row.assignmentId);
        return {
          ...row,
          assignment: assign
            ? { ...assign, worker: workers.find((w) => w.id === assign.workerId) }
            : null,
          milestone: milestones.find((m) => m.id === row.milestoneId) ?? null,
        };
      },
      updateMany: async ({ where, data }: any) => {
        let count = 0;
        for (const att of attendances) {
          const matchId = !where.id?.in || where.id.in.includes(att.id);
          const matchStl =
            where.settlementId === undefined ||
            att.settlementId === where.settlementId;
          if (matchId && matchStl) {
            Object.assign(att, data);
            count++;
          }
        }
        return { count };
      },
      delete: async ({ where }: any) => {
        const idx = attendances.findIndex((a) => a.id === where.id);
        return attendances.splice(idx, 1)[0];
      },
    },
    laborSettlement: {
      findMany: async ({ where }: any) =>
        settlements
          .filter((s) => s.projectId === where.projectId)
          .map((s) => ({
            ...s,
            allocation: allocations.find((a) => a.id === s.allocationId),
          })),
      findUnique: async ({ where }: any) =>
        settlements.find((s) => s.id === where.id) ?? null,
      create: async ({ data }: any) => {
        const row = {
          id: nextId++,
          approvedBy: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        settlements.push(row);
        return {
          ...row,
          allocation: allocations.find((a) => a.id === row.allocationId),
        };
      },
      update: async ({ where, data }: any) => {
        const s = settlements.find((x) => x.id === where.id);
        Object.assign(s, data, { updatedAt: new Date() });
        return {
          ...s,
          allocation: allocations.find((a) => a.id === s.allocationId),
        };
      },
    },
    subcontract: {
      findMany: async ({ where }: any) =>
        subcontracts
          .filter((s) => s.projectId === where.projectId)
          .map((s) => ({
            ...s,
            worker: workers.find((w) => w.id === s.workerId) ?? null,
            allocation: allocations.find((a) => a.id === s.allocationId),
            milestone: milestones.find((m) => m.id === s.milestoneId) ?? null,
            acceptances: acceptances
              .filter((acc) => acc.subcontractId === s.id)
              .map((acc) => ({
                ...acc,
                milestone:
                  milestones.find((m) => m.id === acc.milestoneId) ?? null,
              })),
          })),
      findUnique: async ({ where }: any) => {
        const s = subcontracts.find((x) => x.id === where.id);
        if (!s) return null;
        return {
          ...s,
          acceptances: acceptances.filter((acc) => acc.subcontractId === s.id),
        };
      },
      count: async ({ where }: any) =>
        subcontracts.filter((s) => s.workerId === where.workerId).length,
      create: async ({ data }: any) => {
        const row = {
          id: nextId++,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        subcontracts.push(row);
        return {
          ...row,
          worker: workers.find((w) => w.id === row.workerId) ?? null,
          allocation: allocations.find((a) => a.id === row.allocationId),
          milestone: milestones.find((m) => m.id === row.milestoneId) ?? null,
          acceptances: [],
        };
      },
      delete: async ({ where }: any) => {
        const idx = subcontracts.findIndex((s) => s.id === where.id);
        return subcontracts.splice(idx, 1)[0];
      },
    },
    subcontractAcceptance: {
      findUnique: async ({ where }: any) => {
        const acc = acceptances.find((x) => x.id === where.id);
        if (!acc) return null;
        return {
          ...acc,
          subcontract: subcontracts.find((s) => s.id === acc.subcontractId),
        };
      },
      create: async ({ data }: any) => {
        const row = {
          id: nextId++,
          approvedBy: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        acceptances.push(row);
        return {
          ...row,
          milestone: milestones.find((m) => m.id === row.milestoneId) ?? null,
        };
      },
      update: async ({ where, data }: any) => {
        const acc = acceptances.find((x) => x.id === where.id);
        Object.assign(acc, data, { updatedAt: new Date() });
        return {
          ...acc,
          milestone: milestones.find((m) => m.id === acc.milestoneId) ?? null,
        };
      },
    },
    projectExpense: {
      upsert: async ({ where, create, update }: any) => {
        const { sourceType, sourceRefId } = where.sourceType_sourceRefId;
        let exp = expenses.find(
          (e) => e.sourceType === sourceType && e.sourceRefId === sourceRefId,
        );
        if (exp) {
          Object.assign(exp, update);
        } else {
          exp = { id: nextId++, ...create };
          expenses.push(exp);
        }
        return exp;
      },
      deleteMany: async ({ where }: any) => {
        const before = expenses.length;
        for (let i = expenses.length - 1; i >= 0; i--) {
          const e = expenses[i];
          if (
            e.sourceType === where.sourceType &&
            e.sourceRefId === where.sourceRefId &&
            (where.isAutoGenerated === undefined ||
              e.isAutoGenerated === where.isAutoGenerated)
          ) {
            expenses.splice(i, 1);
          }
        }
        return { count: before - expenses.length };
      },
    },
    $transaction: async (cb: any) => cb(prisma),
  };

  const service = new LaborService(prisma as PrismaService);

  // 1. Create daily worker & internal staff worker
  const dailyWorker = await service.createWorker(
    {
      code: "CN-001",
      fullName: "Nguyen Van A",
      workerType: "DAILY_WORKER",
      defaultDailyRate: 800000,
    },
    7,
  );
  const staffWorker = await service.createWorker(
    {
      code: "KS-001",
      fullName: "Tran Thi B",
      workerType: "INTERNAL_STAFF",
      monthlySalary: 20000000,
    },
    7,
  );
  const unusedWorker = await service.createWorker(
    { code: "CN-999", fullName: "Unused Worker" },
    7,
  );

  // 2. Assign both to project 10
  const dailyAssign = await service.createAssignment(
    10,
    {
      workerId: dailyWorker.id,
      payModel: "DAILY_WAGE",
      projectDailyRate: 800000,
      dailyAllowance: 50000,
    },
    7,
  );
  const staffAssign = await service.createAssignment(
    10,
    {
      workerId: staffWorker.id,
      payModel: "MONTHLY_ALLOCATED",
      monthlyAllocationPct: 60,
    },
    7,
  );

  // Non-admin cannot delete worker; admin soft-deactivates assigned worker & hard-deletes unused worker
  await assert.rejects(
    service.deleteWorker(dailyWorker.id, 7),
    ForbiddenException,
  );
  const hardDel = await service.deleteWorker(unusedWorker.id, 1);
  assert.equal(hardDel.deleted, true);
  assert.equal(hardDel.deactivated, undefined);

  // 3. Upsert attendance records (2 days)
  const { data: attRows } = await service.upsertAttendance(
    10,
    {
      records: [
        {
          assignmentId: dailyAssign.id,
          milestoneId: 100,
          workDate: "2026-07-01",
          status: "PRESENT",
          workUnits: 1,
          otHours: 2,
          otType: "NORMAL",
        },
        {
          assignmentId: dailyAssign.id,
          workDate: "2026-07-02",
          status: "PRESENT",
          workUnits: 1,
          otHours: 0,
        },
      ],
    },
    9, // participant with write access
  );
  assert.equal(attRows.length, 2);
  // Day 1: 800k + 2*100k*1.5 + 50k = 1,150,000; Day 2: 800k + 50k = 850,000
  assert.equal(attRows[0].computedCost, 1150000);
  assert.equal(attRows[1].computedCost, 850000);

  // 4. Create DAILY_WAGE settlement -> auto-creates LABOR_OPS allocation & locks attendances
  const dailyStl = await service.createSettlement(
    10,
    {
      code: "STL-2026-07-01",
      settlementType: "DAILY_WAGE",
      periodStart: "2026-07-01",
      periodEnd: "2026-07-15",
    },
    7,
  );
  assert.equal(dailyStl.totalWorkUnits, 2);
  assert.equal(dailyStl.totalAmount, 2000000);
  assert.equal(dailyStl.allocationCategoryCode, "LABOR_OPS");
  assert.equal(dailyStl.requiresDirectorApproval, false); // < 10M

  // Locked attendance cannot be edited or deleted
  await assert.rejects(
    service.upsertAttendance(
      10,
      {
        assignmentId: dailyAssign.id,
        workDate: "2026-07-01",
        status: "HALF_DAY",
      },
      7,
    ),
    (err: any) =>
      err instanceof BadRequestException &&
      err.message.includes("Ngày công đã chốt bảng lương"),
  );
  await assert.rejects(
    service.deleteAttendance(attRows[0].id, 7),
    BadRequestException,
  );

  // 5. Settlement APPROVED -> PAID -> CANCELLED ledger lifecycle
  const approvedStl = await service.updateSettlementStatus(
    dailyStl.id,
    "APPROVED",
    7,
  );
  assert.equal(approvedStl.status, "APPROVED");
  assert.equal(expenses.length, 1);
  assert.equal(expenses[0].sourceType, "LABOR_TIMESHEET");
  assert.equal(expenses[0].status, "APPROVED");
  assert.equal(expenses[0].amount, 2000000);
  assert.equal(expenses[0].isAutoGenerated, true);

  const paidStl = await service.updateSettlementStatus(dailyStl.id, "PAID", 7);
  assert.equal(paidStl.status, "PAID");
  assert.equal(expenses.length, 1); // idempotent upsert
  assert.equal(expenses[0].status, "PAID");

  const cancelledStl = await service.updateSettlementStatus(
    dailyStl.id,
    "CANCELLED",
    7,
  );
  assert.equal(cancelledStl.status, "CANCELLED");
  assert.equal(expenses.length, 0); // auto expense removed
  assert.equal(attendances[0].settlementId, null); // attendances unlocked

  // Cannot move CANCELLED back to APPROVED
  await assert.rejects(
    service.updateSettlementStatus(dailyStl.id, "APPROVED", 7),
    BadRequestException,
  );

  // Now unlocked attendance can be edited
  const { data: reEdited } = await service.upsertAttendance(
    10,
    {
      assignmentId: dailyAssign.id,
      workDate: "2026-07-01",
      status: "HALF_DAY",
    },
    7,
  );
  assert.equal(reEdited[0].workUnits, 0.5);

  // 6. Monthly salary allocation settlement (full month: 20M * 60% * 1 = 12M >= 10M threshold!)
  const monthlyStl = await service.createSettlement(
    10,
    {
      code: "SAL-2026-07",
      settlementType: "MONTHLY_ALLOCATED",
      periodStart: "2026-07-01",
      periodEnd: "2026-07-31",
      assignmentIds: [staffAssign.id],
    },
    7,
  );
  assert.equal(monthlyStl.totalAmount, 12000000);
  assert.equal(monthlyStl.totalWorkUnits, 1);
  assert.equal(monthlyStl.requiresDirectorApproval, true);

  await service.updateSettlementStatus(monthlyStl.id, "PAID", 7);
  assert.equal(expenses.length, 1);
  assert.equal(expenses[0].sourceType, "SALARY_ALLOCATION");
  assert.equal(expenses[0].status, "PAID");
  assert.equal(expenses[0].amount, 12000000);

  // 7. Subcontract UNIT_RATE + Acceptance + Ledger posting + Delete guard
  const sub = await service.createSubcontract(
    10,
    {
      code: "SUB-10-01",
      subcontractorName: "Đội cơ điện Minh Phát",
      scopeTitle: "Thi công điện nước tầng 1-3",
      pricingType: "UNIT_RATE",
      unit: "m2",
      contractQty: 500,
      unitPrice: 200000,
      retentionPct: 5,
      milestoneId: 100,
    },
    7,
  );
  assert.equal(sub.contractValue, 100000000); // auto 500 * 200k

  const acc = await service.createAcceptance(
    sub.id,
    {
      acceptanceDate: "2026-07-20",
      acceptedQty: 100,
    },
    9, // write access allowed
  );
  assert.equal(acc.grossAmount, 20000000);
  assert.equal(acc.retentionAmount, 1000000);
  assert.equal(acc.netPayable, 19000000);
  assert.equal(acc.requiresDirectorApproval, true); // >= 10M

  await service.updateAcceptanceStatus(acc.id, "APPROVED", 7);
  assert.equal(expenses.length, 2);
  const subExp = expenses.find((e) => e.sourceType === "SUBCONTRACT_PAYMENT");
  assert.ok(subExp);
  assert.equal(subExp.amount, 19000000);
  assert.equal(subExp.status, "APPROVED");
  assert.equal(subExp.milestoneId, 100);
  assert.equal(subExp.vendor, "Đội cơ điện Minh Phát");

  // Cannot delete subcontract with approved acceptance
  await assert.rejects(
    service.deleteSubcontract(sub.id, 7),
    BadRequestException,
  );

  await service.updateAcceptanceStatus(acc.id, "PAID", 7);
  assert.equal(subExp.status, "PAID");

  // Verify project summary rollups
  const summary = await service.getProjectSummary(10, "2026-07", 9);
  assert.equal(summary.kpis.activeWorkersCount, 2);
  assert.equal(summary.kpis.internalStaffCount, 1);
  assert.equal(summary.kpis.dailyWorkersCount, 1);
  assert.equal(summary.kpis.subcontractorCount, 1);
  assert.equal(summary.kpis.settledLaborPaid, 12000000);
  assert.equal(summary.kpis.subcontractTotalValue, 100000000);
  assert.equal(summary.kpis.subcontractAcceptedPaid, 19000000);
  assert.equal(summary.kpis.subcontractCommittedRemaining, 80000000);

  // Cancel acceptance -> removes auto expense
  await service.updateAcceptanceStatus(acc.id, "CANCELLED", 7);
  assert.equal(
    expenses.filter((e) => e.sourceType === "SUBCONTRACT_PAYMENT").length,
    0,
  );
}

function checkControllerRouteOrdering() {
  const proto = LaborController.prototype;
  const routes = Object.getOwnPropertyNames(proto)
    .filter((name) => name !== "constructor")
    .map((name) => ({
      name,
      path: Reflect.getMetadata(PATH_METADATA, proto[name as keyof LaborController]),
    }))
    .filter((r) => typeof r.path === "string");

  assert.equal(routes.length, 20, "Expected all 20 Phase 3 labor endpoints");

  const workersCreateIdx = routes.findIndex((r) => r.path === "workers/create");
  const workersParamIdx = routes.findIndex((r) =>
    r.path.startsWith("workers/:id/"),
  );
  assert.ok(
    workersCreateIdx >= 0 && workersCreateIdx < workersParamIdx,
    "workers/create must be registered before workers/:id/*",
  );

  for (const expected of [
    "workers",
    "workers/create",
    "workers/:id/update",
    "workers/:id/delete",
    "projects/:projectId/summary",
    "projects/:projectId/assignments/create",
    "assignments/:assignmentId/update",
    "assignments/:assignmentId/delete",
    "projects/:projectId/attendance",
    "projects/:projectId/attendance/upsert",
    "attendance/:attendanceId/delete",
    "projects/:projectId/settlements",
    "projects/:projectId/settlements/create",
    "settlements/:settlementId/status",
    "projects/:projectId/subcontracts",
    "projects/:projectId/subcontracts/create",
    "subcontracts/:subcontractId/update",
    "subcontracts/:subcontractId/delete",
    "subcontracts/:subcontractId/acceptances/create",
    "acceptances/:acceptanceId/status",
  ]) {
    assert.ok(
      routes.some((r) => r.path === expected),
      `Missing expected route: ${expected}`,
    );
  }
}

async function run() {
  checkAttendanceAndAcceptanceMath();
  checkControllerRouteOrdering();
  await checkServiceWorkflows();
  console.log("labor.service.check: ALL PASSED");
}

void run().catch((err) => {
  console.error(err);
  process.exit(1);
});
