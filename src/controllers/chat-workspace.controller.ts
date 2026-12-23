import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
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
import {
  ChatWorkspaceService,
  type ChatActor,
  type CreateThreadInput,
  type StreamChatInput,
  type UpdateThreadInput,
} from "../services/ChatWorkspace/chat-workspace.service";

function extractChatActor(req: Request): ChatActor {
  const user = (req as any).user;
  const userId = Number(user?.sub);
  if (!Number.isSafeInteger(userId) || userId < 1 || userId > 2147483647) {
    throw new UnauthorizedException("Invalid authenticated user");
  }
  return {
    userId,
    email: typeof user?.email === "string" ? user.email : undefined,
  };
}

@Controller("chat-workspace")
@UseGuards(GuardMiddleware)
export class ChatWorkspaceController {
  constructor(private readonly chatWorkspaceService: ChatWorkspaceService) {}

  @Get("providers")
  getProviders(@Req() req: Request) {
    return this.chatWorkspaceService.getProviders(extractChatActor(req).userId);
  }

  @Get("providers/:provider/models")
  getProviderModels(
    @Req() req: Request,
    @Param("provider") provider: string,
    @Headers("x-ephemeral-api-key") ephemeralApiKey?: string,
  ) {
    return this.chatWorkspaceService.listProviderModels(
      extractChatActor(req).userId,
      provider,
      ephemeralApiKey,
    );
  }

  @Post("keys")
  saveKey(
    @Req() req: Request,
    @Body() body: { provider?: unknown; apiKey?: unknown; label?: unknown },
  ) {
    return this.chatWorkspaceService.saveKey(
      extractChatActor(req).userId,
      body ?? {},
    );
  }

  @Delete("keys/:provider")
  deleteKey(@Req() req: Request, @Param("provider") provider: string) {
    return this.chatWorkspaceService.deleteKey(
      extractChatActor(req).userId,
      provider,
    );
  }

  @Get("threads")
  listThreads(@Req() req: Request, @Query("search") search?: string) {
    return this.chatWorkspaceService.listThreads(
      extractChatActor(req).userId,
      search,
    );
  }

  @Post("threads")
  createThread(@Req() req: Request, @Body() body: CreateThreadInput) {
    return this.chatWorkspaceService.createThread(
      extractChatActor(req).userId,
      body ?? {},
    );
  }

  @Get("threads/:id")
  getThread(@Req() req: Request, @Param("id", ParseIntPipe) id: number) {
    return this.chatWorkspaceService.getThread(
      extractChatActor(req).userId,
      id,
    );
  }

  @Patch("threads/:id")
  updateThread(
    @Req() req: Request,
    @Param("id", ParseIntPipe) id: number,
    @Body() body: UpdateThreadInput,
  ) {
    return this.chatWorkspaceService.updateThread(
      extractChatActor(req).userId,
      id,
      body ?? {},
    );
  }

  @Delete("threads/:id")
  deleteThread(@Req() req: Request, @Param("id", ParseIntPipe) id: number) {
    return this.chatWorkspaceService.deleteThread(
      extractChatActor(req).userId,
      id,
    );
  }

  @Post("chat/stream")
  async streamChat(
    @Req() req: Request,
    @Res() res: Response,
    @Body() body: StreamChatInput,
  ) {
    await this.chatWorkspaceService.streamChat(
      extractChatActor(req),
      body ?? {},
      res,
    );
  }

  @Post("approvals/:id/approve")
  approveAction(@Req() req: Request, @Param("id", ParseIntPipe) id: number) {
    return this.chatWorkspaceService.approveAction(extractChatActor(req), id);
  }

  @Post("approvals/:id/reject")
  rejectAction(
    @Req() req: Request,
    @Param("id", ParseIntPipe) id: number,
    @Body() body?: { reason?: unknown },
  ) {
    return this.chatWorkspaceService.rejectAction(
      extractChatActor(req).userId,
      id,
      body?.reason,
    );
  }
}
