import {
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from "@nestjs/common";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Response } from "express";
import {
  McpAuthenticatedRequest,
  McpAuthGuard,
} from "../middlewares/mcp-auth.guard";
import { McpToolsService } from "../services/MCP/mcp-tools.service";
import {
  applyRateLimitHeaders,
  getRateLimitConfig,
  RateLimitService,
  sendMcpRateLimitError,
} from "../services/RateLimit/rate-limit.service";

const METHOD_NOT_ALLOWED_ERROR = {
  jsonrpc: "2.0",
  error: {
    code: -32000,
    message: "Method not allowed in stateless MCP mode.",
  },
  id: null,
};

@Controller("mcp")
@UseGuards(McpAuthGuard)
export class McpController {
  private readonly rateLimit: RateLimitService;

  constructor(
    private readonly mcpToolsService: McpToolsService,
    rateLimit?: RateLimitService,
  ) {
    this.rateLimit = rateLimit ?? new RateLimitService();
  }

  @Post()
  async handlePost(
    @Req() req: McpAuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const actor = req.mcpActor;
    if (!actor) {
      throw new UnauthorizedException("Missing authenticated MCP actor");
    }

    const cfg = getRateLimitConfig();
    const limitKey =
      actor.authType === "api_key" && actor.apiKeyId
        ? `mcp:apiKey:${actor.apiKeyId}`
        : `mcp:user:${actor.userId}`;
    const rl = this.rateLimit.checkAndIncrement(
      limitKey,
      cfg.mcpRateLimit,
      cfg.windowMs,
    );
    if (!rl.allowed) {
      sendMcpRateLimitError(
        res,
        rl,
        "MCP rate limit exceeded. Please retry shortly.",
      );
      return;
    }
    applyRateLimitHeaders(res, rl);

    const release = this.rateLimit.acquire(limitKey, cfg.mcpMaxConcurrency);
    if (!release) {
      sendMcpRateLimitError(
        res,
        { ...rl, allowed: false, remaining: 0, retryAfterSec: 1 },
        "Too many concurrent MCP requests.",
      );
      return;
    }

    const server = this.mcpToolsService.createServerForActor(actor);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    let closed = false;
    const cleanup = () => {
      release();
      if (closed) return;
      closed = true;
      void transport.close().catch(() => undefined);
      void server.close().catch(() => undefined);
    };

    res.on("close", cleanup);

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      cleanup();
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: {
            code: -32603,
            message:
              error instanceof Error ? error.message : "Internal server error",
          },
          id: null,
        });
      }
    } finally {
      res.off("close", cleanup);
      cleanup();
    }
  }

  @Get()
  @HttpCode(HttpStatus.METHOD_NOT_ALLOWED)
  @Header("Allow", "POST")
  handleGet() {
    return METHOD_NOT_ALLOWED_ERROR;
  }

  @Delete()
  @HttpCode(HttpStatus.METHOD_NOT_ALLOWED)
  @Header("Allow", "POST")
  handleDelete() {
    return METHOD_NOT_ALLOWED_ERROR;
  }
}
