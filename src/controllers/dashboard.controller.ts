import { Controller, Get, Injectable, Req, UseGuards } from "@nestjs/common";
import type { Request } from "express";
import { GuardMiddleware } from "../middlewares/guard.middleware";
import { ProjectOverviewService } from "../services/Project/project-overview.service";

@Controller("dashboard")
@UseGuards(GuardMiddleware)
@Injectable()
export class DashboardController {
  constructor(private readonly projectOverview: ProjectOverviewService) {}

  @Get("portfolio-summary")
  async getPortfolioSummary(@Req() req?: Request) {
    return this.projectOverview.getPortfolioSummary(
      Number((req as any)?.user?.sub),
    );
  }
}
