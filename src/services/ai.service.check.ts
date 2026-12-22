import assert from "node:assert/strict";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  UnauthorizedException,
} from "@nestjs/common";
import type { JwtService } from "@nestjs/jwt";
import type { Response } from "express";
import type { PrismaService } from "../../shared/Database/prisma.service";
import type { IFileService } from "../IService/IFileService";
import type { ILanguageService } from "../IService/ILanguageService";
import type { IprojectService } from "../IService/IProjectService";
import type { ITaskService } from "../IService/ITaskService";
import { AiOrchestratorService } from "./AI/ai-orchestrator.service";
import {
  AiProviderError,
  LlmProviderRegistry,
} from "./AI/providers/llm-provider.registry";
import { AiToolsRegistry } from "./AI/tools/ai-tools.registry";
import { authServices } from "./auth.service";
import { FileService } from "./File/File.Service";
import { ProjectServices } from "./project.service";
import { TaskService } from "./Task/Task.Service";

async function checkProviderRegistry() {
  const savedEnv = {
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    GOOGLE_GENERATIVE_AI_API_KEY: process.env.GOOGLE_GENERATIVE_AI_API_KEY,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    AI_DEFAULT_PROVIDER: process.env.AI_DEFAULT_PROVIDER,
    AI_DEFAULT_MODEL: process.env.AI_DEFAULT_MODEL,
  };

  try {
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    delete process.env.AI_DEFAULT_PROVIDER;
    delete process.env.AI_DEFAULT_MODEL;

    const registry = new LlmProviderRegistry();
    const infoEmpty = registry.getProvidersInfo();
    assert.equal(infoEmpty.defaultProvider, "google");
    assert.equal(infoEmpty.defaultModel, "gemini-2.5-flash");
    assert.deepEqual(
      infoEmpty.providers.map((p) => ({
        id: p.id,
        configured: p.configured,
        models: p.models.map((m) => m.id),
      })),
      [
        {
          id: "google",
          configured: false,
          models: ["gemini-2.5-flash", "gemini-2.5-pro"],
        },
        {
          id: "openai",
          configured: false,
          models: ["gpt-4.1-mini", "gpt-4.1", "gpt-4o"],
        },
      ],
    );

    assert.throws(
      () => registry.resolveModel("google", "gemini-2.5-flash"),
      AiProviderError,
    );
    assert.throws(
      () => registry.resolveModel("openai", "gpt-4.1-mini"),
      AiProviderError,
    );
    assert.throws(
      () => registry.resolveModel("anthropic", "claude-3"),
      BadRequestException,
    );
    assert.throws(
      () => registry.resolveModel("google", "gemini-not-allowed"),
      BadRequestException,
    );
    assert.throws(
      () => registry.resolveModel("openai", "gpt-3.5-turbo"),
      BadRequestException,
    );

    process.env.GEMINI_API_KEY = "test-gemini-key";
    assert.equal(
      registry.getProvidersInfo().providers.find((p) => p.id === "google")
        ?.configured,
      true,
    );
    const resolvedGemini = registry.resolveModel("google", "gemini-2.5-pro");
    assert.equal(resolvedGemini.provider, "google");
    assert.equal(resolvedGemini.model, "gemini-2.5-pro");
    assert.ok(resolvedGemini.languageModel);

    delete process.env.GEMINI_API_KEY;
    process.env.GOOGLE_GENERATIVE_AI_API_KEY = "test-google-fallback-key";
    assert.equal(
      registry.resolveModel("google", "gemini-2.5-flash").provider,
      "google",
    );

    process.env.OPENAI_API_KEY = "test-openai-key";
    const resolvedOpenAi = registry.resolveModel("openai", "gpt-4o");
    assert.equal(resolvedOpenAi.provider, "openai");
    assert.equal(resolvedOpenAi.model, "gpt-4o");
    assert.ok(resolvedOpenAi.languageModel);
  } finally {
    for (const [key, val] of Object.entries(savedEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  }
}

async function checkToolsRegistry() {
  const calls: Array<{ name: string; args: unknown[] }> = [];

  const projectService = {
    getProjects: async (...args: unknown[]) => {
      calls.push({ name: "getProjects", args });
      return { data: [], page: 1, pageSize: 10, total: 0, totalPages: 0 };
    },
    getProject: async (id: number) => ({
      id,
      name: "Existing Tower",
      projectCode: "LDN-01",
      location: "HCMC",
      status: "PLANNING",
      progress: 10,
      budget: 1000,
      expectedPersonnel: 5,
    }),
    createProject: async (...args: unknown[]) => {
      calls.push({ name: "createProject", args });
      return { id: 10, ...(args[0] as object) };
    },
    updateProject: async (...args: unknown[]) => {
      calls.push({ name: "updateProject", args });
      return { id: args[0], ...(args[1] as object) };
    },
    deleteProject: async () => undefined,
  } as unknown as IprojectService;

  const taskService = {
    getTasks: async () => ({ data: [], page: 1, pageSize: 10, total: 0, totalPages: 0 }),
    getTask: async () => ({}) as any,
    createTask: async (...args: unknown[]) => {
      calls.push({ name: "createTask", args });
      return { id: 20, key: "LDN-01-20", ...(args[0] as object) } as any;
    },
    updateTask: async (...args: unknown[]) => {
      calls.push({ name: "updateTask", args });
      return { id: args[0], ...(args[1] as object) } as any;
    },
    deleteTask: async () => undefined,
  } as unknown as ITaskService;

  const fileService = {
    getFiles: async () => ({ data: [], page: 1, pageSize: 10, total: 0, totalPages: 0 }),
    getFile: async () => ({}) as any,
    createFile: async () => ({}) as any,
    updateFile: async () => ({}) as any,
    deleteFile: async () => undefined,
    createFolder: async (...args: unknown[]) => {
      calls.push({ name: "createFolder", args });
      return { id: 30, ...(args[0] as object) } as any;
    },
    getFolders: async () => [],
    updateFolder: async () => ({}) as any,
    deleteFolder: async () => undefined,
  } as unknown as IFileService;

  const languageService = {
    getLanguages: async () => [],
    createLanguage: async () => ({}) as any,
    deleteLanguage: async () => undefined,
    getTranslations: async () => ({}),
    setTranslations: async (...args: unknown[]) => {
      calls.push({ name: "setTranslations", args });
      return { count: 2 };
    },
  } as unknown as ILanguageService;

  let userSelectArg: Record<string, unknown> | undefined;
  const prisma = {
    user: {
      findMany: async (args: { select?: Record<string, unknown> }) => {
        userSelectArg = args.select;
        return [{ id: 1, name: "Alice", email: "alice@ldn.vn" }];
      },
    },
  } as unknown as PrismaService;

  const registry = new AiToolsRegistry(
    projectService,
    taskService,
    fileService,
    languageService,
    prisma,
  );

  const toolSet = registry.getToolSet();
  const toolNames = Object.keys(toolSet);

  const expectedReadTools = [
    "searchProjects",
    "getProject",
    "searchTasks",
    "getTask",
    "searchFiles",
    "getFolders",
    "getTranslations",
    "getLanguages",
    "searchUsers",
  ];
  const expectedWriteTools = [
    "createProject",
    "updateProject",
    "createTask",
    "updateTask",
    "createFolder",
    "setTranslations",
  ];

  assert.deepEqual(
    toolNames.sort(),
    [...expectedReadTools, ...expectedWriteTools].sort(),
  );

  // Read tools must have execute; write tools must NOT have execute (HITL).
  for (const name of expectedReadTools) {
    assert.equal(typeof (toolSet[name] as any).execute, "function", `${name} must have execute`);
    assert.equal(registry.isWriteTool(name), false);
  }
  for (const name of expectedWriteTools) {
    assert.equal((toolSet[name] as any).execute, undefined, `${name} must NOT have execute`);
    assert.equal(registry.isWriteTool(name), true);
  }

  // Explicitly excluded dangerous/auth/SQL/hard-delete tools must not exist.
  for (const forbidden of [
    "deleteTask",
    "deleteFile",
    "deleteLanguage",
    "deleteProject",
    "deleteFolder",
    "login",
    "registerUser",
    "executeSql",
    "rawSql",
    "prismaExecutor",
  ]) {
    assert.equal(toolSet[forbidden], undefined);
    assert.equal(registry.isWriteTool(forbidden), false);
  }

  // searchUsers only selects id, name, email.
  const users = await (toolSet.searchUsers as any).execute(
    { search: "alice", limit: 5 },
    { toolCallId: "tc-1", messages: [] },
  );
  assert.deepEqual(userSelectArg, { id: true, name: true, email: true });
  assert.equal(users.length, 1);

  // Zod validation & dueDate normalization.
  const validTask = registry.validateWriteArgs("createTask", {
    projectId: 2,
    summary: "Pour foundation concrete",
    priority: "HIGH",
    dueDate: "2026-12-31",
  });
  assert.equal(validTask.dueDate, "2026-12-31T00:00:00.000Z");

  assert.throws(
    () =>
      registry.validateWriteArgs("createProject", {
        name: "Tower A",
        projectCode: "TA",
        location: "HCMC",
        progress: 150,
      }),
    BadRequestException,
  );
  assert.throws(
    () =>
      registry.validateWriteArgs("setTranslations", {
        companyId: 1,
        lang: "vi",
        translations: {},
      }),
    BadRequestException,
  );
  assert.throws(
    () => registry.validateWriteArgs("deleteTask", { id: 1 }),
    BadRequestException,
  );

  // Preview summaries & affected domains.
  assert.match(
    registry.buildPreviewSummary(
      "createProject",
      { name: "Skyline", projectCode: "SK-01", location: "Da Nang" },
      "en",
    ),
    /Skyline.*SK-01/,
  );
  assert.match(
    registry.buildPreviewSummary(
      "createTask",
      { projectId: 3, summary: "Check rebar", priority: "HIGH" },
      "vi",
    ),
    /Check rebar.*#3/,
  );
  assert.deepEqual(registry.getAffectedDomains("createProject"), ["projects"]);
  assert.deepEqual(registry.getAffectedDomains("updateProject"), ["projects"]);
  assert.deepEqual(registry.getAffectedDomains("createTask"), ["tasks"]);
  assert.deepEqual(registry.getAffectedDomains("updateTask"), ["tasks"]);
  assert.deepEqual(registry.getAffectedDomains("createFolder"), ["files"]);
  assert.deepEqual(registry.getAffectedDomains("setTranslations"), ["language"]);

  // Write execution passes actorUserId & merges existing project fields on partial updateProject.
  await registry.executeWriteTool(
    "createProject",
    { name: "New Site", projectCode: "NS-01", location: "Hanoi" },
    42,
  );
  assert.equal(calls[calls.length - 1]?.name, "createProject");
  assert.equal(calls[calls.length - 1]?.args[2], 42);

  await registry.executeWriteTool("updateProject", { id: 5, progress: 80 }, 42);
  assert.equal(calls[calls.length - 1]?.name, "updateProject");
  assert.equal((calls[calls.length - 1]?.args[1] as any).name, "Existing Tower");
  assert.equal((calls[calls.length - 1]?.args[1] as any).progress, 80);

  await registry.executeWriteTool(
    "createFolder",
    { name: "Blueprints", projectId: 5 },
    42,
  );
  assert.equal(calls[calls.length - 1]?.args[2], 42);
}

async function checkOrchestratorHitl() {
  interface MockProposal {
    id: number;
    conversationId: number;
    userId: number;
    toolName: string;
    riskLevel: "WRITE" | "DESTRUCTIVE";
    argsJson: Record<string, unknown>;
    previewSummary: string;
    status: "PENDING" | "EXECUTED" | "REJECTED" | "EXPIRED";
    resultJson: unknown;
    expiresAt: Date;
    confirmedAt: Date | null;
    createdAt: Date;
  }

  const proposals = new Map<number, MockProposal>();
  proposals.set(1, {
    id: 1,
    conversationId: 10,
    userId: 7,
    toolName: "createTask",
    riskLevel: "WRITE",
    argsJson: { projectId: 3, summary: "Inspect site safety" },
    previewSummary: 'Create task "Inspect site safety" in project #3',
    status: "PENDING",
    resultJson: null,
    expiresAt: new Date(Date.now() + 60_000),
    confirmedAt: null,
    createdAt: new Date(),
  });
  proposals.set(2, {
    id: 2,
    conversationId: 10,
    userId: 7,
    toolName: "createFolder",
    riskLevel: "WRITE",
    argsJson: { name: "Expired Folder" },
    previewSummary: 'Create folder "Expired Folder"',
    status: "PENDING",
    resultJson: null,
    expiresAt: new Date(Date.now() - 5_000),
    confirmedAt: null,
    createdAt: new Date(),
  });
  proposals.set(3, {
    id: 3,
    conversationId: 10,
    userId: 7,
    toolName: "createFolder",
    riskLevel: "WRITE",
    argsJson: { name: "To Reject" },
    previewSummary: 'Create folder "To Reject"',
    status: "PENDING",
    resultJson: null,
    expiresAt: new Date(Date.now() + 60_000),
    confirmedAt: null,
    createdAt: new Date(),
  });

  const prisma = {
    aiActionProposal: {
      findUnique: async ({ where }: { where: { id: number } }) => {
        const p = proposals.get(where.id);
        return p ? { ...p } : null;
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: {
          id: number;
          userId?: number;
          status?: MockProposal["status"];
          expiresAt?: { gt?: Date };
        };
        data: Partial<MockProposal>;
      }) => {
        const p = proposals.get(where.id);
        if (!p) return { count: 0 };
        if (where.userId !== undefined && p.userId !== where.userId)
          return { count: 0 };
        if (where.status !== undefined && p.status !== where.status)
          return { count: 0 };
        if (
          where.expiresAt?.gt &&
          p.expiresAt.getTime() <= where.expiresAt.gt.getTime()
        ) {
          return { count: 0 };
        }
        Object.assign(p, data);
        return { count: 1 };
      },
      update: async ({
        where,
        data,
      }: {
        where: { id: number };
        data: Partial<MockProposal>;
      }) => {
        const p = proposals.get(where.id)!;
        Object.assign(p, data);
        return { ...p };
      },
    },
  } as unknown as PrismaService;

  let executionCount = 0;
  let capturedActorUserId: number | undefined;
  const mockTools = {
    executeWriteTool: async (
      _toolName: string,
      args: unknown,
      actorUserId: number,
    ) => {
      executionCount++;
      capturedActorUserId = actorUserId;
      await new Promise((r) => setTimeout(r, 15));
      return { id: 99, ...(args as object), reporterId: actorUserId };
    },
    getAffectedDomains: (toolName: string) =>
      toolName === "createTask" ? ["tasks"] : ["files"],
  } as unknown as AiToolsRegistry;

  const orchestrator = new AiOrchestratorService(
    prisma,
    new LlmProviderRegistry(),
    mockTools,
  );

  // Ownership check on confirm & reject.
  await assert.rejects(orchestrator.confirmAction(1, 999), ForbiddenException);
  await assert.rejects(orchestrator.rejectAction(3, 999), ForbiddenException);

  // Expired proposal check.
  await assert.rejects(orchestrator.confirmAction(2, 7), BadRequestException);
  assert.equal(proposals.get(2)?.status, "EXPIRED");

  // Concurrent double-execution prevention: only 1 succeeds, 1 throws ConflictException.
  const [r1, r2] = await Promise.allSettled([
    orchestrator.confirmAction(1, 7),
    orchestrator.confirmAction(1, 7),
  ]);
  assert.equal(executionCount, 1);
  assert.equal(capturedActorUserId, 7);
  const fulfilled = [r1, r2].filter((r) => r.status === "fulfilled");
  const rejected = [r1, r2].filter((r) => r.status === "rejected");
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.ok((rejected[0] as PromiseRejectedResult).reason instanceof ConflictException);
  const confirmResult = (fulfilled[0] as PromiseFulfilledResult<any>).value;
  assert.equal(confirmResult.status, "EXECUTED");
  assert.deepEqual(confirmResult.affectedDomains, ["tasks"]);
  assert.ok(proposals.get(1)?.confirmedAt instanceof Date);
  assert.deepEqual(proposals.get(1)?.resultJson, {
    id: 99,
    projectId: 3,
    summary: "Inspect site safety",
    reporterId: 7,
  });

  // Subsequent confirm also rejected.
  await assert.rejects(orchestrator.confirmAction(1, 7), ConflictException);

  // Reject pending proposal succeeds once, then conflicts.
  const rejectedResult = await orchestrator.rejectAction(3, 7, "Not needed");
  assert.deepEqual(rejectedResult, { id: 3, status: "REJECTED" });
  await assert.rejects(orchestrator.rejectAction(3, 7), ConflictException);
}

async function checkSafetyFixes() {
  // 1. AuthService.getCurrentUserLogin strips password & verificationToken.
  let statusCode = 0;
  let jsonBody: Record<string, unknown> | undefined;
  const mockRes = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(body: Record<string, unknown>) {
      jsonBody = body;
      return this;
    },
  } as unknown as Response;

  const authService = new authServices(
    {
      user: {
        findFirst: async () => ({
          id: 7,
          name: "Bao",
          email: "bao@ldn.vn",
          password: "hashed-secret-password",
          verificationToken: "secret-verify-token",
          isActive: true,
        }),
      },
    } as unknown as PrismaService,
    { verify: () => ({ sub: 7 }) } as unknown as JwtService,
  );
  await authService.getCurrentUserLogin("token", mockRes);
  assert.equal(statusCode, 200);
  assert.equal(jsonBody?.id, 7);
  assert.equal("password" in (jsonBody ?? {}), false);
  assert.equal("verificationToken" in (jsonBody ?? {}), false);

  // 2. ProjectServices.createProject accepts explicit actorUserId without accessToken.
  let savedProject: Record<string, unknown> | undefined;
  const projectService = new ProjectServices(
    {
      project: {
        create: async ({ data }: { data: Record<string, unknown> }) => {
          savedProject = data;
          return { id: 1, ...data };
        },
      },
    } as unknown as PrismaService,
    {} as JwtService,
  );
  await projectService.createProject(
    { name: "Site A", projectCode: "SA-1", location: "HCMC" },
    undefined,
    12,
  );
  assert.equal(savedProject?.createdBy, 12);

  // 3. TaskService.createTask accepts explicit actorUserId without accessToken.
  let createdTaskReporter: number | undefined;
  const taskService = new TaskService(
    {
      $transaction: async (fn: (db: any) => Promise<any>) =>
        fn({
          project: {
            findUnique: async () => ({ id: 3, projectCode: "SA-1" }),
          },
          user: { findUnique: async () => ({ id: 12 }) },
          task: {
            create: async ({ data }: { data: any }) => {
              createdTaskReporter = data.reporterId;
              return {
                id: 5,
                ...data,
                labels: [],
                dueDate: null,
                createdAt: new Date(),
                updatedAt: new Date(),
              };
            },
            update: async ({ data }: { data: any }) => ({
              id: 5,
              key: data.key,
              projectId: 3,
              summary: "Check beam",
              description: "",
              type: "TASK",
              status: "TODO",
              priority: "MEDIUM",
              assigneeId: null,
              reporterId: 12,
              parentTaskId: null,
              labels: [],
              dueDate: null,
              storyPoints: null,
              createdAt: new Date(),
              updatedAt: new Date(),
            }),
          },
        }),
    } as unknown as PrismaService,
    {} as JwtService,
  );
  await taskService.createTask({ projectId: 3, summary: "Check beam" }, undefined, 12);
  assert.equal(createdTaskReporter, 12);

  // 4. FileService.createFolder removes silent createdBy=1 fallback.
  const fileService = new FileService({} as PrismaService, {} as JwtService);
  await assert.rejects(
    fileService.createFolder({ name: "NoAuthFolder" }),
    UnauthorizedException,
  );
}

void (async () => {
  await checkProviderRegistry();
  await checkToolsRegistry();
  await checkOrchestratorHitl();
  await checkSafetyFixes();
  console.log("All AI Phase 1 verification checks passed.");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
