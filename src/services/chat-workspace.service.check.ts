import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from "@nestjs/common";
import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import type { Response } from "express";
import type { PrismaService } from "../../shared/Database/prisma.service";
import type { IFileService } from "../IService/IFileService";
import type { ILanguageService } from "../IService/ILanguageService";
import type { IprojectService } from "../IService/IProjectService";
import type { ITaskService } from "../IService/ITaskService";
import { ByokModelFactory } from "./ChatWorkspace/byok-model.factory";
import {
  buildSystemPrompt,
  ChatWorkspaceService,
  collectSourceCitations,
  extractSourcesFromToolEvents,
  extractUpstreamProviderError,
} from "./ChatWorkspace/chat-workspace.service";
import {
  LlmKeyDecryptionError,
  LlmKeyVaultService,
} from "./ChatWorkspace/llm-key-vault.service";
import {
  McpBridgeService,
  normalizeInputSchema,
  type ChatToolEvent,
} from "./ChatWorkspace/mcp-bridge.service";
import {
  shouldAttachMcpTools,
  shouldUseOpenRouterWebSearch,
} from "./ChatWorkspace/mcp-intent-router";
import { McpToolsService } from "./MCP/mcp-tools.service";

const TEST_LLM_ENCRYPTION_SECRET =
  "test-chat-workspace-llm-key-encryption-secret-0123456789abcdef";
process.env.LLM_KEY_ENCRYPTION_SECRET = TEST_LLM_ENCRYPTION_SECRET;
delete process.env.LLM_KEY_ENCRYPTION_SECRET_PREVIOUS;

interface StoredLlmKey {
  id: number;
  userId: number;
  provider: string;
  label: string | null;
  keyHint: string;
  encryptedKey: string;
  iv: string;
  authTag: string;
  createdAt: Date;
  updatedAt: Date;
}

interface StoredThread {
  id: number;
  userId: number;
  title: string;
  provider: string;
  model: string;
  mcpEnabled: boolean;
  executionMode: string;
  createdAt: Date;
  updatedAt: Date;
}

interface StoredMessage {
  id: number;
  threadId: number;
  role: string;
  content: string;
  attachmentsJson: unknown;
  toolEventsJson: unknown;
  createdAt: Date;
}

interface StoredApproval {
  id: number;
  threadId: number;
  userId: number;
  toolName: string;
  argsJson: unknown;
  summary: string;
  status: string;
  resultJson: unknown;
  expiresAt: Date;
  decidedAt: Date | null;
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
  const llmKeys = new Map<string, StoredLlmKey>();
  const threads = new Map<number, StoredThread>();
  const messages: StoredMessage[] = [];
  const approvals = new Map<number, StoredApproval>();
  const auditLogs: StoredAuditLog[] = [];

  let nextKeyId = 1;
  let nextThreadId = 1;
  let nextMessageId = 1;
  let nextApprovalId = 1;
  let nextAuditId = 1;

  const keySlot = (userId: number, provider: string) =>
    `${userId}:${provider}`;

  const prisma = {
    userLlmKey: {
      upsert: async ({ where, create, update }: any) => {
        const slot = keySlot(
          where.userId_provider.userId,
          where.userId_provider.provider,
        );
        const now = new Date();
        const existing = llmKeys.get(slot);
        if (existing) {
          Object.assign(existing, update, { updatedAt: now });
          return { ...existing };
        }
        const record: StoredLlmKey = {
          id: nextKeyId++,
          userId: create.userId,
          provider: create.provider,
          label: create.label ?? null,
          keyHint: create.keyHint,
          encryptedKey: create.encryptedKey,
          iv: create.iv,
          authTag: create.authTag,
          createdAt: now,
          updatedAt: now,
        };
        llmKeys.set(slot, record);
        return { ...record };
      },
      deleteMany: async ({ where }: any) => {
        const slot = keySlot(where.userId, where.provider);
        const existed = llmKeys.delete(slot);
        return { count: existed ? 1 : 0 };
      },
      findMany: async ({ where }: any) =>
        Array.from(llmKeys.values()).filter((r) => r.userId === where.userId),
      findUnique: async ({ where }: any) => {
        const slot = keySlot(
          where.userId_provider.userId,
          where.userId_provider.provider,
        );
        return llmKeys.get(slot) ?? null;
      },
    },
    chatThread: {
      create: async ({ data }: any) => {
        const now = new Date();
        const record: StoredThread = {
          id: nextThreadId++,
          userId: data.userId,
          title: data.title,
          provider: data.provider,
          model: data.model,
          mcpEnabled: data.mcpEnabled ?? true,
          executionMode: data.executionMode ?? "approve",
          createdAt: now,
          updatedAt: now,
        };
        threads.set(record.id, record);
        return { ...record };
      },
      findMany: async ({ where }: any) =>
        Array.from(threads.values())
          .filter((t) => {
            if (t.userId !== where.userId) return false;
            if (where.title?.contains) {
              return t.title
                .toLowerCase()
                .includes(String(where.title.contains).toLowerCase());
            }
            return true;
          })
          .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime()),
      findUnique: async ({ where, include, select }: any) => {
        const thread = threads.get(where.id);
        if (!thread) return null;
        const threadMessages = messages.filter((m) => m.threadId === thread.id);
        if (include) {
          return {
            ...thread,
            messages: threadMessages,
            approvals: Array.from(approvals.values()).filter(
              (a) => a.threadId === thread.id,
            ),
          };
        }
        if (select?._count) {
          return { ...thread, _count: { messages: threadMessages.length } };
        }
        return { ...thread };
      },
      update: async ({ where, data }: any) => {
        const thread = threads.get(where.id)!;
        Object.assign(thread, data, { updatedAt: data.updatedAt ?? new Date() });
        return { ...thread };
      },
      delete: async ({ where }: any) => {
        const thread = threads.get(where.id)!;
        threads.delete(where.id);
        for (const [id, approval] of approvals.entries()) {
          if (approval.threadId === where.id) approvals.delete(id);
        }
        return thread;
      },
    },
    chatMessage: {
      create: async ({ data }: any) => {
        const msg: StoredMessage = {
          id: nextMessageId++,
          threadId: data.threadId,
          role: data.role,
          content: data.content,
          attachmentsJson: data.attachmentsJson ?? null,
          toolEventsJson: data.toolEventsJson ?? null,
          createdAt: new Date(),
        };
        messages.push(msg);
        return { ...msg };
      },
      findMany: async ({ where, orderBy, take }: any) => {
        const list = messages.filter((m) => m.threadId === where.threadId);
        const ordered =
          orderBy?.createdAt === "desc" ? [...list].reverse() : [...list];
        return typeof take === "number" ? ordered.slice(0, take) : ordered;
      },
    },
    chatActionApproval: {
      count: async ({ where }: any) => {
        let count = 0;
        for (const rec of approvals.values()) {
          if (where?.threadId !== undefined && rec.threadId !== where.threadId) {
            continue;
          }
          if (where?.userId !== undefined && rec.userId !== where.userId) {
            continue;
          }
          if (where?.status !== undefined && rec.status !== where.status) {
            continue;
          }
          if (where?.expiresAt?.gt && !(rec.expiresAt > where.expiresAt.gt)) {
            continue;
          }
          count++;
        }
        return count;
      },
      create: async ({ data }: any) => {
        const record: StoredApproval = {
          id: nextApprovalId++,
          threadId: data.threadId,
          userId: data.userId,
          toolName: data.toolName,
          argsJson: data.argsJson,
          summary: data.summary,
          status: data.status ?? "PENDING",
          resultJson: data.resultJson ?? null,
          expiresAt: data.expiresAt,
          decidedAt: data.decidedAt ?? null,
          createdAt: new Date(),
        };
        approvals.set(record.id, record);
        return { ...record };
      },
      findUnique: async ({ where }: any) => approvals.get(where.id) ?? null,
      update: async ({ where, data }: any) => {
        const rec = approvals.get(where.id)!;
        Object.assign(rec, data);
        return { ...rec };
      },
      updateMany: async ({ where, data }: any) => {
        let count = 0;
        for (const rec of approvals.values()) {
          if (where.id !== undefined) {
            if (typeof where.id === "number" && rec.id !== where.id) continue;
            if (
              typeof where.id === "object" &&
              Array.isArray(where.id.in) &&
              !where.id.in.includes(rec.id)
            ) {
              continue;
            }
          }
          if (where.userId !== undefined && rec.userId !== where.userId) {
            continue;
          }
          if (where.status !== undefined && rec.status !== where.status) {
            continue;
          }
          if (where.expiresAt?.gt && !(rec.expiresAt > where.expiresAt.gt)) {
            continue;
          }
          Object.assign(rec, data);
          count++;
        }
        return { count };
      },
    },
    mcpAuditLog: {
      create: async ({ data }: any) => {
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
    },
    user: {
      findMany: async () => [{ id: 7, name: "Bao", email: "bao@ldn.vn" }],
      findUnique: async ({ where }: any) =>
        where.id === 7
          ? { id: 7, name: "Bao", email: "bao@ldn.vn", isActive: true, role: "ADMIN" }
          : where.id === 999
            ? { id: 999, name: "Outsider", email: "out@ldn.vn", isActive: true, role: "USER" }
            : null,
    },
    project: {
      findUnique: async ({ where }: any) =>
        where.id === 1
          ? { id: 1, createdBy: 7, managerIds: [], participantIds: [], isDelete: false }
          : null,
    },
    task: {
      findFirst: async ({ where }: any) =>
        where.id === 1 ? { id: 1, projectId: 1 } : null,
    },
    folder: {
      findFirst: async ({ where }: any) =>
        where.id === 1 ? { id: 1, projectId: 1, taskId: null, createdBy: 7, isDeleted: false } : null,
    },
  } as unknown as PrismaService;

  return { prisma, llmKeys, threads, messages, approvals, auditLogs };
}

function createMockMcpToolsService(prisma: PrismaService) {
  const writeExecutions: Array<{ tool: string; args: unknown[] }> = [];

  const projectService = {
    getProjects: async (search: string) => ({
      data: [{ id: 1, name: "Landmark Tower", projectCode: "LT-01", search }],
      page: 1,
      pageSize: 10,
      total: 1,
      totalPages: 1,
    }),
    getProject: async (id: number) => ({
      id,
      name: "Landmark Tower",
      projectCode: "LT-01",
      location: "HCMC",
    }),
    createProject: async (...args: unknown[]) => {
      writeExecutions.push({ tool: "create_project", args });
      return { id: 100, ...(args[0] as object) };
    },
    updateProject: async (...args: unknown[]) => {
      writeExecutions.push({ tool: "update_project", args });
      return { id: args[0], ...(args[1] as object) };
    },
    deleteProject: async () => undefined,
  } as unknown as IprojectService;

  const taskService = {
    getTasks: async () => ({ data: [], page: 1, pageSize: 10, total: 0, totalPages: 0 }),
    getTask: async (id: number) => ({ id, summary: "Task 1" }) as any,
    createTask: async (...args: unknown[]) => {
      writeExecutions.push({ tool: "create_task", args });
      return { id: 55, key: "LT-01-55", reporterId: args[2], ...(args[0] as object) } as any;
    },
    updateTask: async (...args: unknown[]) => {
      writeExecutions.push({ tool: "update_task", args });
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
      writeExecutions.push({ tool: "create_folder", args });
      return { id: 77, ...(args[0] as object) } as any;
    },
    getFolders: async () => [],
    updateFolder: async () => ({}) as any,
    deleteFolder: async () => undefined,
  } as unknown as IFileService;

  const languageService = {
    getLanguages: async () => [{ id: 1, code: "vi", name: "Vietnamese" }],
    createLanguage: async () => ({}) as any,
    deleteLanguage: async () => undefined,
    getTranslations: async () => ({ hello: "Xin chao" }),
    setTranslations: async (...args: unknown[]) => {
      writeExecutions.push({ tool: "set_translations", args });
      return { count: 1 };
    },
  } as unknown as ILanguageService;

  const mcpToolsService = new McpToolsService(
    projectService,
    taskService,
    fileService,
    languageService,
    prisma,
  );

  return { mcpToolsService, writeExecutions };
}

function createFakeSseResponse() {
  const emitter = new EventEmitter();
  const chunks: string[] = [];
  const headers: Record<string, string> = {};
  const res = Object.assign(emitter, {
    writableEnded: false,
    setHeader(name: string, value: string) {
      headers[name.toLowerCase()] = value;
    },
    flushHeaders() {},
    write(chunk: string) {
      chunks.push(chunk);
      return true;
    },
    end() {
      res.writableEnded = true;
    },
  });
  return {
    res: res as unknown as Response,
    headers,
    getBody: () => chunks.join(""),
  };
}

async function checkKeyVaultEncryptionAndMasking() {
  const { prisma, llmKeys } = createInMemoryPrisma();
  const vault = new LlmKeyVaultService(prisma);

  const rawKey = "AIzaSyD-ExampleKey-9876543210-9f3a";
  const enc1 = vault.encrypt(rawKey);
  const enc2 = vault.encrypt(rawKey);

  // Ciphertext must differ from plaintext and random IV must make each encryption unique.
  assert.notEqual(enc1.encryptedKey, rawKey);
  assert.equal(enc1.encryptedKey.includes(rawKey), false);
  assert.notEqual(enc1.iv, enc2.iv);
  assert.notEqual(enc1.encryptedKey, enc2.encryptedKey);
  assert.equal(vault.decrypt(enc1), rawKey);
  assert.equal(vault.decrypt(enc2), rawKey);

  // Tampering with ciphertext or authTag must fail GCM verification with typed DECRYPTION_FAILED error.
  const tamperedCipher = Buffer.from(enc1.encryptedKey, "base64");
  tamperedCipher[0] ^= 0xff;
  assert.throws(
    () =>
      vault.decrypt({
        ...enc1,
        encryptedKey: tamperedCipher.toString("base64"),
      }),
    (err: unknown) =>
      err instanceof LlmKeyDecryptionError && err.code === "DECRYPTION_FAILED",
  );

  const tamperedTag = Buffer.from(enc1.authTag, "base64");
  tamperedTag[0] ^= 0x01;
  assert.throws(
    () =>
      vault.decrypt({
        ...enc1,
        authTag: tamperedTag.toString("base64"),
      }),
    (err: unknown) =>
      err instanceof LlmKeyDecryptionError && err.code === "DECRYPTION_FAILED",
  );

  // Key rotation fallback via LLM_KEY_ENCRYPTION_SECRET_PREVIOUS, and DECRYPTION_FAILED without it.
  const rotatedSecret =
    "rotated-chat-workspace-llm-key-encryption-secret-fedcba9876543210";
  process.env.LLM_KEY_ENCRYPTION_SECRET = rotatedSecret;
  assert.throws(
    () => vault.decrypt(enc1),
    (err: unknown) =>
      err instanceof LlmKeyDecryptionError && err.code === "DECRYPTION_FAILED",
  );
  process.env.LLM_KEY_ENCRYPTION_SECRET_PREVIOUS = TEST_LLM_ENCRYPTION_SECRET;
  assert.equal(vault.decrypt(enc1), rawKey);
  delete process.env.LLM_KEY_ENCRYPTION_SECRET_PREVIOUS;
  process.env.LLM_KEY_ENCRYPTION_SECRET = TEST_LLM_ENCRYPTION_SECRET;

  // Safe key hint masking.
  assert.equal(vault.buildKeyHint(rawKey), "AIza...9f3a");
  assert.equal(vault.buildKeyHint("abcd"), "****");
  assert.equal(vault.buildKeyHint("sk-12345"), "sk...45");

  // Save, resolve, ephemeral precedence, and delete.
  const saved = await vault.saveKey(7, "google", rawKey, "My Gemini");
  assert.equal(saved.hasKey, true);
  assert.equal(saved.keyHint, "AIza...9f3a");
  assert.equal("encryptedKey" in saved, false);
  assert.equal(llmKeys.get("7:google")?.encryptedKey !== rawKey, true);

  assert.equal(await vault.resolveRawKey(7, "google"), rawKey);
  assert.equal(
    await vault.resolveRawKey(7, "google", "ephemeral-override-key"),
    "ephemeral-override-key",
  );
  assert.equal(await vault.resolveRawKey(7, "openai"), null);

  await assert.rejects(
    vault.saveKey(7, "invalid-provider", rawKey),
    BadRequestException,
  );

  await vault.deleteKey(7, "google");
  assert.equal(await vault.resolveRawKey(7, "google"), null);
}

async function checkByokModelFactory() {
  const factory = new ByokModelFactory();
  const catalog = factory.getCatalog();
  assert.deepEqual(
    catalog.map((p) => p.id),
    ["google", "openai", "anthropic", "openrouter"],
  );
  assert.equal(factory.getDefaultModel("google"), "gemini-3.5-flash-lite");
  assert.equal(factory.getDefaultModel("openai"), "gpt-6.1-terra");
  assert.equal(factory.getDefaultModel("anthropic"), "claude-sonnet-5-6");
  assert.equal(
    factory.getDefaultModel("openrouter"),
    "google/gemini-3.5-flash-lite",
  );
  assert.equal(
    factory.getCatalogModels("google").some((m) => m.id === "gemini-2.5-flash"),
    false,
  );

  // Custom model IDs are accepted; overly long or invalid IDs are rejected.
  assert.equal(factory.normalizeModelId("  custom/model-v2  "), "custom/model-v2");
  assert.throws(() => factory.normalizeModelId("   "), BadRequestException);
  assert.throws(
    () => factory.normalizeModelId("x".repeat(121)),
    BadRequestException,
  );

  // Dynamic instantiation works for all 4 providers.
  for (const [provider, modelId] of [
    ["google", "gemini-3.5-flash-lite"],
    ["anthropic", "claude-sonnet-5-6"],
    ["openai", "gpt-6.1-terra"],
    ["openrouter", "google/gemini-3.5-flash-lite"],
  ] as const) {
    const model = factory.createModel(provider, modelId, "test-byok-key");
    assert.ok(model);
  }
}

async function checkMcpBridgeModesAndAudit() {
  const { prisma, auditLogs } = createInMemoryPrisma();
  const { mcpToolsService, writeExecutions } = createMockMcpToolsService(prisma);
  const bridge = new McpBridgeService(mcpToolsService);
  const actor = {
    userId: 7,
    email: "bao@ldn.vn",
    scopes: ["read", "write"] as ("read" | "write")[],
    authType: "jwt" as const,
  };

  // 1. Approve mode: discover 15 tools; read tools have execute, write tools omit execute.
  const approveEvents: ChatToolEvent[] = [];
  const approveSession = await bridge.openSession(actor, "approve", (evt) =>
    approveEvents.push(evt),
  );
  try {
    assert.equal(approveSession.discoveredTools.length, 22);
    assert.equal(Object.keys(approveSession.tools).length, 22);

    const readTools = approveSession.discoveredTools.filter((t) => t.readOnly);
    const writeTools = approveSession.discoveredTools.filter((t) => !t.readOnly);
    assert.equal(readTools.length, 14);
    assert.equal(writeTools.length, 8);

    for (const rt of readTools) {
      assert.equal(
        typeof (approveSession.tools[rt.name] as any).execute,
        "function",
        `Read tool ${rt.name} must have execute`,
      );
      assert.equal(approveSession.isWriteTool(rt.name), false);
    }
    for (const wt of writeTools) {
      assert.equal(
        (approveSession.tools[wt.name] as any).execute,
        undefined,
        `Write tool ${wt.name} must omit execute in approve mode`,
      );
      assert.equal(approveSession.isWriteTool(wt.name), true);
    }

    // Execute a read tool through real InMemoryTransport MCP Client (wrapped in untrusted_data framing).
    const readRes = await (approveSession.tools.search_projects as any).execute(
      { search: "Landmark" },
      { toolCallId: "tc-read-1" },
    );
    assert.equal(typeof readRes, "string");
    assert.match(readRes, /^<untrusted_data_[a-f0-9]{12} source="mcp:search_projects">/);
    const jsonBody = readRes
      .replace(/^<untrusted_data_[a-f0-9]{12} source="mcp:search_projects">\n/, "")
      .replace(/\n<\/untrusted_data_[a-f0-9]{12}>$/, "");
    const envelope = JSON.parse(jsonBody);
    assert.equal(envelope._trust, "untrusted_external_data");
    assert.equal(envelope.data.data[0].projectCode, "LT-01");
    assert.equal(approveEvents.length, 2);
    assert.equal(approveEvents[0].status, "running");
    assert.equal(approveEvents[1].status, "done");
    assert.equal(auditLogs[auditLogs.length - 1]?.toolName, "search_projects");
    assert.equal(auditLogs[auditLogs.length - 1]?.status, "SUCCESS");
  } finally {
    await approveSession.close();
  }

  // 2. Auto mode: standard write tools DO have execute, while ALWAYS_APPROVE quotation write tools still omit execute.
  const autoEvents: ChatToolEvent[] = [];
  const autoSession = await bridge.openSession(actor, "auto", (evt) =>
    autoEvents.push(evt),
  );
  try {
    assert.equal(
      typeof (autoSession.tools.create_task as any).execute,
      "function",
    );
    assert.equal(autoSession.requiresApproval("create_task"), false);
    assert.equal(
      (autoSession.tools.create_quotation_draft as any).execute,
      undefined,
      "create_quotation_draft must ALWAYS omit execute even in auto mode",
    );
    assert.equal(
      (autoSession.tools.import_quotation_items as any).execute,
      undefined,
      "import_quotation_items must ALWAYS omit execute even in auto mode",
    );
    assert.equal(autoSession.requiresApproval("create_quotation_draft"), true);
    assert.equal(autoSession.requiresApproval("import_quotation_items"), true);
    const created = await (autoSession.tools.create_task as any).execute(
      { projectId: 1, summary: "Auto mode concrete check" },
      { toolCallId: "tc-write-1" },
    );
    assert.equal(created.id, 55);
    assert.equal(created.reporterId, 7);
    assert.equal(writeExecutions.length, 1);
    assert.equal(autoEvents[0].status, "running");
    assert.equal(autoEvents[1].status, "done");
    assert.equal(auditLogs[auditLogs.length - 1]?.toolName, "create_task");
    assert.equal(auditLogs[auditLogs.length - 1]?.riskLevel, "WRITE");
    assert.equal(auditLogs[auditLogs.length - 1]?.status, "SUCCESS");
  } finally {
    await autoSession.close();
  }
}

async function checkApprovalsOwnershipConcurrencyAndSseMissingKey() {
  const { prisma, approvals, auditLogs, messages } = createInMemoryPrisma();
  const { mcpToolsService, writeExecutions } = createMockMcpToolsService(prisma);
  const vault = new LlmKeyVaultService(prisma);
  const factory = new ByokModelFactory();
  const bridge = new McpBridgeService(mcpToolsService);
  const service = new ChatWorkspaceService(prisma, vault, factory, bridge);

  // Providers endpoint shape
  const providersPayload = await service.getProviders(7);
  assert.equal(providersPayload.providers.length, 4);
  assert.equal(providersPayload.mcpBuiltIn.id, "myoffice");
  assert.equal(providersPayload.mcpBuiltIn.toolCount, 22);

  // Create thread & enforce ownership
  const thread = await service.createThread(7, {
    title: "Site A Ops",
    provider: "google",
    model: "gemini-2.5-flash",
  });
  await assert.rejects(service.getThread(999, thread.id), ForbiddenException);

  // Seed pending approval for user 7
  const pending = await prisma.chatActionApproval.create({
    data: {
      threadId: thread.id,
      userId: 7,
      toolName: "create_task",
      argsJson: { projectId: 1, summary: "Approved site inspection" },
      summary: "create_task (projectId=1, summary=Approved site inspection)",
      status: "PENDING",
      expiresAt: new Date(Date.now() + 30 * 60_000),
    },
  });

  // Wrong user cannot approve or reject
  await assert.rejects(
    service.approveAction({ userId: 999 }, pending.id),
    ForbiddenException,
  );
  await assert.rejects(
    service.rejectAction(999, pending.id),
    ForbiddenException,
  );

  // Atomic double-approval prevention: two concurrent approves -> exactly 1 succeeds & executes once
  const [r1, r2] = await Promise.allSettled([
    service.approveAction({ userId: 7, email: "bao@ldn.vn" }, pending.id),
    service.approveAction({ userId: 7, email: "bao@ldn.vn" }, pending.id),
  ]);
  const fulfilled = [r1, r2].filter((r) => r.status === "fulfilled");
  const rejected = [r1, r2].filter((r) => r.status === "rejected");
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.ok(
    (rejected[0] as PromiseRejectedResult).reason instanceof ConflictException,
  );
  assert.equal(writeExecutions.length, 1);
  assert.equal(approvals.get(pending.id)?.status, "APPROVED");
  assert.equal(auditLogs[auditLogs.length - 1]?.toolName, "create_task");
  assert.equal(auditLogs[auditLogs.length - 1]?.status, "SUCCESS");
  assert.equal(messages.length, 1);

  // Expired approval cannot be approved
  const expired = await prisma.chatActionApproval.create({
    data: {
      threadId: thread.id,
      userId: 7,
      toolName: "create_folder",
      argsJson: { name: "Old Docs" },
      summary: "create_folder (name=Old Docs)",
      status: "PENDING",
      expiresAt: new Date(Date.now() - 5_000),
    },
  });
  await assert.rejects(
    service.approveAction({ userId: 7 }, expired.id),
    BadRequestException,
  );
  assert.equal(approvals.get(expired.id)?.status, "EXPIRED");

  // Reject pending approval works once, second reject conflicts
  const toReject = await prisma.chatActionApproval.create({
    data: {
      threadId: thread.id,
      userId: 7,
      toolName: "create_folder",
      argsJson: { name: "Skip Me" },
      summary: "create_folder (name=Skip Me)",
      status: "PENDING",
      expiresAt: new Date(Date.now() + 30 * 60_000),
    },
  });
  const rej = await service.rejectAction(7, toReject.id, "Not needed");
  assert.deepEqual(rej, { id: toReject.id, status: "REJECTED" });
  await assert.rejects(
    service.rejectAction(7, toReject.id),
    ConflictException,
  );

  // Streaming without saved or ephemeral BYOK key emits clean SSE MISSING_API_KEY error
  const fakeSse = createFakeSseResponse();
  await service.streamChat(
    { userId: 7, email: "bao@ldn.vn" },
    {
      message: "List my projects",
      provider: "openai",
      model: "gpt-6.1-terra",
      language: "en",
    },
    fakeSse.res,
  );
  assert.equal(
    fakeSse.headers["content-type"],
    "text/event-stream; charset=utf-8",
  );
  assert.match(fakeSse.getBody(), /event: error/);
  assert.match(fakeSse.getBody(), /MISSING_API_KEY/);
}

async function checkLiveModelDiscoveryAndUpstreamErrorFormatting() {
  // 1. Upstream AI_APICallError & RetryError extraction + secret redaction
  const notFoundErr = {
    name: "AI_APICallError",
    statusCode: 404,
    message: "Not Found",
    responseBody: JSON.stringify({
      error: {
        code: 404,
        message:
          "models/gemini-2.5-flash is no longer available to new users. Please update your code to use models/gemini-3.5-flash-lite",
        status: "NOT_FOUND",
      },
    }),
  };
  const formatted404 = extractUpstreamProviderError(notFoundErr);
  assert.equal(formatted404.code, "MODEL_NOT_FOUND");
  assert.match(formatted404.message, /gemini-3\.5-flash-lite/);

  const rawSecret = "AIzaSy-SecretKey-DoNotLeak-9999";
  const authErr = {
    name: "AI_APICallError",
    statusCode: 401,
    data: { error: { message: `API key not valid: ${rawSecret}` } },
  };
  const formatted401 = extractUpstreamProviderError(authErr, rawSecret);
  assert.equal(formatted401.code, "INVALID_API_KEY");
  assert.equal(formatted401.message.includes(rawSecret), false);
  assert.match(formatted401.message, /\[REDACTED\]/);

  const retryWrapped429 = {
    name: "AI_RetryError",
    message: "Failed after 3 attempts.",
    lastError: {
      name: "AI_APICallError",
      statusCode: 429,
      data: { error: { message: "Quota exceeded for requests per minute." } },
    },
  };
  const formatted429 = extractUpstreamProviderError(retryWrapped429);
  assert.equal(formatted429.code, "RATE_LIMIT");
  assert.equal(formatted429.message, "Quota exceeded for requests per minute.");

  // 2. Live model discovery & graceful fallback
  const { prisma } = createInMemoryPrisma();
  const { mcpToolsService } = createMockMcpToolsService(prisma);
  const vault = new LlmKeyVaultService(prisma);
  const factory = new ByokModelFactory();
  const bridge = new McpBridgeService(mcpToolsService);
  const service = new ChatWorkspaceService(prisma, vault, factory, bridge);

  // No saved or ephemeral key -> returns static catalog
  const noKeyResult = await service.listProviderModels(7, "google");
  assert.equal(noKeyResult.source, "catalog");
  assert.equal(noKeyResult.models[0].id, "gemini-3.5-flash-lite");

  const originalFetch = globalThis.fetch;
  try {
    // Google live discovery: filters generateContent + gemini, strips models/, sorts newest/flash first
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      if (target.includes("generativelanguage.googleapis.com")) {
        const hdrs = init?.headers as Record<string, string>;
        assert.equal(hdrs["x-goog-api-key"], rawSecret);
        return new Response(
          JSON.stringify({
            models: [
              {
                name: "models/embedding-001",
                displayName: "Embedding",
                supportedGenerationMethods: ["embedContent"],
              },
              {
                name: "models/gemini-3.1-pro",
                displayName: "Gemini 3.1 Pro",
                supportedGenerationMethods: ["generateContent"],
              },
              {
                name: "models/gemini-3.5-flash-lite",
                displayName: "Gemini 3.5 Flash-Lite",
                supportedGenerationMethods: ["generateContent"],
              },
              {
                name: "models/gemini-3.6-flash",
                displayName: "Gemini 3.6 Flash",
                supportedGenerationMethods: ["generateContent"],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (target.includes("api.openai.com")) {
        return new Response(
          JSON.stringify({
            data: [
              { id: "gpt-6.2-sol", created: 2000 },
              { id: "gpt-4o-realtime-preview", created: 2100 },
              { id: "text-embedding-3-large", created: 1900 },
              { id: "o4-mini", created: 1800 },
            ],
          }),
          { status: 200 },
        );
      }
      if (target.includes("openrouter.ai")) {
        const data = Array.from({ length: 60 }, (_, idx) => ({
          id: `vendor/model-${idx}`,
          name: `Vendor Model ${idx}`,
        }));
        return new Response(JSON.stringify({ data }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ error: { message: `Bad key ${rawSecret}` } }),
        { status: 401 },
      );
    }) as typeof fetch;

    const googleLive = await service.listProviderModels(7, "google", rawSecret);
    assert.equal(googleLive.source, "live");
    assert.deepEqual(
      googleLive.models.map((m) => m.id),
      ["gemini-3.6-flash", "gemini-3.5-flash-lite", "gemini-3.1-pro"],
    );

    const openaiLive = await service.listProviderModels(7, "openai", rawSecret);
    assert.equal(openaiLive.source, "live");
    assert.deepEqual(
      openaiLive.models.map((m) => m.id),
      ["gpt-6.2-sol", "o4-mini"],
    );

    const openrouterLive = await service.listProviderModels(
      7,
      "openrouter",
      rawSecret,
    );
    assert.equal(openrouterLive.source, "live");
    assert.equal(openrouterLive.models.length, 40);
    assert.equal(openrouterLive.models[0].id, "google/gemini-3.5-flash-lite");

    // Upstream 401 on anthropic falls back to static catalog with redacted warning
    const anthropicFallback = await service.listProviderModels(
      7,
      "anthropic",
      rawSecret,
    );
    assert.equal(anthropicFallback.source, "catalog");
    assert.equal(anthropicFallback.models[0].id, "claude-sonnet-5-6");
    assert.ok(anthropicFallback.warning);
    assert.equal(anthropicFallback.warning.includes(rawSecret), false);
    assert.match(anthropicFallback.warning, /\[REDACTED\]/);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function parseSseEvents(raw: string): Array<{ event: string; data: any }> {
  return raw
    .split("\n\n")
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      let event = "";
      let dataStr = "";
      for (const line of block.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) dataStr += line.slice(5).trim();
      }
      return { event, data: dataStr ? JSON.parse(dataStr) : null };
    });
}

const MOCK_USAGE = {
  inputTokens: { total: 12, noCache: 12, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 12, text: 12, reasoning: 0 },
};

function makeStreamResult(chunks: LanguageModelV4StreamPart[]) {
  return {
    stream: simulateReadableStream<LanguageModelV4StreamPart>({ chunks }),
  };
}

function collectForbiddenSchemaKeys(
  node: unknown,
  path = "$",
  found: string[] = [],
): string[] {
  const forbidden = new Set([
    "$schema",
    "$id",
    "propertyNames",
    "unevaluatedProperties",
    "unevaluatedItems",
    "patternProperties",
    "dependentRequired",
    "dependentSchemas",
    "contentEncoding",
    "contentMediaType",
  ]);
  if (Array.isArray(node)) {
    node.forEach((item, idx) =>
      collectForbiddenSchemaKeys(item, `${path}[${idx}]`, found),
    );
    return found;
  }
  if (!node || typeof node !== "object") return found;
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    const nextPath = `${path}.${k}`;
    if (forbidden.has(k)) {
      found.push(nextPath);
    }
    if (k === "required" && Array.isArray(v) && v.length === 0) {
      found.push(`${nextPath} (empty)`);
    }
    collectForbiddenSchemaKeys(v, nextPath, found);
  }
  return found;
}

async function checkSanitizedToolSchemasAndSystemPrompt() {
  // Verify system prompt explicitly supports both general questions and myoffice MCP tools.
  const viApprovePrompt = buildSystemPrompt("vi", true, "approve");
  assert.match(viApprovePrompt, /general-purpose AI assistant/i);
  assert.match(viApprovePrompt, /Never refuse general questions/i);
  assert.match(viApprovePrompt, /Do NOT call myoffice tools for unrelated general questions/i);
  assert.match(viApprovePrompt, /ALWAYS call the corresponding myoffice MCP tool/i);
  assert.match(viApprovePrompt, /APPROVE/i);

  const enAutoPrompt = buildSystemPrompt("en", true, "auto");
  assert.match(enAutoPrompt, /general-purpose AI assistant/i);
  assert.match(enAutoPrompt, /AUTO/i);

  const disabledPrompt = buildSystemPrompt("vi", false, "approve");
  assert.match(disabledPrompt, /general-purpose AI assistant/i);
  assert.equal(/myoffice/i.test(disabledPrompt), false);
  assert.equal(/LDN Design/i.test(disabledPrompt), false);

  // Unit check: recursive schema sanitization strips $schema, propertyNames, empty required, etc.
  const sanitizedCustom = normalizeInputSchema({
    $schema: "http://json-schema.org/draft-07/schema#",
    $id: "urn:test",
    type: "object",
    required: [],
    properties: {
      translations: {
        type: "object",
        $schema: "http://json-schema.org/draft-07/schema#",
        propertyNames: { type: "string", minLength: 1 },
        additionalProperties: { type: "string" },
      },
      nested: {
        anyOf: [
          { type: "string", contentMediaType: "text/plain" },
          { type: "null" },
        ],
      },
    },
  });
  assert.deepEqual(collectForbiddenSchemaKeys(sanitizedCustom), []);
  assert.equal(sanitizedCustom.required, undefined);
  assert.deepEqual(
    (sanitizedCustom.properties?.translations as any).additionalProperties,
    { type: "string" },
  );

  // Integration check: all 22 MCP tools discovered via McpBridgeService have sanitized schemas.
  const { prisma } = createInMemoryPrisma();
  const { mcpToolsService } = createMockMcpToolsService(prisma);
  const bridge = new McpBridgeService(mcpToolsService);
  const session = await bridge.openSession(
    { userId: 7, email: "bao@ldn.vn", scopes: ["read", "write"], authType: "jwt" },
    "auto",
  );
  try {
    assert.equal(Object.keys(session.tools).length, 22);
    for (const [toolName, aiTool] of Object.entries(session.tools)) {
      const jsonSchemaObj = (aiTool as any).inputSchema?.jsonSchema;
      assert.ok(jsonSchemaObj, `Tool ${toolName} must expose jsonSchema`);
      assert.equal(jsonSchemaObj.type, "object");
      assert.equal(typeof jsonSchemaObj.properties, "object");
      assert.deepEqual(
        collectForbiddenSchemaKeys(jsonSchemaObj),
        [],
        `Tool ${toolName} leaked unsupported JSON Schema keys`,
      );
    }

    // All 6 list/read tools accept empty {} arguments cleanly through MCP.
    for (const readToolName of [
      "search_projects",
      "search_tasks",
      "search_files",
      "get_folders",
      "search_users",
      "get_languages",
    ]) {
      const res = await (session.tools[readToolName] as any).execute(
        {},
        { toolCallId: `empty-${readToolName}` },
      );
      assert.equal(
        (res as any)?.isError,
        undefined,
        `Read tool ${readToolName}({}) must succeed`,
      );
    }
  } finally {
    await session.close();
  }
}

async function checkDualModeEndToEndStreaming() {
  const actor = { userId: 7, email: "bao@ldn.vn" };

  // (a) General non-MCP prompt: no tool called, natural reply streamed
  {
    const { prisma, messages, auditLogs } = createInMemoryPrisma();
    const { mcpToolsService } = createMockMcpToolsService(prisma);
    const vault = new LlmKeyVaultService(prisma);
    const bridge = new McpBridgeService(mcpToolsService);
    const mockModel = new MockLanguageModelV4({
      provider: "google",
      modelId: "gemini-3.5-flash-lite",
      doStream: makeStreamResult([
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "2 + 2 bằng 4." },
        { type: "text-end", id: "t1" },
        {
          type: "finish",
          finishReason: { unified: "stop", raw: undefined },
          usage: MOCK_USAGE,
        },
      ]),
    });
    const factory = new ByokModelFactory();
    factory.createModel = () => mockModel;
    factory.resolveWebSearchConfig = (provider, apiKey, modelId, message) => {
      const real = ByokModelFactory.prototype.resolveWebSearchConfig.call(
        factory,
        provider,
        apiKey,
        modelId,
        message,
      );
      return { ...real, model: mockModel };
    };
    const service = new ChatWorkspaceService(prisma, vault, factory, bridge);

    const sse = createFakeSseResponse();
    await service.streamChat(
      actor,
      {
        message: "2 + 2 bằng mấy?",
        provider: "google",
        model: "gemini-3.5-flash-lite",
        ephemeralApiKey: "test-byok-key",
        mcpEnabled: true,
        executionMode: "approve",
        language: "vi",
      },
      sse.res,
    );

    const events = parseSseEvents(sse.getBody());
    assert.equal(events.some((e) => e.event === "meta"), true);
    assert.equal(events.some((e) => e.event === "done"), true);
    assert.equal(events.some((e) => e.event === "tool_status"), false);
    assert.equal(events.some((e) => e.event === "action_approval"), false);
    const streamedText = events
      .filter((e) => e.event === "text_delta")
      .map((e) => e.data.delta)
      .join("");
    assert.equal(streamedText, "2 + 2 bằng 4.");
    assert.equal(auditLogs.length, 0);
    assert.equal(messages.length, 2);
    assert.equal(messages[1].content, "2 + 2 bằng 4.");
    assert.equal(messages[1].toolEventsJson, null);
    assert.equal(mockModel.doStreamCalls.length, 1);
  }

  // (b) myoffice Read prompt (multi-step: search_projects -> MCP InMemoryTransport -> final summary + McpAuditLog)
  {
    const { prisma, messages, auditLogs } = createInMemoryPrisma();
    const { mcpToolsService } = createMockMcpToolsService(prisma);
    const vault = new LlmKeyVaultService(prisma);
    const bridge = new McpBridgeService(mcpToolsService);
    const mockModel = new MockLanguageModelV4({
      provider: "google",
      modelId: "gemini-3.5-flash-lite",
      doStream: [
        makeStreamResult([
          {
            type: "tool-call",
            toolCallId: "tc-read-projects",
            toolName: "search_projects",
            input: "{}",
          },
          {
            type: "finish",
            finishReason: { unified: "tool-calls", raw: undefined },
            usage: MOCK_USAGE,
          },
        ]),
        makeStreamResult([
          { type: "text-start", id: "t2" },
          {
            type: "text-delta",
            id: "t2",
            delta: "Hiện có 1 dự án: Landmark Tower (LT-01).",
          },
          { type: "text-end", id: "t2" },
          {
            type: "finish",
            finishReason: { unified: "stop", raw: undefined },
            usage: MOCK_USAGE,
          },
        ]),
      ],
    });
    const factory = new ByokModelFactory();
    factory.createModel = () => mockModel;
    factory.resolveWebSearchConfig = (provider, apiKey, modelId, message) => {
      const real = ByokModelFactory.prototype.resolveWebSearchConfig.call(
        factory,
        provider,
        apiKey,
        modelId,
        message,
      );
      return { ...real, model: mockModel };
    };
    const service = new ChatWorkspaceService(prisma, vault, factory, bridge);

    const sse = createFakeSseResponse();
    await service.streamChat(
      actor,
      {
        message: "Có bao nhiêu dự án trong myoffice?",
        provider: "google",
        model: "gemini-3.5-flash-lite",
        ephemeralApiKey: "test-byok-key",
        mcpEnabled: true,
        executionMode: "approve",
        language: "vi",
      },
      sse.res,
    );

    const events = parseSseEvents(sse.getBody());
    assert.equal(mockModel.doStreamCalls.length, 2);
    const toolStatuses = events
      .filter((e) => e.event === "tool_status")
      .map((e) => `${e.data.toolName}:${e.data.status}`);
    assert.deepEqual(toolStatuses, [
      "search_projects:running",
      "search_projects:done",
    ]);
    const streamedText = events
      .filter((e) => e.event === "text_delta")
      .map((e) => e.data.delta)
      .join("");
    assert.match(streamedText, /Landmark Tower/);
    assert.equal(auditLogs.length, 1);
    assert.equal(auditLogs[0].toolName, "search_projects");
    assert.equal(auditLogs[0].riskLevel, "READ");
    assert.equal(auditLogs[0].status, "SUCCESS");
    assert.equal(messages[1].content, streamedText);
    assert.equal((messages[1].toolEventsJson as any[])?.length, 1);
  }

  // (c) myoffice Write prompt in approve mode: creates ChatActionApproval + streams explanation text_delta -> executes on approve
  {
    const { prisma, approvals, messages, auditLogs } = createInMemoryPrisma();
    const { mcpToolsService, writeExecutions } =
      createMockMcpToolsService(prisma);
    const vault = new LlmKeyVaultService(prisma);
    const bridge = new McpBridgeService(mcpToolsService);
    const mockModel = new MockLanguageModelV4({
      provider: "google",
      modelId: "gemini-3.5-flash-lite",
      doStream: makeStreamResult([
        {
          type: "tool-call",
          toolCallId: "tc-write-approve",
          toolName: "create_task",
          input: JSON.stringify({
            projectId: 1,
            summary: "Kiểm tra bê tông tầng 3",
          }),
        },
        {
          type: "finish",
          finishReason: { unified: "tool-calls", raw: undefined },
          usage: MOCK_USAGE,
        },
      ]),
    });
    const factory = new ByokModelFactory();
    factory.createModel = () => mockModel;
    factory.resolveWebSearchConfig = (provider, apiKey, modelId, message) => {
      const real = ByokModelFactory.prototype.resolveWebSearchConfig.call(
        factory,
        provider,
        apiKey,
        modelId,
        message,
      );
      return { ...real, model: mockModel };
    };
    const service = new ChatWorkspaceService(prisma, vault, factory, bridge);

    const sse = createFakeSseResponse();
    await service.streamChat(
      actor,
      {
        message: "Tạo task kiểm tra bê tông tầng 3 cho dự án 1",
        provider: "google",
        model: "gemini-3.5-flash-lite",
        ephemeralApiKey: "test-byok-key",
        mcpEnabled: true,
        executionMode: "approve",
        language: "vi",
      },
      sse.res,
    );

    const events = parseSseEvents(sse.getBody());
    const approvalEvents = events.filter((e) => e.event === "action_approval");
    assert.equal(approvalEvents.length, 1);
    assert.equal(approvalEvents[0].data.toolName, "create_task");
    assert.equal(approvalEvents[0].data.status, "PENDING");
    // Must not execute write before approval!
    assert.equal(writeExecutions.length, 0);
    assert.equal(auditLogs.length, 0);
    // Must emit non-empty text_delta so live bubble is never blank.
    const streamedText = events
      .filter((e) => e.event === "text_delta")
      .map((e) => e.data.delta)
      .join("");
    assert.ok(streamedText.trim().length > 0);
    assert.match(streamedText, /xác nhận/i);
    assert.equal(messages[1].content, streamedText);

    // Approving executes the write via MCP and writes McpAuditLog.
    const approvalId = approvalEvents[0].data.id as number;
    const approved = await service.approveAction(actor, approvalId);
    assert.equal(approved.status, "APPROVED");
    assert.equal(writeExecutions.length, 1);
    assert.equal(approvals.get(approvalId)?.status, "APPROVED");
    assert.equal(auditLogs.length, 1);
    assert.equal(auditLogs[0].toolName, "create_task");
    assert.equal(auditLogs[0].riskLevel, "WRITE");
    assert.equal(auditLogs[0].status, "SUCCESS");
  }

  // (d) myoffice Write prompt in auto mode: executes immediately via MCP + McpAuditLog + streams final answer
  {
    const { prisma, approvals, messages, auditLogs } = createInMemoryPrisma();
    const { mcpToolsService, writeExecutions } =
      createMockMcpToolsService(prisma);
    const vault = new LlmKeyVaultService(prisma);
    const bridge = new McpBridgeService(mcpToolsService);
    const mockModel = new MockLanguageModelV4({
      provider: "google",
      modelId: "gemini-3.5-flash-lite",
      doStream: [
        makeStreamResult([
          {
            type: "tool-call",
            toolCallId: "tc-write-auto",
            toolName: "create_task",
            input: JSON.stringify({
              projectId: 1,
              summary: "Auto task đổ cột",
            }),
          },
          {
            type: "finish",
            finishReason: { unified: "tool-calls", raw: undefined },
            usage: MOCK_USAGE,
          },
        ]),
        makeStreamResult([
          { type: "text-start", id: "t-auto" },
          {
            type: "text-delta",
            id: "t-auto",
            delta: "Đã tạo công việc LT-01-55 thành công.",
          },
          { type: "text-end", id: "t-auto" },
          {
            type: "finish",
            finishReason: { unified: "stop", raw: undefined },
            usage: MOCK_USAGE,
          },
        ]),
      ],
    });
    const factory = new ByokModelFactory();
    factory.createModel = () => mockModel;
    factory.resolveWebSearchConfig = (provider, apiKey, modelId, message) => {
      const real = ByokModelFactory.prototype.resolveWebSearchConfig.call(
        factory,
        provider,
        apiKey,
        modelId,
        message,
      );
      return { ...real, model: mockModel };
    };
    const service = new ChatWorkspaceService(prisma, vault, factory, bridge);

    const sse = createFakeSseResponse();
    await service.streamChat(
      actor,
      {
        message: "Tạo luôn task đổ cột cho dự án 1",
        provider: "google",
        model: "gemini-3.5-flash-lite",
        ephemeralApiKey: "test-byok-key",
        mcpEnabled: true,
        executionMode: "auto",
        language: "vi",
      },
      sse.res,
    );

    const events = parseSseEvents(sse.getBody());
    assert.equal(mockModel.doStreamCalls.length, 2);
    assert.equal(events.some((e) => e.event === "action_approval"), false);
    assert.equal(approvals.size, 0);
    assert.equal(writeExecutions.length, 1);
    const toolStatuses = events
      .filter((e) => e.event === "tool_status")
      .map((e) => `${e.data.toolName}:${e.data.status}`);
    assert.deepEqual(toolStatuses, ["create_task:running", "create_task:done"]);
    const streamedText = events
      .filter((e) => e.event === "text_delta")
      .map((e) => e.data.delta)
      .join("");
    assert.match(streamedText, /LT-01-55/);
    assert.equal(auditLogs.length, 1);
    assert.equal(auditLogs[0].toolName, "create_task");
    assert.equal(auditLogs[0].riskLevel, "WRITE");
    assert.equal(auditLogs[0].status, "SUCCESS");
    assert.equal(messages[1].content, streamedText);
  }
}

async function checkMcpIntentRouterAndNoToolFastPath() {
  // 1. Must NOT attach MCP (useMcp === false)
  const mustNotAttachPrompts = [
    "công ty long đại nam",
    "bạn biết công ty long đại nam chứ",
    "giới thiệu về Long Đại Nam",
    "1 + 1 bằng mấy",
    "Giải thích React useEffect là gì",
    "Viết email xin nghỉ phép gửi sếp",
    "Dịch đoạn văn này sang tiếng Anh: Xin chào",
    "translate this sentence to English: Hello world",
    "hướng dẫn tạo project React",
    "khái niệm quản lý dự án là gì",
    "file package.json là gì",
  ];

  for (const message of mustNotAttachPrompts) {
    const decision = shouldAttachMcpTools({ message, mcpEnabled: true });
    assert.equal(
      decision.useMcp,
      false,
      `Expected useMcp=false for "${message}", got true (${decision.reason})`,
    );
  }

  // Disabled mcpEnabled always returns false even for explicit workspace commands
  assert.equal(
    shouldAttachMcpTools({
      message: "Liệt kê các dự án trong myoffice",
      mcpEnabled: false,
    }).useMcp,
    false,
  );

  // 2. Must attach MCP (useMcp === true)
  const mustAttachPrompts = [
    "Liệt kê các dự án hiện tại",
    "Tìm dự án Long Đại Nam trong hệ thống",
    "Xem danh sách task ưu tiên cao đang mở",
    "Tạo thư mục Hồ sơ nghiệm thu cho dự án số 1",
    "Tìm nhân sự phụ trách dự án",
    "Cập nhật bản dịch hệ thống i18n",
    "Kiểm tra dữ liệu trong myoffice",
    "search_projects",
  ];

  for (const message of mustAttachPrompts) {
    const decision = shouldAttachMcpTools({ message, mcpEnabled: true });
    assert.equal(
      decision.useMcp,
      true,
      `Expected useMcp=true for "${message}", got false (${decision.reason})`,
    );
  }

  // 3. Multi-turn follow-up continuity
  assert.equal(
    shouldAttachMcpTools({
      message: "Xem chi tiết cái số 1",
      mcpEnabled: true,
      previousAssistantUsedTools: true,
    }).useMcp,
    true,
  );
  assert.equal(
    shouldAttachMcpTools({
      message: "ok tiếp tục",
      mcpEnabled: true,
      hasPendingApproval: true,
    }).useMcp,
    true,
  );
  assert.equal(
    shouldAttachMcpTools({
      message: "update it",
      mcpEnabled: true,
      previousAssistantUsedTools: true,
    }).useMcp,
    true,
  );

  // 4. Must NOT keep MCP on topic switch even when previous turn used tools
  for (const switchedPrompt of [
    "công ty long đại nam",
    "bạn biết công ty long đại nam chứ",
    "1 + 1 bằng mấy",
  ]) {
    assert.equal(
      shouldAttachMcpTools({
        message: switchedPrompt,
        mcpEnabled: true,
        previousAssistantUsedTools: true,
      }).useMcp,
      false,
      `Topic switch "${switchedPrompt}" must drop MCP tools`,
    );
  }

  // 5. End-to-end ChatWorkspaceService fast-path + multi-turn continuity + topic switch
  const actor = { userId: 7, email: "bao@ldn.vn" };
  const { prisma, auditLogs } = createInMemoryPrisma();
  const { mcpToolsService } = createMockMcpToolsService(prisma);
  const vault = new LlmKeyVaultService(prisma);
  const bridge = new McpBridgeService(mcpToolsService);

  let openSessionCalls = 0;
  const origOpenSession = bridge.openSession.bind(bridge);
  bridge.openSession = async (...args) => {
    openSessionCalls++;
    return origOpenSession(...args);
  };

  // Turn 1: "công ty long đại nam" with mcpEnabled=true -> NO MCP tools, clean general prompt
  const generalModel = new MockLanguageModelV4({
    provider: "google",
    modelId: "gemini-3.5-flash-lite",
    doStream: makeStreamResult([
      { type: "text-start", id: "t-gen" },
      {
        type: "text-delta",
        id: "t-gen",
        delta: "Long Đại Nam là một doanh nghiệp tại Việt Nam.",
      },
      { type: "text-end", id: "t-gen" },
      {
        type: "finish",
        finishReason: { unified: "stop", raw: undefined },
        usage: MOCK_USAGE,
      },
    ]),
  });
  const factory = new ByokModelFactory();
  const bindMockModel = (mock: MockLanguageModelV4) => {
    factory.createModel = () => mock;
    factory.resolveWebSearchConfig = (provider, apiKey, modelId, message) => {
      const real = ByokModelFactory.prototype.resolveWebSearchConfig.call(
        factory,
        provider,
        apiKey,
        modelId,
        message,
      );
      return { ...real, model: mock };
    };
  };
  bindMockModel(generalModel);
  const service = new ChatWorkspaceService(prisma, vault, factory, bridge);

  const sse1 = createFakeSseResponse();
  await service.streamChat(
    actor,
    {
      message: "công ty long đại nam",
      provider: "google",
      model: "gemini-3.5-flash-lite",
      ephemeralApiKey: "test-byok-key",
      mcpEnabled: true,
      executionMode: "approve",
      language: "vi",
    },
    sse1.res,
  );

  assert.equal(
    openSessionCalls,
    0,
    "McpBridgeService.openSession must NOT be called for general entity prompt",
  );
  assert.equal(generalModel.doStreamCalls.length, 1);
  const firstCall = generalModel.doStreamCalls[0];
  assert.equal(
    (firstCall.tools ?? []).some((t) => t.type === "function"),
    false,
    "streamText must not pass MCP function tools on non-MCP path",
  );
  assert.equal(
    (firstCall.tools ?? []).some(
      (t) => t.type === "provider" && t.id === "google.google_search",
    ),
    true,
    "Native google_search provider tool should be attached on non-MCP Google path",
  );
  const systemMsg = firstCall.prompt.find((p) => p.role === "system");
  const systemText =
    systemMsg && typeof systemMsg.content === "string" ? systemMsg.content : "";
  assert.equal(/myoffice/i.test(systemText), false);
  assert.equal(/LDN Design/i.test(systemText), false);
  assert.equal(auditLogs.length, 0);

  // Multi-turn test: workspace query -> contextual follow-up -> topic switch
  const thread = await service.createThread(actor.userId, {
    title: "Multi-turn Router Test",
    provider: "google",
    model: "gemini-3.5-flash-lite",
    mcpEnabled: true,
    executionMode: "approve",
  });

  // Step A: Workspace query attaches MCP and executes search_projects
  const workspaceModel = new MockLanguageModelV4({
    provider: "google",
    modelId: "gemini-3.5-flash-lite",
    doStream: [
      makeStreamResult([
        {
          type: "tool-call",
          toolCallId: "tc-mt-1",
          toolName: "search_projects",
          input: "{}",
        },
        {
          type: "finish",
          finishReason: { unified: "tool-calls", raw: undefined },
          usage: MOCK_USAGE,
        },
      ]),
      makeStreamResult([
        { type: "text-start", id: "mt-1" },
        { type: "text-delta", id: "mt-1", delta: "1. Landmark Tower (ID 1)" },
        { type: "text-end", id: "mt-1" },
        {
          type: "finish",
          finishReason: { unified: "stop", raw: undefined },
          usage: MOCK_USAGE,
        },
      ]),
    ],
  });
  factory.createModel = () => workspaceModel;
  const sseA = createFakeSseResponse();
  await service.streamChat(
    actor,
    {
      threadId: thread.id,
      message: "Liệt kê các dự án hiện tại",
      provider: "google",
      model: "gemini-3.5-flash-lite",
      ephemeralApiKey: "test-byok-key",
      mcpEnabled: true,
      executionMode: "approve",
      language: "vi",
    },
    sseA.res,
  );
  assert.equal(openSessionCalls, 1);

  // Step B: Short follow-up "Xem chi tiết cái số 1" keeps MCP attached via previousAssistantUsedTools
  const followupModel = new MockLanguageModelV4({
    provider: "google",
    modelId: "gemini-3.5-flash-lite",
    doStream: [
      makeStreamResult([
        {
          type: "tool-call",
          toolCallId: "tc-mt-2",
          toolName: "get_project",
          input: JSON.stringify({ id: 1 }),
        },
        {
          type: "finish",
          finishReason: { unified: "tool-calls", raw: undefined },
          usage: MOCK_USAGE,
        },
      ]),
      makeStreamResult([
        { type: "text-start", id: "mt-2" },
        { type: "text-delta", id: "mt-2", delta: "Chi tiết Landmark Tower tại HCMC." },
        { type: "text-end", id: "mt-2" },
        {
          type: "finish",
          finishReason: { unified: "stop", raw: undefined },
          usage: MOCK_USAGE,
        },
      ]),
    ],
  });
  factory.createModel = () => followupModel;
  const sseB = createFakeSseResponse();
  await service.streamChat(
    actor,
    {
      threadId: thread.id,
      message: "Xem chi tiết cái số 1",
      provider: "google",
      model: "gemini-3.5-flash-lite",
      ephemeralApiKey: "test-byok-key",
      mcpEnabled: true,
      executionMode: "approve",
      language: "vi",
    },
    sseB.res,
  );
  assert.equal(openSessionCalls, 2);

  // Step C: Topic switch "công ty long đại nam" drops MCP even though Step B used tools!
  const switchModel = new MockLanguageModelV4({
    provider: "google",
    modelId: "gemini-3.5-flash-lite",
    doStream: makeStreamResult([
      { type: "text-start", id: "mt-3" },
      { type: "text-delta", id: "mt-3", delta: "Trả lời tổng quát về Long Đại Nam." },
      { type: "text-end", id: "mt-3" },
      {
        type: "finish",
        finishReason: { unified: "stop", raw: undefined },
        usage: MOCK_USAGE,
      },
    ]),
  });
  bindMockModel(switchModel);
  const sseC = createFakeSseResponse();
  await service.streamChat(
    actor,
    {
      threadId: thread.id,
      message: "công ty long đại nam",
      provider: "google",
      model: "gemini-3.5-flash-lite",
      ephemeralApiKey: "test-byok-key",
      mcpEnabled: true,
      executionMode: "approve",
      language: "vi",
    },
    sseC.res,
  );
  assert.equal(
    openSessionCalls,
    2,
    "Topic switch after tool turn must not open McpBridgeService",
  );
  assert.equal(
    (switchModel.doStreamCalls[0].tools ?? []).some(
      (t) => t.type === "function",
    ),
    false,
  );
}

async function checkAutoNativeWebSearchCitationsAndFallback() {
  // 1. Native web search config builds cleanly for all 4 providers + OpenRouter smart :online
  const factory = new ByokModelFactory();

  const googleCfg = factory.resolveWebSearchConfig(
    "google",
    "test-key",
    "gemini-3.5-flash-lite",
    "Tìm kiếm thông tin Công ty Long Đại Nam",
  );
  assert.equal(googleCfg.webSearchActive, true);
  assert.ok(googleCfg.model);
  assert.equal((googleCfg.tools?.google_search as any)?.id, "google.google_search");

  const openaiCfg = factory.resolveWebSearchConfig(
    "openai",
    "test-key",
    "gpt-6.1-terra",
    "latest news",
  );
  assert.equal(openaiCfg.webSearchActive, true);
  assert.ok(openaiCfg.model);
  assert.equal((openaiCfg.tools?.web_search as any)?.id, "openai.web_search");

  const anthropicCfg = factory.resolveWebSearchConfig(
    "anthropic",
    "test-key",
    "claude-sonnet-5-6",
    "latest news",
  );
  assert.equal(anthropicCfg.webSearchActive, true);
  assert.ok(anthropicCfg.model);
  assert.equal(
    (anthropicCfg.tools?.web_search as any)?.id,
    "anthropic.web_search_20250305",
  );

  // OpenRouter smart :online routing
  assert.equal(
    shouldUseOpenRouterWebSearch("Tìm kiếm thông tin Công ty Long Đại Nam"),
    true,
  );
  assert.equal(shouldUseOpenRouterWebSearch("Giá vàng hôm nay bao nhiêu?"), true);
  assert.equal(shouldUseOpenRouterWebSearch("1 + 1 bằng mấy"), false);
  assert.equal(
    shouldUseOpenRouterWebSearch("Viết email xin nghỉ phép gửi sếp"),
    false,
  );
  assert.equal(
    shouldUseOpenRouterWebSearch("Giải thích React useEffect là gì"),
    false,
  );

  const orOnlineCfg = factory.resolveWebSearchConfig(
    "openrouter",
    "test-key",
    "google/gemini-3.5-flash-lite",
    "Thông tin công ty Long Đại Nam ở đâu?",
  );
  assert.equal(orOnlineCfg.webSearchActive, true);
  assert.equal(
    (orOnlineCfg.model as any).modelId,
    "google/gemini-3.5-flash-lite:online",
  );

  const orAlreadyOnlineCfg = factory.resolveWebSearchConfig(
    "openrouter",
    "test-key",
    "google/gemini-3.5-flash-lite:online",
    "1 + 1 bằng mấy",
  );
  assert.equal(orAlreadyOnlineCfg.webSearchActive, true);
  assert.equal(
    (orAlreadyOnlineCfg.model as any).modelId,
    "google/gemini-3.5-flash-lite:online",
  );

  const orPlainCfg = factory.resolveWebSearchConfig(
    "openrouter",
    "test-key",
    "google/gemini-3.5-flash-lite",
    "1 + 1 bằng mấy",
  );
  assert.equal(orPlainCfg.webSearchActive, false);
  assert.equal(
    (orPlainCfg.model as any).modelId,
    "google/gemini-3.5-flash-lite",
  );

  // 2. Citation extraction, deduplication, non-http filtering, fallback title & cap at 12
  const manyChunks = Array.from({ length: 15 }, (_, idx) => ({
    web: {
      uri: `https://example${idx}.com/page`,
      title: idx === 0 ? "" : `Page ${idx}`,
    },
  }));
  const extracted = collectSourceCitations({
    streamSources: [
      {
        type: "source",
        sourceType: "url",
        id: "s1",
        url: "https://longdainam.vn/gioi-thieu",
        title: "Công ty Long Đại Nam",
      },
      {
        type: "source",
        sourceType: "url",
        id: "s-bad-js",
        url: "javascript:alert(1)",
        title: "XSS",
      },
      {
        type: "source",
        sourceType: "url",
        id: "s-bad-file",
        url: "file:///etc/passwd",
        title: "Local file",
      },
    ],
    resultSources: [
      {
        sourceType: "url",
        url: "https://longdainam.vn/gioi-thieu",
        title: "Duplicate should dedupe",
      },
      {
        sourceType: "url",
        url: "https://www.masothue.com/company-ldn",
      },
    ],
    providerMetadata: {
      google: {
        groundingMetadata: {
          groundingChunks: manyChunks,
        },
      },
    },
  });
  assert.equal(extracted.length, 12, "Citations must be capped at 12");
  assert.equal(extracted[0].url, "https://longdainam.vn/gioi-thieu");
  assert.equal(extracted[0].title, "Công ty Long Đại Nam");
  assert.equal(extracted[1].url, "https://www.masothue.com/company-ldn");
  assert.equal(extracted[1].title, "masothue.com");
  assert.equal(extracted[2].title, "example0.com");
  assert.equal(
    extracted.some((s) => !s.url.startsWith("http")),
    false,
  );

  // extractSourcesFromToolEvents extracts persisted citations cleanly
  assert.deepEqual(
    extractSourcesFromToolEvents([
      {
        toolCallId: "web_search",
        toolName: "web_search",
        status: "done",
        summary: "1 nguồn web",
        sources: [
          { title: "Long Đại Nam", url: "https://longdainam.vn/" },
          { title: "Bad", url: "javascript:void(0)" },
        ],
      },
    ]),
    [{ title: "Long Đại Nam", url: "https://longdainam.vn/" }],
  );

  // 3. Automatic safe fallback when web search fails before streaming text (and NO retry on 401/429)
  const actor = { userId: 7, email: "bao@ldn.vn" };
  {
    const { prisma } = createInMemoryPrisma();
    const { mcpToolsService } = createMockMcpToolsService(prisma);
    const vault = new LlmKeyVaultService(prisma);
    const bridge = new McpBridgeService(mcpToolsService);
    const f = new ByokModelFactory();

    const failingWebSearchModel = new MockLanguageModelV4({
      provider: "google",
      modelId: "gemini-3.5-flash-lite",
      doStream: makeStreamResult([
        {
          type: "error",
          error: {
            name: "AI_APICallError",
            statusCode: 400,
            message: "Search grounding tool not supported for this model",
          },
        },
      ]),
    });
    const plainFallbackModel = new MockLanguageModelV4({
      provider: "google",
      modelId: "gemini-3.5-flash-lite",
      doStream: makeStreamResult([
        { type: "text-start", id: "fb-1" },
        { type: "text-delta", id: "fb-1", delta: "Trả lời fallback thành công." },
        { type: "text-end", id: "fb-1" },
        {
          type: "finish",
          finishReason: { unified: "stop", raw: undefined },
          usage: MOCK_USAGE,
        },
      ]),
    });

    f.resolveWebSearchConfig = (provider, apiKey, modelId, message) => {
      const real = ByokModelFactory.prototype.resolveWebSearchConfig.call(
        f,
        provider,
        apiKey,
        modelId,
        message,
      );
      return { ...real, model: failingWebSearchModel };
    };
    f.createModel = () => plainFallbackModel;

    const service = new ChatWorkspaceService(prisma, vault, f, bridge);
    const sse = createFakeSseResponse();
    await service.streamChat(
      actor,
      {
        message: "Tìm kiếm thông tin Công ty Long Đại Nam",
        provider: "google",
        model: "gemini-3.5-flash-lite",
        ephemeralApiKey: "AIzaSy-DoNotLogThisSecretKey",
        mcpEnabled: true,
        executionMode: "approve",
        language: "vi",
      },
      sse.res,
    );

    const events = parseSseEvents(sse.getBody());
    assert.equal(failingWebSearchModel.doStreamCalls.length, 1);
    assert.equal(plainFallbackModel.doStreamCalls.length, 1);
    assert.equal(
      !plainFallbackModel.doStreamCalls[0].tools ||
        plainFallbackModel.doStreamCalls[0].tools.length === 0,
      true,
      "Fallback retry must omit web search tools",
    );
    assert.equal(events.some((e) => e.event === "error"), false);
    assert.equal(
      events
        .filter((e) => e.event === "text_delta")
        .map((e) => e.data.delta)
        .join(""),
      "Trả lời fallback thành công.",
    );
  }

  // Must NOT swallow 401 INVALID_API_KEY or 429 RATE_LIMIT
  for (const [statusCode, expectedCode] of [
    [401, "INVALID_API_KEY"],
    [429, "RATE_LIMIT"],
  ] as const) {
    const { prisma } = createInMemoryPrisma();
    const { mcpToolsService } = createMockMcpToolsService(prisma);
    const vault = new LlmKeyVaultService(prisma);
    const bridge = new McpBridgeService(mcpToolsService);
    const f = new ByokModelFactory();

    let fallbackCalled = 0;
    const authFailModel = new MockLanguageModelV4({
      provider: "google",
      modelId: "gemini-3.5-flash-lite",
      doStream: async () =>
        makeStreamResult([
          {
            type: "error",
            error: {
              name: "AI_APICallError",
              statusCode,
              isRetryable: false,
              message: `Upstream HTTP ${statusCode}`,
            },
          },
        ]),
    });
    f.resolveWebSearchConfig = (provider, apiKey, modelId, message) => {
      const real = ByokModelFactory.prototype.resolveWebSearchConfig.call(
        f,
        provider,
        apiKey,
        modelId,
        message,
      );
      return { ...real, model: authFailModel };
    };
    f.createModel = () => {
      fallbackCalled++;
      return authFailModel;
    };

    const service = new ChatWorkspaceService(prisma, vault, f, bridge);
    const sse = createFakeSseResponse();
    await service.streamChat(
      actor,
      {
        message: "Tìm kiếm thông tin Công ty Long Đại Nam",
        provider: "google",
        model: "gemini-3.5-flash-lite",
        ephemeralApiKey: "bad-key",
        mcpEnabled: true,
        executionMode: "approve",
        language: "vi",
      },
      sse.res,
    );

    const events = parseSseEvents(sse.getBody());
    assert.equal(
      fallbackCalled,
      0,
      `HTTP ${statusCode} must NOT trigger web-search fallback`,
    );
    const errEvent = events.find((e) => e.event === "error");
    assert.ok(errEvent);
    assert.equal(errEvent.data.code, expectedCode);
  }

  // 4. End-to-end streamChat + event: sources + getThread message.sources persistence
  {
    const { prisma } = createInMemoryPrisma();
    const { mcpToolsService } = createMockMcpToolsService(prisma);
    const vault = new LlmKeyVaultService(prisma);
    const bridge = new McpBridgeService(mcpToolsService);
    let mcpOpenCalls = 0;
    const origOpen = bridge.openSession.bind(bridge);
    bridge.openSession = async (...args) => {
      mcpOpenCalls++;
      return origOpen(...args);
    };

    const groundedModel = new MockLanguageModelV4({
      provider: "google",
      modelId: "gemini-3.5-flash-lite",
      doStream: makeStreamResult([
        { type: "text-start", id: "g1" },
        {
          type: "text-delta",
          id: "g1",
          delta:
            "Công ty Xây dựng và Thiết kế Long Đại Nam hoạt động trong lĩnh vực thiết kế & thi công xây dựng.",
        },
        { type: "text-end", id: "g1" },
        {
          type: "source",
          sourceType: "url",
          id: "src-1",
          url: "https://longdainam.vn/gioi-thieu",
          title: "Long Đại Nam - Giới thiệu",
        },
        {
          type: "finish",
          finishReason: { unified: "stop", raw: undefined },
          usage: MOCK_USAGE,
          providerMetadata: {
            google: {
              groundingMetadata: {
                groundingChunks: [
                  {
                    web: {
                      uri: "https://longdainam.vn/gioi-thieu",
                      title: "Long Đại Nam - Giới thiệu",
                    },
                  },
                  {
                    web: {
                      uri: "https://masothue.com/long-dai-nam",
                      title: "Mã số thuế Long Đại Nam",
                    },
                  },
                ],
              },
            },
          },
        },
      ]),
    });

    const f = new ByokModelFactory();
    f.resolveWebSearchConfig = (provider, apiKey, modelId, message) => {
      const real = ByokModelFactory.prototype.resolveWebSearchConfig.call(
        f,
        provider,
        apiKey,
        modelId,
        message,
      );
      return { ...real, model: groundedModel };
    };

    const service = new ChatWorkspaceService(prisma, vault, f, bridge);
    const sse = createFakeSseResponse();
    await service.streamChat(
      actor,
      {
        message: "Tìm kiếm thông tin Công ty Xây dựng và Thiết kế Long Đại Nam",
        provider: "google",
        model: "gemini-3.5-flash-lite",
        ephemeralApiKey: "test-byok-key",
        mcpEnabled: true,
        executionMode: "approve",
        language: "vi",
      },
      sse.res,
    );

    assert.equal(mcpOpenCalls, 0, "McpBridgeService must NOT be invoked");
    assert.equal(
      (groundedModel.doStreamCalls[0].tools ?? []).some(
        (t) => t.type === "provider" && t.id === "google.google_search",
      ),
      true,
      "Native google_search must be attached",
    );

    const events = parseSseEvents(sse.getBody());
    const sourcesIdx = events.findIndex((e) => e.event === "sources");
    const doneIdx = events.findIndex((e) => e.event === "done");
    assert.ok(sourcesIdx >= 0, "event: sources must be emitted");
    assert.ok(doneIdx > sourcesIdx, "event: sources must precede event: done");
    assert.deepEqual(events[sourcesIdx].data.sources, [
      {
        title: "Long Đại Nam - Giới thiệu",
        url: "https://longdainam.vn/gioi-thieu",
      },
      {
        title: "Mã số thuế Long Đại Nam",
        url: "https://masothue.com/long-dai-nam",
      },
    ]);

    const threadId = events[doneIdx].data.threadId as number;
    const loadedThread = await service.getThread(actor.userId, threadId);
    const assistantMsg = loadedThread.messages.find(
      (m) => m.role === "assistant",
    );
    assert.ok(assistantMsg);
    assert.deepEqual(assistantMsg.sources, [
      {
        title: "Long Đại Nam - Giới thiệu",
        url: "https://longdainam.vn/gioi-thieu",
      },
      {
        title: "Mã số thuế Long Đại Nam",
        url: "https://masothue.com/long-dai-nam",
      },
    ]);
    const userMsg = loadedThread.messages.find((m) => m.role === "user");
    assert.deepEqual(userMsg?.sources, []);
  }

  // Safe DECRYPTION_FAILED UX: listProviderModels falls back to catalog with warning; streamChat emits SSE error.
  {
    const { prisma } = createInMemoryPrisma();
    const vault = new LlmKeyVaultService(prisma);
    const { mcpToolsService } = createMockMcpToolsService(prisma);
    const mcpBridge = new McpBridgeService(mcpToolsService);
    const service = new ChatWorkspaceService(
      prisma,
      vault,
      new ByokModelFactory(),
      mcpBridge,
    );

    await vault.saveKey(7, "google", "AIzaSyD-DecryptionTestKey-1234567890");
    process.env.LLM_KEY_ENCRYPTION_SECRET =
      "different-llm-key-encryption-secret-9876543210fedcba9876543210";
    try {
      const modelsRes = await service.listProviderModels(7, "google");
      assert.equal(modelsRes.source, "catalog");
      assert.ok(modelsRes.models.length > 0);
      assert.match(modelsRes.warning ?? "", /re-save|decrypt/i);

      const sse = createFakeSseResponse();
      await service.streamChat(
        { userId: 7, email: "bao@ldn.vn" },
        {
          message: "Hello",
          provider: "google",
          model: "gemini-3.5-flash-lite",
          language: "en",
        },
        sse.res,
      );
      const events = parseSseEvents(sse.getBody());
      const errEvt = events.find((e) => e.event === "error");
      assert.ok(errEvt, "Expected SSE error event on DECRYPTION_FAILED");
      assert.equal(errEvt.data.code, "DECRYPTION_FAILED");
      assert.match(String(errEvt.data.message), /re-save/i);
      assert.equal(
        String(errEvt.data.message).includes("Unsupported state"),
        false,
      );
    } finally {
      process.env.LLM_KEY_ENCRYPTION_SECRET = TEST_LLM_ENCRYPTION_SECRET;
    }
  }
}

void (async () => {
  await checkKeyVaultEncryptionAndMasking();
  await checkByokModelFactory();
  await checkMcpBridgeModesAndAudit();
  await checkApprovalsOwnershipConcurrencyAndSseMissingKey();
  await checkLiveModelDiscoveryAndUpstreamErrorFormatting();
  await checkSanitizedToolSchemasAndSystemPrompt();
  await checkDualModeEndToEndStreaming();
  await checkMcpIntentRouterAndNoToolFastPath();
  await checkAutoNativeWebSearchCitationsAndFallback();
  console.log("All Chat Workspace verification checks passed.");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
