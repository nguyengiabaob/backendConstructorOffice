import { Module } from "@nestjs/common";
import { LaborController } from "../controllers/labor.controller";
import { LaborService } from "../services/Labor/labor.service";
import { PrismaModule } from "./prisma.module";

@Module({
  controllers: [LaborController],
  imports: [PrismaModule],
  providers: [LaborService],
  exports: [LaborService],
})
export class LaborModule {}
