import { Module } from "@nestjs/common";
import { JwtModule } from "@nestjs/jwt";
import { ChatWorkspaceController } from "../controllers/chat-workspace.controller";
import { ByokModelFactory } from "../services/ChatWorkspace/byok-model.factory";
import { ChatWorkspaceService } from "../services/ChatWorkspace/chat-workspace.service";
import { LlmKeyVaultService } from "../services/ChatWorkspace/llm-key-vault.service";
import { McpBridgeService } from "../services/ChatWorkspace/mcp-bridge.service";
import { McpModule } from "./mcpModule";
import { PrismaModule } from "./prisma.module";

@Module({
  controllers: [ChatWorkspaceController],
  imports: [
    PrismaModule,
    McpModule,
    JwtModule.register({
      secret: process.env.ACCESS_TOKEN_SECRET || "bao-it-key",
      signOptions: { expiresIn: "1d" },
    }),
  ],
  providers: [
    LlmKeyVaultService,
    ByokModelFactory,
    McpBridgeService,
    ChatWorkspaceService,
  ],
})
export class ChatWorkspaceModule {}
