import { Module } from "@nestjs/common";
import { PrismaModule } from "./prisma.module";
import { JwtModule } from "@nestjs/jwt";
import { getAccessTokenSecret } from "../config/secrets";
import { FILE_SERVICE } from "../TokenServices/Project.Token";
import { CadPreviewService } from "../services/File/cad-preview.service";
import { FileService } from "../services/File/File.Service";
import { FileShareService } from "../services/File/file-share.service";
import { FileController } from "../controllers/file.controller";
import { PublicFileController } from "../controllers/public-file.controller";

@Module({
  controllers: [FileController, PublicFileController],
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
    FileShareService,
    CadPreviewService,
  ],
  exports: [FILE_SERVICE, FileShareService, CadPreviewService],
})
export class FileModule {}
