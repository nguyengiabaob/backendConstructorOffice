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
  constructor(private readonly mcpToolsService: McpToolsService) {}

  @Post()
  async handlePost(
    @Req() req: McpAuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const actor = req.mcpActor;
    if (!actor) {
      throw new UnauthorizedException("Missing authenticated MCP actor");
    }

    const server = this.mcpToolsService.createServerForActor(actor);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    let closed = false;
    const cleanup = () => {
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
