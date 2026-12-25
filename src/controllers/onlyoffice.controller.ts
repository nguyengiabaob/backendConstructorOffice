import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseIntPipe,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { GuardMiddleware } from "../middlewares/guard.middleware";
import { sendFileDownloadResponse } from "../services/File/file-delivery.util";
import { OnlyOfficeService } from "../services/OnlyOffice/onlyoffice.service";
import {
  applyRateLimitHeaders,
  createRestRateLimitException,
  DEFAULT_RATE_LIMIT_WINDOW_MS,
  RateLimitService,
} from "../services/RateLimit/rate-limit.service";

const CONFIG_RATE_LIMIT = 30;
const PUBLIC_ONLYOFFICE_IP_RATE_LIMIT = 60;

@Controller("onlyoffice")
export class OnlyOfficeController {
  private readonly rateLimit: RateLimitService;

  constructor(
    private readonly onlyOfficeService: OnlyOfficeService,
    rateLimit?: RateLimitService,
  ) {
    this.rateLimit = rateLimit ?? new RateLimitService();
  }

  private enforceRateLimit(
    res: Response | undefined,
    key: string,
    limit: number,
  ): void {
    const rl = this.rateLimit.checkAndIncrement(
      key,
      limit,
      DEFAULT_RATE_LIMIT_WINDOW_MS,
    );
    if (!rl.allowed && res) {
      throw createRestRateLimitException(
        res,
        rl,
        "RATE_LIMITED",
        "Too many ONLYOFFICE requests. Please retry shortly.",
      );
    }
    if (res) {
      applyRateLimitHeaders(res, rl);
    }
  }

  @Get("config/:fileId")
  @UseGuards(GuardMiddleware)
  async getConfig(
    @Param("fileId", ParseIntPipe) fileId: number,
    @Query("lang") lang: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const userId = Number((req as any).user?.sub);
    this.enforceRateLimit(
      res,
      `onlyoffice-config:user:${userId}`,
      CONFIG_RATE_LIMIT,
    );
    return this.onlyOfficeService.getEditorConfig(fileId, userId, lang);
  }

  @Get("file/:fileToken")
  async streamFile(
    @Param("fileToken") fileToken: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const ip = req.ip || req.socket?.remoteAddress || "unknown";
    this.enforceRateLimit(
      res,
      `onlyoffice-file:ip:${ip}`,
      PUBLIC_ONLYOFFICE_IP_RATE_LIMIT,
    );
    const target = await this.onlyOfficeService.resolveFileStream(fileToken);
    sendFileDownloadResponse(res, target);
  }

  @Post("callback")
  @HttpCode(200)
  async callback(
    @Query("ctx") ctx: string | undefined,
    @Req() req: Request,
    @Body() body: Record<string, unknown>,
    @Res({ passthrough: true }) res: Response,
  ) {
    const ip = req.ip || req.socket?.remoteAddress || "unknown";
    this.enforceRateLimit(
      res,
      `onlyoffice-cb:ip:${ip}`,
      PUBLIC_ONLYOFFICE_IP_RATE_LIMIT,
    );
    return this.onlyOfficeService.handleCallback(
      ctx,
      req.headers?.authorization,
      body ?? {},
    );
  }
}

@Controller("public/files")
export class PublicOnlyOfficeController {
  private readonly rateLimit: RateLimitService;

  constructor(
    private readonly onlyOfficeService: OnlyOfficeService,
    rateLimit?: RateLimitService,
  ) {
    this.rateLimit = rateLimit ?? new RateLimitService();
  }

  @Get(":token/office-config")
  async getPublicOfficeConfig(
    @Param("token") token: string,
    @Query("lang") lang: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const ip = req.ip || req.socket?.remoteAddress || "unknown";
    const rl = this.rateLimit.checkAndIncrement(
      `public-file:ip:${ip}`,
      PUBLIC_ONLYOFFICE_IP_RATE_LIMIT,
      DEFAULT_RATE_LIMIT_WINDOW_MS,
    );
    if (!rl.allowed) {
      throw createRestRateLimitException(
        res,
        rl,
        "RATE_LIMITED",
        "Too many requests. Please retry shortly.",
      );
    }
    applyRateLimitHeaders(res, rl);
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    return this.onlyOfficeService.getPublicEditorConfig(token, lang);
  }
}
