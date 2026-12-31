import {
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Post,
  Req,
  Res,
  UseGuards,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { GuardMiddleware } from "../middlewares/guard.middleware";
import {
  QuotationAiDraftService,
  type StartAiQuotationJobInput,
} from "../services/Project/quotation-ai-draft.service";

@Controller("project")
@UseGuards(GuardMiddleware)
export class ProjectQuotationAiController {
  constructor(private readonly aiDraftService: QuotationAiDraftService) {}

  @Post(":projectId/quotations/ai-generate")
  async startAiGenerate(
    @Param("projectId", ParseIntPipe) projectId: number,
    @Body() body: StartAiQuotationJobInput,
    @Req() req: Request,
  ) {
    return this.aiDraftService.startGenerationJob(
      Number((req as any)?.user?.sub),
      projectId,
      body ?? {},
    );
  }

  @Get(":projectId/quotations/ai-jobs/:jobId")
  async getAiJobStatus(
    @Param("projectId", ParseIntPipe) projectId: number,
    @Param("jobId") jobId: string,
    @Req() req: Request,
  ) {
    return this.aiDraftService.getJobStatus(
      Number((req as any)?.user?.sub),
      projectId,
      jobId,
    );
  }

  @Get(":projectId/quotations/ai-jobs/:jobId/stream")
  async streamAiJob(
    @Param("projectId", ParseIntPipe) projectId: number,
    @Param("jobId") jobId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    await this.aiDraftService.streamJob(
      Number((req as any)?.user?.sub),
      projectId,
      jobId,
      res,
    );
  }
}
