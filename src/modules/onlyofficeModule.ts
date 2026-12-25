import { Module } from "@nestjs/common";
import { JwtModule } from "@nestjs/jwt";
import { getAccessTokenSecret } from "../config/secrets";
import {
  OnlyOfficeController,
  PublicOnlyOfficeController,
} from "../controllers/onlyoffice.controller";
import { OnlyOfficeService } from "../services/OnlyOffice/onlyoffice.service";
import { FileModule } from "./fileModule";
import { PrismaModule } from "./prisma.module";

@Module({
  controllers: [OnlyOfficeController, PublicOnlyOfficeController],
  imports: [
    PrismaModule,
    FileModule,
    JwtModule.registerAsync({
      useFactory: () => ({
        secret: getAccessTokenSecret(),
        signOptions: { expiresIn: "15m" },
      }),
    }),
  ],
  providers: [OnlyOfficeService],
  exports: [OnlyOfficeService],
})
export class OnlyOfficeModule {}
