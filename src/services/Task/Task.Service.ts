import {
  BadRequestException,
  Injectable,
  NotFoundException,
  Optional,
  UnauthorizedException,
} from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import {
  Prisma,
  Task,
  TaskPriority,
  TaskStatus,
  TaskType,
} from "@prisma/client";
import { randomUUID } from "node:crypto";
import { PrismaService } from "../../../shared/Database/prisma.service";
import { getAccessTokenSecret } from "../../config/secrets";
import {
  CreateTaskData,
  ITaskService,
  TaskData,
  TaskListData,
  TaskListQuery,
  UpdateTaskData,
} from "../../IService/ITaskService";
import { ResourceAuthzService } from "../Auth/resource-authz.service";
import { NotificationService } from "../Notification/notification.service";
import { ProjectOverviewService } from "../Project/project-overview.service";

@Injectable()
export class TaskService implements ITaskService {
  private readonly authz: ResourceAuthzService;

  constructor(
    private prisma: PrismaService,
    private jwt: JwtService,
    @Optional() authz?: ResourceAuthzService,
    @Optional() private readonly notifications?: NotificationService,
    @Optional() private readonly projectOverview?: ProjectOverviewService,
  ) {
    this.authz = authz ?? new ResourceAuthzService(prisma);
  }

  private id(value: number): number {
    if (!Number.isSafeInteger(value) || value < 1 || value > 2147483647) {
      throw new BadRequestException("IDs must be positive integers");
    }
    return value;
  }

  private toData(task: Task): TaskData {
    return {
      ...task,
      labels: task.labels as string[],
      dueDate: task.dueDate?.toISOString() ?? null,
      createdAt: task.createdAt.toISOString(),
      updatedAt: task.updatedAt.toISOString(),
    };
  }

  private normalize(data: UpdateTaskData) {
    if (!data || typeof data !== "object" || Array.isArray(data))
      throw new BadRequestException("Task data is required");
    if (
      data.summary !== undefined &&
      (typeof data.summary !== "string" ||
        !data.summary.trim() ||
        data.summary.trim().length > 191)
    ) {
      throw new BadRequestException("Summary must contain 1 to 191 characters");
    }
    if (data.description !== undefined && typeof data.description !== "string")
      throw new BadRequestException("Description must be a string");
    for (const [value, values] of [
      [data.type, TaskType],
      [data.status, TaskStatus],
      [data.priority, TaskPriority],
    ] as const) {
      if (
        value !== undefined &&
        !Object.values(values).includes(value as never)
      )
        throw new BadRequestException("Invalid task type, status or priority");
    }
    for (const value of [data.assigneeId, data.parentTaskId, data.milestoneId])
      if (value != null) this.id(value);
    if (
      data.labels !== undefined &&
      (!Array.isArray(data.labels) ||
        data.labels.some((label) => typeof label !== "string"))
    )
      throw new BadRequestException("Labels must be strings");
    if (
      data.storyPoints != null &&
      (typeof data.storyPoints !== "number" ||
        !Number.isFinite(data.storyPoints) ||
        data.storyPoints < 0)
    )
      throw new BadRequestException(
        "Story points must be a non-negative number",
      );
    if (
      data.dueDate != null &&
      (typeof data.dueDate !== "string" ||
        !/^\d{4}-\d{2}-\d{2}T/.test(data.dueDate) ||
        !Number.isFinite(Date.parse(data.dueDate)))
    )
      throw new BadRequestException("Due date must be an ISO 8601 timestamp");
    return {
      summary: data.summary?.trim(),
      description: data.description,
      type: data.type,
      status: data.status,
      priority: data.priority,
      assigneeId: data.assigneeId,
      parentTaskId: data.parentTaskId,
      milestoneId: data.milestoneId,
      labels: data.labels,
      storyPoints: data.storyPoints,
      dueDate:
        data.dueDate === undefined
          ? undefined
          : data.dueDate === null
            ? null
            : new Date(data.dueDate),
    };
  }

  async getTasks(
    query: TaskListQuery = {},
    actorUserId?: number,
  ): Promise<TaskListData> {
    const actor = await this.authz.loadActor(actorUserId);
    const { page = 1, pageSize = 10 } = query;
    if (
      !Number.isSafeInteger(page) ||
      page < 1 ||
      !Number.isInteger(pageSize) ||
      pageSize < 1 ||
      pageSize > 200 ||
      !Number.isSafeInteger((page - 1) * pageSize)
    )
      throw new BadRequestException("Invalid pagination");
    this.normalize({
      type: query.type,
      status: query.status,
      priority: query.priority,
      assigneeId: query.assigneeId,
      milestoneId: query.milestoneId,
    });
    if (query.search !== undefined && typeof query.search !== "string")
      throw new BadRequestException("Search must be a string");

    let projectIdFilter: Prisma.TaskWhereInput["projectId"];
    if (query.projectId !== undefined) {
      const requestedProjectId = this.id(query.projectId);
      await this.authz.assertProjectAccess(actor, requestedProjectId, "read");
      projectIdFilter = requestedProjectId;
    } else {
      const allowedProjectIds = await this.authz.getAccessibleProjectIds(actor);
      if (allowedProjectIds !== "ALL") {
        projectIdFilter = { in: allowedProjectIds };
      }
    }

    const search = query.search?.trim();
    const where: Prisma.TaskWhereInput = {
      project: { isDelete: false },
      projectId: projectIdFilter,
      status: query.status,
      type: query.type,
      priority: query.priority,
      assigneeId: query.assigneeId,
      milestoneId: query.milestoneId,
      ...(search
        ? {
            OR: [
              { key: { contains: search } },
              { summary: { contains: search } },
              { description: { contains: search } },
            ],
          }
        : {}),
    };
    const [tasks, total] = await Promise.all([
      this.prisma.task.findMany({
        where,
        skip: (page - 1) * pageSize,
        take: pageSize,
        orderBy: { id: "desc" },
      }),
      this.prisma.task.count({ where }),
    ]);
    return {
      data: tasks.map((task) => this.toData(task)),
      page,
      pageSize,
      total,
      totalPages: Math.ceil(total / pageSize),
    };
  }

  async getTask(id: number, actorUserId?: number): Promise<TaskData> {
    const actor = await this.authz.loadActor(actorUserId);
    const taskId = this.id(id);
    await this.authz.assertTaskAccess(actor, taskId, "read");
    const task = await this.prisma.task.findFirst({
      where: { id: taskId, project: { isDelete: false } },
    });
    if (!task) throw new NotFoundException("Task not found");
    return this.toData(task);
  }

  private async checkRelations(
    db: Prisma.TransactionClient,
    data: UpdateTaskData,
    projectId: number,
    taskId?: number,
  ) {
    if (
      data.assigneeId != null &&
      !(await db.user.findUnique({ where: { id: data.assigneeId } }))
    )
      throw new NotFoundException("Assignee not found");
    let parentId = data.parentTaskId;
    const visited = new Set<number>();
    while (parentId != null) {
      if (parentId === taskId || visited.has(parentId))
        throw new BadRequestException("Parent task would create a cycle");
      visited.add(parentId);
      const parent = await db.task.findUnique({ where: { id: parentId } });
      if (!parent || parent.projectId !== projectId)
        throw new BadRequestException(
          "Parent task must belong to the same project",
        );
      parentId = parent.parentTaskId;
    }
    if (data.milestoneId != null) {
      const milestone = await db.projectMilestone.findUnique({
        where: { id: data.milestoneId },
        select: { id: true, projectId: true },
      });
      if (!milestone || milestone.projectId !== projectId) {
        throw new BadRequestException(
          "Milestone must belong to the same project",
        );
      }
    }
  }

  async createTask(
    data: CreateTaskData,
    accessToken?: string,
    actorUserId?: number,
  ): Promise<TaskData> {
    const values = this.normalize(data);
    if (!values.summary) throw new BadRequestException("Summary is required");
    const projectId = this.id(data.projectId);
    let reporterId: number;
    if (actorUserId !== undefined) {
      try {
        reporterId = this.id(actorUserId);
      } catch {
        throw new UnauthorizedException("Invalid actor user ID");
      }
    } else {
      try {
        if (!accessToken) throw new Error();
        const payload = this.jwt.verify<{ sub: number; typ?: string }>(
          accessToken,
          { secret: getAccessTokenSecret() },
        );
        if (payload?.typ !== "access") throw new Error();
        reporterId = this.id(Number(payload.sub));
      } catch {
        throw new UnauthorizedException("Invalid or missing access token");
      }
    }
    const actor = await this.authz.loadActor(reporterId);
    const created = await this.prisma.$transaction(async (db) => {
      await this.authz.assertProjectAccess(actor, projectId, "write", db);
      const project = await db.project.findUnique({
        where: { id: projectId, isDelete: false },
      });
      if (!project) throw new NotFoundException("Project not found");
      await this.checkRelations(db, data, projectId);
      const task = await db.task.create({
        data: {
          ...values,
          summary: values.summary!,
          description: values.description ?? "",
          key: randomUUID(),
          projectId,
          reporterId: actor.userId,
        },
      });
      const updatedTask = await db.task.update({
        where: { id: task.id },
        data: { key: `${project.projectCode}-${task.id}` },
      });
      if (updatedTask.milestoneId != null) {
        await this.projectOverview?.syncProjectProgress(projectId, db);
      }
      return this.toData(updatedTask);
    });

    if (created.assigneeId != null && created.assigneeId !== actor.userId) {
      await this.notifications?.notifyUsers({
        userIds: [created.assigneeId],
        actorId: actor.userId,
        type: "TASK_ASSIGNED",
        title: `Assigned task ${created.key}`,
        body: created.summary,
        entityType: "TASK",
        entityId: created.id,
        linkUrl: `/projects/${created.projectId}`,
      });
    }

    return created;
  }

  async updateTask(
    id: number,
    data: UpdateTaskData,
    actorUserId?: number,
  ): Promise<TaskData> {
    const actor = await this.authz.loadActor(actorUserId);
    const taskId = this.id(id);
    const values = this.normalize(data);
    const { prevTask, updated } = await this.prisma.$transaction(async (db) => {
      await this.authz.assertTaskAccess(actor, taskId, "write", db);
      const task = await db.task.findFirst({
        where: { id: taskId, project: { isDelete: false } },
      });
      if (!task) throw new NotFoundException("Task not found");
      await this.checkRelations(db, data, task.projectId, taskId);
      const saved = this.toData(
        await db.task.update({ where: { id: taskId }, data: values }),
      );
      if (task.milestoneId != null || saved.milestoneId != null) {
        await this.projectOverview?.syncProjectProgress(task.projectId, db);
      }
      return { prevTask: task, updated: saved };
    });

    if (this.notifications) {
      let assignedRecipient: number | null = null;
      if (
        updated.assigneeId != null &&
        updated.assigneeId !== prevTask.assigneeId &&
        updated.assigneeId !== actor.userId
      ) {
        assignedRecipient = updated.assigneeId;
        await this.notifications.notifyUsers({
          userIds: [assignedRecipient],
          actorId: actor.userId,
          type: "TASK_ASSIGNED",
          title: `Assigned task ${updated.key}`,
          body: updated.summary,
          entityType: "TASK",
          entityId: updated.id,
          linkUrl: `/projects/${updated.projectId}`,
        });
      }

      if (updated.status !== prevTask.status) {
        const project = await this.prisma.project.findUnique({
          where: { id: updated.projectId },
          select: { createdBy: true, managerIds: true },
        });
        const statusRecipients = [
          prevTask.reporterId,
          ...(project
            ? [project.createdBy, ...this.authz.parseMemberIds(project.managerIds)]
            : []),
        ].filter((uid) => uid !== assignedRecipient);

        await this.notifications.notifyUsers({
          userIds: statusRecipients,
          actorId: actor.userId,
          type: "TASK_STATUS_CHANGED",
          title: `Task ${updated.key} -> ${updated.status}`,
          body: updated.summary,
          entityType: "TASK",
          entityId: updated.id,
          linkUrl: `/projects/${updated.projectId}`,
        });
      }
    }

    return updated;
  }

  async deleteTask(id: number, actorUserId?: number): Promise<void> {
    const actor = await this.authz.loadActor(actorUserId);
    const taskId = this.id(id);
    await this.authz.assertTaskAccess(actor, taskId, "write");
    try {
      await this.prisma.$transaction(async (db) => {
        const existing = await db.task.findUnique({
          where: { id: taskId },
          select: { id: true, projectId: true, milestoneId: true },
        });
        if (!existing) throw new NotFoundException("Task not found");
        await db.task.delete({ where: { id: taskId } });
        if (existing.milestoneId != null) {
          await this.projectOverview?.syncProjectProgress(
            existing.projectId,
            db,
          );
        }
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2025"
      )
        throw new NotFoundException("Task not found");
      throw error;
    }
  }
}
