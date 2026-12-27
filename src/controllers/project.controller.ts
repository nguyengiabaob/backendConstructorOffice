import {
  Body,
  Controller,
  DefaultValuePipe,
  Get,
  Inject,
  Injectable,
  Param,
  ParseIntPipe,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from "@nestjs/common";
import type { Request, Response } from "express";

import {
  CreateProjectData,
  IprojectService,
  UpdateProjectPermissionsData,
} from "../IService/IProjectService";
import type {
  CreateBudgetAllocationData,
  CreateExpenseData,
  CreateMilestoneData,
  ExpenseStatus,
  UpdateBudgetAllocationData,
  UpdateExpenseData,
  UpdateMilestoneData,
} from "../IService/IProjectOverviewService";
import { PROJECT_SERVICE } from "../TokenServices/Project.Token";
import { GuardMiddleware } from "../middlewares/guard.middleware";
import { ProjectOverviewService } from "../services/Project/project-overview.service";
import {
  applyRateLimitHeaders,
  createRestRateLimitException,
  DEFAULT_RATE_LIMIT_WINDOW_MS,
  RateLimitService,
} from "../services/RateLimit/rate-limit.service";

const PROJECT_USERS_RATE_LIMIT = 30;

@Controller("project")
@UseGuards(GuardMiddleware)
@Injectable()
export class ProjectController {
  private readonly rateLimit: RateLimitService;

  constructor(
    @Inject(PROJECT_SERVICE)
    private projectService: IprojectService,
    private readonly projectOverview: ProjectOverviewService,
    rateLimit?: RateLimitService,
  ) {
    this.rateLimit = rateLimit ?? new RateLimitService();
  }
  @Get("users")
  async listUsers(
    @Query("search") search?: string,
    @Req() req?: Request,
    @Res({ passthrough: true }) res?: Response,
  ) {
    const userId = Number((req as any)?.user?.sub);
    const rl = this.rateLimit.checkAndIncrement(
      `project-users:user:${userId}`,
      PROJECT_USERS_RATE_LIMIT,
      DEFAULT_RATE_LIMIT_WINDOW_MS,
    );
    if (!rl.allowed && res) {
      throw createRestRateLimitException(
        res,
        rl,
        "RATE_LIMITED",
        "Too many user directory requests. Please retry shortly.",
      );
    }
    if (res) {
      applyRateLimitHeaders(res, rl);
    }
    return this.projectService.listActiveUsers(search, userId);
  }

  @Get("getProjects")
  async getProjects(
    @Query("search") search?: string,
    @Query("page", new DefaultValuePipe(1), ParseIntPipe) page: number = 1,
    @Query("pageSize", new DefaultValuePipe(10), ParseIntPipe)
    pageSize: number = 10,
    @Req() req?: Request,
  ) {
    return this.projectService.getProjects(
      search,
      page,
      pageSize,
      Number((req as any)?.user?.sub),
    );
  }

  @Get("getProject/:id")
  async getProject(
    @Param("id", ParseIntPipe) id: number,
    @Req() req?: Request,
  ) {
    return this.projectService.getProject(id, Number((req as any)?.user?.sub));
  }

  @Post("createProject")
  async createProject(
    @Body() data: CreateProjectData,
    @Req() req: Request,
  ) {
    return this.projectService.createProject(
      data,
      undefined,
      Number((req as any).user?.sub),
    );
  }
  @Post("updateProject/:id")
  async updateProject(
    @Param("id", ParseIntPipe) id: number,
    @Body() data: CreateProjectData,
    @Req() req?: Request,
  ) {
    return this.projectService.updateProject(
      id,
      data,
      Number((req as any)?.user?.sub),
    );
  }
  @Post("updateProjectPermissions/:id")
  async updateProjectPermissions(
    @Param("id", ParseIntPipe) id: number,
    @Body() data: UpdateProjectPermissionsData,
    @Req() req?: Request,
  ) {
    return this.projectService.updateProjectPermissions(
      id,
      data,
      Number((req as any)?.user?.sub),
    );
  }

  @Post("deleteProject/:id")
  async deleteProject(@Param("id") id: string, @Req() req?: Request) {
    return this.projectService.deleteProject(
      id,
      Number((req as any)?.user?.sub),
    );
  }

  // Static-prefix entity routes MUST stay above :id/* routes to avoid param collisions.
  @Post("milestones/:milestoneId/update")
  async updateMilestone(
    @Param("milestoneId", ParseIntPipe) milestoneId: number,
    @Body() data: UpdateMilestoneData,
    @Req() req?: Request,
  ) {
    return this.projectOverview.updateMilestone(
      milestoneId,
      data,
      Number((req as any)?.user?.sub),
    );
  }

  @Post("milestones/:milestoneId/delete")
  async deleteMilestone(
    @Param("milestoneId", ParseIntPipe) milestoneId: number,
    @Req() req?: Request,
  ) {
    return this.projectOverview.deleteMilestone(
      milestoneId,
      Number((req as any)?.user?.sub),
    );
  }

  @Post("budget-allocations/:allocationId/update")
  async updateBudgetAllocation(
    @Param("allocationId", ParseIntPipe) allocationId: number,
    @Body() data: UpdateBudgetAllocationData,
    @Req() req?: Request,
  ) {
    return this.projectOverview.updateBudgetAllocation(
      allocationId,
      data,
      Number((req as any)?.user?.sub),
    );
  }

  @Post("budget-allocations/:allocationId/delete")
  async deleteBudgetAllocation(
    @Param("allocationId", ParseIntPipe) allocationId: number,
    @Req() req?: Request,
  ) {
    return this.projectOverview.deleteBudgetAllocation(
      allocationId,
      Number((req as any)?.user?.sub),
    );
  }

  @Post("expenses/:expenseId/update")
  async updateExpense(
    @Param("expenseId", ParseIntPipe) expenseId: number,
    @Body() data: UpdateExpenseData,
    @Req() req?: Request,
  ) {
    return this.projectOverview.updateExpense(
      expenseId,
      data,
      Number((req as any)?.user?.sub),
    );
  }

  @Post("expenses/:expenseId/delete")
  async deleteExpense(
    @Param("expenseId", ParseIntPipe) expenseId: number,
    @Req() req?: Request,
  ) {
    return this.projectOverview.deleteExpense(
      expenseId,
      Number((req as any)?.user?.sub),
    );
  }

  @Get(":id/overview")
  async getProjectOverview(
    @Param("id", ParseIntPipe) id: number,
    @Req() req?: Request,
  ) {
    return this.projectOverview.getProjectOverview(
      id,
      Number((req as any)?.user?.sub),
    );
  }

  @Get(":id/milestones")
  async getMilestones(
    @Param("id", ParseIntPipe) id: number,
    @Req() req?: Request,
  ) {
    return this.projectOverview.getMilestones(
      id,
      Number((req as any)?.user?.sub),
    );
  }

  @Post(":id/milestones/create")
  async createMilestone(
    @Param("id", ParseIntPipe) id: number,
    @Body() data: CreateMilestoneData,
    @Req() req?: Request,
  ) {
    return this.projectOverview.createMilestone(
      id,
      data,
      Number((req as any)?.user?.sub),
    );
  }

  @Post(":id/milestones/init-defaults")
  async initDefaultMilestones(
    @Param("id", ParseIntPipe) id: number,
    @Req() req?: Request,
  ) {
    return this.projectOverview.initDefaultMilestones(
      id,
      Number((req as any)?.user?.sub),
    );
  }

  @Get(":id/budget-allocations")
  async getBudgetAllocations(
    @Param("id", ParseIntPipe) id: number,
    @Req() req?: Request,
  ) {
    return this.projectOverview.getBudgetAllocations(
      id,
      Number((req as any)?.user?.sub),
    );
  }

  @Post(":id/budget-allocations/create")
  async createBudgetAllocation(
    @Param("id", ParseIntPipe) id: number,
    @Body() data: CreateBudgetAllocationData,
    @Req() req?: Request,
  ) {
    return this.projectOverview.createBudgetAllocation(
      id,
      data,
      Number((req as any)?.user?.sub),
    );
  }

  @Post(":id/budget-allocations/init-defaults")
  async initDefaultBudgetAllocations(
    @Param("id", ParseIntPipe) id: number,
    @Req() req?: Request,
  ) {
    return this.projectOverview.initDefaultBudgetAllocations(
      id,
      Number((req as any)?.user?.sub),
    );
  }

  @Get(":id/expenses")
  async getExpenses(
    @Param("id", ParseIntPipe) id: number,
    @Query("allocationId", new ParseIntPipe({ optional: true }))
    allocationId?: number,
    @Query("milestoneId", new ParseIntPipe({ optional: true }))
    milestoneId?: number,
    @Query("status") status?: ExpenseStatus,
    @Query("page", new DefaultValuePipe(1), ParseIntPipe) page: number = 1,
    @Query("pageSize", new DefaultValuePipe(50), ParseIntPipe)
    pageSize: number = 50,
    @Req() req?: Request,
  ) {
    return this.projectOverview.getExpenses(
      id,
      { allocationId, milestoneId, status, page, pageSize },
      Number((req as any)?.user?.sub),
    );
  }

  @Post(":id/expenses/create")
  async createExpense(
    @Param("id", ParseIntPipe) id: number,
    @Body() data: CreateExpenseData,
    @Req() req?: Request,
  ) {
    return this.projectOverview.createExpense(
      id,
      data,
      Number((req as any)?.user?.sub),
    );
  }
}
