import { Module } from "@nestjs/common";
import { PrismaModule } from "./prisma.module";
import { JwtModule } from "@nestjs/jwt";
import { getAccessTokenSecret } from "../config/secrets";
import { TASK_SERVICE } from "../TokenServices/Project.Token";
import { TaskService } from "../services/Task/Task.Service";
import { TaskController } from "../controllers/TaskController";

@Module({
  controllers: [TaskController],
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
      provide: TASK_SERVICE,
      useClass: TaskService,
    },
  ],
  exports: [TASK_SERVICE],
})
export class TaskModule {}
