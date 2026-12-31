import {
  Body,
  Controller,
  Get,
  Optional,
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
import {
  applyRateLimitHeaders,
  createRestRateLimitException,
  DEFAULT_RATE_LIMIT_WINDOW_MS,
  RateLimitService,
} from "../services/RateLimit/rate-limit.service";

const DEFAULT_QUOTATION_AI_RATE_LIMIT = 5;

function getQuotationAiRateLimit(): number {
  const raw = process.env.QUOTATION_AI_RATE_LIMIT?.trim();
  if (!raw) return DEFAULT_QUOTATION_AI_RATE_LIMIT;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 1
    ? parsed
    : DEFAULT_QUOTATION_AI_RATE_LIMIT;
}

@Controller("project")
@UseGuards(GuardMiddleware)
export class ProjectQuotationAiController {
  private readonly rateLimit: RateLimitService;

  constructor(
    private readonly aiDraftService: QuotationAiDraftService,
    @Optional() rateLimit?: RateLimitService,
  ) {
    this.rateLimit = rateLimit ?? new RateLimitService();
  }

  @Post(":projectId/quotations/ai-generate")
  async startAiGenerate(
    @Param("projectId", ParseIntPipe) projectId: number,
    @Body() body: StartAiQuotationJobInput,
    @Req() req: Request,
    @Res({ passthrough: true }) res?: Response,
  ) {
    const userId = Number((req as any)?.user?.sub);
    if (Number.isSafeInteger(userId) && userId >= 1) {
      const rl = this.rateLimit.checkAndIncrement(
        `quotation-ai:user:${userId}`,
        getQuotationAiRateLimit(),
        DEFAULT_RATE_LIMIT_WINDOW_MS,
      );
      if (!rl.allowed) {
        if (res) {
          throw createRestRateLimitException(
            res,
            rl,
            "RATE_LIMITED",
            "Too many AI quotation generation requests. Please retry shortly.",
          );
        }
        throw createRestRateLimitException(
          { setHeader: () => {} } as unknown as Response,
          rl,
          "RATE_LIMITED",
          "Too many AI quotation generation requests. Please retry shortly.",
        );
      }
      if (res) {
        applyRateLimitHeaders(res, rl);
      }
    }

    return this.aiDraftService.startGenerationJob(
      userId,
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
