import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from "@nestjs/common";
import type { Request, Response } from "express";
import {
  McpActorContext,
  McpAuthService,
} from "../services/MCP/mcp-auth.service";

export interface McpAuthenticatedRequest extends Request {
  mcpActor?: McpActorContext;
}

const WWW_AUTHENTICATE_HEADER = 'Bearer realm="myoffice-mcp"';

@Injectable()
export class McpAuthGuard implements CanActivate {
  constructor(private readonly mcpAuthService: McpAuthService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const http = context.switchToHttp();
    const req = http.getRequest<McpAuthenticatedRequest>();
    const res = http.getResponse<Response>();

    const authHeader = req.headers?.authorization;
    const match =
      typeof authHeader === "string"
        ? /^Bearer\s+(.+)$/i.exec(authHeader.trim())
        : null;

    if (!match?.[1]) {
      res.setHeader("WWW-Authenticate", WWW_AUTHENTICATE_HEADER);
      throw new UnauthorizedException("Missing Bearer token");
    }

    const actor = await this.mcpAuthService.verifyBearerToken(match[1]);
    if (!actor) {
      res.setHeader("WWW-Authenticate", WWW_AUTHENTICATE_HEADER);
      throw new UnauthorizedException("Invalid, expired, or revoked Bearer token");
    }

    req.mcpActor = actor;
    return true;
  }
}
