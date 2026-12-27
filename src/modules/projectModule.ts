import { Module } from "@nestjs/common";
import { JwtModule } from "@nestjs/jwt";
import { getAccessTokenSecret } from "../config/secrets";
import { FileModule } from "./fileModule";
import { MaterialModule } from "./materialModule";
import { PrismaModule } from "./prisma.module";
import { ProjectController } from "../controllers/project.controller";
import { ProjectServices } from "../services/project.service";
import { ProjectOverviewService } from "../services/Project/project-overview.service";
import { ProjectQuotationService } from "../services/Project/project-quotation.service";
import { PROJECT_SERVICE } from "../TokenServices/Project.Token";
@Module({
  controllers: [ProjectController],
  imports: [
    PrismaModule,
    FileModule,
    MaterialModule,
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
  ],
  exports: [PROJECT_SERVICE, ProjectOverviewService, ProjectQuotationService],
})
export class ProjectModule {}
