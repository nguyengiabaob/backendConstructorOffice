import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  OnModuleDestroy,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { PrismaService } from "../../../shared/Database/prisma.service";

const HEARTBEAT_INTERVAL_MS = 25_000;
const MAX_INT32 = 2147483647;

export interface NotificationSseClient {
  send: (event: string, data: unknown) => void;
  ping?: () => void;
  close: () => void;
}

export interface NotifyUsersInput {
  userIds: number[];
  actorId?: number | null;
  type: string;
  title: string;
  body: string;
  entityType?: string;
  entityId?: number;
  linkUrl?: string;
}

export interface NotificationRecord {
  id: number;
  userId: number;
  actorId: number | null;
  type: string;
  title: string;
  body: string;
  entityType: string | null;
  entityId: number | null;
  linkUrl: string | null;
  isRead: boolean;
  readAt: string | null;
  createdAt: string;
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

function toNotificationRecord(row: any): NotificationRecord {
  return {
    id: row.id,
    userId: row.userId,
    actorId: row.actorId ?? null,
    type: row.type,
    title: row.title,
    body: row.body,
    entityType: row.entityType ?? null,
    entityId: row.entityId ?? null,
    linkUrl: row.linkUrl ?? null,
    isRead: Boolean(row.isRead),
    readAt: toIso(row.readAt),
    createdAt: toIso(row.createdAt) ?? new Date().toISOString(),
  };
}

@Injectable()
export class NotificationService implements OnModuleDestroy {
  private readonly clients = new Map<
    number,
    Map<string, NotificationSseClient>
  >();
  private readonly heartbeatTimer: NodeJS.Timeout;

  constructor(private readonly prisma: PrismaService) {
    this.heartbeatTimer = setInterval(() => {
      this.broadcastHeartbeat();
    }, HEARTBEAT_INTERVAL_MS);
    this.heartbeatTimer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.heartbeatTimer);
    for (const userClients of this.clients.values()) {
      for (const client of userClients.values()) {
        try {
          client.close();
        } catch {
          // Ignore close errors during shutdown.
        }
      }
    }
    this.clients.clear();
  }

  private notificationDb(): any {
    return (this.prisma as any).notification;
  }

  private broadcastHeartbeat(): void {
    for (const userClients of this.clients.values()) {
      for (const client of userClients.values()) {
        try {
          client.ping?.();
        } catch {
          // Ignore broken pipe; stream close handler cleans up.
        }
      }
    }
  }

  addClient(userId: number, client: NotificationSseClient): () => void {
    const clientId = randomUUID();
    let userClients = this.clients.get(userId);
    if (!userClients) {
      userClients = new Map();
      this.clients.set(userId, userClients);
    }
    userClients.set(clientId, client);

    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      const bucket = this.clients.get(userId);
      if (!bucket) return;
      bucket.delete(clientId);
      if (bucket.size === 0) {
        this.clients.delete(userId);
      }
    };
  }

  getActiveClientCount(userId: number): number {
    return this.clients.get(userId)?.size ?? 0;
  }

  private pushToUser(userId: number, event: string, data: unknown): void {
    const userClients = this.clients.get(userId);
    if (!userClients || userClients.size === 0) return;
    for (const client of userClients.values()) {
      try {
        client.send(event, data);
      } catch {
        // Ignore broken connection; close handler removes it.
      }
    }
  }

  async getUnreadCount(userId: number): Promise<number> {
    return this.notificationDb().count({
      where: { userId, isRead: false },
    });
  }

  async notifyUsers(input: NotifyUsersInput): Promise<NotificationRecord[]> {
    try {
      const actorId =
        input.actorId != null &&
        Number.isSafeInteger(input.actorId) &&
        input.actorId >= 1 &&
        input.actorId <= MAX_INT32
          ? input.actorId
          : null;

      const candidateIds = Array.from(
        new Set(
          (input.userIds ?? []).filter(
            (id) =>
              Number.isSafeInteger(id) &&
              id >= 1 &&
              id <= MAX_INT32 &&
              id !== actorId,
          ),
        ),
      );
      if (candidateIds.length === 0) return [];

      const activeUsers = await this.prisma.user.findMany({
        where: { id: { in: candidateIds }, isActive: true },
        select: { id: true },
      });
      const recipientIds = activeUsers.map((u) => u.id);
      if (recipientIds.length === 0) return [];

      const title = String(input.title || "").trim().slice(0, 200);
      const body = String(input.body || "").trim();
      const type = String(input.type || "").trim().slice(0, 64);
      if (!type || !title) return [];

      const entityType = input.entityType
        ? String(input.entityType).trim().slice(0, 32)
        : null;
      const entityId =
        input.entityId != null &&
        Number.isSafeInteger(input.entityId) &&
        input.entityId >= 1
          ? input.entityId
          : null;
      const linkUrl = input.linkUrl
        ? String(input.linkUrl).trim().slice(0, 255)
        : null;

      const createdRows: any[] = await (this.prisma as any).$transaction(
        async (db: any) => {
          const rows: any[] = [];
          for (const recipientId of recipientIds) {
            rows.push(
              await db.notification.create({
                data: {
                  userId: recipientId,
                  actorId,
                  type,
                  title,
                  body,
                  entityType,
                  entityId,
                  linkUrl,
                },
              }),
            );
          }
          return rows;
        },
      );

      const records = createdRows.map(toNotificationRecord);
      await Promise.all(
        records.map(async (notification) => {
          const unreadCount = await this.getUnreadCount(notification.userId);
          this.pushToUser(notification.userId, "notification_created", {
            notification,
            unreadCount,
          });
          this.pushToUser(notification.userId, "unread_count_updated", {
            unreadCount,
          });
        }),
      );

      return records;
    } catch (error) {
      console.warn(
        "[NotificationService] Failed to emit notification:",
        error instanceof Error ? error.message : String(error),
      );
      return [];
    }
  }

  async listForUser(
    userId: number,
    query: { unreadOnly?: boolean; limit?: number; cursor?: number } = {},
  ) {
    const rawLimit = query.limit ?? 20;
    const limit = Number.isFinite(rawLimit)
      ? Math.min(50, Math.max(1, Math.floor(rawLimit)))
      : 20;

    let cursorId: number | undefined;
    if (query.cursor !== undefined) {
      if (
        !Number.isSafeInteger(query.cursor) ||
        query.cursor < 1 ||
        query.cursor > MAX_INT32
      ) {
        throw new BadRequestException("cursor must be a positive integer");
      }
      cursorId = query.cursor;
    }

    const where = {
      userId,
      ...(query.unreadOnly ? { isRead: false } : {}),
      ...(cursorId !== undefined ? { id: { lt: cursorId } } : {}),
    };

    const [rows, unreadCount] = await Promise.all([
      this.notificationDb().findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: limit + 1,
      }),
      this.getUnreadCount(userId),
    ]);

    const hasMore = rows.length > limit;
    const sliced = hasMore ? rows.slice(0, limit) : rows;
    const items = sliced.map(toNotificationRecord);
    const nextCursor =
      hasMore && items.length > 0 ? items[items.length - 1].id : null;

    return { items, unreadCount, nextCursor };
  }

  async markRead(userId: number, notificationId: number) {
    if (
      !Number.isSafeInteger(notificationId) ||
      notificationId < 1 ||
      notificationId > MAX_INT32
    ) {
      throw new BadRequestException("Notification ID must be a positive integer");
    }

    const existing = await this.notificationDb().findUnique({
      where: { id: notificationId },
    });
    if (!existing) {
      throw new NotFoundException("Notification not found");
    }
    if (existing.userId !== userId) {
      throw new ForbiddenException(
        "You do not have permission to access this notification",
      );
    }

    let updated = existing;
    if (!existing.isRead) {
      updated = await this.notificationDb().update({
        where: { id: notificationId },
        data: { isRead: true, readAt: new Date() },
      });
    }

    const unreadCount = await this.getUnreadCount(userId);
    this.pushToUser(userId, "unread_count_updated", { unreadCount });

    return {
      id: updated.id,
      isRead: true,
      readAt: toIso(updated.readAt),
      unreadCount,
    };
  }

  async markAllRead(userId: number) {
    const result = await this.notificationDb().updateMany({
      where: { userId, isRead: false },
      data: { isRead: true, readAt: new Date() },
    });
    const unreadCount = 0;
    this.pushToUser(userId, "unread_count_updated", { unreadCount });
    return {
      updatedCount: Number(result?.count ?? 0),
      unreadCount,
    };
  }
}
