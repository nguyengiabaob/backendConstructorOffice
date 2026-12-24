import { Module } from "@nestjs/common";
import { JwtModule } from "@nestjs/jwt";
import { getAccessTokenSecret } from "../config/secrets";
import { authServices } from "../services";
import { PrismaModule } from "./prisma.module";
import { authController } from "../controllers/auth.controller";

@Module({
  controllers: [authController],
  imports: [
    PrismaModule,
    JwtModule.registerAsync({
      useFactory: () => ({
        secret: getAccessTokenSecret(),
        signOptions: { expiresIn: "15m" },
      }),
    }),
  ],
  providers: [authServices],
})
export class AuthModule {}
