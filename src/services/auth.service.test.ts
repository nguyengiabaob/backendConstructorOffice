import assert from "node:assert/strict";
import { BadRequestException, UnauthorizedException } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import * as bcrypt from "bcrypt";
import type { Request, Response } from "express";
import type { PrismaService } from "../../shared/Database/prisma.service";
import { OAuth2Client } from "google-auth-library";
import { validateRequiredSecrets } from "../config/secrets";
import { authController } from "../controllers/auth.controller";
import { GuardMiddleware } from "../middlewares/guard.middleware";
import { McpAuthService } from "./MCP/mcp-auth.service";
import { RateLimitService } from "./RateLimit/rate-limit.service";
import { authServices, hashRefreshToken } from "./auth.service";

const TEST_ACCESS_SECRET =
  "test-auth-access-secret-0123456789abcdef0123456789abcdef0123";
const TEST_REFRESH_SECRET =
  "test-auth-refresh-secret-fedcba9876543210fedcba9876543210fed";
const TEST_LLM_SECRET =
  "test-auth-llm-secret-abcdef0123456789abcdef0123456789abcdef0";

function setValidSecrets() {
  process.env.ACCESS_TOKEN_SECRET = TEST_ACCESS_SECRET;
  process.env.REFRESH_TOKEN_SECRET = TEST_REFRESH_SECRET;
  process.env.LLM_KEY_ENCRYPTION_SECRET = TEST_LLM_SECRET;
}

interface StoredUser {
  id: number;
  name: string;
  email: string;
  password: string | null;
  ssoId?: string | null;
  verificationToken: string | null;
  setupTokenExpires?: number | bigint | null;
  isActive: boolean | null;
}

interface StoredSession {
  id: string;
  userId: number;
  refreshToken: string;
  userAgent?: string;
  ip?: string;
  expiredAt: Date;
}

function createAuthHarness() {
  const users = new Map<number, StoredUser>([
    [
      7,
      {
        id: 7,
        name: "Bao",
        email: "bao@ldn.vn",
        password: "hashed-password",
        verificationToken: null,
        isActive: true,
      },
    ],
    [
      8,
      {
        id: 8,
        name: "Disabled",
        email: "disabled@ldn.vn",
        password: "hashed-password",
        verificationToken: null,
        isActive: false,
      },
    ],
    [
      9,
      {
        id: 9,
        name: "Pending",
        email: "pending@ldn.vn",
        password: null,
        verificationToken: "tok",
        isActive: null,
      },
    ],
  ]);

  const sessions = new Map<string, StoredSession>();

  const prisma = {
    user: {
      findUnique: async ({
        where,
      }: {
        where: { id?: number; ssoId?: string };
      }) => {
        if (where.id !== undefined) return users.get(where.id) ?? null;
        if (where.ssoId !== undefined) {
          return (
            Array.from(users.values()).find((u) => u.ssoId === where.ssoId) ??
            null
          );
        }
        return null;
      },
      findFirst: async ({
        where,
      }: {
        where: { id?: number; email?: string; verificationToken?: string };
      }) => {
        if (where.id !== undefined) return users.get(where.id) ?? null;
        if (where.email !== undefined) {
          return (
            Array.from(users.values()).find((u) => u.email === where.email) ??
            null
          );
        }
        if (where.verificationToken !== undefined) {
          return (
            Array.from(users.values()).find(
              (u) => u.verificationToken === where.verificationToken,
            ) ?? null
          );
        }
        return null;
      },
      update: async ({
        where,
        data,
      }: {
        where: { id: number };
        data: Partial<StoredUser>;
      }) => {
        const u = users.get(where.id)!;
        Object.assign(u, data);
        return u;
      },
      create: async ({ data }: { data: Omit<StoredUser, "id"> }) => {
        const id = Math.max(...users.keys()) + 1;
        const rec: StoredUser = { id, ...data };
        users.set(id, rec);
        return rec;
      },
    },
    session: {
      create: async ({ data }: { data: StoredSession }) => {
        const rec = { ...data };
        sessions.set(rec.id, rec);
        return rec;
      },
      findUnique: async ({ where }: { where: { id: string } }) => {
        const s = sessions.get(where.id);
        if (!s) return null;
        const u = users.get(s.userId);
        return { ...s, user: u ? { isActive: u.isActive } : null };
      },
      findFirst: async ({
        where,
      }: {
        where: { refreshToken?: string };
      }) => {
        return (
          Array.from(sessions.values()).find(
            (s) => s.refreshToken === where.refreshToken,
          ) ?? null
        );
      },
      update: async ({
        where,
        data,
      }: {
        where: { id: string };
        data: Partial<StoredSession>;
      }) => {
        const s = sessions.get(where.id)!;
        Object.assign(s, data);
        return s;
      },
      deleteMany: async ({
        where,
      }: {
        where: { refreshToken?: string };
      }) => {
        let count = 0;
        for (const [id, s] of sessions.entries()) {
          if (s.refreshToken === where.refreshToken) {
            sessions.delete(id);
            count++;
          }
        }
        return { count };
      },
    },
  } as unknown as PrismaService;

  const jwtService = new JwtService({
    secret: TEST_ACCESS_SECRET,
    signOptions: { expiresIn: "15m" },
  });
  const auth = new authServices(prisma, jwtService);
  const guard = new GuardMiddleware(prisma);
  return { prisma, users, sessions, jwtService, auth, guard };
}

function makeFakeRes() {
  let statusCode = 200;
  let body: unknown;
  const headers: Record<string, string> = {};
  const res = {
    setHeader(name: string, value: string | number) {
      headers[name.toLowerCase()] = String(value);
      return this;
    },
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(payload: unknown) {
      body = payload;
      return this;
    },
  } as unknown as Response;
  return {
    res,
    getStatus: () => statusCode,
    getBody: () => body as Record<string, unknown>,
    getHeader: (name: string) => headers[name.toLowerCase()],
  };
}

function checkFailFastSecrets() {
  setValidSecrets();
  assert.doesNotThrow(() => validateRequiredSecrets());

  process.env.ACCESS_TOKEN_SECRET = "";
  assert.throws(() => validateRequiredSecrets(), /ACCESS_TOKEN_SECRET/);

  setValidSecrets();
  process.env.REFRESH_TOKEN_SECRET = "too-short";
  assert.throws(() => validateRequiredSecrets(), /at least 32 characters/);

  setValidSecrets();
  process.env.REFRESH_TOKEN_SECRET = TEST_ACCESS_SECRET;
  assert.throws(() => validateRequiredSecrets(), /must be different/);

  setValidSecrets();
  process.env.LLM_KEY_ENCRYPTION_SECRET = "   ";
  assert.throws(() => validateRequiredSecrets(), /LLM_KEY_ENCRYPTION_SECRET/);

  setValidSecrets();
}

async function checkRefreshRotationAndAuthHardening() {
  setValidSecrets();
  const { users, sessions, jwtService, auth, guard } = createAuthHarness();

  // Create a session just like login does
  const sid = "session-uuid-1";
  const initial = auth.generateTokens(users.get(7)!, sid);
  const initialHash = hashRefreshToken(initial.refreshToken);
  assert.equal(initialHash.length, 64);
  assert.notEqual(initialHash, initial.refreshToken);

  sessions.set(sid, {
    id: sid,
    userId: 7,
    refreshToken: initialHash,
    expiredAt: new Date(Date.now() + 7 * 86400000),
  });

  // Verify default signOptions (15m) applies and explicit expiresIn (7d) overrides it
  const defaultSigned = jwtService.verify<{ iat: number; exp: number }>(
    jwtService.sign({ sub: 7, typ: "access" }),
    { secret: TEST_ACCESS_SECRET },
  );
  assert.equal(defaultSigned.exp - defaultSigned.iat, 15 * 60);

  // Verify access and refresh tokens are signed with distinct secrets, typ claims, and TTLs
  const decodedAccess = jwtService.verify<Record<string, unknown>>(
    initial.accessToken,
    { secret: TEST_ACCESS_SECRET },
  );
  assert.equal(decodedAccess.typ, "access");
  assert.equal(decodedAccess.sid, sid);
  assert.equal(
    Number(decodedAccess.exp) - Number(decodedAccess.iat),
    15 * 60,
  );
  assert.throws(() =>
    jwtService.verify(initial.refreshToken, { secret: TEST_ACCESS_SECRET }),
  );
  const decodedRefresh = jwtService.verify<Record<string, unknown>>(
    initial.refreshToken,
    { secret: TEST_REFRESH_SECRET },
  );
  assert.equal(decodedRefresh.typ, "refresh");
  assert.equal(decodedRefresh.sid, sid);
  assert.equal(
    Number(decodedRefresh.exp) - Number(decodedRefresh.iat),
    7 * 86400,
  );

  // Guard accepts valid access token with active session/user and rejects refresh token
  const makeGuardCtx = (token?: string) => {
    const req: any = {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    };
    return {
      req: req as Request,
      ctx: {
        switchToHttp: () => ({ getRequest: () => req }),
      } as any,
    };
  };

  const okGuard = makeGuardCtx(initial.accessToken);
  assert.equal(await guard.canActivate(okGuard.ctx), true);
  assert.equal((okGuard.req as any).user.sub, 7);

  await assert.rejects(
    guard.canActivate(makeGuardCtx(initial.refreshToken).ctx),
    UnauthorizedException,
  );

  // Refresh rotates refreshToken, persists SHA-256 hash, and invalidates old refreshToken
  const rotated = await auth.refresh(initial.refreshToken);
  assert.notEqual(rotated.refreshToken, initial.refreshToken);
  assert.equal(
    sessions.get(sid)!.refreshToken,
    hashRefreshToken(rotated.refreshToken),
  );
  assert.equal(sessions.get(sid)!.refreshToken.length, 64);

  // Reusing old refresh token throws UnauthorizedException (401), not plain Error
  await assert.rejects(
    auth.refresh(initial.refreshToken),
    UnauthorizedException,
  );

  // Refresh rejects expired session with 401
  sessions.get(sid)!.expiredAt = new Date(Date.now() - 1000);
  await assert.rejects(
    auth.refresh(rotated.refreshToken),
    UnauthorizedException,
  );
  sessions.get(sid)!.expiredAt = new Date(Date.now() + 7 * 86400000);

  // Refresh, checkAccessToken (non-expired branch), getCurrentUserLogin, and Guard reject inactive users
  users.get(7)!.isActive = false;
  await assert.rejects(
    auth.refresh(rotated.refreshToken),
    UnauthorizedException,
  );
  await assert.rejects(
    auth.checkAccessToken(rotated.accessToken, rotated.refreshToken),
    UnauthorizedException,
  );
  await assert.rejects(
    auth.getCurrentUserLogin(rotated.accessToken, makeFakeRes().res),
    UnauthorizedException,
  );
  await assert.rejects(
    guard.canActivate(makeGuardCtx(rotated.accessToken).ctx),
    UnauthorizedException,
  );

  // Also reject isActive === null
  users.get(7)!.isActive = null;
  await assert.rejects(
    auth.refresh(rotated.refreshToken),
    UnauthorizedException,
  );
  await assert.rejects(
    guard.canActivate(makeGuardCtx(rotated.accessToken).ctx),
    UnauthorizedException,
  );

  // Restore active user and check getCurrentUserLogin + checkAccessToken happy path & error paths
  users.get(7)!.isActive = true;
  const userRes = makeFakeRes();
  await auth.getCurrentUserLogin(rotated.accessToken, userRes.res);
  assert.equal(userRes.getStatus(), 200);
  assert.equal(userRes.getBody().email, "bao@ldn.vn");
  assert.equal("password" in userRes.getBody(), false);

  // Invalid / refresh token passed to getCurrentUserLogin throws 401
  await assert.rejects(
    auth.getCurrentUserLogin("invalid.jwt.token", makeFakeRes().res),
    UnauthorizedException,
  );
  await assert.rejects(
    auth.getCurrentUserLogin(rotated.refreshToken, makeFakeRes().res),
    UnauthorizedException,
  );

  // checkAccessToken valid non-expired branch returns current pair; swapped types fail with 401
  const checked = await auth.checkAccessToken(
    rotated.accessToken,
    rotated.refreshToken,
  );
  assert.deepEqual(checked, rotated);
  await assert.rejects(
    auth.checkAccessToken(rotated.refreshToken, rotated.refreshToken),
    UnauthorizedException,
  );

  // checkAccessToken expired accessToken branch rotates tokens and persists SHA-256 hash
  const expiredAccess = jwtService.sign(
    { sub: 7, email: "bao@ldn.vn", typ: "access", sid },
    { secret: TEST_ACCESS_SECRET, expiresIn: "-10s" },
  );
  const refreshedFromExpired = await auth.checkAccessToken(
    expiredAccess,
    rotated.refreshToken,
  );
  assert.notEqual(refreshedFromExpired.refreshToken, rotated.refreshToken);
  assert.equal(
    sessions.get(sid)!.refreshToken,
    hashRefreshToken(refreshedFromExpired.refreshToken),
  );

  // Logout deletes hashed session and immediately revokes access token via sid
  await auth.logout(refreshedFromExpired.refreshToken);
  assert.equal(sessions.size, 0);
  await assert.rejects(
    auth.refresh(refreshedFromExpired.refreshToken),
    UnauthorizedException,
  );
  await assert.rejects(
    guard.canActivate(makeGuardCtx(refreshedFromExpired.accessToken).ctx),
    UnauthorizedException,
  );
  await assert.rejects(
    auth.getCurrentUserLogin(
      refreshedFromExpired.accessToken,
      makeFakeRes().res,
    ),
    UnauthorizedException,
  );
}

async function checkDeletedAndRetiredUserGaps() {
  setValidSecrets();
  process.env.GOOGLE_CLIENT_ID = "test-google-client-id";
  const { prisma, users, sessions, jwtService, auth, guard } =
    createAuthHarness();
  const mcpAuth = new McpAuthService(prisma, jwtService);

  const originalVerifyIdToken = OAuth2Client.prototype.verifyIdToken;
  let mockPayload: Record<string, unknown> = {};
  (OAuth2Client.prototype as any).verifyIdToken = async () => ({
    getPayload: () => mockPayload,
  });

  try {
    const fakeReq = { headers: { "user-agent": "test" }, ip: "127.0.0.1" } as Request;

    // 1a. Google login rejects retired user matched by ssoId without reactivating
    users.get(8)!.ssoId = "google-sub-disabled";
    mockPayload = {
      sub: "google-sub-disabled",
      email: "disabled@ldn.vn",
      email_verified: true,
    };
    await assert.rejects(
      auth.loginWithGoogle("id-token", fakeReq, makeFakeRes().res),
      UnauthorizedException,
    );
    assert.equal(users.get(8)!.isActive, false);

    // 1b. Google login rejects retired user matched by email without reactivating or linking ssoId
    users.get(8)!.ssoId = null;
    await assert.rejects(
      auth.loginWithGoogle("id-token", fakeReq, makeFakeRes().res),
      UnauthorizedException,
    );
    assert.equal(users.get(8)!.isActive, false);
    assert.equal(users.get(8)!.ssoId, null);

    // 1c. Google login rejects deleted / unregistered user without auto-creating
    const countBefore = users.size;
    mockPayload = {
      sub: "google-sub-deleted",
      email: "deleted@ldn.vn",
      email_verified: true,
    };
    await assert.rejects(
      auth.loginWithGoogle("id-token", fakeReq, makeFakeRes().res),
      UnauthorizedException,
    );
    assert.equal(users.size, countBefore);

    // 1d. Google login links ssoId for active user matched by email and succeeds
    mockPayload = {
      sub: "google-sub-active",
      email: "bao@ldn.vn",
      email_verified: true,
    };
    const googleRes = makeFakeRes();
    await auth.loginWithGoogle("id-token", fakeReq, googleRes.res);
    assert.equal(googleRes.getStatus(), 200);
    assert.equal(users.get(7)!.ssoId, "google-sub-active");
    assert.ok(googleRes.getBody().accessToken);
  } finally {
    OAuth2Client.prototype.verifyIdToken = originalVerifyIdToken;
  }

  // 2a. forgetPassword rejects retired and deleted users without issuing a token
  await assert.rejects(
    auth.forgetPassword("disabled@ldn.vn", makeFakeRes().res),
    UnauthorizedException,
  );
  assert.equal(users.get(8)!.verificationToken, null);
  await assert.rejects(
    auth.forgetPassword("nonexistent@ldn.vn", makeFakeRes().res),
    UnauthorizedException,
  );

  // 2b. setupPassword refuses to reactivate a retired user who already has a password
  users.get(8)!.verificationToken = "stale-reset-token";
  users.get(8)!.setupTokenExpires = Date.now() + 60_000;
  await assert.rejects(
    auth.setupPassword("stale-reset-token", "NewPass123!", makeFakeRes().res),
    UnauthorizedException,
  );
  assert.equal(users.get(8)!.isActive, false);

  // 2c. setupPassword still allows initial setup for pending brand-new user (password === null)
  users.set(10, {
    id: 10,
    name: "New User",
    email: "new@ldn.vn",
    password: null,
    verificationToken: "initial-setup-token",
    setupTokenExpires: Date.now() + 60_000,
    isActive: false,
  });
  const setupRes = makeFakeRes();
  await auth.setupPassword("initial-setup-token", "FirstPass123!", setupRes.res);
  assert.equal(setupRes.getStatus(), 200);
  assert.equal(users.get(10)!.isActive, true);
  assert.equal(users.get(10)!.verificationToken, null);

  // 3. getCurrentUserLogin returns 401 (not 404) for deleted user with access token lacking sid
  const orphanNoSidAccess = jwtService.sign(
    { sub: 9999, email: "gone@ldn.vn", typ: "access" },
    { secret: TEST_ACCESS_SECRET, expiresIn: "15m" },
  );
  await assert.rejects(
    auth.getCurrentUserLogin(orphanNoSidAccess, makeFakeRes().res),
    UnauthorizedException,
  );

  // 4. GuardMiddleware and McpAuthService return 401 / null instead of 500 on orphan session lookup error
  const orphanSid = "orphan-session-id";
  sessions.set(orphanSid, {
    id: orphanSid,
    userId: 7,
    refreshToken: "hash",
    expiredAt: new Date(Date.now() + 86400000),
  });
  const sidToken = jwtService.sign(
    { sub: 7, email: "bao@ldn.vn", typ: "access", sid: orphanSid },
    { secret: TEST_ACCESS_SECRET, expiresIn: "15m" },
  );
  const originalFindUnique = prisma.session.findUnique;
  prisma.session.findUnique = (async () => {
    throw new Error("Inconsistent query result: Field user is required to return data, got null instead.");
  }) as any;
  try {
    await assert.rejects(
      guard.canActivate({
        switchToHttp: () => ({
          getRequest: () => ({ headers: { authorization: `Bearer ${sidToken}` } }),
        }),
      } as any),
      UnauthorizedException,
    );
    assert.equal(await mcpAuth.verifyBearerToken(sidToken), null);
  } finally {
    prisma.session.findUnique = originalFindUnique;
  }
}

async function checkLoginValidationEnumerationRateLimitAndBigInt() {
  setValidSecrets();
  const { prisma, users, jwtService, auth } = createAuthHarness();
  users.get(7)!.password = await bcrypt.hash("CorrectPass!23", 4);
  users.get(7)!.setupTokenExpires = BigInt(Date.now() + 60_000);
  users.get(8)!.password = await bcrypt.hash("CorrectPass!23", 4);

  const fakeReq = {
    ip: "127.0.0.1",
    headers: { "user-agent": "auth-test" },
  } as unknown as Request;

  // 1. Missing/non-string email or password throws 400 BEFORE querying Prisma (no undefined-filter match)
  let findFirstCalls = 0;
  const origFindFirst = prisma.user.findFirst;
  prisma.user.findFirst = (async (args: any) => {
    findFirstCalls++;
    return origFindFirst(args);
  }) as any;
  try {
    for (const [email, password] of [
      [undefined, "SomePass"],
      ["", "SomePass"],
      ["   ", "SomePass"],
      [123, "SomePass"],
      ["bao@ldn.vn", undefined],
      ["bao@ldn.vn", ""],
      ["bao@ldn.vn", 123],
      [undefined, undefined],
    ] as Array<[any, any]>) {
      await assert.rejects(
        auth.login(email, password, fakeReq, makeFakeRes().res),
        BadRequestException,
      );
    }
    await assert.rejects(
      auth.setupPassword(undefined as any, "NewPass123!", makeFakeRes().res),
      BadRequestException,
    );
    await assert.rejects(
      auth.setupPassword("tok", "" as any, makeFakeRes().res),
      BadRequestException,
    );
    await assert.rejects(
      auth.forgetPassword(undefined as any, makeFakeRes().res),
      BadRequestException,
    );
    assert.equal(findFirstCalls, 0);
  } finally {
    prisma.user.findFirst = origFindFirst;
  }

  // 2. Non-existent email, wrong password, and inactive user all return identical 401 Invalid email or password
  const errMissing = await auth
    .login("missing@ldn.vn", "WrongPass!23", fakeReq, makeFakeRes().res)
    .catch((e) => e);
  const errWrongPw = await auth
    .login("bao@ldn.vn", "WrongPass!23", fakeReq, makeFakeRes().res)
    .catch((e) => e);
  const errInactive = await auth
    .login("disabled@ldn.vn", "CorrectPass!23", fakeReq, makeFakeRes().res)
    .catch((e) => e);
  for (const err of [errMissing, errWrongPw, errInactive]) {
    assert.ok(err instanceof UnauthorizedException);
    assert.equal(err.message, "Invalid email or password");
  }

  // 3. Valid login succeeds (trimmed email) and returns tokens
  const okRes = makeFakeRes();
  await auth.login("  bao@ldn.vn  ", "CorrectPass!23", fakeReq, okRes.res);
  assert.equal(okRes.getStatus(), 200);
  assert.ok(okRes.getBody().accessToken);
  assert.ok(okRes.getBody().refreshToken);

  // 4. getCurrentUserLogin strips setupTokenExpires (BigInt) so JSON.stringify never fails
  const activeAccess = jwtService.sign(
    { sub: 7, email: "bao@ldn.vn", typ: "access" },
    { secret: TEST_ACCESS_SECRET, expiresIn: "15m" },
  );
  const meRes = makeFakeRes();
  await auth.getCurrentUserLogin(activeAccess, meRes.res);
  assert.equal(meRes.getStatus(), 200);
  assert.equal("setupTokenExpires" in meRes.getBody(), false);
  assert.equal("password" in meRes.getBody(), false);
  assert.equal("verificationToken" in meRes.getBody(), false);
  assert.doesNotThrow(() => JSON.stringify(meRes.getBody()));

  // 5. authController login handles undefined body safely (400) and enforces rate limit (429 + Retry-After)
  const prevLimit = process.env.AUTH_LOGIN_RATE_LIMIT;
  process.env.AUTH_LOGIN_RATE_LIMIT = "2";
  try {
    const controller = new authController(auth, new RateLimitService());
    await assert.rejects(
      controller.loginWithUsernameAndPassword(
        undefined,
        fakeReq,
        makeFakeRes().res,
      ),
      BadRequestException,
    );
    await assert.rejects(
      controller.loginWithUsernameAndPassword(
        { email: "bao@ldn.vn", password: "Wrong" },
        fakeReq,
        makeFakeRes().res,
      ),
      UnauthorizedException,
    );
    const blockedRes = makeFakeRes();
    await controller.loginWithUsernameAndPassword(
      { email: "bao@ldn.vn", password: "CorrectPass!23" },
      fakeReq,
      blockedRes.res,
    );
    assert.equal(blockedRes.getStatus(), 429);
    assert.equal(blockedRes.getBody().code, "RATE_LIMITED");
    assert.ok(Number(blockedRes.getHeader("retry-after")) >= 1);
  } finally {
    if (prevLimit === undefined) delete process.env.AUTH_LOGIN_RATE_LIMIT;
    else process.env.AUTH_LOGIN_RATE_LIMIT = prevLimit;
  }
}

void (async () => {
  checkFailFastSecrets();
  await checkRefreshRotationAndAuthHardening();
  await checkDeletedAndRetiredUserGaps();
  await checkLoginValidationEnumerationRateLimitAndBigInt();
  console.log("All Auth & Guard H-01 verification checks passed.");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
