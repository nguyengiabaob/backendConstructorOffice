import {
  Body,
  Controller,
  Get,
  Inject,
  Injectable,
  Param,
  ParseIntPipe,
  Post,
  Req,
  UseGuards,
} from "@nestjs/common";
import type { Request } from "express";
import type {
  ApprovalDecisionData,
  VoidExpenseData,
} from "../IService/IProjectOverviewService";
import type { ImportQuotationItemsData } from "../IService/IProjectQuotationService";
import type {
  IprojectService,
  UpdateProjectMemberRolesData,
} from "../IService/IProjectService";
import { PROJECT_SERVICE } from "../TokenServices/Project.Token";
import { GuardMiddleware } from "../middlewares/guard.middleware";
import { FinancialApprovalsService } from "../services/Project/financial-approvals.service";
import { ProjectOverviewService } from "../services/Project/project-overview.service";
import { ProjectQuotationService } from "../services/Project/project-quotation.service";

@Controller("approvals")
@UseGuards(GuardMiddleware)
@Injectable()
export class ApprovalsController {
  constructor(private readonly approvals: FinancialApprovalsService) {}

  @Get("pending")
  async listAllPendingApprovals(@Req() req?: Request) {
    return this.approvals.listPendingApprovals(
      null,
      Number((req as any)?.user?.sub),
    );
  }
}

@Controller("projects")
@UseGuards(GuardMiddleware)
@Injectable()
export class ProjectsFinancialController {
  constructor(
    @Inject(PROJECT_SERVICE)
    private readonly projectService: IprojectService,
    private readonly projectOverview: ProjectOverviewService,
    private readonly projectQuotation: ProjectQuotationService,
    private readonly approvals: FinancialApprovalsService,
  ) {}

  @Post(":projectId/expenses/:expenseId/void")
  async voidExpense(
    @Param("projectId", ParseIntPipe) projectId: number,
    @Param("expenseId", ParseIntPipe) expenseId: number,
    @Body() data: VoidExpenseData,
    @Req() req?: Request,
  ) {
    return this.projectOverview.voidExpense(
      projectId,
      expenseId,
      data?.reason,
      Number((req as any)?.user?.sub),
    );
  }

  @Get(":projectId/approvals/pending")
  async listProjectPendingApprovals(
    @Param("projectId", ParseIntPipe) projectId: number,
    @Req() req?: Request,
  ) {
    return this.approvals.listPendingApprovals(
      projectId,
      Number((req as any)?.user?.sub),
    );
  }

  @Post(":projectId/approvals/:entityType/:entityId/decision")
  async decideProjectApproval(
    @Param("projectId", ParseIntPipe) projectId: number,
    @Param("entityType") entityType: string,
    @Param("entityId", ParseIntPipe) entityId: number,
    @Body() data: ApprovalDecisionData,
    @Req() req?: Request,
  ) {
    return this.approvals.decideApproval(
      projectId,
      entityType,
      entityId,
      data,
      Number((req as any)?.user?.sub),
    );
  }

  @Post(":projectId/quotations/:quotationId/import-items")
  async importQuotationItems(
    @Param("projectId", ParseIntPipe) projectId: number,
    @Param("quotationId", ParseIntPipe) quotationId: number,
    @Body() data: ImportQuotationItemsData,
    @Req() req?: Request,
  ) {
    return this.projectQuotation.importQuotationItems(
      projectId,
      quotationId,
      data,
      Number((req as any)?.user?.sub),
    );
  }

  @Post(":projectId/member-roles")
  async updateMemberRoles(
    @Param("projectId", ParseIntPipe) projectId: number,
    @Body() data: UpdateProjectMemberRolesData,
    @Req() req?: Request,
  ) {
    return this.projectService.updateProjectMemberRoles(
      projectId,
      data,
      Number((req as any)?.user?.sub),
    );
  }
}
