import {
  Body,
  Controller,
  Get,
  Injectable,
  Param,
  ParseIntPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import type { Request } from "express";
import type {
  AttendanceUpsertInput,
  CreateLaborSettlementData,
  CreateProjectLaborAssignmentData,
  CreateSubcontractAcceptanceData,
  CreateSubcontractData,
  CreateWorkerData,
  UpdateProjectLaborAssignmentData,
  UpdateSettlementStatusData,
  UpdateSubcontractData,
  UpdateWorkerData,
  WorkerType,
} from "../IService/ILaborService";
import { GuardMiddleware } from "../middlewares/guard.middleware";
import { LaborService } from "../services/Labor/labor.service";

@Controller("labor")
@UseGuards(GuardMiddleware)
@Injectable()
export class LaborController {
  constructor(private readonly laborService: LaborService) {}

  // Static-prefix routes MUST stay above parameterized routes to prevent collisions.
  @Get("workers")
  async listWorkers(
    @Query("search") search?: string,
    @Query("workerType") workerType?: WorkerType,
    @Query("activeOnly") activeOnly?: string,
    @Req() req?: Request,
  ) {
    return this.laborService.listWorkers(
      {
        search,
        workerType,
        activeOnly: activeOnly === undefined ? true : activeOnly !== "false",
      },
      Number((req as any)?.user?.sub),
    );
  }

  @Post("workers/create")
  async createWorker(
    @Body() data: CreateWorkerData,
    @Req() req?: Request,
  ) {
    return this.laborService.createWorker(
      data,
      Number((req as any)?.user?.sub),
    );
  }

  @Post("workers/:id/update")
  async updateWorker(
    @Param("id", ParseIntPipe) id: number,
    @Body() data: UpdateWorkerData,
    @Req() req?: Request,
  ) {
    return this.laborService.updateWorker(
      id,
      data,
      Number((req as any)?.user?.sub),
    );
  }

  @Post("workers/:id/delete")
  async deleteWorker(
    @Param("id", ParseIntPipe) id: number,
    @Req() req?: Request,
  ) {
    return this.laborService.deleteWorker(id, Number((req as any)?.user?.sub));
  }

  @Post("assignments/:assignmentId/update")
  async updateAssignment(
    @Param("assignmentId", ParseIntPipe) assignmentId: number,
    @Body() data: UpdateProjectLaborAssignmentData,
    @Req() req?: Request,
  ) {
    return this.laborService.updateAssignment(
      assignmentId,
      data,
      Number((req as any)?.user?.sub),
    );
  }

  @Post("assignments/:assignmentId/delete")
  async deleteAssignment(
    @Param("assignmentId", ParseIntPipe) assignmentId: number,
    @Req() req?: Request,
  ) {
    return this.laborService.deleteAssignment(
      assignmentId,
      Number((req as any)?.user?.sub),
    );
  }

  @Post("attendance/:attendanceId/delete")
  async deleteAttendance(
    @Param("attendanceId", ParseIntPipe) attendanceId: number,
    @Req() req?: Request,
  ) {
    return this.laborService.deleteAttendance(
      attendanceId,
      Number((req as any)?.user?.sub),
    );
  }

  @Post("settlements/:settlementId/status")
  async updateSettlementStatus(
    @Param("settlementId", ParseIntPipe) settlementId: number,
    @Body() data: UpdateSettlementStatusData,
    @Req() req?: Request,
  ) {
    return this.laborService.updateSettlementStatus(
      settlementId,
      data?.status,
      Number((req as any)?.user?.sub),
    );
  }

  @Post("subcontracts/:subcontractId/update")
  async updateSubcontract(
    @Param("subcontractId", ParseIntPipe) subcontractId: number,
    @Body() data: UpdateSubcontractData,
    @Req() req?: Request,
  ) {
    return this.laborService.updateSubcontract(
      subcontractId,
      data,
      Number((req as any)?.user?.sub),
    );
  }

  @Post("subcontracts/:subcontractId/delete")
  async deleteSubcontract(
    @Param("subcontractId", ParseIntPipe) subcontractId: number,
    @Req() req?: Request,
  ) {
    return this.laborService.deleteSubcontract(
      subcontractId,
      Number((req as any)?.user?.sub),
    );
  }

  @Post("subcontracts/:subcontractId/acceptances/create")
  async createAcceptance(
    @Param("subcontractId", ParseIntPipe) subcontractId: number,
    @Body() data: CreateSubcontractAcceptanceData,
    @Req() req?: Request,
  ) {
    return this.laborService.createAcceptance(
      subcontractId,
      data,
      Number((req as any)?.user?.sub),
    );
  }

  @Post("acceptances/:acceptanceId/status")
  async updateAcceptanceStatus(
    @Param("acceptanceId", ParseIntPipe) acceptanceId: number,
    @Body() data: UpdateSettlementStatusData,
    @Req() req?: Request,
  ) {
    return this.laborService.updateAcceptanceStatus(
      acceptanceId,
      data?.status,
      Number((req as any)?.user?.sub),
    );
  }

  @Get("projects/:projectId/summary")
  async getProjectSummary(
    @Param("projectId", ParseIntPipe) projectId: number,
    @Query("month") month?: string,
    @Req() req?: Request,
  ) {
    return this.laborService.getProjectSummary(
      projectId,
      month,
      Number((req as any)?.user?.sub),
    );
  }

  @Post("projects/:projectId/assignments/create")
  async createAssignment(
    @Param("projectId", ParseIntPipe) projectId: number,
    @Body() data: CreateProjectLaborAssignmentData,
    @Req() req?: Request,
  ) {
    return this.laborService.createAssignment(
      projectId,
      data,
      Number((req as any)?.user?.sub),
    );
  }

  @Get("projects/:projectId/attendance")
  async listAttendance(
    @Param("projectId", ParseIntPipe) projectId: number,
    @Query("month") month?: string,
    @Query("assignmentId", new ParseIntPipe({ optional: true }))
    assignmentId?: number,
    @Req() req?: Request,
  ) {
    return this.laborService.listAttendance(
      projectId,
      { month, assignmentId },
      Number((req as any)?.user?.sub),
    );
  }

  @Post("projects/:projectId/attendance/upsert")
  async upsertAttendance(
    @Param("projectId", ParseIntPipe) projectId: number,
    @Body() body: { records?: AttendanceUpsertInput[] } | AttendanceUpsertInput,
    @Req() req?: Request,
  ) {
    return this.laborService.upsertAttendance(
      projectId,
      body,
      Number((req as any)?.user?.sub),
    );
  }

  @Get("projects/:projectId/settlements")
  async listSettlements(
    @Param("projectId", ParseIntPipe) projectId: number,
    @Req() req?: Request,
  ) {
    return this.laborService.listSettlements(
      projectId,
      Number((req as any)?.user?.sub),
    );
  }

  @Post("projects/:projectId/settlements/create")
  async createSettlement(
    @Param("projectId", ParseIntPipe) projectId: number,
    @Body() data: CreateLaborSettlementData,
    @Req() req?: Request,
  ) {
    return this.laborService.createSettlement(
      projectId,
      data,
      Number((req as any)?.user?.sub),
    );
  }

  @Get("projects/:projectId/subcontracts")
  async listSubcontracts(
    @Param("projectId", ParseIntPipe) projectId: number,
    @Req() req?: Request,
  ) {
    return this.laborService.listSubcontracts(
      projectId,
      Number((req as any)?.user?.sub),
    );
  }

  @Post("projects/:projectId/subcontracts/create")
  async createSubcontract(
    @Param("projectId", ParseIntPipe) projectId: number,
    @Body() data: CreateSubcontractData,
    @Req() req?: Request,
  ) {
    return this.laborService.createSubcontract(
      projectId,
      data,
      Number((req as any)?.user?.sub),
    );
  }
}
