import { Module } from "@nestjs/common";
import { PrismaModule } from "./prisma.module";
import { JwtModule } from "@nestjs/jwt";
import { getAccessTokenSecret } from "../config/secrets";
import { FILE_SERVICE } from "../TokenServices/Project.Token";
import { FileService } from "../services/File/File.Service";
import { FileController } from "../controllers/file.controller";

@Module({
  controllers: [FileController],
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
      provide: FILE_SERVICE,
      useClass: FileService,
    },
  ],
  exports: [FILE_SERVICE],
})
export class FileModule {}
