import { Module, Global } from "@nestjs/common";
import { PrismaService } from "../../shared/Database/prisma.service";
import { PrismaExecutorService } from "../services/prisma-executor.service";
import { ResourceAuthzService } from "../services/Auth/resource-authz.service";
import { RateLimitService } from "../services/RateLimit/rate-limit.service";
@Global()
@Module({
  providers: [
    PrismaService,
    PrismaExecutorService,
    ResourceAuthzService,
    RateLimitService,
  ],
  exports: [
    PrismaService,
    PrismaExecutorService,
    ResourceAuthzService,
    RateLimitService,
  ],
})
export class PrismaModule {}
