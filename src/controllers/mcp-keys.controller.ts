import {
  Body,
  Controller,
  Delete,
  Get,
  HttpException,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  Query,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { GuardMiddleware } from "../middlewares/guard.middleware";
import {
  CreateMcpApiKeyInput,
  McpAuthService,
} from "../services/MCP/mcp-auth.service";
import {
  applyRateLimitHeaders,
  createRestRateLimitException,
  getRateLimitConfig,
  RateLimitService,
} from "../services/RateLimit/rate-limit.service";

function extractActorUserId(req: Request): number {
  const userId = Number((req as any).user?.sub);
  if (!Number.isSafeInteger(userId) || userId < 1 || userId > 2147483647) {
    throw new UnauthorizedException("Invalid authenticated user");
  }
  return userId;
}

@Controller("mcp")
@UseGuards(GuardMiddleware)
export class McpKeysController {
  private readonly rateLimit: RateLimitService;

  constructor(
    private readonly mcpAuthService: McpAuthService,
    rateLimit?: RateLimitService,
  ) {
    this.rateLimit = rateLimit ?? new RateLimitService();
  }

  private enforceRateLimit(
    res: Response | undefined,
    key: string,
    limit: number,
  ): void {
    const cfg = getRateLimitConfig();
    const rl = this.rateLimit.checkAndIncrement(key, limit, cfg.windowMs);
    if (!rl.allowed) {
      if (res) {
        throw createRestRateLimitException(
          res,
          rl,
          "RATE_LIMITED",
          "Too many requests. Please retry shortly.",
        );
      }
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          code: "RATE_LIMITED",
          message: "Too many requests. Please retry shortly.",
          retryAfterSec: Math.max(1, rl.retryAfterSec),
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    if (res) {
      applyRateLimitHeaders(res, rl);
    }
  }

  @Get("keys")
  listKeys(@Req() req: Request, @Res({ passthrough: true }) res?: Response) {
    const userId = extractActorUserId(req);
    this.enforceRateLimit(
      res,
      `mcp-mgmt:user:${userId}`,
      getRateLimitConfig().mcpMgmtRateLimit,
    );
    return this.mcpAuthService.listKeys(userId);
  }

  @Post("keys")
  createKey(
    @Req() req: Request,
    @Body() body: CreateMcpApiKeyInput,
    @Res({ passthrough: true }) res?: Response,
  ) {
    const userId = extractActorUserId(req);
    this.enforceRateLimit(
      res,
      `mcp-keys-create:user:${userId}`,
      getRateLimitConfig().mcpKeysCreateRateLimit,
    );
    return this.mcpAuthService.createKey(userId, body ?? {});
  }

  @Delete("keys/:id")
  revokeKey(@Req() req: Request, @Param("id", ParseIntPipe) id: number) {
    return this.mcpAuthService.revokeKey(extractActorUserId(req), id);
  }

  @Get("audit")
  listAudit(
    @Req() req: Request,
    @Query("limit") limit?: string,
    @Res({ passthrough: true }) res?: Response,
  ) {
    const userId = extractActorUserId(req);
    this.enforceRateLimit(
      res,
      `mcp-mgmt:user:${userId}`,
      getRateLimitConfig().mcpMgmtRateLimit,
    );
    return this.mcpAuthService.listAuditLogs(userId, limit);
  }
}
