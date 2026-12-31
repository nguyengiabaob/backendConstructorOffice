import { Module } from "@nestjs/common";
import { JwtModule } from "@nestjs/jwt";
import { getAccessTokenSecret } from "../config/secrets";
import { FileModule } from "./fileModule";
import { LaborModule } from "./laborModule";
import { MaterialModule } from "./materialModule";
import { PrismaModule } from "./prisma.module";
import { DashboardController } from "../controllers/dashboard.controller";
import {
  ApprovalsController,
  ProjectsFinancialController,
} from "../controllers/financial-approvals.controller";
import { ProjectQuotationAiController } from "../controllers/project-quotation-ai.controller";
import { ProjectController } from "../controllers/project.controller";
import { ByokModelFactory } from "../services/ChatWorkspace/byok-model.factory";
import { LlmKeyVaultService } from "../services/ChatWorkspace/llm-key-vault.service";
import { ProjectServices } from "../services/project.service";
import { CadExtractorClientService } from "../services/Project/cad-extractor-client.service";
import { FinancialApprovalsService } from "../services/Project/financial-approvals.service";
import { ProjectOverviewService } from "../services/Project/project-overview.service";
import { ProjectQuotationService } from "../services/Project/project-quotation.service";
import { QuotationAiDraftService } from "../services/Project/quotation-ai-draft.service";
import { PROJECT_SERVICE } from "../TokenServices/Project.Token";
@Module({
  controllers: [
    ProjectQuotationAiController,
    ProjectController,
    DashboardController,
    ApprovalsController,
    ProjectsFinancialController,
  ],
  imports: [
    PrismaModule,
    FileModule,
    MaterialModule,
    LaborModule,
    JwtModule.registerAsync({
      useFactory: () => ({
        secret: getAccessTokenSecret(),
        signOptions: { expiresIn: "15m" },
      }),
    }),
  ],
  providers: [
    {
      provide: PROJECT_SERVICE,
      useClass: ProjectServices,
    },
    ProjectOverviewService,
    ProjectQuotationService,
    FinancialApprovalsService,
    LlmKeyVaultService,
    ByokModelFactory,
    CadExtractorClientService,
    QuotationAiDraftService,
  ],
  exports: [
    PROJECT_SERVICE,
    ProjectOverviewService,
    ProjectQuotationService,
    FinancialApprovalsService,
    CadExtractorClientService,
    QuotationAiDraftService,
  ],
})
export class ProjectModule {}
