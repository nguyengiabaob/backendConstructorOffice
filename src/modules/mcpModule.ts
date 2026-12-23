import { Module } from "@nestjs/common";
import { JwtModule } from "@nestjs/jwt";
import { McpController } from "../controllers/mcp.controller";
import { McpKeysController } from "../controllers/mcp-keys.controller";
import { McpAuthGuard } from "../middlewares/mcp-auth.guard";
import { McpAuthService } from "../services/MCP/mcp-auth.service";
import { McpToolsService } from "../services/MCP/mcp-tools.service";
import { FileModule } from "./fileModule";
import { LanguageModule } from "./languageModule";
import { PrismaModule } from "./prisma.module";
import { ProjectModule } from "./projectModule";
import { TaskModule } from "./taskModule";

@Module({
  // Register McpKeysController before McpController so /mcp/keys and /mcp/audit bind first.
  controllers: [McpKeysController, McpController],
  imports: [
    PrismaModule,
    ProjectModule,
    TaskModule,
    FileModule,
    LanguageModule,
    JwtModule.register({
      secret: process.env.ACCESS_TOKEN_SECRET || "bao-it-key",
      signOptions: { expiresIn: "1d" },
    }),
  ],
  providers: [McpAuthService, McpAuthGuard, McpToolsService],
  exports: [McpToolsService],
})
export class McpModule {}
