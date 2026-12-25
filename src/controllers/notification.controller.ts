import {
  Controller,
  Get,
  HttpCode,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { GuardMiddleware } from "../middlewares/guard.middleware";
import { NotificationService } from "../services/Notification/notification.service";
import {
  applyRateLimitHeaders,
  createRestRateLimitException,
  DEFAULT_RATE_LIMIT_WINDOW_MS,
  RateLimitService,
  sendRestRateLimitError,
} from "../services/RateLimit/rate-limit.service";

const NOTIF_LIST_RATE_LIMIT = 60;
const NOTIF_READ_RATE_LIMIT = 60;
const NOTIF_READ_ALL_RATE_LIMIT = 20;
const NOTIF_STREAM_RATE_LIMIT = 30;
const NOTIF_STREAM_MAX_CONCURRENCY = 3;

function extractActorUserId(req: Request): number {
  const userId = Number((req as any).user?.sub);
  if (!Number.isSafeInteger(userId) || userId < 1 || userId > 2147483647) {
    throw new UnauthorizedException("Invalid authenticated user");
  }
  return userId;
}

function writeSse(res: Response, event: string, data: unknown): void {
  if (res.writableEnded) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

@Controller("notifications")
@UseGuards(GuardMiddleware)
export class NotificationController {
  private readonly rateLimit: RateLimitService;

  constructor(
    private readonly notificationService: NotificationService,
    rateLimit?: RateLimitService,
  ) {
    this.rateLimit = rateLimit ?? new RateLimitService();
  }

  private enforceRestRateLimit(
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
        "Too many notification requests. Please retry shortly.",
      );
    }
    if (res) {
      applyRateLimitHeaders(res, rl);
    }
  }

  @Get()
  list(
    @Req() req: Request,
    @Query("unreadOnly") unreadOnly?: string,
    @Query("limit") limit?: string,
    @Query("cursor") cursor?: string,
    @Res({ passthrough: true }) res?: Response,
  ) {
    const userId = extractActorUserId(req);
    this.enforceRestRateLimit(
      res,
      `notif-list:user:${userId}`,
      NOTIF_LIST_RATE_LIMIT,
    );
    return this.notificationService.listForUser(userId, {
      unreadOnly: unreadOnly === "true" || unreadOnly === "1",
      limit: limit !== undefined && limit !== "" ? Number(limit) : undefined,
      cursor: cursor !== undefined && cursor !== "" ? Number(cursor) : undefined,
    });
  }

  @Patch(":id/read")
  markRead(
    @Req() req: Request,
    @Param("id", ParseIntPipe) id: number,
    @Res({ passthrough: true }) res?: Response,
  ) {
    const userId = extractActorUserId(req);
    this.enforceRestRateLimit(
      res,
      `notif-read:user:${userId}`,
      NOTIF_READ_RATE_LIMIT,
    );
    return this.notificationService.markRead(userId, id);
  }

  @Post("read-all")
  @HttpCode(200)
  markAllRead(
    @Req() req: Request,
    @Res({ passthrough: true }) res?: Response,
  ) {
    const userId = extractActorUserId(req);
    this.enforceRestRateLimit(
      res,
      `notif-read-all:user:${userId}`,
      NOTIF_READ_ALL_RATE_LIMIT,
    );
    return this.notificationService.markAllRead(userId);
  }

  @Get("stream")
  async stream(@Req() req: Request, @Res() res: Response): Promise<void> {
    const userId = extractActorUserId(req);
    const key = `notif-stream:user:${userId}`;
    const rl = this.rateLimit.checkAndIncrement(
      key,
      NOTIF_STREAM_RATE_LIMIT,
      DEFAULT_RATE_LIMIT_WINDOW_MS,
    );
    if (!rl.allowed) {
      sendRestRateLimitError(
        res,
        rl,
        "RATE_LIMITED",
        "Too many notification stream requests. Please retry shortly.",
      );
      return;
    }

    const release = this.rateLimit.acquire(key, NOTIF_STREAM_MAX_CONCURRENCY);
    if (!release) {
      sendRestRateLimitError(
        res,
        { ...rl, allowed: false, remaining: 0, retryAfterSec: 1 },
        "CONCURRENCY_LIMITED",
        "Too many active notification streams for this user.",
      );
      return;
    }

    applyRateLimitHeaders(res, rl);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();

    const unreadCount = await this.notificationService
      .getUnreadCount(userId)
      .catch(() => 0);

    const removeClient = this.notificationService.addClient(userId, {
      send: (event, data) => writeSse(res, event, data),
      ping: () => {
        if (!res.writableEnded) {
          res.write(": ping\n\n");
        }
      },
      close: () => {
        if (!res.writableEnded) {
          res.end();
        }
      },
    });

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      if (typeof (req as any).off === "function") {
        (req as any).off("close", cleanup);
      }
      if (typeof (res as any).off === "function") {
        (res as any).off("close", cleanup);
      }
      removeClient();
      release();
    };

    req.on?.("close", cleanup);
    res.on?.("close", cleanup);

    writeSse(res, "ready", { unreadCount });
  }
}
