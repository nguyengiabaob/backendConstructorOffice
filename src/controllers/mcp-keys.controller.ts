import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Post,
  Query,
  Req,
  UnauthorizedException,
  UseGuards,
} from "@nestjs/common";
import type { Request } from "express";
import { GuardMiddleware } from "../middlewares/guard.middleware";
import {
  CreateMcpApiKeyInput,
  McpAuthService,
} from "../services/MCP/mcp-auth.service";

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
  constructor(private readonly mcpAuthService: McpAuthService) {}

  @Get("keys")
  listKeys(@Req() req: Request) {
    return this.mcpAuthService.listKeys(extractActorUserId(req));
  }

  @Post("keys")
  createKey(@Req() req: Request, @Body() body: CreateMcpApiKeyInput) {
    return this.mcpAuthService.createKey(extractActorUserId(req), body ?? {});
  }

  @Delete("keys/:id")
  revokeKey(@Req() req: Request, @Param("id", ParseIntPipe) id: number) {
    return this.mcpAuthService.revokeKey(extractActorUserId(req), id);
  }

  @Get("audit")
  listAudit(@Req() req: Request, @Query("limit") limit?: string) {
    return this.mcpAuthService.listAuditLogs(extractActorUserId(req), limit);
  }
}
