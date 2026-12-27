import { Module } from "@nestjs/common";
import { MaterialController } from "../controllers/material.controller";
import { MaterialService } from "../services/Material/material.service";
import { PrismaModule } from "./prisma.module";

@Module({
  controllers: [MaterialController],
  imports: [PrismaModule],
  providers: [MaterialService],
  exports: [MaterialService],
})
export class MaterialModule {}
