import {
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from "@nestjs/common";
import { PrismaService } from "../../../shared/Database/prisma.service";

const MAX_INT32 = 2147483647;

export type UserRole = "USER" | "ADMIN";
export type AccessMode = "read" | "write" | "manage";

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
      },
    });
    if (!project) {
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
      select: { id: true, projectId: true, taskId: true, uploadedBy: true },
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
    return file;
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
}
