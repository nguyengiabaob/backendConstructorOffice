import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
  UnauthorizedException,
} from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../../shared/Database/prisma.service";
import { getAccessTokenSecret } from "../config/secrets";
import {
  CreateProjectData,
  IprojectService,
  ProjectData,
  ProjectListData,
  ProjectUserOption,
  UpdateProjectPermissionsData,
} from "../IService/IProjectService";
import { ResourceAuthzService } from "./Auth/resource-authz.service";
import { NotificationService } from "./Notification/notification.service";
import { parseOptionalDate } from "./Project/project-overview.service";
import {
  PROJECT_PROFILE_CODES,
  PROJECT_PROFILE_PRESETS,
} from "./Project/project-quotation.presets";
import type { ProjectProfileCode } from "../IService/IProjectQuotationService";

@Injectable()
export class ProjectServices implements IprojectService {
  private readonly authz: ResourceAuthzService;

  constructor(
    private prisma: PrismaService,
    private jwt: JwtService,
    @Optional() authz?: ResourceAuthzService,
    @Optional() private readonly notifications?: NotificationService,
  ) {
    this.authz = authz ?? new ResourceAuthzService(prisma);
  }

  private async validateMemberIds(
    ids: number[] | undefined,
    label: string,
  ): Promise<number[] | undefined> {
    if (ids === undefined) return undefined;
    if (!Array.isArray(ids)) {
      throw new BadRequestException(`${label} must be an array of user IDs`);
    }
    const unique = Array.from(new Set(ids));
    for (const id of unique) {
      if (!Number.isSafeInteger(id) || id < 1 || id > 2147483647) {
        throw new BadRequestException(`${label} must contain positive integer user IDs`);
      }
    }
    if (unique.length > 0) {
      const existing = await this.prisma.user.findMany({
        where: { id: { in: unique } },
        select: { id: true },
      });
      if (existing.length !== unique.length) {
        throw new BadRequestException(`One or more ${label} do not exist`);
      }
    }
    return unique;
  }

  public async listActiveUsers(
    search = "",
    actorUserId?: number,
  ): Promise<{ data: ProjectUserOption[] }> {
    const actor = await this.authz.loadActor(actorUserId);
    if (typeof search !== "string") {
      throw new BadRequestException("Search must be a string");
    }
    const term = search.trim();

    if (actor.role === "ADMIN") {
      const users = await this.prisma.user.findMany({
        where: {
          isActive: true,
          ...(term
            ? {
                OR: [
                  { name: { contains: term } },
                  { email: { contains: term } },
                ],
              }
            : {}),
        },
        take: 50,
        orderBy: { id: "asc" },
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
        },
      });
      return { data: users };
    }

    // Non-admin: blank or <2 char queries return only self + project co-members; role is never exposed.
    if (term.length < 2) {
      const coMemberIds = await this.authz.getCoMemberUserIds(actor);
      const users = await this.prisma.user.findMany({
        where: {
          isActive: true,
          id: { in: coMemberIds },
          ...(term
            ? {
                OR: [
                  { name: { contains: term } },
                  { email: { contains: term } },
                ],
              }
            : {}),
        },
        take: 20,
        orderBy: { id: "asc" },
        select: {
          id: true,
          name: true,
          email: true,
        },
      });
      return { data: users };
    }

    const users = await this.prisma.user.findMany({
      where: {
        isActive: true,
        OR: [
          { name: { contains: term } },
          { email: { contains: term } },
        ],
      },
      take: 20,
      orderBy: { id: "asc" },
      select: {
        id: true,
        name: true,
        email: true,
      },
    });
    return { data: users };
  }

  public async getProjects(
    search = "",
    page = 1,
    pageSize = 10,
    actorUserId?: number,
  ): Promise<ProjectListData> {
    const actor = await this.authz.loadActor(actorUserId);
    if (typeof search !== "string") {
      throw new BadRequestException("Search must be a string");
    }
    if (
      !Number.isSafeInteger(page) ||
      page < 1 ||
      !Number.isSafeInteger(pageSize) ||
      pageSize < 1 ||
      pageSize > 100 ||
      !Number.isSafeInteger((page - 1) * pageSize)
    ) {
      throw new BadRequestException(
        "Page must be a positive integer and pageSize must be from 1 to 100",
      );
    }

    const accessFilter = await this.authz.getProjectAccessFilter(actor);
    const term = search.trim();
    const where: Prisma.ProjectWhereInput = {
      ...accessFilter,
      ...(term
        ? {
            OR: [
              { name: { contains: term } },
              { projectCode: { contains: term } },
              { location: { contains: term } },
            ],
          }
        : {}),
    };
    const [projects, total] = await Promise.all([
      this.prisma.project.findMany({
        where,
        skip: (page - 1) * pageSize,
        take: pageSize,
        orderBy: { id: "desc" },
        select: {
          id: true,
          name: true,
          projectCode: true,
          location: true,
          status: true,
          progress: true,
          budget: true,
          contractValue: true,
          currency: true,
          expectedPersonnel: true,
          imageUrl: true,
          description: true,
          startDate: true,
          plannedEndDate: true,
          createdBy: true,
          modifiedBy: true,
          managerIds: true,
          participantIds: true,
        },
      }),
      this.prisma.project.count({ where }),
    ]);

    return {
      data: projects.map((project) => ({
        ...project,
        budget: project.budget.toNumber(),
        contractValue:
          project.contractValue != null ? Number(project.contractValue) : null,
        currency: project.currency ?? "VND",
        imageUrl: project.imageUrl ?? undefined,
        startDate: project.startDate?.toISOString() ?? null,
        plannedEndDate: project.plannedEndDate?.toISOString() ?? null,
      })),
      page,
      pageSize,
      total,
      totalPages: Math.ceil(total / pageSize),
    };
  }

  public async getProject(
    id: number,
    actorUserId?: number,
  ): Promise<ProjectData> {
    const actor = await this.authz.loadActor(actorUserId);
    if (!Number.isSafeInteger(id) || id < 1) {
      throw new BadRequestException("Project ID must be a positive integer");
    }

    await this.authz.assertProjectAccess(actor, id, "read");

    const project = await this.prisma.project.findUnique({
      where: { id, isDelete: false },
      select: {
        id: true,
        name: true,
        projectCode: true,
        location: true,
        status: true,
        progress: true,
        budget: true,
        contractValue: true,
        currency: true,
        expectedPersonnel: true,
        imageUrl: true,
        description: true,
        startDate: true,
        plannedEndDate: true,
        createdBy: true,
        modifiedBy: true,
        managerIds: true,
        participantIds: true,
      },
    });

    if (!project) {
      throw new NotFoundException("Project not found");
    }

    return {
      ...project,
      budget: project.budget.toNumber(),
      contractValue:
        project.contractValue != null ? Number(project.contractValue) : null,
      currency: project.currency ?? "VND",
      imageUrl: project.imageUrl ?? undefined,
      startDate: project.startDate?.toISOString() ?? null,
      plannedEndDate: project.plannedEndDate?.toISOString() ?? null,
    };
  }

  private normalizeProjectData(data: CreateProjectData) {
    if (
      !data ||
      typeof data.name !== "string" ||
      typeof data.projectCode !== "string" ||
      typeof data.location !== "string" ||
      (data.status !== undefined && typeof data.status !== "string") ||
      (data.imageUrl !== undefined && typeof data.imageUrl !== "string") ||
      (data.description !== undefined &&
        data.description !== null &&
        typeof data.description !== "string")
    ) {
      throw new BadRequestException(
        "Project name, code and location are required",
      );
    }

    const name = data.name.trim();
    const projectCode = data.projectCode.trim();
    const location = data.location.trim();
    const status = data.status?.trim() || "PLANNING";
    const progress = Number(data.progress ?? 0);
    const budget = Number(data.budget ?? 0);
    const expectedPersonnel = Number(data.expectedPersonnel ?? 1);

    if (!name || !projectCode || !location) {
      throw new BadRequestException(
        "Project name, code and location are required",
      );
    }
    if (!Number.isInteger(progress) || progress < 0 || progress > 100) {
      throw new BadRequestException(
        "Progress must be an integer from 0 to 100",
      );
    }
    if (!Number.isFinite(budget) || budget < 0) {
      throw new BadRequestException("Budget must be a non-negative number");
    }
    let contractValue: number | null | undefined;
    if (data.contractValue !== undefined) {
      if (data.contractValue === null) {
        contractValue = null;
      } else {
        const parsedContract = Number(data.contractValue);
        if (!Number.isFinite(parsedContract) || parsedContract < 0) {
          throw new BadRequestException(
            "Contract value must be a non-negative number",
          );
        }
        contractValue = Math.round((parsedContract + Number.EPSILON) * 100) / 100;
      }
    }
    let currency: string | undefined;
    if (data.currency !== undefined) {
      if (
        typeof data.currency !== "string" ||
        !data.currency.trim() ||
        data.currency.trim().length > 10
      ) {
        throw new BadRequestException("Currency must be 1 to 10 characters");
      }
      currency = data.currency.trim().toUpperCase();
    }
    if (!Number.isInteger(expectedPersonnel) || expectedPersonnel < 1) {
      throw new BadRequestException(
        "Expected personnel must be a positive integer",
      );
    }
    if (data.imageUrl) {
      try {
        const protocol = new URL(data.imageUrl).protocol;
        if (protocol !== "http:" && protocol !== "https:") throw new Error();
      } catch {
        throw new BadRequestException("Image URL must be a valid http(s) URL");
      }
    }
    const startDate = parseOptionalDate(data.startDate, "startDate");
    const plannedEndDate = parseOptionalDate(
      data.plannedEndDate,
      "plannedEndDate",
    );
    return {
      name,
      projectCode,
      location,
      status,
      progress,
      budget,
      ...(contractValue !== undefined ? { contractValue } : {}),
      ...(currency !== undefined ? { currency } : {}),
      expectedPersonnel,
      imageUrl: data.imageUrl?.trim() || null,
      ...(data.description !== undefined
        ? { description: data.description?.trim() || null }
        : {}),
      ...(data.startDate !== undefined ? { startDate } : {}),
      ...(data.plannedEndDate !== undefined ? { plannedEndDate } : {}),
    };
  }

  public async createProject(
    data: CreateProjectData,
    accessToken?: string,
    actorUserId?: number,
  ) {
    const projectData = this.normalizeProjectData(data);

    let createdBy: number;
    if (actorUserId !== undefined) {
      if (
        !Number.isSafeInteger(actorUserId) ||
        actorUserId < 1 ||
        actorUserId > 2147483647
      ) {
        throw new UnauthorizedException("Invalid actor user ID");
      }
      createdBy = actorUserId;
    } else {
      if (!accessToken) {
        throw new UnauthorizedException("Access token is required");
      }
      try {
        const payload = this.jwt.verify<{ sub: number; typ?: string }>(
          accessToken,
          { secret: getAccessTokenSecret() },
        );
        if (payload?.typ !== "access") throw new Error();
        createdBy = Number(payload.sub);
        if (!Number.isInteger(createdBy) || createdBy < 1) throw new Error();
      } catch {
        throw new UnauthorizedException("Invalid or expired access token");
      }
    }

    const actor = await this.authz.loadActor(createdBy);
    const managerIds = await this.validateMemberIds(data.managerIds, "managerIds");
    const participantIds = await this.validateMemberIds(data.participantIds, "participantIds");

    let profilePreset: (typeof PROJECT_PROFILE_PRESETS)[ProjectProfileCode] | undefined;
    if (data.profileCode !== undefined) {
      if (
        typeof data.profileCode !== "string" ||
        !PROJECT_PROFILE_CODES.includes(data.profileCode as ProjectProfileCode)
      ) {
        throw new BadRequestException("Invalid profileCode");
      }
      profilePreset =
        PROJECT_PROFILE_PRESETS[data.profileCode as ProjectProfileCode];
    }

    try {
      const created = await this.prisma.project.create({
        data: {
          ...projectData,
          ...(managerIds !== undefined ? { managerIds } : {}),
          ...(participantIds !== undefined ? { participantIds } : {}),
          ...(profilePreset
            ? { costConfig: { create: { ...profilePreset } } }
            : {}),
          createdBy: actor.userId,
        },
      });
      const initialMembers = [
        ...(managerIds ?? []),
        ...(participantIds ?? []),
      ];
      if (initialMembers.length > 0) {
        await this.notifications?.notifyUsers({
          userIds: initialMembers,
          actorId: actor.userId,
          type: "PROJECT_MEMBER_ADDED",
          title: `Added to project ${created.name}`,
          body: `${created.projectCode} - ${created.name}`,
          entityType: "PROJECT",
          entityId: created.id,
          linkUrl: `/projects/${created.id}`,
        });
      }
      return created;
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        throw new ConflictException("Project code already exists");
      }
      throw error;
    }
  }

  public async updateProject(
    id: number,
    data: CreateProjectData,
    actorUserId?: number,
  ) {
    const actor = await this.authz.loadActor(actorUserId);
    if (!Number.isSafeInteger(id) || id < 1) {
      throw new BadRequestException("Project ID must be a positive integer");
    }
    const projectData = this.normalizeProjectData(data);
    const prevProject = await this.authz.assertProjectAccess(actor, id, "manage");
    const managerIds = await this.validateMemberIds(data.managerIds, "managerIds");
    const participantIds = await this.validateMemberIds(data.participantIds, "participantIds");

    try {
      const updated = await this.prisma.project.update({
        where: { id, isDelete: false },
        data: {
          ...projectData,
          status: data.status === undefined ? undefined : projectData.status,
          progress: data.progress === undefined ? undefined : projectData.progress,
          budget: data.budget === undefined ? undefined : projectData.budget,
          expectedPersonnel: data.expectedPersonnel === undefined ? undefined : projectData.expectedPersonnel,
          imageUrl: data.imageUrl === undefined ? undefined : projectData.imageUrl,
          ...(managerIds !== undefined ? { managerIds } : {}),
          ...(participantIds !== undefined ? { participantIds } : {}),
          modifiedBy: actor.userId,
        },
      });
      await this.notifyAddedMembers(
        actor.userId,
        prevProject,
        updated,
        managerIds,
        participantIds,
      );
      return updated;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError) {
        if (error.code === "P2025") {
          throw new NotFoundException("Project not found");
        }
        if (error.code === "P2002") {
          throw new ConflictException("Project code already exists");
        }
      }
      throw error;
    }
  }

  private async notifyAddedMembers(
    actorUserId: number,
    prevProject: { managerIds?: unknown; participantIds?: unknown },
    updated: { id: number; name: string; projectCode: string },
    nextManagers: number[] | undefined,
    nextParticipants: number[] | undefined,
  ): Promise<void> {
    if (!this.notifications || (nextManagers === undefined && nextParticipants === undefined)) {
      return;
    }
    const prevSet = new Set([
      ...this.authz.parseMemberIds(prevProject.managerIds),
      ...this.authz.parseMemberIds(prevProject.participantIds),
    ]);
    const added = [
      ...(nextManagers ?? []),
      ...(nextParticipants ?? []),
    ].filter((uid) => !prevSet.has(uid));
    if (added.length > 0) {
      await this.notifications.notifyUsers({
        userIds: added,
        actorId: actorUserId,
        type: "PROJECT_MEMBER_ADDED",
        title: `Added to project ${updated.name}`,
        body: `${updated.projectCode} - ${updated.name}`,
        entityType: "PROJECT",
        entityId: updated.id,
        linkUrl: `/projects/${updated.id}`,
      });
    }
  }

  public async updateProjectPermissions(
    id: number,
    data: UpdateProjectPermissionsData,
    actorUserId?: number,
  ): Promise<ProjectData> {
    const actor = await this.authz.loadActor(actorUserId);
    if (!Number.isSafeInteger(id) || id < 1) {
      throw new BadRequestException("Project ID must be a positive integer");
    }
    if (
      !data ||
      typeof data !== "object" ||
      (data.managerIds === undefined && data.participantIds === undefined)
    ) {
      throw new BadRequestException(
        "At least one of managerIds or participantIds is required",
      );
    }
    const prevProject = await this.authz.assertProjectAccess(actor, id, "manage");
    const managerIds = await this.validateMemberIds(
      data.managerIds,
      "managerIds",
    );
    const participantIds = await this.validateMemberIds(
      data.participantIds,
      "participantIds",
    );

    try {
      const updated = await this.prisma.project.update({
        where: { id, isDelete: false },
        data: {
          ...(managerIds !== undefined ? { managerIds } : {}),
          ...(participantIds !== undefined ? { participantIds } : {}),
          modifiedBy: actor.userId,
        },
        select: {
          id: true,
          name: true,
          projectCode: true,
          location: true,
          status: true,
          progress: true,
          budget: true,
          contractValue: true,
          currency: true,
          expectedPersonnel: true,
          imageUrl: true,
          description: true,
          startDate: true,
          plannedEndDate: true,
          createdBy: true,
          modifiedBy: true,
          managerIds: true,
          participantIds: true,
        },
      });
      await this.notifyAddedMembers(
        actor.userId,
        prevProject,
        updated,
        managerIds,
        participantIds,
      );
      return {
        ...updated,
        budget: updated.budget.toNumber(),
        contractValue:
          updated.contractValue != null ? Number(updated.contractValue) : null,
        currency: updated.currency ?? "VND",
        imageUrl: updated.imageUrl ?? undefined,
        startDate: updated.startDate?.toISOString() ?? null,
        plannedEndDate: updated.plannedEndDate?.toISOString() ?? null,
      };
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2025"
      ) {
        throw new NotFoundException("Project not found");
      }
      throw error;
    }
  }

  public async deleteProject(id: string, actorUserId?: number): Promise<void> {
    const actor = await this.authz.loadActor(actorUserId);
    const projectId = Number(id);
    if (typeof id !== "string" || !/^\d+$/.test(id) ||
        !Number.isSafeInteger(projectId) || projectId < 1) {
      throw new BadRequestException("Project ID must be a positive integer");
    }
    await this.authz.assertProjectAccess(actor, projectId, "manage");

    try {
      await this.prisma.project.update({
        where: { id: projectId, isDelete: false },
        data: { isDelete: true },
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") {
        throw new NotFoundException("Project not found");
      }
      throw error;
    }
  }
}
