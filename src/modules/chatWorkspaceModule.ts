import { Module } from "@nestjs/common";
import { ChatWorkspaceController } from "../controllers/chat-workspace.controller";
import { ByokModelFactory } from "../services/ChatWorkspace/byok-model.factory";
import { ChatWorkspaceService } from "../services/ChatWorkspace/chat-workspace.service";
import { LlmKeyVaultService } from "../services/ChatWorkspace/llm-key-vault.service";
import { McpBridgeService } from "../services/ChatWorkspace/mcp-bridge.service";
import { McpModule } from "./mcpModule";
import { PrismaModule } from "./prisma.module";
import { ProjectModule } from "./projectModule";

@Module({
  controllers: [ChatWorkspaceController],
  imports: [PrismaModule, ProjectModule, McpModule],
  providers: [
    LlmKeyVaultService,
    ByokModelFactory,
    McpBridgeService,
    ChatWorkspaceService,
  ],
})
export class ChatWorkspaceModule {}
