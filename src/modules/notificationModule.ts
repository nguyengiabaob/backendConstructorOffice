import { Global, Module } from "@nestjs/common";
import { JwtModule } from "@nestjs/jwt";
import { getAccessTokenSecret } from "../config/secrets";
import { NotificationController } from "../controllers/notification.controller";
import { NotificationService } from "../services/Notification/notification.service";
import { PrismaModule } from "./prisma.module";

@Global()
@Module({
  controllers: [NotificationController],
  imports: [
    PrismaModule,
    JwtModule.registerAsync({
      useFactory: () => ({
        secret: getAccessTokenSecret(),
        signOptions: { expiresIn: "15m" },
      }),
    }),
  ],
  providers: [NotificationService],
  exports: [NotificationService],
})
export class NotificationModule {}
