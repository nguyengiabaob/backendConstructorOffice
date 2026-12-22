import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpException,
  Injectable,
  Param,
  ParseIntPipe,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from "@nestjs/common";
import { Request, Response } from "express";
import { GuardMiddleware } from "../middlewares/guard.middleware";
import {
  AiOrchestratorService,
  StreamChatInput,
} from "../services/AI/ai-orchestrator.service";
import { LlmProviderRegistry } from "../services/AI/providers/llm-provider.registry";

function extractActorUserId(req: Request): number {
  const userId = Number((req as any).user?.sub);
  if (!Number.isSafeInteger(userId) || userId < 1 || userId > 2147483647) {
    throw new UnauthorizedException("Invalid authenticated user");
  }
  return userId;
}

function formatErrorPayload(error: unknown): {
  message: string;
  code?: string;
} {
  if (error instanceof HttpException) {
    const resp = error.getResponse();
    if (resp && typeof resp === "object") {
      const r = resp as Record<string, unknown>;
      const msg = Array.isArray(r.message)
        ? r.message.join("; ")
        : typeof r.message === "string"
          ? r.message
          : error.message;
      return {
        message: msg,
        ...(typeof r.code === "string" ? { code: r.code } : {}),
      };
    }
    return { message: typeof resp === "string" ? resp : error.message };
  }
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return {
      message: error.message || "AI request failed",
      ...(typeof code === "string" ? { code } : {}),
    };
  }
  return { message: "AI request failed" };
}

@Controller("ai")
@UseGuards(GuardMiddleware)
@Injectable()
export class AiController {
  constructor(
    private readonly providerRegistry: LlmProviderRegistry,
    private readonly orchestrator: AiOrchestratorService,
  ) {}

  @Get("providers")
  getProviders() {
    return this.providerRegistry.getProvidersInfo();
  }

  @Post("chat/stream")
  async streamChat(
    @Req() req: Request,
    @Res() res: Response,
    @Body() body: StreamChatInput,
  ) {
    const actorUserId = extractActorUserId(req);

    res.status(200);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();

    const abortController = new AbortController();
    req.on("close", () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    });

    const emit = (event: string, data: unknown) => {
      if (res.writableEnded) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      (res as unknown as { flush?: () => void }).flush?.();
    };

    try {
      await this.orchestrator.streamChat(
        actorUserId,
        body,
        emit,
        abortController.signal,
      );
    } catch (error) {
      if (!abortController.signal.aborted) {
        emit("error", formatErrorPayload(error));
      }
    } finally {
      if (!res.writableEnded) {
        res.end();
      }
    }
  }

  @Post("actions/:id/confirm")
  @HttpCode(200)
  confirmAction(@Param("id", ParseIntPipe) id: number, @Req() req: Request) {
    return this.orchestrator.confirmAction(id, extractActorUserId(req));
  }

  @Post("actions/:id/reject")
  @HttpCode(200)
  rejectAction(
    @Param("id", ParseIntPipe) id: number,
    @Req() req: Request,
    @Body() body?: { reason?: string },
  ) {
    return this.orchestrator.rejectAction(
      id,
      extractActorUserId(req),
      body?.reason,
    );
  }

  @Get("conversations")
  listConversations(@Req() req: Request) {
    return this.orchestrator.listConversations(extractActorUserId(req));
  }

  @Get("conversations/:id")
  getConversation(@Param("id", ParseIntPipe) id: number, @Req() req: Request) {
    return this.orchestrator.getConversation(id, extractActorUserId(req));
  }
}
