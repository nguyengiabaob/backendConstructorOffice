import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from "@nestjs/common";
import { PrismaService } from "../../../shared/Database/prisma.service";

const MAX_INT32 = 2147483647;

export type UserRole = "USER" | "ADMIN";
export type AccessMode = "read" | "write" | "manage";
export type FileActorLevel = "admin" | "manage" | "participant" | "none";

export interface AuthzActor {
  userId: number;
  role: UserRole;
}

export function getServerCompanyId(): number {
  const raw = process.env.COMPANY_ID?.trim();
  if (!raw) return 1;
  if (!/^\d+$/.test(raw)) {
    throw new Error("COMPANY_ID must be a positive integer");
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_INT32) {
    throw new Error("COMPANY_ID must be a positive integer");
  }
  return value;
}

@Injectable()
export class ResourceAuthzService {
  constructor(private readonly prisma: PrismaService) {}

  async loadActor(userId: number | undefined): Promise<AuthzActor> {
    if (
      userId === undefined ||
      !Number.isSafeInteger(userId) ||
      userId < 1 ||
      userId > MAX_INT32
    ) {
      throw new UnauthorizedException("Invalid actor user ID");
    }

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, isActive: true, role: true },
    });
    if (!user || user.isActive !== true) {
      throw new UnauthorizedException("Account is not active");
    }

    return {
      userId: user.id,
      role: user.role === "ADMIN" ? "ADMIN" : "USER",
    };
  }

  parseMemberIds(raw: unknown): number[] {
    if (!Array.isArray(raw)) return [];
    const ids = new Set<number>();
    for (const item of raw) {
      let n: number;
      if (typeof item === "number") {
        n = item;
      } else if (typeof item === "string" && /^\d+$/.test(item.trim())) {
        n = Number(item.trim());
      } else {
        continue;
      }
      if (Number.isSafeInteger(n) && n >= 1 && n <= MAX_INT32) {
        ids.add(n);
      }
    }
    return Array.from(ids);
  }

  async getCoMemberUserIds(actor: AuthzActor): Promise<number[]> {
    const memberIds = new Set<number>([actor.userId]);
    const projects = await this.prisma.project.findMany({
      where: { isDelete: false },
      select: {
        id: true,
        createdBy: true,
        managerIds: true,
        participantIds: true,
      },
    });
    for (const p of projects) {
      const managers = this.parseMemberIds(p.managerIds);
      const participants = this.parseMemberIds(p.participantIds);
      const isMember =
        p.createdBy === actor.userId ||
        managers.includes(actor.userId) ||
        participants.includes(actor.userId);
      if (!isMember) continue;
      memberIds.add(p.createdBy);
      for (const id of managers) memberIds.add(id);
      for (const id of participants) memberIds.add(id);
    }
    return Array.from(memberIds);
  }

  async getAccessibleProjectIds(actor: AuthzActor): Promise<"ALL" | number[]> {
    if (actor.role === "ADMIN") return "ALL";
    const projects = await this.prisma.project.findMany({
      where: { isDelete: false },
      select: {
        id: true,
        createdBy: true,
        managerIds: true,
        participantIds: true,
      },
    });
    return projects
      .filter((p) => {
        if (p.createdBy === actor.userId) return true;
        if (this.parseMemberIds(p.managerIds).includes(actor.userId)) return true;
        return this.parseMemberIds(p.participantIds).includes(actor.userId);
      })
      .map((p) => p.id);
  }

  async getProjectAccessFilter(actor: AuthzActor) {
    const allowed = await this.getAccessibleProjectIds(actor);
    if (allowed === "ALL") return { isDelete: false as const };
    return { isDelete: false as const, id: { in: allowed } };
  }

  async assertProjectAccess(
    actor: AuthzActor,
    projectId: number,
    mode: AccessMode,
    db: any = this.prisma,
  ) {
    const project = await db.project.findUnique({
      where: { id: projectId, isDelete: false },
      select: {
        id: true,
        createdBy: true,
        managerIds: true,
        participantIds: true,
        isDelete: true,
      },
    });
    if (!project || project.isDelete === true) {
      throw new NotFoundException("Project not found");
    }
    if (actor.role === "ADMIN") return project;

    const isOwner = project.createdBy === actor.userId;
    const isManager = this.parseMemberIds(project.managerIds).includes(actor.userId);
    const isParticipant = this.parseMemberIds(project.participantIds).includes(actor.userId);

    const allowed =
      mode === "manage"
        ? isOwner || isManager
        : isOwner || isManager || isParticipant;

    if (!allowed) {
      throw new ForbiddenException(
        "You do not have permission to access this project",
      );
    }
    return project;
  }

  async assertTaskAccess(
    actor: AuthzActor,
    taskId: number,
    mode: "read" | "write",
    db: any = this.prisma,
  ) {
    const task = await db.task.findFirst({
      where: { id: taskId, project: { isDelete: false } },
      select: { id: true, projectId: true },
    });
    if (!task) {
      throw new NotFoundException("Task not found");
    }
    await this.assertProjectAccess(actor, task.projectId, mode, db);
    return task;
  }

  async assertFolderAccess(
    actor: AuthzActor,
    folderId: number,
    mode: "read" | "write",
    db: any = this.prisma,
  ) {
    const folder = await db.folder.findFirst({
      where: { id: folderId, isDeleted: false },
      select: { id: true, projectId: true, taskId: true, createdBy: true },
    });
    if (!folder) {
      throw new NotFoundException("Folder not found");
    }
    if (folder.projectId != null) {
      await this.assertProjectAccess(actor, folder.projectId, mode, db);
    } else if (folder.taskId != null) {
      await this.assertTaskAccess(actor, folder.taskId, mode, db);
    } else if (actor.role !== "ADMIN" && folder.createdBy !== actor.userId) {
      throw new ForbiddenException(
        "You do not have permission to access this folder",
      );
    }
    return folder;
  }

  async assertFileAccess(
    actor: AuthzActor,
    fileId: number,
    mode: "read" | "write",
    db: any = this.prisma,
  ) {
    const file = await db.file.findFirst({
      where: { id: fileId },
      select: {
        id: true,
        projectId: true,
        taskId: true,
        folderId: true,
        uploadedBy: true,
      },
    });
    if (!file) {
      throw new NotFoundException("File not found");
    }
    if (file.projectId != null) {
      await this.assertProjectAccess(actor, file.projectId, mode, db);
    } else if (file.taskId != null) {
      await this.assertTaskAccess(actor, file.taskId, mode, db);
    } else if (actor.role !== "ADMIN" && file.uploadedBy !== actor.userId) {
      throw new ForbiddenException(
        "You do not have permission to access this file",
      );
    }
    if (
      file.folderId != null &&
      (await this.hasDeletedAncestorFolder(file.folderId, db))
    ) {
      throw new NotFoundException("File not found");
    }
    return file;
  }

  async hasDeletedAncestorFolder(
    folderId: number | null | undefined,
    db: any = this.prisma,
  ): Promise<boolean> {
    if (folderId == null) return false;
    const visited = new Set<number>();
    let currentId: number | null = folderId;

    while (currentId != null) {
      if (visited.has(currentId) || visited.size >= 100) {
        return true;
      }
      visited.add(currentId);
      const folder: {
        id: number;
        parentId: number | null;
        isDeleted: boolean;
      } | null = await db.folder?.findFirst({
        where: { id: currentId },
        select: { id: true, parentId: true, isDeleted: true },
      });
      if (!folder || folder.isDeleted === true) {
        return true;
      }
      currentId = folder.parentId ?? null;
    }
    return false;
  }

  async isFileContainerSoftDeleted(
    file: {
      projectId?: number | null;
      taskId?: number | null;
      folderId?: number | null;
    },
    db: any = this.prisma,
  ): Promise<boolean> {
    const checkedProjectIds = new Set<number>();
    const checkedTaskIds = new Set<number>();

    const isProjectDeleted = async (projectId: number): Promise<boolean> => {
      if (checkedProjectIds.has(projectId)) return false;
      checkedProjectIds.add(projectId);
      const project = await db.project?.findUnique({
        where: { id: projectId },
        select: { id: true, isDelete: true },
      });
      return !project || project.isDelete === true;
    };

    const isTaskProjectDeleted = async (taskId: number): Promise<boolean> => {
      if (checkedTaskIds.has(taskId)) return false;
      checkedTaskIds.add(taskId);
      const task = await db.task?.findFirst({
        where: { id: taskId },
        select: { id: true, projectId: true },
      });
      if (!task) return true;
      return isProjectDeleted(task.projectId);
    };

    if (file.projectId != null && (await isProjectDeleted(file.projectId))) {
      return true;
    }
    if (file.taskId != null && (await isTaskProjectDeleted(file.taskId))) {
      return true;
    }

    if (file.folderId != null) {
      const visited = new Set<number>();
      let currentId: number | null = file.folderId;
      while (currentId != null) {
        if (visited.has(currentId) || visited.size >= 100) {
          return true;
        }
        visited.add(currentId);
        const folder: {
          id: number;
          parentId: number | null;
          projectId: number | null;
          taskId: number | null;
          isDeleted: boolean;
        } | null = await db.folder?.findFirst({
          where: { id: currentId },
          select: {
            id: true,
            parentId: true,
            projectId: true,
            taskId: true,
            isDeleted: true,
          },
        });
        if (!folder || folder.isDeleted === true) {
          return true;
        }
        if (
          folder.projectId != null &&
          (await isProjectDeleted(folder.projectId))
        ) {
          return true;
        }
        if (
          folder.taskId != null &&
          (await isTaskProjectDeleted(folder.taskId))
        ) {
          return true;
        }
        currentId = folder.parentId ?? null;
      }
    }

    return false;
  }

  async getFileActorLevel(
    actor: AuthzActor,
    file: {
      projectId?: number | null;
      taskId?: number | null;
      folderId?: number | null;
      uploadedBy: number;
    },
    db: any = this.prisma,
  ): Promise<FileActorLevel> {
    if (actor.role === "ADMIN") return "admin";

    let projectId: number | null = file.projectId ?? null;
    if (projectId == null && file.taskId != null) {
      const task = await db.task?.findFirst({
        where: { id: file.taskId },
        select: { projectId: true },
      });
      projectId = task?.projectId ?? null;
    }
    if (projectId == null && file.folderId != null) {
      const visited = new Set<number>();
      let currentId: number | null = file.folderId;
      while (currentId != null && !visited.has(currentId) && visited.size < 100) {
        visited.add(currentId);
        const folder: {
          parentId: number | null;
          projectId: number | null;
          taskId: number | null;
        } | null = await db.folder?.findFirst({
          where: { id: currentId },
          select: { parentId: true, projectId: true, taskId: true },
        });
        if (!folder) break;
        if (folder.projectId != null) {
          projectId = folder.projectId;
          break;
        }
        if (folder.taskId != null) {
          const task = await db.task?.findFirst({
            where: { id: folder.taskId },
            select: { projectId: true },
          });
          if (task?.projectId != null) {
            projectId = task.projectId;
            break;
          }
        }
        currentId = folder.parentId ?? null;
      }
    }

    if (projectId != null) {
      const project = await db.project?.findUnique({
        where: { id: projectId },
        select: {
          id: true,
          createdBy: true,
          managerIds: true,
          participantIds: true,
        },
      });
      if (!project) return "none";
      if (
        project.createdBy === actor.userId ||
        this.parseMemberIds(project.managerIds).includes(actor.userId)
      ) {
        return "manage";
      }
      if (this.parseMemberIds(project.participantIds).includes(actor.userId)) {
        return "participant";
      }
      return "none";
    }

    return file.uploadedBy === actor.userId ? "manage" : "none";
  }

  resolveCompanyId(requestedCompanyId?: number): number {
    const serverCompanyId = getServerCompanyId();
    if (
      requestedCompanyId !== undefined &&
      requestedCompanyId !== serverCompanyId
    ) {
      throw new ForbiddenException("Access to this company is forbidden");
    }
    return serverCompanyId;
  }

  assertAdmin(actor: AuthzActor): void {
    if (actor.role !== "ADMIN") {
      throw new ForbiddenException("Admin role required");
    }
  }

  async hasAnyManagedProject(
    actor: AuthzActor,
    db: any = this.prisma,
  ): Promise<boolean> {
    if (actor.role === "ADMIN") return true;
    if (!db.project?.findMany) return false;
    const projects = await db.project.findMany({
      where: { isDelete: false },
      select: { id: true, createdBy: true, managerIds: true },
    });
    return projects.some(
      (p: any) =>
        p.createdBy === actor.userId ||
        this.parseMemberIds(p.managerIds).includes(actor.userId),
    );
  }

  async assertManagerOrAdmin(
    actor: AuthzActor,
    db: any = this.prisma,
  ): Promise<void> {
    const allowed = await this.hasAnyManagedProject(actor, db);
    if (!allowed) {
      throw new ForbiddenException(
        "Admin or project manager role required for this action",
      );
    }
  }

  async assertProjectFileAccess(
    actor: AuthzActor,
    projectId: number,
    fileId: number,
    db: any = this.prisma,
    label = "File",
  ): Promise<void> {
    const file = await db.file.findUnique({
      where: { id: fileId },
      select: { id: true, projectId: true, uploadedBy: true },
    });
    if (!file) {
      throw new BadRequestException(`${label} not found`);
    }
    if (file.projectId != null) {
      if (file.projectId !== projectId) {
        throw new ForbiddenException(
          `${label} does not belong to this project`,
        );
      }
      return;
    }
    if (actor.role !== "ADMIN" && file.uploadedBy !== actor.userId) {
      throw new ForbiddenException(
        `You do not have permission to attach this private ${label.toLowerCase()}`,
      );
    }
  }
}
