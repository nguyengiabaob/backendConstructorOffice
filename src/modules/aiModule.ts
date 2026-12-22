import { Module } from "@nestjs/common";
import { JwtModule } from "@nestjs/jwt";
import { AiController } from "../controllers/ai.controller";
import { AiOrchestratorService } from "../services/AI/ai-orchestrator.service";
import { LlmProviderRegistry } from "../services/AI/providers/llm-provider.registry";
import { AiToolsRegistry } from "../services/AI/tools/ai-tools.registry";
import { FileModule } from "./fileModule";
import { LanguageModule } from "./languageModule";
import { PrismaModule } from "./prisma.module";
import { ProjectModule } from "./projectModule";
import { TaskModule } from "./taskModule";

@Module({
  controllers: [AiController],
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
  providers: [LlmProviderRegistry, AiToolsRegistry, AiOrchestratorService],
})
export class AiModule {}
