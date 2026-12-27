import { Controller, Get, Param, Query, Req, Res } from "@nestjs/common";
import type { Request, Response } from "express";
import {
  isFileNotFoundOnDiskError,
  proxyRemoteFileDownload,
  sendFileDownloadResponse,
} from "../services/File/file-delivery.util";
import { FileShareService } from "../services/File/file-share.service";
import {
  applyRateLimitHeaders,
  createRestRateLimitException,
  DEFAULT_RATE_LIMIT_WINDOW_MS,
  RateLimitService,
} from "../services/RateLimit/rate-limit.service";

const PUBLIC_FILE_IP_RATE_LIMIT = 60;

@Controller("public/files")
export class PublicFileController {
  private readonly rateLimit: RateLimitService;

  constructor(
    private readonly fileShareService: FileShareService,
    rateLimit?: RateLimitService,
  ) {
    this.rateLimit = rateLimit ?? new RateLimitService();
  }

  private enforceIpRateLimit(req: Request, res: Response): void {
    const ip = req.ip || req.socket?.remoteAddress || "unknown";
    const rl = this.rateLimit.checkAndIncrement(
      `public-file:ip:${ip}`,
      PUBLIC_FILE_IP_RATE_LIMIT,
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
  }

  @Get(":token")
  async getPublicMetadata(
    @Param("token") token: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    this.enforceIpRateLimit(req, res);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    return this.fileShareService.getPublicMetadata(token);
  }

  @Get(":token/content")
  async getPublicContent(
    @Param("token") token: string,
    @Query("download") download: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
    @Query("variant") variant?: string,
  ) {
    this.enforceIpRateLimit(req, res);
    const forceDownload = download === "1" || download === "true";
    try {
      const target = await this.fileShareService.resolvePublicContent(
        token,
        forceDownload,
        variant,
      );
      sendFileDownloadResponse(res, target);
    } catch (error) {
      if (isFileNotFoundOnDiskError(error)) {
        const params = new URLSearchParams();
        if (download !== undefined) params.set("download", download);
        if (variant !== undefined) params.set("variant", variant);
        const qs = params.toString() ? `?${params.toString()}` : "";
        const proxied = await proxyRemoteFileDownload(
          req,
          res,
          `/api/public/files/${encodeURIComponent(token)}/content${qs}`,
        );
        if (proxied) return;
      }
      throw error;
    }
  }
}
