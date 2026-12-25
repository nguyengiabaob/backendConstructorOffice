import {
  CanActivate,
  ExecutionContext,
  Injectable,
  NestMiddleware,
  UnauthorizedException,
} from "@nestjs/common";
import { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { PrismaService } from "../../shared/Database/prisma.service";
import { getAccessTokenSecret } from "../config/secrets";

const MAX_INT32 = 2147483647;

export interface TokenPayload {
  sub: number | string;
  email?: string;
  typ?: string;
  sid?: string;
  [key: string]: any;
}

export function extractToken(req: Request): string | null {
  const authHeader = req.headers?.authorization;
  if (!authHeader) return null;
  return authHeader.startsWith("Bearer ")
    ? authHeader.slice(7).trim()
    : authHeader.trim();
}

export function verifyToken(token: string): TokenPayload {
  const decoded = jwt.verify(
    token,
    getAccessTokenSecret(),
  ) as unknown as TokenPayload;
  if (decoded?.typ !== "access") {
    throw new UnauthorizedException("Invalid access token type");
  }
  return decoded;
}

// Dual guard and middleware: works with @UseGuards(GuardMiddleware) and consumer.apply(GuardMiddleware).
@Injectable()
export class GuardMiddleware implements CanActivate, NestMiddleware {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<Request>();
    return this.validate(req);
  }

  async use(req: Request, _res: Response, next: NextFunction): Promise<void> {
    await this.validate(req);
    next();
  }

  private async validate(req: Request): Promise<boolean> {
    const token = extractToken(req);
    if (!token) {
      throw new UnauthorizedException("No token provided");
    }

    let decoded: TokenPayload;
    try {
      decoded = verifyToken(token);
    } catch {
      throw new UnauthorizedException("Invalid or expired access token");
    }

    const userId = Number(decoded.sub);
    if (!Number.isSafeInteger(userId) || userId < 1 || userId > MAX_INT32) {
      throw new UnauthorizedException("Invalid or expired access token");
    }

    if (typeof decoded.sid === "string" && decoded.sid.length > 0) {
      let session: {
        userId: number;
        expiredAt: Date;
        user: { isActive: boolean | null } | null;
      } | null;
      try {
        session = await this.prisma.session.findUnique({
          where: { id: decoded.sid },
          select: {
            userId: true,
            expiredAt: true,
            user: { select: { isActive: true } },
          },
        });
      } catch {
        throw new UnauthorizedException("Invalid or expired access token");
      }
      if (
        !session ||
        session.userId !== userId ||
        session.expiredAt <= new Date() ||
        session.user?.isActive !== true
      ) {
        throw new UnauthorizedException("Invalid or expired access token");
      }
    } else {
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { isActive: true },
      });
      if (user?.isActive !== true) {
        throw new UnauthorizedException("Account is not active");
      }
    }

    (req as any).user = decoded;
    return true;
  }
}

export const AuthGuard = GuardMiddleware;

