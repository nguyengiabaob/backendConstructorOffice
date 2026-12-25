import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { createHash, randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { PrismaService } from "../../../shared/Database/prisma.service";
import type { FileDownloadTarget } from "../../IService/IFileService";
import { ResourceAuthzService } from "../Auth/resource-authz.service";
import {
  isValidExternalHttpUrl,
  resolveFileDownloadTarget,
} from "./file-delivery.util";

export const FILE_SHARE_TOKEN_PREFIX = "sh_";
export const FILE_SHARE_TOKEN_REGEX = /^sh_[0-9a-f]{48}$/;
const DEFAULT_EXPIRES_IN_HOURS = 168;
const MAX_EXPIRES_IN_HOURS = 8760;
const MAX_INT32 = 2147483647;
const UPLOAD_DIR = resolve(process.cwd(), "uploads");

export interface CreateFileShareLinkInput {
  expiresInHours?: number | null;
  allowDownload?: boolean;
}

export interface FileShareLinkSummary {
  id: number;
  fileId: number;
  tokenPrefix: string;
  allowDownload: boolean;
  expiresAt: string | null;
  revokedAt: string | null;
  viewCount: number;
  lastViewedAt: string | null;
  createdAt: string;
}

export interface PublicFileMetadata {
  fileName: string;
  mimeType: string | null;
  size: number;
  allowDownload: boolean;
  expiresAt: string | null;
  viewCount: number;
  createdAt: string;
  isExternalUrl: boolean;
  hasPreview: boolean;
  previewMimeType: string | null;
  previewMetaJson: unknown;
  conversionStatus: string;
}

export function hashFileShareToken(rawToken: string): string {
  return createHash("sha256").update(rawToken).digest("hex");
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

function toSummary(row: any): FileShareLinkSummary {
  return {
    id: row.id,
    fileId: row.fileId,
    tokenPrefix: row.tokenPrefix,
    allowDownload: Boolean(row.allowDownload),
    expiresAt: toIso(row.expiresAt),
    revokedAt: toIso(row.revokedAt),
    viewCount: Number(row.viewCount ?? 0),
    lastViewedAt: toIso(row.lastViewedAt),
    createdAt: toIso(row.createdAt) ?? new Date().toISOString(),
  };
}

function buildPublicShareUrl(sharePath: string): string {
  const base = process.env.FRONTEND_URL?.trim().replace(/\/+$/, "");
  return base ? `${base}${sharePath}` : sharePath;
}

@Injectable()
export class FileShareService {
  private readonly authz: ResourceAuthzService;

  constructor(
    private readonly prisma: PrismaService,
    authz?: ResourceAuthzService,
  ) {
    this.authz = authz ?? new ResourceAuthzService(prisma);
  }

  private id(value: number): number {
    if (!Number.isSafeInteger(value) || value < 1 || value > MAX_INT32) {
      throw new BadRequestException("IDs must be positive integers");
    }
    return value;
  }

  private shareLinkDb(): any {
    return (this.prisma as any).fileShareLink;
  }

  async createShareLink(
    fileId: number,
    input: CreateFileShareLinkInput = {},
    actorUserId?: number,
  ) {
    const actor = await this.authz.loadActor(actorUserId);
    const validFileId = this.id(fileId);
    const file = await this.authz.assertFileAccess(actor, validFileId, "write");

    if (
      input !== undefined &&
      (input === null || typeof input !== "object" || Array.isArray(input))
    ) {
      throw new BadRequestException("Invalid share link input");
    }

    let expiresAt: Date | null;
    if (input?.expiresInHours === undefined) {
      expiresAt = new Date(Date.now() + DEFAULT_EXPIRES_IN_HOURS * 3_600_000);
    } else if (input.expiresInHours === null) {
      const level = await this.authz.getFileActorLevel(actor, file);
      if (level !== "admin" && level !== "manage") {
        throw new ForbiddenException(
          "Only file owners, project managers, or admins can create non-expiring share links",
        );
      }
      expiresAt = null;
    } else {
      if (
        typeof input.expiresInHours !== "number" ||
        !Number.isSafeInteger(input.expiresInHours) ||
        input.expiresInHours < 1 ||
        input.expiresInHours > MAX_EXPIRES_IN_HOURS
      ) {
        throw new BadRequestException(
          `expiresInHours must be an integer between 1 and ${MAX_EXPIRES_IN_HOURS}, or null`,
        );
      }
      expiresAt = new Date(Date.now() + input.expiresInHours * 3_600_000);
    }

    let allowDownload = true;
    if (input?.allowDownload !== undefined) {
      if (typeof input.allowDownload !== "boolean") {
        throw new BadRequestException("allowDownload must be a boolean");
      }
      allowDownload = input.allowDownload;
    }

    const rawToken = `${FILE_SHARE_TOKEN_PREFIX}${randomBytes(24).toString("hex")}`;
    const tokenHash = hashFileShareToken(rawToken);
    const tokenPrefix = rawToken.slice(0, 12);

    const created = await this.shareLinkDb().create({
      data: {
        fileId: validFileId,
        createdBy: actor.userId,
        tokenPrefix,
        tokenHash,
        allowDownload,
        expiresAt,
      },
      select: {
        id: true,
        fileId: true,
        tokenPrefix: true,
        allowDownload: true,
        expiresAt: true,
        revokedAt: true,
        viewCount: true,
        lastViewedAt: true,
        createdAt: true,
      },
    });

    const sharePath = `/share/${rawToken}`;
    return {
      link: toSummary(created),
      rawToken,
      sharePath,
      publicUrl: buildPublicShareUrl(sharePath),
    };
  }

  async listShareLinks(
    fileId: number,
    actorUserId?: number,
  ): Promise<{ items: FileShareLinkSummary[] }> {
    const actor = await this.authz.loadActor(actorUserId);
    const validFileId = this.id(fileId);
    await this.authz.assertFileAccess(actor, validFileId, "write");

    const rows = await this.shareLinkDb().findMany({
      where: { fileId: validFileId },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        fileId: true,
        tokenPrefix: true,
        allowDownload: true,
        expiresAt: true,
        revokedAt: true,
        viewCount: true,
        lastViewedAt: true,
        createdAt: true,
      },
    });
    return { items: rows.map(toSummary) };
  }

  async revokeShareLink(linkId: number, actorUserId?: number) {
    const actor = await this.authz.loadActor(actorUserId);
    const validLinkId = this.id(linkId);

    const existing = await this.shareLinkDb().findUnique({
      where: { id: validLinkId },
      select: { id: true, fileId: true, createdBy: true, revokedAt: true },
    });
    if (!existing) {
      throw new NotFoundException("Share link not found");
    }

    const file = await this.prisma.file.findFirst({
      where: { id: existing.fileId },
      select: {
        id: true,
        projectId: true,
        taskId: true,
        folderId: true,
        uploadedBy: true,
      },
    });
    if (!file) {
      if (actor.role !== "ADMIN") {
        throw new NotFoundException("File not found");
      }
    } else {
      const level = await this.authz.getFileActorLevel(actor, file);
      const canRevoke =
        level === "admin" ||
        level === "manage" ||
        (level === "participant" && existing.createdBy === actor.userId);
      if (!canRevoke) {
        throw new ForbiddenException(
          "You do not have permission to revoke this share link",
        );
      }
    }

    if (existing.revokedAt) {
      return { id: existing.id, revokedAt: toIso(existing.revokedAt) };
    }

    const updated = await this.shareLinkDb().update({
      where: { id: existing.id },
      data: { revokedAt: new Date() },
      select: { id: true, revokedAt: true },
    });
    return { id: updated.id, revokedAt: toIso(updated.revokedAt) };
  }

  private async loadActiveShareLink(rawToken: string) {
    if (typeof rawToken !== "string" || !FILE_SHARE_TOKEN_REGEX.test(rawToken)) {
      throw new NotFoundException("Share link not found or expired");
    }

    const tokenHash = hashFileShareToken(rawToken);
    const link = await this.shareLinkDb().findUnique({
      where: { tokenHash },
      include: { file: true },
    });

    if (
      !link ||
      !link.file ||
      link.revokedAt !== null ||
      (link.expiresAt && new Date(link.expiresAt) <= new Date())
    ) {
      throw new NotFoundException("Share link not found or expired");
    }

    if (await this.authz.isFileContainerSoftDeleted(link.file)) {
      throw new NotFoundException("Share link not found or expired");
    }

    return link;
  }

  async loadActiveShareLinkForOffice(rawToken: string) {
    return this.loadActiveShareLink(rawToken);
  }

  async getPublicMetadata(rawToken: string): Promise<PublicFileMetadata> {
    const link = await this.loadActiveShareLink(rawToken);
    const file = link.file;
    const rawUrl = typeof file.url === "string" ? file.url.trim() : "";
    const isExternalUrl = isValidExternalHttpUrl(rawUrl);

    return {
      fileName: file.originalName || file.fileName,
      mimeType: file.mimeType ?? null,
      size: Number(file.size ?? 0),
      allowDownload: Boolean(link.allowDownload),
      expiresAt: toIso(link.expiresAt),
      viewCount: Number(link.viewCount ?? 0),
      createdAt: toIso(link.createdAt) ?? new Date().toISOString(),
      isExternalUrl,
      hasPreview: Boolean(file.previewUrl),
      previewMimeType: file.previewMimeType ?? null,
      previewMetaJson: file.previewMetaJson ?? null,
      conversionStatus: file.conversionStatus ?? "NONE",
    };
  }

  async resolvePublicContent(
    rawToken: string,
    forceDownload: boolean,
    variant?: string,
  ): Promise<FileDownloadTarget> {
    const link = await this.loadActiveShareLink(rawToken);
    if (forceDownload && !link.allowDownload) {
      throw new ForbiddenException("Download is disabled for this share link");
    }

    let target: FileDownloadTarget;
    if (variant === "preview") {
      if (!link.file.previewUrl) {
        throw new NotFoundException("Preview not available for this file");
      }
      target = resolveFileDownloadTarget(
        {
          url: link.file.previewUrl,
          originalName: link.file.previewUrl.split("/").pop() || "preview",
          fileName: "preview",
          mimeType: link.file.previewMimeType,
        },
        UPLOAD_DIR,
        { forceDownload },
      );
    } else {
      target = resolveFileDownloadTarget(link.file, UPLOAD_DIR, {
        forceDownload,
      });
    }

    // Best-effort view tracking after confirming the target is resolvable on disk/URL.
    void Promise.resolve(
      this.shareLinkDb().update({
        where: { id: link.id },
        data: { viewCount: { increment: 1 }, lastViewedAt: new Date() },
      }),
    ).catch(() => undefined);

    return target;
  }
}
