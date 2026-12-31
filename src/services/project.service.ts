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
  UpdateProjectMemberRolesData,
  UpdateProjectPermissionsData,
} from "../IService/IProjectService";
import {
  ASSIGNABLE_PROJECT_ROLES,
  type AuthzActor,
  type ProjectFinancialRole,
  ResourceAuthzService,
} from "./Auth/resource-authz.service";
import { NotificationService } from "./Notification/notification.service";
import { writeFinancialAuditLog } from "./Project/financial-hardening.util";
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

  private async validateMemberRoles(
    raw: unknown,
  ): Promise<Record<string, ProjectFinancialRole> | undefined> {
    if (raw === undefined) return undefined;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new BadRequestException(
        "memberRoles must be an object mapping userId to role",
      );
    }
    const normalized: Record<string, ProjectFinancialRole> = {};
    const userIds: number[] = [];
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const trimmedKey = k.trim();
      if (!/^\d+$/.test(trimmedKey)) {
        throw new BadRequestException(
          `memberRoles key "${k}" must be a positive integer user ID`,
        );
      }
      const uid = Number(trimmedKey);
      if (!Number.isSafeInteger(uid) || uid < 1 || uid > 2147483647) {
        throw new BadRequestException(
          `memberRoles key "${k}" must be a positive integer user ID`,
        );
      }
      if (
        typeof v !== "string" ||
        !(ASSIGNABLE_PROJECT_ROLES as readonly string[]).includes(v)
      ) {
        throw new BadRequestException(
          `Invalid member role "${String(v)}". Allowed roles: ${ASSIGNABLE_PROJECT_ROLES.join(", ")}`,
        );
      }
      normalized[String(uid)] = v as ProjectFinancialRole;
      userIds.push(uid);
    }
    if (userIds.length > 0) {
      const existing = await this.prisma.user.findMany({
        where: { id: { in: userIds } },
        select: { id: true },
      });
      if (existing.length !== userIds.length) {
        throw new BadRequestException(
          "One or more user IDs in memberRoles do not exist",
        );
      }
    }
    return normalized;
  }

  private mapProjectRow(project: any, actor: AuthzActor): ProjectData {
    const financialPermissions = this.authz.getProjectFinancialPermissions(
      actor,
      project,
    );
    const base: ProjectData = {
      id: project.id,
      name: project.name,
      projectCode: project.projectCode,
      location: project.location,
      status: project.status,
      progress: project.progress,
      budget:
        typeof project.budget?.toNumber === "function"
          ? project.budget.toNumber()
          : Number(project.budget ?? 0),
      currency: project.currency ?? "VND",
      expectedPersonnel: project.expectedPersonnel,
      imageUrl: project.imageUrl ?? undefined,
      description: project.description,
      startDate: project.startDate
        ? new Date(project.startDate).toISOString()
        : null,
      plannedEndDate: project.plannedEndDate
        ? new Date(project.plannedEndDate).toISOString()
        : null,
      createdBy: project.createdBy,
      modifiedBy: project.modifiedBy,
      managerIds: project.managerIds,
      participantIds: project.participantIds,
      memberRoles: this.authz.parseMemberRoles(project.memberRoles),
      financialPermissions,
    };

    if (financialPermissions.canViewContractValue) {
      base.contractValue =
        project.contractValue != null ? Number(project.contractValue) : null;
      base.contractValueVat =
        project.contractValueVat != null
          ? Number(project.contractValueVat)
          : null;
      base.contractValueGross =
        project.contractValueGross != null
          ? Number(project.contractValueGross)
          : null;
    }

    return base;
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
          contractValueVat: true,
          contractValueGross: true,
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
          memberRoles: true,
        },
      }),
      this.prisma.project.count({ where }),
    ]);

    return {
      data: projects.map((project) => this.mapProjectRow(project, actor)),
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
        contractValueVat: true,
        contractValueGross: true,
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
        memberRoles: true,
      },
    });

    if (!project) {
      throw new NotFoundException("Project not found");
    }

    return this.mapProjectRow(project, actor);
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
      (data.managerIds === undefined &&
        data.participantIds === undefined &&
        data.memberRoles === undefined)
    ) {
      throw new BadRequestException(
        "At least one of managerIds, participantIds, or memberRoles is required",
      );
    }
    const { project: prevProject } = await this.authz.assertProjectFinancialRole(
      actor,
      id,
      ["DIRECTOR", "PM"],
      "You do not have permission to manage project member roles",
    );
    let managerIds = await this.validateMemberIds(
      data.managerIds,
      "managerIds",
    );
    let participantIds = await this.validateMemberIds(
      data.participantIds,
      "participantIds",
    );
    const memberRoles = await this.validateMemberRoles(data.memberRoles);

    // Ensure users granted explicit functional roles are synced with managerIds/participantIds
    if (memberRoles) {
      const nextManagers = new Set(
        managerIds ?? this.authz.parseMemberIds(prevProject.managerIds),
      );
      const nextParticipants = new Set(
        participantIds ?? this.authz.parseMemberIds(prevProject.participantIds),
      );
      let membershipChanged = false;
      for (const [uidStr, role] of Object.entries(memberRoles)) {
        const uid = Number(uidStr);
        if (uid === prevProject.createdBy) continue;
        if (role === "PM") {
          if (!nextManagers.has(uid)) {
            nextManagers.add(uid);
            membershipChanged = true;
          }
        } else {
          if (nextManagers.has(uid)) {
            nextManagers.delete(uid);
            membershipChanged = true;
          }
          if (!nextParticipants.has(uid)) {
            nextParticipants.add(uid);
            membershipChanged = true;
          }
        }
      }
      if (membershipChanged) {
        managerIds = Array.from(nextManagers);
        participantIds = Array.from(nextParticipants);
      }
    }

    try {
      const runUpdate = async (tx: any) => {
        const updatedRow = await tx.project.update({
          where: { id, isDelete: false },
          data: {
            ...(managerIds !== undefined ? { managerIds } : {}),
            ...(participantIds !== undefined ? { participantIds } : {}),
            ...(memberRoles !== undefined
              ? { memberRoles: memberRoles as unknown as Prisma.InputJsonValue }
              : {}),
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
            contractValueVat: true,
            contractValueGross: true,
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
            memberRoles: true,
          },
        });
        if (memberRoles !== undefined) {
          await writeFinancialAuditLog(tx, {
            projectId: id,
            entityType: "PROJECT_MEMBER_ROLES",
            entityId: id,
            action: "UPDATE_MEMBER_ROLES",
            actorId: actor.userId,
            beforeJson: this.authz.parseMemberRoles(prevProject.memberRoles),
            afterJson: memberRoles,
          });
        }
        return updatedRow;
      };
      const updated =
        typeof (this.prisma as any).$transaction === "function"
          ? await (this.prisma as any).$transaction(runUpdate)
          : await runUpdate(this.prisma);
      await this.notifyAddedMembers(
        actor.userId,
        prevProject,
        updated,
        managerIds,
        participantIds,
      );
      return this.mapProjectRow(updated, actor);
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

  public async updateProjectMemberRoles(
    id: number,
    data: UpdateProjectMemberRolesData,
    actorUserId?: number,
  ): Promise<ProjectData> {
    if (!data || typeof data !== "object" || data.memberRoles === undefined) {
      throw new BadRequestException("memberRoles is required");
    }
    return this.updateProjectPermissions(
      id,
      { memberRoles: data.memberRoles },
      actorUserId,
    );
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
