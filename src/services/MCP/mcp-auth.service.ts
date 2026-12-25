import crypto from "node:crypto";
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import { PrismaService } from "../../../shared/Database/prisma.service";
import { getAccessTokenSecret } from "../../config/secrets";

export type McpScope = "read" | "write";

export interface McpActorContext {
  userId: number;
  email?: string;
  scopes: McpScope[];
  authType: "api_key" | "jwt";
  apiKeyId?: number;
}

export interface McpTokenVerifier {
  canHandle(token: string): boolean;
  verify(token: string): Promise<McpActorContext | null>;
}

export interface CreateMcpApiKeyInput {
  name?: unknown;
  scopes?: unknown;
  expiresInDays?: unknown;
}

export const MCP_API_KEY_PREFIX = "mo_mcp_";
const MAX_KEY_NAME_LENGTH = 120;
const MAX_EXPIRES_IN_DAYS = 365;
const MAX_INT32 = 2147483647;
const DEFAULT_AUDIT_LIMIT = 50;
const MAX_AUDIT_LIMIT = 100;

export function hashMcpApiKey(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken).digest("hex");
}

function parseUserId(value: unknown): number | null {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_INT32) return null;
  return n;
}

function normalizeStoredScopes(raw: unknown): McpScope[] {
  if (!Array.isArray(raw)) return ["read"];
  const set = new Set<McpScope>();
  for (const item of raw) {
    if (item === "read" || item === "write") set.add(item);
  }
  if (set.has("write")) set.add("read");
  return set.size > 0 ? Array.from(set) : ["read"];
}

function sanitizeRequestedScopes(raw: unknown): McpScope[] {
  if (raw === undefined || raw === null) return ["read"];
  if (!Array.isArray(raw)) {
    throw new BadRequestException("scopes must be an array of 'read' | 'write'");
  }
  const set = new Set<McpScope>();
  for (const item of raw) {
    if (item !== "read" && item !== "write") {
      throw new BadRequestException(`Invalid scope: ${String(item)}`);
    }
    set.add(item);
  }
  if (set.size === 0) return ["read"];
  if (set.has("write")) set.add("read");
  return Array.from(set);
}

@Injectable()
export class McpAuthService {
  private readonly verifiers: McpTokenVerifier[];

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
  ) {
    // Ordered token verifiers so OAuth 2.1 + PKCE can be plugged in without changing the guard.
    this.verifiers = [
      {
        canHandle: (token) => token.startsWith(MCP_API_KEY_PREFIX),
        verify: (token) => this.verifyApiKey(token),
      },
      {
        canHandle: () => true,
        verify: (token) => this.verifyJwt(token),
      },
    ];
  }

  public registerVerifier(verifier: McpTokenVerifier): void {
    this.verifiers.unshift(verifier);
  }

  public async verifyBearerToken(
    token: string,
  ): Promise<McpActorContext | null> {
    const trimmed = token.trim();
    if (!trimmed) return null;
    for (const verifier of this.verifiers) {
      if (!verifier.canHandle(trimmed)) continue;
      const actor = await verifier.verify(trimmed);
      if (actor) return actor;
      // An API-key prefixed token must not fall through to JWT verification.
      if (trimmed.startsWith(MCP_API_KEY_PREFIX)) return null;
    }
    return null;
  }

  private async verifyApiKey(rawToken: string): Promise<McpActorContext | null> {
    const keyHash = hashMcpApiKey(rawToken);
    const record = await this.prisma.mcpApiKey.findUnique({
      where: { keyHash },
      select: {
        id: true,
        userId: true,
        scopes: true,
        expiresAt: true,
        revokedAt: true,
        user: { select: { email: true, isActive: true } },
      },
    });
    if (!record) return null;

    const now = new Date();
    if (record.revokedAt !== null) return null;
    if (record.expiresAt !== null && record.expiresAt <= now) return null;
    if (record.user?.isActive !== true) return null;

    // Best-effort async touch so auth latency stays low.
    void this.prisma.mcpApiKey
      .update({ where: { id: record.id }, data: { lastUsedAt: now } })
      .catch(() => undefined);

    return {
      userId: record.userId,
      email: record.user?.email ?? undefined,
      scopes: normalizeStoredScopes(record.scopes),
      authType: "api_key",
      apiKeyId: record.id,
    };
  }

  private async verifyJwt(token: string): Promise<McpActorContext | null> {
    let payload: Record<string, unknown>;
    try {
      payload = this.jwtService.verify<Record<string, unknown>>(token, {
        secret: getAccessTokenSecret(),
      });
    } catch {
      return null;
    }

    if (payload?.typ !== "access") return null;
    const userId = parseUserId(payload?.sub);
    if (!userId) return null;

    const sid =
      typeof payload.sid === "string" && payload.sid.length > 0
        ? payload.sid
        : null;
    if (sid) {
      let session: {
        userId: number;
        expiredAt: Date;
        user: { isActive: boolean | null } | null;
      } | null;
      try {
        session = await this.prisma.session.findUnique({
          where: { id: sid },
          select: {
            userId: true,
            expiredAt: true,
            user: { select: { isActive: true } },
          },
        });
      } catch {
        return null;
      }
      if (
        !session ||
        session.userId !== userId ||
        session.expiredAt <= new Date() ||
        session.user?.isActive !== true
      ) {
        return null;
      }
    } else {
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { isActive: true },
      });
      if (user?.isActive !== true) return null;
    }

    return {
      userId,
      email: typeof payload.email === "string" ? payload.email : undefined,
      scopes: ["read", "write"],
      authType: "jwt",
    };
  }

  public getPublicEndpointUrl(): string {
    const configured = process.env.MCP_PUBLIC_URL?.trim();
    if (configured) return configured;
    const port = process.env.PORT ?? 3000;
    return `http://localhost:${port}/api/mcp`;
  }

  public async listKeys(userId: number) {
    const rows = await this.prisma.mcpApiKey.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        name: true,
        keyPrefix: true,
        scopes: true,
        lastUsedAt: true,
        expiresAt: true,
        revokedAt: true,
        createdAt: true,
      },
    });

    return {
      endpointPath: "/api/mcp",
      transport: "streamable-http",
      publicUrl: this.getPublicEndpointUrl(),
      items: rows.map((row) => ({
        ...row,
        scopes: normalizeStoredScopes(row.scopes),
      })),
    };
  }

  public async createKey(userId: number, input: CreateMcpApiKeyInput) {
    if (typeof input?.name !== "string") {
      throw new BadRequestException("name is required");
    }
    const name = input.name.trim();
    if (!name || name.length > MAX_KEY_NAME_LENGTH) {
      throw new BadRequestException(
        `name must be 1 to ${MAX_KEY_NAME_LENGTH} characters`,
      );
    }

    const scopes = sanitizeRequestedScopes(input.scopes);

    let expiresAt: Date | null = null;
    if (input.expiresInDays !== undefined && input.expiresInDays !== null) {
      const days = Number(input.expiresInDays);
      if (
        !Number.isInteger(days) ||
        days < 1 ||
        days > MAX_EXPIRES_IN_DAYS
      ) {
        throw new BadRequestException(
          `expiresInDays must be an integer between 1 and ${MAX_EXPIRES_IN_DAYS}`,
        );
      }
      expiresAt = new Date(Date.now() + days * 86_400_000);
    }

    const rawToken = `${MCP_API_KEY_PREFIX}${crypto.randomBytes(32).toString("hex")}`;
    const keyHash = hashMcpApiKey(rawToken);
    const keyPrefix = rawToken.slice(0, 15);

    const created = await this.prisma.mcpApiKey.create({
      data: {
        userId,
        name,
        keyPrefix,
        keyHash,
        scopes,
        expiresAt,
      },
      select: {
        id: true,
        name: true,
        keyPrefix: true,
        scopes: true,
        lastUsedAt: true,
        expiresAt: true,
        revokedAt: true,
        createdAt: true,
      },
    });

    return {
      key: {
        ...created,
        scopes: normalizeStoredScopes(created.scopes),
      },
      rawToken,
    };
  }

  public async revokeKey(userId: number, id: number) {
    const existing = await this.prisma.mcpApiKey.findUnique({
      where: { id },
      select: { id: true, userId: true, revokedAt: true },
    });
    if (!existing) {
      throw new NotFoundException(`MCP API key #${id} not found`);
    }
    if (existing.userId !== userId) {
      throw new ForbiddenException("You do not own this MCP API key");
    }
    if (existing.revokedAt) {
      return { id: existing.id, revokedAt: existing.revokedAt };
    }

    const updated = await this.prisma.mcpApiKey.update({
      where: { id },
      data: { revokedAt: new Date() },
      select: { id: true, revokedAt: true },
    });
    return updated;
  }

  public async listAuditLogs(userId: number, rawLimit?: unknown) {
    let limit = DEFAULT_AUDIT_LIMIT;
    if (rawLimit !== undefined && rawLimit !== null && rawLimit !== "") {
      const parsed = Number(rawLimit);
      if (Number.isFinite(parsed) && parsed >= 1) {
        limit = Math.min(Math.floor(parsed), MAX_AUDIT_LIMIT);
      }
    }

    const items = await this.prisma.mcpAuditLog.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
      take: limit,
      select: {
        id: true,
        toolName: true,
        riskLevel: true,
        status: true,
        errorMessage: true,
        durationMs: true,
        apiKeyId: true,
        createdAt: true,
      },
    });

    return { items };
  }
}
