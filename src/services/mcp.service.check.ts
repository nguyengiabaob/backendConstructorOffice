import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  UnauthorizedException,
} from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import express from "express";
import type { PrismaService } from "../../shared/Database/prisma.service";
import type { IFileService } from "../IService/IFileService";
import type { ILanguageService } from "../IService/ILanguageService";
import type { IprojectService } from "../IService/IProjectService";
import type { ITaskService } from "../IService/ITaskService";
import { McpController } from "../controllers/mcp.controller";
import { McpAuthGuard } from "../middlewares/mcp-auth.guard";
import {
  hashMcpApiKey,
  MCP_API_KEY_PREFIX,
  McpAuthService,
  type McpScope,
} from "./MCP/mcp-auth.service";
import { McpToolsService } from "./MCP/mcp-tools.service";

const TEST_ACCESS_SECRET =
  "test-mcp-access-secret-0123456789abcdef0123456789abcdef0123";
const TEST_REFRESH_SECRET =
  "test-mcp-refresh-secret-fedcba9876543210fedcba9876543210fed";

process.env.ACCESS_TOKEN_SECRET = TEST_ACCESS_SECRET;
process.env.REFRESH_TOKEN_SECRET = TEST_REFRESH_SECRET;

interface StoredKey {
  id: number;
  userId: number;
  name: string;
  keyPrefix: string;
  keyHash: string;
  scopes: McpScope[];
  lastUsedAt: Date | null;
  expiresAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
}

interface StoredAuditLog {
  id: number;
  userId: number;
  apiKeyId: number | null;
  toolName: string;
  riskLevel: string;
  argsJson: unknown;
  status: string;
  errorMessage: string | null;
  durationMs: number;
  createdAt: Date;
}

function createInMemoryPrisma() {
  const keys = new Map<number, StoredKey>();
  const auditLogs: StoredAuditLog[] = [];
  let nextKeyId = 1;
  let nextAuditId = 1;
  let lastUserSelect: Record<string, unknown> | undefined;

  const users = new Map<
    number,
    { id: number; name: string; email: string; isActive: boolean | null }
  >([
    [7, { id: 7, name: "Bao", email: "bao@ldn.vn", isActive: true }],
    [9, { id: 9, name: "Alice", email: "alice@ldn.vn", isActive: true }],
    [10, { id: 10, name: "Inactive", email: "inactive@ldn.vn", isActive: false }],
    [11, { id: 11, name: "Pending", email: "pending@ldn.vn", isActive: null }],
  ]);

  const sessions = new Map<
    string,
    { id: string; userId: number; expiredAt: Date }
  >();

  const prisma = {
    mcpApiKey: {
      create: async ({ data }: { data: any }) => {
        const record: StoredKey = {
          id: nextKeyId++,
          userId: data.userId,
          name: data.name,
          keyPrefix: data.keyPrefix,
          keyHash: data.keyHash,
          scopes: [...data.scopes],
          lastUsedAt: null,
          expiresAt: data.expiresAt ?? null,
          revokedAt: null,
          createdAt: new Date(),
        };
        keys.set(record.id, record);
        return {
          id: record.id,
          name: record.name,
          keyPrefix: record.keyPrefix,
          scopes: [...record.scopes],
          lastUsedAt: record.lastUsedAt,
          expiresAt: record.expiresAt,
          revokedAt: record.revokedAt,
          createdAt: record.createdAt,
        };
      },
      findMany: async ({ where }: { where: { userId: number } }) =>
        Array.from(keys.values())
          .filter((k) => k.userId === where.userId)
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
          .map((k) => ({
            id: k.id,
            name: k.name,
            keyPrefix: k.keyPrefix,
            scopes: [...k.scopes],
            lastUsedAt: k.lastUsedAt,
            expiresAt: k.expiresAt,
            revokedAt: k.revokedAt,
            createdAt: k.createdAt,
          })),
      findUnique: async ({
        where,
        select,
      }: {
        where: { id?: number; keyHash?: string };
        select?: Record<string, unknown>;
      }) => {
        let found: StoredKey | undefined;
        if (where.id !== undefined) {
          found = keys.get(where.id);
        } else if (where.keyHash !== undefined) {
          found = Array.from(keys.values()).find(
            (k) => k.keyHash === where.keyHash,
          );
        }
        if (!found) return null;
        const user = users.get(found.userId);
        return {
          ...found,
          ...(select?.user
            ? {
                user: user
                  ? { email: user.email, isActive: user.isActive }
                  : null,
              }
            : {}),
        };
      },
      update: async ({
        where,
        data,
      }: {
        where: { id: number };
        data: Partial<StoredKey>;
      }) => {
        const record = keys.get(where.id)!;
        Object.assign(record, data);
        return {
          id: record.id,
          revokedAt: record.revokedAt,
          lastUsedAt: record.lastUsedAt,
        };
      },
    },
    mcpAuditLog: {
      create: async ({ data }: { data: any }) => {
        const entry: StoredAuditLog = {
          id: nextAuditId++,
          userId: data.userId,
          apiKeyId: data.apiKeyId ?? null,
          toolName: data.toolName,
          riskLevel: data.riskLevel,
          argsJson: data.argsJson ?? null,
          status: data.status,
          errorMessage: data.errorMessage ?? null,
          durationMs: data.durationMs ?? 0,
          createdAt: new Date(),
        };
        auditLogs.push(entry);
        return entry;
      },
      findMany: async ({
        where,
        take,
      }: {
        where: { userId: number };
        take: number;
      }) =>
        auditLogs
          .filter((l) => l.userId === where.userId)
          .slice()
          .reverse()
          .slice(0, take),
    },
    user: {
      findMany: async (args: {
        where?: { isActive?: boolean; id?: { in?: number[] }; OR?: Array<any> };
        select?: Record<string, unknown>;
      }) => {
        lastUserSelect = args.select;
        return Array.from(users.values())
          .filter((u) => {
            if (args.where?.isActive !== undefined && u.isActive !== args.where.isActive) return false;
            if (args.where?.id?.in && !args.where.id.in.includes(u.id)) return false;
            return true;
          })
          .map((u) => {
            if (!args.select) return u;
            const out: Record<string, unknown> = {};
            for (const key of Object.keys(args.select)) out[key] = (u as any)[key];
            return out;
          });
      },
      findUnique: async ({ where }: { where: { id: number } }) =>
        users.get(where.id) ?? null,
    },
    project: {
      findMany: async () => [
        { id: 1, createdBy: 7, managerIds: [], participantIds: [9], isDelete: false },
      ],
      findUnique: async ({ where }: { where: { id: number } }) =>
        where.id === 1
          ? { id: 1, createdBy: 7, managerIds: [], participantIds: [9], memberRoles: null, isDelete: false }
          : null,
    },
    projectCostConfig: {
      findUnique: async () => null,
    },
    session: {
      findUnique: async ({ where }: { where: { id: string } }) => {
        const session = sessions.get(where.id);
        if (!session) return null;
        const user = users.get(session.userId);
        return {
          ...session,
          user: user ? { isActive: user.isActive } : null,
        };
      },
    },
  } as unknown as PrismaService;

  return {
    prisma,
    keys,
    users,
    sessions,
    auditLogs,
    getLastUserSelect: () => lastUserSelect,
  };
}

function parseMcpResponseBody(contentType: string | null, rawBody: string): any {
  if (contentType?.includes("text/event-stream")) {
    const dataLines = rawBody
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    assert.ok(dataLines.length > 0, `Expected SSE data line, got: ${rawBody}`);
    return JSON.parse(dataLines[dataLines.length - 1]);
  }
  return JSON.parse(rawBody);
}

async function checkApiKeyLifecycleAndGuard() {
  const { prisma, keys, sessions } = createInMemoryPrisma();
  const jwtService = new JwtService({
    secret: TEST_ACCESS_SECRET,
  });
  const authService = new McpAuthService(prisma, jwtService);

  // Validation checks
  await assert.rejects(
    authService.createKey(7, { name: "   " }),
    BadRequestException,
  );
  await assert.rejects(
    authService.createKey(7, { name: "x".repeat(121) }),
    BadRequestException,
  );
  await assert.rejects(
    authService.createKey(7, { name: "Bad Scope", scopes: ["admin"] }),
    BadRequestException,
  );
  await assert.rejects(
    authService.createKey(7, { name: "Bad Expiry", expiresInDays: 400 }),
    BadRequestException,
  );

  // Create read-only default key: SHA-256 hash stored, rawToken never persisted.
  const createdRead = await authService.createKey(7, { name: "Cursor Read" });
  assert.ok(createdRead.rawToken.startsWith(MCP_API_KEY_PREFIX));
  assert.equal(createdRead.rawToken.length, MCP_API_KEY_PREFIX.length + 64);
  assert.equal(createdRead.key.keyPrefix, createdRead.rawToken.slice(0, 15));
  assert.deepEqual(createdRead.key.scopes, ["read"]);
  assert.equal("keyHash" in createdRead.key, false);

  const stored = keys.get(createdRead.key.id)!;
  assert.equal(stored.keyHash, hashMcpApiKey(createdRead.rawToken));
  assert.notEqual(stored.keyHash, createdRead.rawToken);
  assert.equal(stored.keyHash.length, 64);

  // Selecting only 'write' automatically includes 'read'.
  const createdWrite = await authService.createKey(7, {
    name: "Cursor Write",
    scopes: ["write"],
    expiresInDays: 30,
  });
  assert.deepEqual(createdWrite.key.scopes.sort(), ["read", "write"]);
  assert.ok(createdWrite.key.expiresAt instanceof Date);

  // List keys response shape
  const listed = await authService.listKeys(7);
  assert.equal(listed.endpointPath, "/api/mcp");
  assert.equal(listed.transport, "streamable-http");
  assert.match(listed.publicUrl, /\/api\/mcp$/);
  assert.equal(listed.items.length, 2);
  for (const item of listed.items) {
    assert.equal("keyHash" in item, false);
  }

  // Verify valid API key
  const actor = await authService.verifyBearerToken(createdRead.rawToken);
  assert.deepEqual(actor, {
    userId: 7,
    email: "bao@ldn.vn",
    scopes: ["read"],
    authType: "api_key",
    apiKeyId: createdRead.key.id,
  });
  assert.ok(keys.get(createdRead.key.id)!.lastUsedAt instanceof Date);

  // Verify expired key fails
  keys.get(createdWrite.key.id)!.expiresAt = new Date(Date.now() - 1_000);
  assert.equal(
    await authService.verifyBearerToken(createdWrite.rawToken),
    null,
  );

  // Revoke ownership & revocation enforcement
  await assert.rejects(
    authService.revokeKey(999, createdRead.key.id),
    ForbiddenException,
  );
  await assert.rejects(authService.revokeKey(7, 9999), NotFoundException);
  const revoked = await authService.revokeKey(7, createdRead.key.id);
  assert.equal(revoked.id, createdRead.key.id);
  assert.ok(revoked.revokedAt instanceof Date);
  assert.equal(
    await authService.verifyBearerToken(createdRead.rawToken),
    null,
  );

  // Standard app JWT fallback verification (requires typ: "access" and active user)
  const jwtToken = jwtService.sign({
    sub: 7,
    email: "bao@ldn.vn",
    typ: "access",
  });
  const jwtActor = await authService.verifyBearerToken(jwtToken);
  assert.deepEqual(jwtActor, {
    userId: 7,
    email: "bao@ldn.vn",
    scopes: ["read", "write"],
    authType: "jwt",
  });
  assert.equal(await authService.verifyBearerToken("not-a-valid-jwt"), null);

  // Negative JWT checks: untyped token, refresh token (wrong secret or typ: "refresh"), revoked sid, inactive/null users
  const untypedToken = jwtService.sign({ sub: 7, email: "bao@ldn.vn" });
  assert.equal(await authService.verifyBearerToken(untypedToken), null);

  const refreshSameSecret = jwtService.sign({
    sub: 7,
    email: "bao@ldn.vn",
    typ: "refresh",
  });
  assert.equal(await authService.verifyBearerToken(refreshSameSecret), null);

  const refreshDiffSecret = jwtService.sign(
    { sub: 7, email: "bao@ldn.vn", typ: "refresh" },
    { secret: TEST_REFRESH_SECRET },
  );
  assert.equal(await authService.verifyBearerToken(refreshDiffSecret), null);

  const inactiveJwt = jwtService.sign({
    sub: 10,
    email: "inactive@ldn.vn",
    typ: "access",
  });
  assert.equal(await authService.verifyBearerToken(inactiveJwt), null);

  const nullActiveJwt = jwtService.sign({
    sub: 11,
    email: "pending@ldn.vn",
    typ: "access",
  });
  assert.equal(await authService.verifyBearerToken(nullActiveJwt), null);

  // Active sid succeeds, deleted/expired sid is rejected immediately
  sessions.set("sess-active", {
    id: "sess-active",
    userId: 7,
    expiredAt: new Date(Date.now() + 60_000),
  });
  const sidToken = jwtService.sign({
    sub: 7,
    email: "bao@ldn.vn",
    typ: "access",
    sid: "sess-active",
  });
  assert.equal((await authService.verifyBearerToken(sidToken))?.userId, 7);
  sessions.delete("sess-active");
  assert.equal(await authService.verifyBearerToken(sidToken), null);

  // Inactive / null-isActive user API keys must be rejected
  const inactiveKey = await authService.createKey(10, { name: "Inactive Key" });
  assert.equal(
    await authService.verifyBearerToken(inactiveKey.rawToken),
    null,
  );
  const nullActiveKey = await authService.createKey(11, {
    name: "Pending Key",
  });
  assert.equal(
    await authService.verifyBearerToken(nullActiveKey.rawToken),
    null,
  );

  // Guard sets WWW-Authenticate on 401 and attaches req.mcpActor on 200.
  const guard = new McpAuthGuard(authService);
  const headersSent: Record<string, string> = {};
  const makeContext = (authHeader?: string) => {
    const req: any = { headers: authHeader ? { authorization: authHeader } : {} };
    const res: any = {
      setHeader(name: string, value: string) {
        headersSent[name] = value;
      },
    };
    return {
      req,
      context: {
        switchToHttp: () => ({
          getRequest: () => req,
          getResponse: () => res,
        }),
      } as any,
    };
  };

  await assert.rejects(
    guard.canActivate(makeContext().context),
    UnauthorizedException,
  );
  assert.equal(
    headersSent["WWW-Authenticate"],
    'Bearer realm="myoffice-mcp"',
  );

  const okCtx = makeContext(`Bearer ${jwtToken}`);
  assert.equal(await guard.canActivate(okCtx.context), true);
  assert.equal(okCtx.req.mcpActor.userId, 7);
}

async function checkLiveStreamableHttpAndScopeEnforcement() {
  const { prisma, auditLogs, getLastUserSelect } = createInMemoryPrisma();
  const jwtService = new JwtService({
    secret: TEST_ACCESS_SECRET,
  });
  const authService = new McpAuthService(prisma, jwtService);

  const serviceCalls: Array<{ name: string; args: unknown[] }> = [];

  const projectService = {
    getProjects: async (...args: unknown[]) => {
      serviceCalls.push({ name: "getProjects", args });
      return {
        data: [
          {
            id: 1,
            name: "Landmark Tower",
            projectCode: "LT-01",
            location: "HCMC",
          },
        ],
        page: 1,
        pageSize: 10,
        total: 1,
        totalPages: 1,
      };
    },
    getProject: async (id: number) => ({
      id,
      name: "Landmark Tower",
      projectCode: "LT-01",
      location: "HCMC",
      status: "PLANNING",
      progress: 10,
    }),
    createProject: async (...args: unknown[]) => {
      serviceCalls.push({ name: "createProject", args });
      return { id: 10, ...(args[0] as object) };
    },
    updateProject: async (...args: unknown[]) => {
      serviceCalls.push({ name: "updateProject", args });
      return { id: args[0], ...(args[1] as object) };
    },
    deleteProject: async () => undefined,
  } as unknown as IprojectService;

  const taskService = {
    getTasks: async () => ({
      data: [],
      page: 1,
      pageSize: 10,
      total: 0,
      totalPages: 0,
    }),
    getTask: async (id: number) => ({ id, summary: "Sample" }) as any,
    createTask: async (...args: unknown[]) => {
      serviceCalls.push({ name: "createTask", args });
      return {
        id: 21,
        key: "LT-01-21",
        reporterId: args[2],
        ...(args[0] as object),
      } as any;
    },
    updateTask: async (...args: unknown[]) => {
      serviceCalls.push({ name: "updateTask", args });
      return { id: args[0], ...(args[1] as object) } as any;
    },
    deleteTask: async () => undefined,
  } as unknown as ITaskService;

  const fileService = {
    getFiles: async () => ({
      data: [],
      page: 1,
      pageSize: 10,
      total: 0,
      totalPages: 0,
    }),
    getFile: async () => ({}) as any,
    createFile: async () => ({}) as any,
    updateFile: async () => ({}) as any,
    deleteFile: async () => undefined,
    createFolder: async (...args: unknown[]) => {
      serviceCalls.push({ name: "createFolder", args });
      return { id: 31, createdBy: args[2], ...(args[0] as object) } as any;
    },
    getFolders: async () => [],
    updateFolder: async () => ({}) as any,
    deleteFolder: async () => undefined,
  } as unknown as IFileService;

  const languageService = {
    getLanguages: async (companyId?: number, actorUserId?: number) => {
      serviceCalls.push({ name: "getLanguages", args: [companyId, actorUserId] });
      if (companyId !== undefined && companyId !== 1) {
        throw new ForbiddenException("Access to this company is forbidden");
      }
      return [{ id: 1, code: "vi", name: "Vietnamese" }];
    },
    createLanguage: async () => ({}) as any,
    deleteLanguage: async () => undefined,
    getTranslations: async (companyId?: number, lang?: string, actorUserId?: number) => {
      serviceCalls.push({ name: "getTranslations", args: [companyId, lang, actorUserId] });
      if (companyId !== undefined && companyId !== 1) {
        throw new ForbiddenException("Access to this company is forbidden");
      }
      return { hello: "Xin chao" };
    },
    setTranslations: async (data: any, actorUserId?: number) => {
      serviceCalls.push({ name: "setTranslations", args: [data, actorUserId] });
      throw new ForbiddenException("Admin role required");
    },
  } as unknown as ILanguageService;

  const mcpToolsService = new McpToolsService(
    projectService,
    taskService,
    fileService,
    languageService,
    prisma,
  );
  const guard = new McpAuthGuard(authService);
  const controller = new McpController(mcpToolsService);

  const readKey = await authService.createKey(7, {
    name: "Read Only Key",
    scopes: ["read"],
  });
  const writeKey = await authService.createKey(7, {
    name: "Read Write Key",
    scopes: ["read", "write"],
  });

  // Spin up an Express server mounting the exact McpAuthGuard + McpController handlers.
  const app = express();
  app.use(express.json());

  const runWithGuard =
    (handler: (req: any, res: any) => Promise<void> | void) =>
    async (req: express.Request, res: express.Response) => {
      try {
        await guard.canActivate({
          switchToHttp: () => ({
            getRequest: () => req,
            getResponse: () => res,
          }),
        } as any);
      } catch (err) {
        if (err instanceof UnauthorizedException) {
          res.status(401).json({ statusCode: 401, message: err.message });
          return;
        }
        throw err;
      }
      await handler(req, res);
    };

  app.post(
    "/api/mcp",
    runWithGuard((req, res) => controller.handlePost(req, res)),
  );
  app.get(
    "/api/mcp",
    runWithGuard((_req, res) => {
      res.setHeader("Allow", "POST").status(405).json(controller.handleGet());
    }),
  );
  app.delete(
    "/api/mcp",
    runWithGuard((_req, res) => {
      res
        .setHeader("Allow", "POST")
        .status(405)
        .json(controller.handleDelete());
    }),
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const endpoint = `http://127.0.0.1:${port}/api/mcp`;

  const mcpPost = async (token: string | null, body: unknown) => {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    return {
      status: res.status,
      headers: res.headers,
      json: text ? parseMcpResponseBody(res.headers.get("content-type"), text) : null,
    };
  };

  try {
    // 1. Unauthenticated request returns 401 with WWW-Authenticate
    const unauth = await mcpPost(null, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "check-client", version: "1.0.0" },
      },
    });
    assert.equal(unauth.status, 401);
    assert.equal(
      unauth.headers.get("www-authenticate"),
      'Bearer realm="myoffice-mcp"',
    );

    // 2. GET and DELETE return 405 JSON-RPC error in stateless mode
    for (const method of ["GET", "DELETE"] as const) {
      const res = await fetch(endpoint, {
        method,
        headers: { Authorization: `Bearer ${readKey.rawToken}` },
      });
      assert.equal(res.status, 405);
      const body = await res.json();
      assert.deepEqual(body, {
        jsonrpc: "2.0",
        error: {
          code: -32000,
          message: "Method not allowed in stateless MCP mode.",
        },
        id: null,
      });
    }

    // 3. MCP initialize handshake
    const initResp = await mcpPost(readKey.rawToken, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "check-client", version: "1.0.0" },
      },
    });
    assert.equal(initResp.status, 200);
    assert.equal(initResp.json?.result?.serverInfo?.name, "myoffice-mcp");
    assert.ok(initResp.json?.result?.capabilities?.tools);

    // 4. MCP tools/list: verify all 15 tools, annotations, and forbidden exclusions
    const listResp = await mcpPost(readKey.rawToken, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {},
    });
    assert.equal(listResp.status, 200);
    const tools: Array<{ name: string; annotations?: Record<string, unknown> }> =
      listResp.json?.result?.tools ?? [];

    const expectedReadTools = [
      "search_projects",
      "get_project",
      "search_tasks",
      "get_task",
      "search_files",
      "get_folders",
      "get_languages",
      "get_translations",
      "search_users",
      "extract_cad_summary",
      "list_project_quotations",
      "get_quotation_detail",
      "search_material_catalog",
      "get_project_cost_config",
    ];
    const expectedWriteTools = [
      "create_project",
      "update_project",
      "create_task",
      "update_task",
      "create_folder",
      "set_translations",
      "create_quotation_draft",
      "import_quotation_items",
    ];
    const actualNames = tools.map((t) => t.name).sort();
    assert.deepEqual(
      actualNames,
      [...expectedReadTools, ...expectedWriteTools].sort(),
    );

    const toolByName = new Map(tools.map((t) => [t.name, t]));
    for (const name of expectedReadTools) {
      const ann = toolByName.get(name)?.annotations;
      assert.equal(ann?.readOnlyHint, true, `${name} readOnlyHint`);
      assert.equal(ann?.destructiveHint, false, `${name} destructiveHint`);
      assert.equal(ann?.idempotentHint, true, `${name} idempotentHint`);
      assert.equal(ann?.openWorldHint, false, `${name} openWorldHint`);
    }
    for (const name of expectedWriteTools) {
      const ann = toolByName.get(name)?.annotations;
      assert.equal(ann?.readOnlyHint, false, `${name} readOnlyHint`);
      assert.equal(ann?.destructiveHint, false, `${name} destructiveHint`);
      assert.equal(ann?.openWorldHint, false, `${name} openWorldHint`);
      assert.equal(typeof ann?.idempotentHint, "boolean", `${name} idempotentHint`);
    }

    for (const forbidden of [
      "deleteTask",
      "delete_task",
      "deleteFile",
      "delete_file",
      "deleteLanguage",
      "delete_language",
      "deleteProject",
      "delete_project",
      "deleteFolder",
      "delete_folder",
      "login",
      "registerUser",
      "executeSql",
      "rawSql",
      "prismaExecutor",
    ]) {
      assert.equal(toolByName.has(forbidden), false, `${forbidden} must not exist`);
    }

    // 5. Read-only key succeeds on search_projects
    const searchResp = await mcpPost(readKey.rawToken, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "search_projects", arguments: { search: "Landmark" } },
    });
    assert.equal(searchResp.status, 200);
    assert.equal(Boolean(searchResp.json?.result?.isError), false);
    const searchPayload = JSON.parse(searchResp.json.result.content[0].text);
    assert.equal(searchPayload.data[0].projectCode, "LT-01");
    assert.equal(auditLogs[auditLogs.length - 1]?.toolName, "search_projects");
    assert.equal(auditLogs[auditLogs.length - 1]?.status, "SUCCESS");
    assert.equal(auditLogs[auditLogs.length - 1]?.riskLevel, "READ");
    assert.equal(auditLogs[auditLogs.length - 1]?.apiKeyId, readKey.key.id);

    // 6. Read-only key is DENIED on create_task and logs DENIED without calling taskService
    const callsBeforeDenied = serviceCalls.length;
    const deniedResp = await mcpPost(readKey.rawToken, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "create_task",
        arguments: { projectId: 1, summary: "Unauthorized write" },
      },
    });
    assert.equal(deniedResp.status, 200);
    assert.equal(deniedResp.json?.result?.isError, true);
    assert.match(deniedResp.json.result.content[0].text, /read-only/i);
    assert.equal(serviceCalls.length, callsBeforeDenied);
    assert.equal(auditLogs[auditLogs.length - 1]?.toolName, "create_task");
    assert.equal(auditLogs[auditLogs.length - 1]?.status, "DENIED");
    assert.equal(auditLogs[auditLogs.length - 1]?.riskLevel, "WRITE");

    // 7. Read+write key succeeds on create_task (dueDate normalized & actorUserId propagated)
    const createResp = await mcpPost(writeKey.rawToken, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "create_task",
        arguments: {
          projectId: 1,
          summary: "Inspect concrete",
          priority: "HIGH",
          dueDate: "2026-12-31",
        },
      },
    });
    assert.equal(createResp.status, 200);
    assert.equal(Boolean(createResp.json?.result?.isError), false);
    const createdTask = JSON.parse(createResp.json.result.content[0].text);
    assert.equal(createdTask.reporterId, 7);
    assert.equal(createdTask.dueDate, "2026-12-31T00:00:00.000Z");
    assert.equal(auditLogs[auditLogs.length - 1]?.status, "SUCCESS");
    assert.equal(auditLogs[auditLogs.length - 1]?.apiKeyId, writeKey.key.id);

    // 8. search_users selects only safe fields (id, name, email) for non-admin and excludes inactive/pending users
    const usersResp = await mcpPost(readKey.rawToken, {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "search_users", arguments: { limit: 10 } },
    });
    assert.equal(usersResp.status, 200);
    assert.deepEqual(getLastUserSelect(), { id: true, name: true, email: true });
    const returnedUsers = JSON.parse(usersResp.json.result.content[0].text);
    assert.deepEqual(
      returnedUsers.map((u: any) => u.id),
      [7, 9],
    );
    assert.equal("role" in returnedUsers[0], false);

    // 8b. [H-03] ForbiddenException from service logs status DENIED in audit logs
    const deniedLangResp = await mcpPost(writeKey.rawToken, {
      jsonrpc: "2.0",
      id: 61,
      method: "tools/call",
      params: { name: "get_languages", arguments: { companyId: 2 } },
    });
    assert.equal(deniedLangResp.status, 200);
    assert.equal(deniedLangResp.json?.result?.isError, true);
    assert.equal(auditLogs[auditLogs.length - 1]?.status, "DENIED");

    const deniedTransResp = await mcpPost(writeKey.rawToken, {
      jsonrpc: "2.0",
      id: 62,
      method: "tools/call",
      params: {
        name: "set_translations",
        arguments: { lang: "vi", translations: { a: "b" } },
      },
    });
    assert.equal(deniedTransResp.status, 200);
    assert.equal(deniedTransResp.json?.result?.isError, true);
    assert.equal(auditLogs[auditLogs.length - 1]?.status, "DENIED");

    // 9. create_folder rejects traversal, reserved, and >180 UTF-8 byte names at MCP boundary and accepts Vietnamese names
    const callsBeforeBadFolder = serviceCalls.length;
    for (const badName of ["..", ".", ".. ", "foo.", "CON", "NUL.txt", "CON .txt", "NUL .log", "PRN   .pdf", "COM1 .png", "LPT9 .json", "a/b", "ề".repeat(70)]) {
      const badFolderResp = await mcpPost(writeKey.rawToken, {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "create_folder", arguments: { name: badName } },
      });
      assert.equal(badFolderResp.status, 200);
      assert.equal(
        badFolderResp.json?.result?.isError || Boolean(badFolderResp.json?.error),
        true,
        `MCP create_folder should reject ${JSON.stringify(badName)}`,
      );
    }
    assert.equal(serviceCalls.length, callsBeforeBadFolder);

    const okFolderResp = await mcpPost(writeKey.rawToken, {
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "create_folder", arguments: { name: "Hồ sơ nghiệm thu 2026" } },
    });
    assert.equal(okFolderResp.status, 200);
    assert.equal(Boolean(okFolderResp.json?.result?.isError), false);
    assert.equal(serviceCalls[serviceCalls.length - 1]?.name, "createFolder");

    // 9b. get_project_cost_config blocks SITE_ENGINEER (user 9) with DENIED audit log, allows owner/PM (user 7)
    const siteEngKey = await authService.createKey(9, {
      name: "Site Engineer Read Key",
      scopes: ["read"],
    });
    const seCostCfgResp = await mcpPost(siteEngKey.rawToken, {
      jsonrpc: "2.0",
      id: 81,
      method: "tools/call",
      params: { name: "get_project_cost_config", arguments: { projectId: 1 } },
    });
    assert.equal(seCostCfgResp.status, 200);
    assert.equal(seCostCfgResp.json?.result?.isError, true);
    assert.equal(auditLogs[auditLogs.length - 1]?.toolName, "get_project_cost_config");
    assert.equal(auditLogs[auditLogs.length - 1]?.status, "DENIED");

    const pmCostCfgResp = await mcpPost(readKey.rawToken, {
      jsonrpc: "2.0",
      id: 82,
      method: "tools/call",
      params: { name: "get_project_cost_config", arguments: { projectId: 1 } },
    });
    assert.equal(pmCostCfgResp.status, 200);
    assert.equal(Boolean(pmCostCfgResp.json?.result?.isError), false);

    // 10. Audit list endpoint logic respects limit clamping
    const auditResult = await authService.listAuditLogs(7, 2);
    assert.equal(auditResult.items.length, 2);
    assert.equal(auditResult.items[0].toolName, "get_project_cost_config");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

void (async () => {
  await checkApiKeyLifecycleAndGuard();
  await checkLiveStreamableHttpAndScopeEnforcement();
  console.log("All MCP server verification checks passed.");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
