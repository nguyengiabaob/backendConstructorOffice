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
  const secretProject = {
    id: 20,
    name: "Secret Bunker",
    createdBy: 1,
    managerIds: [],
    participantIds: [],
    isDelete: false,
  };
  const allProjects = [projectRecord, secretProject];
  const files: any[] = [
    { id: 301, projectId: 10, uploadedBy: 7 },
    { id: 302, projectId: 20, uploadedBy: 1 },
    { id: 303, projectId: null, uploadedBy: 1 },
    { id: 304, projectId: null, uploadedBy: 7 },
  ];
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
      findMany: async () => [...allProjects],
      findUnique: async ({ where }: any) =>
        allProjects.find((p) => p.id === where.id) ?? null,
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
      findUnique: async ({ where }: any) =>
        files.find((f) => f.id === where.id) ?? null,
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
      findMany: async ({ where }: any = {}) =>
        workers
          .filter((w) =>
            where?.isActive !== undefined ? w.isActive === where.isActive : true,
          )
          .map((w) => ({
            ...w,
            assignments: assignments
              .filter((a) => a.workerId === w.id && a.isActive)
              .map((a) => ({
                ...a,
                project: allProjects.find((p) => p.id === a.projectId) ?? null,
              })),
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
        return {
          ...w,
          assignments: assignments
            .filter((a) => a.workerId === w.id && a.isActive)
            .map((a) => ({
              ...a,
              project: allProjects.find((p) => p.id === a.projectId) ?? null,
            })),
        };
      },
      delete: async ({ where }: any) => {
        const idx = workers.findIndex((x) => x.id === where.id);
        return workers.splice(idx, 1)[0];
      },
    },
    projectLaborAssignment: {
      findMany: async ({ where }: any) =>
        assignments
          .filter((a) => {
            if (where.projectId !== undefined && a.projectId !== where.projectId)
              return false;
            if (where.workerId !== undefined && a.workerId !== where.workerId)
              return false;
            if (where.isActive !== undefined && a.isActive !== where.isActive)
              return false;
            if (where.payModel !== undefined && a.payModel !== where.payModel)
              return false;
            if (where.id?.in !== undefined && !where.id.in.includes(a.id))
              return false;
            if (where.worker?.isActive !== undefined) {
              const w = workers.find((x) => x.id === a.workerId);
              if (!w || w.isActive !== where.worker.isActive) return false;
            }
            return true;
          })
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
      updateMany: async ({ where, data }: any) => {
        let count = 0;
        for (const a of assignments) {
          if (where.workerId !== undefined && a.workerId !== where.workerId)
            continue;
          if (where.isActive !== undefined && a.isActive !== where.isActive)
            continue;
          Object.assign(a, data, { updatedAt: new Date() });
          count++;
        }
        return { count };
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
            if (where.assignment?.payModel !== undefined) {
              const assign = assignments.find((a) => a.id === att.assignmentId);
              if (!assign || assign.payModel !== where.assignment.payModel)
                return false;
            }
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
          .filter((s) => {
            if (where.projectId !== undefined && s.projectId !== where.projectId)
              return false;
            if (
              where.settlementType !== undefined &&
              s.settlementType !== where.settlementType
            )
              return false;
            if (where.status?.not !== undefined && s.status === where.status.not)
              return false;
            if (where.periodStart?.lte && s.periodStart > where.periodStart.lte)
              return false;
            if (where.periodEnd?.gte && s.periodEnd < where.periodEnd.gte)
              return false;
            return true;
          })
          .map((s) => ({
            ...s,
            allocation: allocations.find((a) => a.id === s.allocationId),
          })),
      findUnique: async ({ where }: any) => {
        const s = settlements.find((x) => x.id === where.id);
        if (!s) return null;
        return {
          ...s,
          allocation: allocations.find((a) => a.id === s.allocationId),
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
      updateMany: async ({ where, data }: any) => {
        let count = 0;
        for (const s of settlements) {
          if (where.id !== undefined && s.id !== where.id) continue;
          if (where.status?.in && !where.status.in.includes(s.status)) continue;
          Object.assign(s, data, { updatedAt: new Date() });
          count++;
        }
        return { count };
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
      update: async ({ where, data }: any) => {
        const row = subcontracts.find((s) => s.id === where.id);
        Object.assign(row, data, { updatedAt: new Date() });
        return {
          ...row,
          worker: workers.find((w) => w.id === row.workerId) ?? null,
          allocation: allocations.find((a) => a.id === row.allocationId),
          milestone: milestones.find((m) => m.id === row.milestoneId) ?? null,
          acceptances: acceptances
            .filter((acc) => acc.subcontractId === row.id)
            .map((acc) => ({
              ...acc,
              milestone:
                milestones.find((m) => m.id === acc.milestoneId) ?? null,
            })),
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
        const sub = subcontracts.find((s) => s.id === acc.subcontractId);
        return {
          ...acc,
          milestone: milestones.find((m) => m.id === acc.milestoneId) ?? null,
          subcontract: sub
            ? {
                ...sub,
                acceptances: acceptances.filter(
                  (a) => a.subcontractId === sub.id,
                ),
              }
            : null,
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
      updateMany: async ({ where, data }: any) => {
        let count = 0;
        for (const acc of acceptances) {
          if (where.id !== undefined && acc.id !== where.id) continue;
          if (where.status?.in && !where.status.in.includes(acc.status))
            continue;
          Object.assign(acc, data, { updatedAt: new Date() });
          count++;
        }
        return { count };
      },
    },
    projectExpense: {
      findMany: async ({ where }: any) =>
        expenses.filter((e) => {
          if (where?.sourceType !== undefined && e.sourceType !== where.sourceType)
            return false;
          if (where?.sourceRefId !== undefined && e.sourceRefId !== where.sourceRefId)
            return false;
          if (
            where?.isAutoGenerated !== undefined &&
            e.isAutoGenerated !== where.isAutoGenerated
          )
            return false;
          if (
            where?.entryType !== undefined &&
            (e.entryType ?? "NORMAL") !== where.entryType
          )
            return false;
          if (where?.status?.not !== undefined && e.status === where.status.not)
            return false;
          return true;
        }),
      create: async ({ data }: any) => {
        const exp = {
          id: nextId++,
          entryType: "NORMAL",
          subtotalNet: data.subtotalNet ?? data.amount,
          vatAmount: data.vatAmount ?? 0,
          ...data,
        };
        expenses.push(exp);
        return exp;
      },
      update: async ({ where, data }: any) => {
        const exp = expenses.find((e) => e.id === where.id);
        if (exp) Object.assign(exp, data);
        return exp;
      },
      upsert: async ({ where, create, update }: any) => {
        const key =
          where.sourceType_sourceRefId_entryType ?? where.sourceType_sourceRefId;
        const entryType = key.entryType ?? "NORMAL";
        let exp = expenses.find(
          (e) =>
            e.sourceType === key.sourceType &&
            e.sourceRefId === key.sourceRefId &&
            (e.entryType ?? "NORMAL") === entryType,
        );
        if (exp) {
          Object.assign(exp, update);
        } else {
          exp = {
            id: nextId++,
            entryType,
            subtotalNet: create.subtotalNet ?? create.amount,
            vatAmount: create.vatAmount ?? 0,
            ...create,
          };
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
    $queryRaw: async () => [],
    $transaction: (() => {
      let queue: Promise<unknown> = Promise.resolve();
      return (cb: any) => {
        const runTx = async () => {
          const snap = {
            workers: workers.map((x) => ({ ...x })),
            assignments: assignments.map((x) => ({ ...x })),
            attendances: attendances.map((x) => ({ ...x })),
            settlements: settlements.map((x) => ({ ...x })),
            subcontracts: subcontracts.map((x) => ({ ...x })),
            acceptances: acceptances.map((x) => ({ ...x })),
            allocations: allocations.map((x) => ({ ...x })),
            expenses: expenses.map((x) => ({ ...x })),
          };
          try {
            return await cb(prisma);
          } catch (err) {
            workers.splice(0, workers.length, ...snap.workers);
            assignments.splice(0, assignments.length, ...snap.assignments);
            attendances.splice(0, attendances.length, ...snap.attendances);
            settlements.splice(0, settlements.length, ...snap.settlements);
            subcontracts.splice(0, subcontracts.length, ...snap.subcontracts);
            acceptances.splice(0, acceptances.length, ...snap.acceptances);
            allocations.splice(0, allocations.length, ...snap.allocations);
            expenses.splice(0, expenses.length, ...snap.expenses);
            throw err;
          }
        };
        const res = queue.then(runTx, runTx);
        queue = res.catch(() => undefined);
        return res;
      };
    })(),
  };

  const service = new LaborService(prisma as PrismaService);

  // 1. P0-B7 (Item 3): Create & update global workers restricted strictly to ADMIN!
  await assert.rejects(
    service.createWorker({ fullName: "Blocked PM" }, 7),
    ForbiddenException,
  );
  await assert.rejects(
    service.createWorker({ fullName: "Blocked Participant" }, 9),
    ForbiddenException,
  );

  const dailyWorker = await service.createWorker(
    {
      code: "CN-001",
      fullName: "Nguyen Van A",
      workerType: "DAILY_WORKER",
      defaultDailyRate: 800000,
    },
    1, // ADMIN only
  );
  const staffWorker = await service.createWorker(
    {
      code: "KS-001",
      fullName: "Tran Thi B",
      workerType: "INTERNAL_STAFF",
      monthlySalary: 20000000,
    },
    1,
  );
  const unusedWorker = await service.createWorker(
    { code: "CN-999", fullName: "Unused Worker" },
    1,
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

  // P0-B7 (Item 3): Both participant 9 and manager 7 rejected on updateWorker (ADMIN only!)
  await assert.rejects(
    service.updateWorker(dailyWorker.id, { fullName: "Blocked Edit" }, 9),
    ForbiddenException,
  );
  await assert.rejects(
    service.updateWorker(dailyWorker.id, { fullName: "Blocked PM Edit" }, 7),
    ForbiddenException,
  );
  await assert.rejects(
    service.updateWorker(dailyWorker.id, { isActive: false }, 7),
    ForbiddenException,
  );

  // P0-B7 (Item 3): listWorkers filters activeProjectNames to readable projects & masks monthlySalary=0 for ALL non-ADMIN users (both participant 9 and manager 7)!
  await service.createAssignment(
    20,
    { workerId: staffWorker.id, payModel: "MONTHLY_ALLOCATED", monthlyAllocationPct: 40 },
    1, // ADMIN assigns to Secret Bunker
  );
  const participantWorkers = (await service.listWorkers({}, 9)).data;
  const staffForParticipant = participantWorkers.find((w) => w.id === staffWorker.id)!;
  assert.equal(staffForParticipant.monthlySalary, 0);
  assert.deepEqual(staffForParticipant.activeProjectNames, ["Villa Sunrise"]);
  assert.equal(staffForParticipant.activeProjectsCount, 1);

  const managerWorkers = (await service.listWorkers({}, 7)).data;
  const staffForManager = managerWorkers.find((w) => w.id === staffWorker.id)!;
  assert.equal(staffForManager.monthlySalary, 0); // Strictly masked for ALL non-ADMINs!
  assert.deepEqual(staffForManager.activeProjectNames, ["Villa Sunrise"]);
  assert.equal(staffForManager.activeProjectsCount, 1);

  const adminWorkers = (await service.listWorkers({}, 1)).data;
  const staffForAdmin = adminWorkers.find((w) => w.id === staffWorker.id)!;
  assert.equal(staffForAdmin.monthlySalary, 20000000);
  assert.equal(staffForAdmin.activeProjectsCount, 2);

  // P1-13 (Item 11): Duplicate active assignment on same project rejected REGARDLESS of payModel (blocks dual DAILY_WAGE + MONTHLY_ALLOCATED!)
  await assert.rejects(
    service.createAssignment(
      10,
      { workerId: dailyWorker.id, payModel: "DAILY_WAGE" },
      7,
    ),
    BadRequestException,
  );
  await assert.rejects(
    service.createAssignment(
      10,
      { workerId: dailyWorker.id, payModel: "MONTHLY_ALLOCATED" },
      7,
    ),
    BadRequestException,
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

  // 5. P1-12: Strict settlement state machine (block DRAFT->PAID, allow DRAFT->APPROVED->PAID, block PAID->APPROVED downgrade, allow PAID->CANCELLED, block CANCELLED->APPROVED)
  await assert.rejects(
    service.updateSettlementStatus(dailyStl.id, "PAID", 7),
    BadRequestException,
  );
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

  // Block PAID -> APPROVED downgrade!
  await assert.rejects(
    service.updateSettlementStatus(dailyStl.id, "APPROVED", 7),
    BadRequestException,
  );

  // P0-B8 / P1-12 (Item 4): Non-ADMIN cannot cancel a PAID settlement!
  await assert.rejects(
    service.updateSettlementStatus(dailyStl.id, "CANCELLED", 7),
    ForbiddenException,
  );

  const activeExpenses = () =>
    expenses.filter(
      (e) => (e.entryType ?? "NORMAL") === "NORMAL" && e.status !== "VOIDED",
    );
  const cancelledStl = await service.updateSettlementStatus(
    dailyStl.id,
    "CANCELLED",
    1, // ADMIN cancels PAID settlement
  );
  assert.equal(cancelledStl.status, "CANCELLED");
  assert.equal(activeExpenses().length, 0); // P0.1: auto expense voided + reversed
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
  // P1-3 (Item 9): createSettlement rejects non-string code with 400 (no TypeError 500) and auto-generates on null/blank
  await assert.rejects(
    service.createSettlement(
      10,
      {
        code: 123 as any,
        settlementType: "MONTHLY_ALLOCATED",
        periodStart: "2026-07-01",
        periodEnd: "2026-07-31",
      },
      7,
    ),
    BadRequestException,
  );

  const monthlyStl = await service.createSettlement(
    10,
    {
      code: null as any, // auto-generates SAL-... cleanly!
      settlementType: "MONTHLY_ALLOCATED",
      periodStart: "2026-07-01",
      periodEnd: "2026-07-31",
      assignmentIds: [staffAssign.id],
    },
    7,
  );
  assert.ok(monthlyStl.code.startsWith("SAL-"));
  assert.equal(monthlyStl.totalAmount, 12000000);
  assert.equal(monthlyStl.totalWorkUnits, 1);
  assert.equal(monthlyStl.requiresDirectorApproval, true);

  // P1-13: Overlapping non-cancelled MONTHLY_ALLOCATED settlement on same project rejected (400)
  await assert.rejects(
    service.createSettlement(
      10,
      {
        settlementType: "MONTHLY_ALLOCATED",
        periodStart: "2026-07-15",
        periodEnd: "2026-08-05",
      },
      7,
    ),
    BadRequestException,
  );

  // P0-B8: requiresDirectorApproval enforced — non-ADMIN (user 7) gets 403 Forbidden!
  await assert.rejects(
    service.updateSettlementStatus(monthlyStl.id, "APPROVED", 7),
    ForbiddenException,
  );
  await assert.rejects(
    service.updateSettlementStatus(monthlyStl.id, "PAID", 7),
    ForbiddenException,
  );
  // P1-12: even ADMIN cannot skip DRAFT -> PAID
  await assert.rejects(
    service.updateSettlementStatus(monthlyStl.id, "PAID", 1),
    BadRequestException,
  );
  // ADMIN approves then pays
  await service.updateSettlementStatus(monthlyStl.id, "APPROVED", 1);
  await service.updateSettlementStatus(monthlyStl.id, "PAID", 1);
  assert.equal(activeExpenses().length, 1);
  assert.equal(activeExpenses()[0].sourceType, "SALARY_ALLOCATION");
  assert.equal(activeExpenses()[0].status, "PAID");
  assert.equal(activeExpenses()[0].amount, 12000000);

  // 7. Subcontract UNIT_RATE + P1-14 guards + P1-8 file IDOR + Acceptance + Ledger posting + Delete guard
  // P1-14 (Item 11): UNIT_RATE requires contractQty > 0, unitPrice > 0, AND round2(qty * price) > 0
  await assert.rejects(
    service.createSubcontract(
      10,
      {
        subcontractorName: "Bad Unit Rate",
        scopeTitle: "Zero qty",
        pricingType: "UNIT_RATE",
        contractQty: 0,
        unitPrice: 200000,
      },
      7,
    ),
    BadRequestException,
  );
  await assert.rejects(
    service.createSubcontract(
      10,
      {
        subcontractorName: "Tiny Unit Rate",
        scopeTitle: "Rounds to zero",
        pricingType: "UNIT_RATE",
        contractQty: 0.0001,
        unitPrice: 0.01,
      },
      7,
    ),
    BadRequestException,
  );
  // P1-8: cross-project / other user's private contractFileId rejected (403)
  await assert.rejects(
    service.createSubcontract(
      10,
      {
        subcontractorName: "IDOR File",
        scopeTitle: "Test",
        pricingType: "LUMP_SUM",
        contractValue: 5000000,
        contractFileId: 302, // belongs to project 20
      },
      7,
    ),
    ForbiddenException,
  );
  await assert.rejects(
    service.createSubcontract(
      10,
      {
        subcontractorName: "IDOR Private File",
        scopeTitle: "Test",
        pricingType: "LUMP_SUM",
        contractValue: 5000000,
        contractFileId: 303, // private file uploaded by admin 1
      },
      7,
    ),
    ForbiddenException,
  );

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
      contractFileId: 301,
    },
    7,
  );
  assert.equal(sub.contractValue, 100000000); // auto 500 * 200k

  // P1-8: cross-project acceptanceFileId rejected (403)
  await assert.rejects(
    service.createAcceptance(
      sub.id,
      {
        acceptanceDate: "2026-07-20",
        acceptedQty: 10,
        acceptanceFileId: 302,
      },
      7,
    ),
    ForbiddenException,
  );

  const acc = await service.createAcceptance(
    sub.id,
    {
      acceptanceDate: "2026-07-20",
      acceptedQty: 100,
      acceptanceFileId: 304, // user 7's own private file allowed
    },
    7,
  );
  assert.equal(acc.grossAmount, 20000000);
  assert.equal(acc.retentionAmount, 1000000);
  assert.equal(acc.netPayable, 19000000);
  assert.equal(acc.requiresDirectorApproval, true); // >= 10M

  // P0-B8: requiresDirectorApproval on acceptance -> user 7 gets 403 Forbidden!
  await assert.rejects(
    service.updateAcceptanceStatus(acc.id, "APPROVED", 7),
    ForbiddenException,
  );
  // P1-12: DRAFT -> PAID blocked even for ADMIN
  await assert.rejects(
    service.updateAcceptanceStatus(acc.id, "PAID", 1),
    BadRequestException,
  );

  await service.updateAcceptanceStatus(acc.id, "APPROVED", 1);
  assert.equal(activeExpenses().length, 2);
  const subExp = activeExpenses().find((e) => e.sourceType === "SUBCONTRACT_PAYMENT");
  assert.ok(subExp);
  assert.equal(subExp.amount, 19000000);
  assert.equal(subExp.status, "APPROVED");
  assert.equal(subExp.milestoneId, 100);
  assert.equal(subExp.vendor, "Đội cơ điện Minh Phát");

  // P1-14: Cumulative acceptance cap (20M approved + 90M = 110M > 100M contractValue -> rejected 400!)
  await assert.rejects(
    service.createAcceptance(
      sub.id,
      {
        acceptanceDate: "2026-07-25",
        acceptedQty: 450, // 450 * 200k = 90M -> cumulative 110M > 100M
      },
      7,
    ),
    BadRequestException,
  );

  // P1-14 (Item 11): Cannot lower subcontract contractValue below already APPROVED/PAID acceptedGross (20M)
  await assert.rejects(
    service.updateSubcontract(sub.id, { contractQty: 50, unitPrice: 200000 }, 7), // 10M < 20M acceptedGross
    BadRequestException,
  );

  // P0-B8 (Item 4): Retention cannot bypass director threshold — grossAmount=10M, retention=5% => netPayable=9.5M < 10M STILL requires ADMIN!
  const retentionBypassAcc = await service.createAcceptance(
    sub.id,
    {
      acceptanceDate: "2026-07-21",
      acceptedQty: 50, // gross = 10,000,000 >= 10M threshold; net = 9,500,000 < 10M
    },
    7,
  );
  assert.equal(retentionBypassAcc.grossAmount, 10000000);
  assert.equal(retentionBypassAcc.netPayable, 9500000);
  assert.equal(retentionBypassAcc.requiresDirectorApproval, true);
  await assert.rejects(
    service.updateAcceptanceStatus(retentionBypassAcc.id, "APPROVED", 7),
    ForbiddenException,
  );
  // Cancel this DRAFT acceptance (requiresDirector -> ADMIN only)
  await assert.rejects(
    service.updateAcceptanceStatus(retentionBypassAcc.id, "CANCELLED", 7),
    ForbiddenException,
  );
  await service.updateAcceptanceStatus(retentionBypassAcc.id, "CANCELLED", 1);

  // P1-12 & P1-14 (Item 5): Concurrent approval of two 50% DRAFT acceptances (already 20% approved -> 20%+50%+50%=120%) -> atomic lock allows ONLY ONE!
  const raceAcc1 = await service.createAcceptance(
    sub.id,
    { acceptanceDate: "2026-07-22", acceptedQty: 250 }, // 50M (50%)
    7,
  );
  const raceAcc2 = await service.createAcceptance(
    sub.id,
    { acceptanceDate: "2026-07-23", acceptedQty: 250 }, // 50M (50%)
    7,
  );
  const capRace = await Promise.allSettled([
    service.updateAcceptanceStatus(raceAcc1.id, "APPROVED", 1),
    service.updateAcceptanceStatus(raceAcc2.id, "APPROVED", 1),
  ]);
  assert.equal(capRace.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(capRace.filter((r) => r.status === "rejected").length, 1);
  // Cancel whichever race acceptance succeeded so subsequent summary assertions stay exact
  for (const r of capRace) {
    if (r.status === "fulfilled") {
      await service.updateAcceptanceStatus(r.value.id, "CANCELLED", 1);
    }
  }
  const leftoverRaceId =
    capRace[0].status === "rejected" ? raceAcc1.id : raceAcc2.id;

  // Cannot delete subcontract with approved acceptance
  await assert.rejects(
    service.deleteSubcontract(sub.id, 7),
    BadRequestException,
  );

  await service.updateAcceptanceStatus(acc.id, "PAID", 1);
  assert.equal(
    expenses.find(
      (e) => e.sourceType === "SUBCONTRACT_PAYMENT" && e.sourceRefId === acc.id,
    )?.status,
    "PAID",
  );

  // P1-12: Block PAID -> APPROVED downgrade on acceptance!
  await assert.rejects(
    service.updateAcceptanceStatus(acc.id, "APPROVED", 1),
    BadRequestException,
  );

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

  // P1-14 (Item 5): Reject creating acceptances AND approving pre-existing DRAFT acceptance when subcontract.status !== ACTIVE
  await service.updateSubcontract(sub.id, { status: "COMPLETED" }, 7);
  await assert.rejects(
    service.createAcceptance(
      sub.id,
      { acceptanceDate: "2026-07-28", acceptedQty: 10 },
      7,
    ),
    BadRequestException,
  );
  await assert.rejects(
    service.updateAcceptanceStatus(leftoverRaceId, "APPROVED", 1),
    BadRequestException,
  );
  await service.updateAcceptanceStatus(leftoverRaceId, "CANCELLED", 1);

  // P0-B8 / P1-12 (Item 4): Non-ADMIN cannot cancel PAID acceptance; ADMIN cancels -> removes auto expense
  await assert.rejects(
    service.updateAcceptanceStatus(acc.id, "CANCELLED", 7),
    ForbiddenException,
  );
  await service.updateAcceptanceStatus(acc.id, "CANCELLED", 1);
  assert.equal(
    activeExpenses().filter((e) => e.sourceType === "SUBCONTRACT_PAYMENT").length,
    0,
  );

  // 8. P1-13: startDate/endDate eligibility, DAILY_WAGE ignores MONTHLY_ALLOCATED attendance, and deactivating worker deactivates assignments & prevents ghost payroll + reactivation!
  const tempWorker = await service.createWorker(
    {
      fullName: "Le Van C",
      workerType: "DAILY_WORKER",
      defaultDailyRate: 600000,
    },
    1,
  );
  const datedAssign = await service.createAssignment(
    10,
    {
      workerId: tempWorker.id,
      payModel: "DAILY_WAGE",
      startDate: "2026-08-05",
      endDate: "2026-08-20",
    },
    7,
  );
  await assert.rejects(
    service.upsertAttendance(
      10,
      { assignmentId: datedAssign.id, workDate: "2026-08-01", status: "PRESENT" },
      7,
    ),
    BadRequestException,
  );
  await assert.rejects(
    service.upsertAttendance(
      10,
      { assignmentId: datedAssign.id, workDate: "2026-08-25", status: "PRESENT" },
      7,
    ),
    BadRequestException,
  );
  // Attendance on MONTHLY_ALLOCATED assignment is ignored by DAILY_WAGE settlement
  await service.upsertAttendance(
    10,
    { assignmentId: staffAssign.id, workDate: "2026-08-10", status: "PRESENT" },
    7,
  );
  await assert.rejects(
    service.createSettlement(
      10,
      {
        settlementType: "DAILY_WAGE",
        periodStart: "2026-08-01",
        periodEnd: "2026-08-31",
        assignmentIds: [staffAssign.id],
      },
      7,
    ),
    BadRequestException,
  );

  // Deactivating staffWorker via ADMIN updateWorker auto-deactivates their assignments, blocks ghost payroll, AND blocks reactivating assignment!
  await service.updateWorker(staffWorker.id, { isActive: false }, 1);
  assert.equal(
    assignments.filter((a) => a.workerId === staffWorker.id && a.isActive).length,
    0,
  );
  await assert.rejects(
    service.updateAssignment(staffAssign.id, { isActive: true }, 7),
    BadRequestException,
  );
  await assert.rejects(
    service.createSettlement(
      10,
      {
        settlementType: "MONTHLY_ALLOCATED",
        periodStart: "2026-08-01",
        periodEnd: "2026-08-31",
      },
      7,
    ),
    BadRequestException,
  );

  // P1-3: Strict numeric & string validators (ADMIN invokes createWorker)
  await assert.rejects(
    service.createWorker(
      { fullName: "Bad Rate", defaultDailyRate: true as any },
      1,
    ),
    BadRequestException,
  );
  await assert.rejects(
    service.createWorker({ fullName: "Bad Note", note: "   " }, 1),
    BadRequestException,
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
