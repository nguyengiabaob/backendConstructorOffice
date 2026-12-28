import assert from "node:assert/strict";
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  UnauthorizedException,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import type { JwtService } from "@nestjs/jwt";
import type { PrismaService } from "../../shared/Database/prisma.service";
import { ProjectServices } from "./project.service";

process.env.ACCESS_TOKEN_SECRET =
  "test-project-access-secret-0123456789abcdef0123456789abcdef";

async function checkCreateProject() {
  let saved: Record<string, unknown> | undefined;
  const prisma = {
    user: {
      findUnique: async () => ({ id: 7, isActive: true, role: "USER" }),
      findMany: async () => [],
    },
    project: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        saved = data;
        return { id: 1, ...data };
      },
    },
  } as unknown as PrismaService;
  const jwt = {
    verify: (token: string) =>
      token === "refresh-token"
        ? { sub: 7, typ: "refresh" }
        : { sub: 7, typ: "access" },
  } as unknown as JwtService;
  const service = new ProjectServices(prisma, jwt);

  await service.createProject(
    {
      name: " Central Park Residence ",
      projectCode: " BF-2026-001 ",
      location: "District 1, Ho Chi Minh City",
      progress: 10,
      budget: 2_500_000,
      expectedPersonnel: 25,
      imageUrl: "https://example.com/project.jpg",
    },
    "access-token",
  );

  assert.equal(saved?.name, "Central Park Residence");
  assert.equal(saved?.projectCode, "BF-2026-001");
  assert.equal(saved?.status, "PLANNING");
  assert.equal(saved?.createdBy, 7);
  await assert.rejects(
    service.createProject(
      {
        name: "Invalid project",
        projectCode: "INVALID",
        location: "Bangkok",
        progress: 101,
      },
      "access-token",
    ),
    BadRequestException,
  );
  await assert.rejects(
    service.createProject(
      {
        name: "Wrong Token Type",
        projectCode: "BF-2026-002",
        location: "Bangkok",
      },
      "refresh-token",
    ),
    UnauthorizedException,
  );
  (prisma as any).user.findUnique = async () => ({ isActive: false });
  await assert.rejects(
    service.createProject(
      {
        name: "Inactive Actor",
        projectCode: "BF-2026-003",
        location: "Bangkok",
      },
      "access-token",
    ),
    UnauthorizedException,
  );
}

async function checkGetProjects() {
  const project = {
    id: 7,
    name: "Central Park Residence",
    projectCode: "BF-2026-001",
    location: "Bangkok",
    status: "PLANNING",
    progress: 0,
    budget: new Prisma.Decimal("2500.50"),
    contractValue: null,
    contractValueVat: null,
    contractValueGross: null,
    currency: "VND",
    expectedPersonnel: 25,
    imageUrl: null,
    description: "Main tower",
    startDate: null,
    plannedEndDate: null,
    createdBy: 7,
    modifiedBy: null,
    managerIds: [1],
    participantIds: [2],
    memberRoles: {},
  };
  let rows = [project];
  let expectedWhere: Prisma.ProjectWhereInput = { isDelete: false, id: { in: [7] } };
  let expectedSkip = 0;
  let expectedTake = 10;
  const prisma = {
    user: {
      findUnique: async () => ({ id: 7, isActive: true, role: "USER" }),
    },
    project: {
      findMany: async (args: Prisma.ProjectFindManyArgs) => {
        if (args.select && !("name" in args.select)) {
          return [{ id: 7, createdBy: 7, managerIds: [], participantIds: [] }];
        }
        assert.deepEqual(args.where, expectedWhere);
        assert.equal(args.skip, expectedSkip);
        assert.equal(args.take, expectedTake);
        assert.deepEqual(args.orderBy, { id: "desc" });
        assert.deepEqual(Object.keys(args.select ?? {}).sort(), Object.keys(project).sort());
        return rows;
      },
      count: async (args: Prisma.ProjectCountArgs) => {
        assert.deepEqual(args.where, expectedWhere);
        return rows.length;
      },
    },
  } as unknown as PrismaService;
  const service = new ProjectServices(prisma, {} as JwtService);

  const listRes = await service.getProjects("", 1, 10, 7);
  assert.equal(listRes.data[0].financialPermissions?.projectRole, "PM");
  assert.deepEqual(
    {
      ...listRes,
      data: listRes.data.map((d) => ({ ...d, financialPermissions: undefined })),
    },
    {
      data: [
        {
          ...project,
          budget: 2500.5,
          imageUrl: undefined,
          financialPermissions: undefined,
        },
      ],
      page: 1,
      pageSize: 10,
      total: 1,
      totalPages: 1,
    },
  );
  expectedWhere = {
    isDelete: false,
    id: { in: [7] },
    OR: [
      { name: { contains: "Park" } },
      { projectCode: { contains: "Park" } },
      { location: { contains: "Park" } },
    ],
  };
  expectedSkip = 2;
  expectedTake = 2;
  const result = await service.getProjects(" Park ", 2, 2, 7);
  assert.equal(result.page, 2);
  assert.equal(result.pageSize, 2);
  assert.equal(result.total, 1);
  assert.equal(result.totalPages, 1);
  rows = [];
  expectedWhere = { isDelete: false, id: { in: [7] } };
  expectedSkip = 0;
  expectedTake = 10;
  assert.deepEqual(await service.getProjects("   ", 1, 10, 7), {
    data: [], page: 1, pageSize: 10, total: 0, totalPages: 0,
  });
  for (const [page, pageSize] of [[0, 10], [1.5, 10], [1, 0], [1, 101], [NaN, 10]]) {
    await assert.rejects(service.getProjects("", page, pageSize, 7), BadRequestException);
  }
  await assert.rejects(service.getProjects([] as unknown as string, 1, 10, 7), BadRequestException);
}

async function checkGetProject() {
  const project = {
    id: 7,
    name: "Central Park Residence",
    projectCode: "BF-2026-001",
    location: "Bangkok",
    status: "PLANNING",
    progress: 0,
    budget: new Prisma.Decimal("2500.50"),
    contractValue: null,
    contractValueVat: null,
    contractValueGross: null,
    currency: "VND",
    expectedPersonnel: 25,
    imageUrl: null,
    description: "Main tower",
    startDate: null,
    plannedEndDate: null,
    createdBy: 7,
    modifiedBy: null,
    managerIds: [1],
    participantIds: [2],
    memberRoles: {},
  };
  let found: typeof project | null = project;
  let queries = 0;
  const prisma = {
    user: {
      findUnique: async () => ({ id: 7, isActive: true, role: "USER" }),
    },
    project: {
      findUnique: async (args: Prisma.ProjectFindUniqueArgs) => {
        if (args.select && !("name" in args.select)) {
          return found ? { id: 7, createdBy: 7, managerIds: [], participantIds: [] } : null;
        }
        queries++;
        assert.deepEqual(args.where, { id: 7, isDelete: false });
        assert.deepEqual(Object.keys(args.select ?? {}).sort(), Object.keys(project).sort());
        return found;
      },
    },
  } as unknown as PrismaService;
  const service = new ProjectServices(prisma, {} as JwtService);

  const got = await service.getProject(7, 7);
  assert.equal(got.financialPermissions?.projectRole, "PM");
  assert.deepEqual(
    { ...got, financialPermissions: undefined },
    {
      ...project,
      budget: 2500.5,
      imageUrl: undefined,
      financialPermissions: undefined,
    },
  );
  found = null;
  await assert.rejects(service.getProject(7, 7), NotFoundException);
  for (const id of [0, -1, 1.5, NaN, Infinity]) {
    await assert.rejects(service.getProject(id, 7), BadRequestException);
  }
  assert.equal(queries, 1);
}

async function checkUpdateProject() {
  let saved: Prisma.ProjectUpdateArgs | undefined;
  let failure: Error | undefined;
  const prisma = {
    user: {
      findUnique: async () => ({ id: 7, isActive: true, role: "USER" }),
    },
    project: {
      findUnique: async () => ({ id: 7, createdBy: 7, managerIds: [], participantIds: [] }),
      update: async (args: Prisma.ProjectUpdateArgs) => {
        saved = args;
        if (failure) throw failure;
        return { id: 7, ...args.data };
      },
    },
  } as unknown as PrismaService;
  const service = new ProjectServices(prisma, {} as JwtService);
  const data = { name: " Updated ", projectCode: " CODE ", location: " Bangkok " };
  const result = await service.updateProject(7, data, 7);
  assert.equal(result.id, 7);
  assert.deepEqual(saved?.where, { id: 7, isDelete: false });
  assert.equal(saved?.data.name, "Updated");
  assert.equal(saved?.data.projectCode, "CODE");
  assert.equal(saved?.data.location, "Bangkok");
  assert.equal(saved?.data.modifiedBy, 7);
  for (const key of ["status", "progress", "budget", "expectedPersonnel", "imageUrl"] as const) {
    assert.equal(saved?.data[key], undefined);
  }
  await service.updateProject(7, {
    ...data, status: "ACTIVE", progress: 0, budget: 0, expectedPersonnel: 1, imageUrl: "",
  }, 7);
  assert.equal(saved?.data.progress, 0);
  assert.equal(saved?.data.budget, 0);
  assert.equal(saved?.data.imageUrl, null);
  await assert.rejects(service.updateProject(0, data, 7), BadRequestException);
  await assert.rejects(service.updateProject(7, { ...data, name: " " }, 7), BadRequestException);
  await assert.rejects(service.updateProject(7, { ...data, progress: 101 }, 7), BadRequestException);
  await assert.rejects(service.updateProject(7, { ...data, imageUrl: "invalid" }, 7), BadRequestException);
  for (const [code, exception] of [["P2025", NotFoundException], ["P2002", ConflictException]] as const) {
    failure = new Prisma.PrismaClientKnownRequestError("Update failed", { code, clientVersion: "5.22.0" });
    await assert.rejects(service.updateProject(7, data, 7), exception);
  }
  failure = new Error("Database unavailable");
  await assert.rejects(service.updateProject(7, data, 7), failure);
}

async function checkDeleteProject() {
  let deleted = false;
  let queries = 0;
  let failure: Error | undefined;
  const prisma = {
    user: {
      findUnique: async () => ({ id: 7, isActive: true, role: "USER" }),
    },
    project: {
      findUnique: async () => ({ id: 7, createdBy: 7, managerIds: [], participantIds: [] }),
      update: async (args: Prisma.ProjectUpdateArgs) => {
        queries++;
        assert.deepEqual(args.where, { id: 7, isDelete: false });
        assert.deepEqual(args.data, { isDelete: true });
        if (failure) throw failure;
        if (deleted) {
          throw new Prisma.PrismaClientKnownRequestError("Not found", {
            code: "P2025", clientVersion: "5.22.0",
          });
        }
        deleted = true;
        return { id: 7, isDelete: true };
      },
    },
  } as unknown as PrismaService;
  const service = new ProjectServices(prisma, {} as JwtService);
  assert.equal(await service.deleteProject("7", 7), undefined);
  assert.equal(deleted, true);
  await assert.rejects(service.deleteProject("7", 7), NotFoundException);
  for (const id of ["", " ", "0", "-1", "1.5", "abc", "1e2", "9007199254740992"]) {
    await assert.rejects(service.deleteProject(id, 7), BadRequestException);
  }
  assert.equal(queries, 2);
  failure = new Error("Database unavailable");
  await assert.rejects(service.deleteProject("7", 7), failure);
}

async function checkListUsersAndPermissions() {
  let lastUserQuery: any;
  let lastUpdateArgs: any;
  const prisma = {
    user: {
      findUnique: async ({ where }: any) => {
        if (where.id === 7) return { id: 7, isActive: true, role: "USER" };
        if (where.id === 9) return { id: 9, isActive: true, role: "USER" };
        return null;
      },
      findMany: async (args: any) => {
        lastUserQuery = args;
        return [{ id: 7, name: "Bao", email: "bao@ldn.vn", role: "USER" }];
      },
    },
    project: {
      findUnique: async () => ({
        id: 1,
        createdBy: 7,
        managerIds: [],
        participantIds: [9],
      }),
      update: async (args: any) => {
        lastUpdateArgs = args;
        return {
          id: 1,
          name: "Tower",
          projectCode: "T-01",
          location: "HCMC",
          status: "PLANNING",
          progress: 0,
          budget: new Prisma.Decimal("0"),
          contractValue: null,
          currency: "VND",
          expectedPersonnel: 1,
          imageUrl: null,
          description: null,
          startDate: null,
          plannedEndDate: null,
          createdBy: 7,
          modifiedBy: args.data.modifiedBy,
          managerIds: args.data.managerIds ?? [],
          participantIds: args.data.participantIds ?? [],
        };
      },
    },
  } as unknown as PrismaService;
  const service = new ProjectServices(prisma, {} as JwtService);

  const usersResp = await service.listActiveUsers("bao", 7);
  assert.deepEqual(usersResp, {
    data: [{ id: 7, name: "Bao", email: "bao@ldn.vn", role: "USER" }],
  });
  assert.equal(lastUserQuery.where.isActive, true);
  assert.equal(lastUserQuery.take, 20);
  assert.deepEqual(lastUserQuery.select, {
    id: true,
    name: true,
    email: true,
  });

  // Participant (9) cannot update permissions
  await assert.rejects(
    service.updateProjectPermissions(1, { participantIds: [9] }, 9),
    /permission/,
  );
  // Missing both fields fails with BadRequestException
  await assert.rejects(
    service.updateProjectPermissions(1, {}, 7),
    BadRequestException,
  );
  // Owner (7) updates permissions cleanly without name/projectCode/location
  const permUpdated = await service.updateProjectPermissions(
    1,
    { managerIds: [7], participantIds: [9] },
    7,
  );
  assert.equal(permUpdated.modifiedBy, 7);
  assert.deepEqual(lastUpdateArgs.data, {
    managerIds: [7],
    participantIds: [9],
    modifiedBy: 7,
  });
}

void Promise.all([checkCreateProject(), checkGetProjects(), checkGetProject(), checkUpdateProject(), checkDeleteProject(), checkListUsersAndPermissions()]);
