import { Module } from "@nestjs/common";
import { JwtModule } from "@nestjs/jwt";
import { getAccessTokenSecret } from "../config/secrets";
import { PrismaModule } from "./prisma.module";
import { ProjectController } from "../controllers/project.controller";
import { ProjectServices } from "../services/project.service";
import { PROJECT_SERVICE } from "../TokenServices/Project.Token";
@Module({
  controllers: [ProjectController],
  imports: [
    PrismaModule,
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
  ],
  exports: [PROJECT_SERVICE],
})
export class ProjectModule {}
