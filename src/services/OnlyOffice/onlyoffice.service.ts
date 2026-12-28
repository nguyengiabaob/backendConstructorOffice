import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, extname, resolve } from "node:path";
import jwt from "jsonwebtoken";
import { PrismaService } from "../../../shared/Database/prisma.service";
import type { FileDownloadTarget } from "../../IService/IFileService";
import { ResourceAuthzService } from "../Auth/resource-authz.service";
import { getMaxUploadBytes } from "../File/cad-preview.service";
import { resolveFileDownloadTarget } from "../File/file-delivery.util";
import { FileShareService } from "../File/file-share.service";
import {
  resolveSafeInsideUploads,
  resolveStoredUploadPath,
} from "../File/upload-path.util";
import {
  computeOnlyOfficeDocumentKey,
  getOnlyOfficeConfig,
  resolveOfficeDocumentType,
} from "./onlyoffice.config";

const UPLOAD_DIR = resolve(process.cwd(), "uploads");
const MAX_INT32 = 2147483647;
const CALLBACK_DOWNLOAD_TIMEOUT_MS = 30_000;

interface OnlyOfficeFileTokenPayload {
  typ: "onlyoffice_file";
  fileId: number;
  userId: number;
  mode: "edit" | "view";
}

interface PublicOnlyOfficeFileTokenPayload {
  typ: "public_onlyoffice_file";
  shareTokenHash: string;
  fileId: number;
}

interface OnlyOfficeCallbackCtxPayload {
  typ: "onlyoffice_cb";
  fileId: number;
  userId: number;
}

function getFileExtensionNoDot(file: {
  originalName?: string | null;
  fileName?: string | null;
  url?: string | null;
}): string {
  for (const candidate of [file.originalName, file.fileName, file.url]) {
    if (typeof candidate === "string" && candidate.trim()) {
      const ext = extname(candidate.trim()).replace(/^\./, "").toLowerCase();
      if (ext) return ext;
    }
  }
  return "";
}

function isExternalUrl(url: string | null | undefined): boolean {
  return typeof url === "string" && /^[a-z][a-z0-9+.-]*:/i.test(url.trim());
}

@Injectable()
export class OnlyOfficeService {
  private readonly authz: ResourceAuthzService;
  private readonly fileShare: FileShareService;

  constructor(
    private readonly prisma: PrismaService,
    authz?: ResourceAuthzService,
    fileShare?: FileShareService,
  ) {
    this.authz = authz ?? new ResourceAuthzService(prisma);
    this.fileShare = fileShare ?? new FileShareService(prisma, this.authz);
  }

  private async isQuotationExportOrReadOnlyFile(file: any): Promise<boolean> {
    if (file?.isReadOnly === true || file?.isSuperseded === true) return true;
    if (
      file?.previewMetaJson &&
      typeof file.previewMetaJson === "object" &&
      (file.previewMetaJson as Record<string, unknown>).quotationExport === true
    ) {
      return true;
    }
    if ((this.prisma as any).projectQuotation?.count) {
      const linkedCount = await (this.prisma as any).projectQuotation.count({
        where: { exportedFileId: file.id },
      });
      if (linkedCount > 0) return true;
    }
    return false;
  }

  private async hasWriteAccess(actor: { userId: number; role: "USER" | "ADMIN" }, fileId: number): Promise<boolean> {
    try {
      await this.authz.assertFileAccess(actor, fileId, "write");
      return true;
    } catch (error) {
      if (error instanceof ForbiddenException) return false;
      throw error;
    }
  }

  async getEditorConfig(
    fileId: number,
    actorUserId?: number,
    lang: string = "vi",
  ) {
    const cfg = getOnlyOfficeConfig();
    if (!cfg.configured) {
      return { configured: false as const };
    }

    if (!Number.isSafeInteger(fileId) || fileId < 1 || fileId > MAX_INT32) {
      throw new BadRequestException("File ID must be a positive integer");
    }

    const actor = await this.authz.loadActor(actorUserId);
    await this.authz.assertFileAccess(actor, fileId, "read");

    const file = await this.prisma.file.findFirst({ where: { id: fileId } });
    if (!file) {
      throw new NotFoundException("File not found");
    }

    const fileType = getFileExtensionNoDot(file);
    const documentType = resolveOfficeDocumentType(fileType);
    if (!documentType) {
      throw new BadRequestException("Unsupported Office format");
    }

    if (!file.url) {
      throw new NotFoundException("File has no downloadable content");
    }

    const external = isExternalUrl(file.url);
    if (!external) {
      const localPath = resolveStoredUploadPath(UPLOAD_DIR, file.url, "File path");
      let stat: ReturnType<typeof statSync>;
      try {
        stat = statSync(localPath);
      } catch {
        throw new NotFoundException("File not found on disk");
      }
      if (!stat.isFile()) {
        throw new NotFoundException("File not found on disk");
      }
    }

    const isReadOnlyExport = await this.isQuotationExportOrReadOnlyFile(file);
    const canEdit =
      !external &&
      !isReadOnlyExport &&
      (await this.hasWriteAccess(actor, file.id));
    const userRow = await this.prisma.user.findUnique({
      where: { id: actor.userId },
      select: { name: true, email: true },
    });
    const actorName = userRow?.name?.trim() || userRow?.email || `User #${actor.userId}`;
    const documentKey = computeOnlyOfficeDocumentKey(file);

    const fileToken = jwt.sign(
      {
        typ: "onlyoffice_file",
        fileId: file.id,
        userId: actor.userId,
        mode: canEdit ? "edit" : "view",
      } satisfies OnlyOfficeFileTokenPayload,
      cfg.jwtSecret,
      { algorithm: "HS256", expiresIn: "15m" },
    );

    const callbackCtxToken = canEdit
      ? jwt.sign(
          {
            typ: "onlyoffice_cb",
            fileId: file.id,
            userId: actor.userId,
          } satisfies OnlyOfficeCallbackCtxPayload,
          cfg.jwtSecret,
          { algorithm: "HS256", expiresIn: "24h" },
        )
      : undefined;

    const config: Record<string, unknown> = {
      documentType,
      document: {
        fileType,
        key: documentKey,
        title: file.originalName || file.fileName,
        url: `${cfg.backendUrl}/api/onlyoffice/file/${fileToken}`,
        permissions: {
          edit: canEdit,
          download: true,
          print: true,
          comment: canEdit,
        },
      },
      editorConfig: {
        mode: canEdit ? "edit" : "view",
        lang: lang === "en" ? "en" : "vi",
        user: {
          id: String(actor.userId),
          name: actorName,
        },
        ...(canEdit && callbackCtxToken
          ? {
              callbackUrl: `${cfg.backendUrl}/api/onlyoffice/callback?ctx=${encodeURIComponent(callbackCtxToken)}`,
              customization: { autosave: true, forcesave: true },
            }
          : {}),
      },
    };

    const token = jwt.sign(config, cfg.jwtSecret, { algorithm: "HS256" });
    return {
      configured: true as const,
      documentServerUrl: cfg.publicUrl,
      config,
      token,
      canEdit,
    };
  }

  async getPublicEditorConfig(shareToken: string, lang: string = "vi") {
    const cfg = getOnlyOfficeConfig();
    if (!cfg.configured) {
      return { configured: false as const };
    }

    const link = await this.fileShare.loadActiveShareLinkForOffice(shareToken);
    const file = link.file;
    const fileType = getFileExtensionNoDot(file);
    const documentType = resolveOfficeDocumentType(fileType);
    if (!documentType) {
      throw new BadRequestException("Unsupported Office format");
    }

    if (!file.url) {
      throw new NotFoundException("File has no downloadable content");
    }
    if (!isExternalUrl(file.url)) {
      const localPath = resolveStoredUploadPath(UPLOAD_DIR, file.url, "File path");
      let stat: ReturnType<typeof statSync>;
      try {
        stat = statSync(localPath);
      } catch {
        throw new NotFoundException("File not found on disk");
      }
      if (!stat.isFile()) {
        throw new NotFoundException("File not found on disk");
      }
    }

    const fileToken = jwt.sign(
      {
        typ: "public_onlyoffice_file",
        shareTokenHash: link.tokenHash,
        fileId: file.id,
      } satisfies PublicOnlyOfficeFileTokenPayload,
      cfg.jwtSecret,
      { algorithm: "HS256", expiresIn: "15m" },
    );

    const allowDownload = Boolean(link.allowDownload);
    const config: Record<string, unknown> = {
      documentType,
      document: {
        fileType,
        key: computeOnlyOfficeDocumentKey(file),
        title: file.originalName || file.fileName,
        url: `${cfg.backendUrl}/api/onlyoffice/file/${fileToken}`,
        permissions: {
          edit: false,
          download: allowDownload,
          print: allowDownload,
          comment: false,
        },
      },
      editorConfig: {
        mode: "view",
        lang: lang === "en" ? "en" : "vi",
        user: {
          id: "guest",
          name: "Guest",
        },
      },
    };

    const token = jwt.sign(config, cfg.jwtSecret, { algorithm: "HS256" });
    return {
      configured: true as const,
      documentServerUrl: cfg.publicUrl,
      config,
      token,
      canEdit: false,
    };
  }

  async resolveFileStream(fileToken: string): Promise<FileDownloadTarget> {
    const cfg = getOnlyOfficeConfig();
    if (!cfg.configured) {
      throw new UnauthorizedException("ONLYOFFICE is not configured");
    }

    let payload: Record<string, unknown>;
    try {
      payload = jwt.verify(fileToken, cfg.jwtSecret, {
        algorithms: ["HS256"],
      }) as Record<string, unknown>;
    } catch {
      throw new UnauthorizedException("Invalid or expired ONLYOFFICE file token");
    }

    if (payload.typ === "onlyoffice_file") {
      const actor = await this.authz.loadActor(Number(payload.userId));
      const fileId = Number(payload.fileId);
      if (!Number.isSafeInteger(fileId) || fileId < 1) {
        throw new UnauthorizedException("Invalid ONLYOFFICE file token");
      }
      await this.authz.assertFileAccess(actor, fileId, "read");
      const file = await this.prisma.file.findFirst({ where: { id: fileId } });
      if (!file) {
        throw new NotFoundException("File not found");
      }
      return resolveFileDownloadTarget(file, UPLOAD_DIR);
    }

    if (payload.typ === "public_onlyoffice_file") {
      const shareTokenHash =
        typeof payload.shareTokenHash === "string" ? payload.shareTokenHash : "";
      if (!shareTokenHash) {
        throw new UnauthorizedException("Invalid ONLYOFFICE file token");
      }
      const link = await (this.prisma as any).fileShareLink.findUnique({
        where: { tokenHash: shareTokenHash },
        include: { file: true },
      });
      if (
        !link ||
        !link.file ||
        link.revokedAt !== null ||
        (link.expiresAt && new Date(link.expiresAt) <= new Date()) ||
        (await this.authz.isFileContainerSoftDeleted(link.file))
      ) {
        throw new NotFoundException("Share link not found or expired");
      }
      return resolveFileDownloadTarget(link.file, UPLOAD_DIR);
    }

    throw new UnauthorizedException("Invalid ONLYOFFICE file token");
  }

  async handleCallback(
    ctxQuery: string | undefined,
    authHeader: string | undefined,
    rawBody: Record<string, unknown>,
  ): Promise<{ error: 0 | 1 }> {
    const cfg = getOnlyOfficeConfig();
    if (!cfg.configured) {
      throw new UnauthorizedException("ONLYOFFICE is not configured");
    }

    const bearerMatch =
      typeof authHeader === "string"
        ? /^Bearer\s+(.+)$/i.exec(authHeader.trim())
        : null;
    const rawJwt =
      bearerMatch?.[1] ||
      (typeof rawBody?.token === "string" ? rawBody.token.trim() : "");
    if (!rawJwt) {
      throw new UnauthorizedException("Missing ONLYOFFICE callback JWT");
    }

    let decodedJwt: Record<string, unknown>;
    try {
      decodedJwt = jwt.verify(rawJwt, cfg.jwtSecret, {
        algorithms: ["HS256"],
      }) as Record<string, unknown>;
    } catch {
      throw new UnauthorizedException("Invalid ONLYOFFICE callback JWT");
    }

    // Per ONLYOFFICE JWT spec, Authorization header wraps `{ payload: { ... } }` while body token carries fields directly.
    const signedBody =
      decodedJwt.payload &&
      typeof decodedJwt.payload === "object" &&
      !Array.isArray(decodedJwt.payload)
        ? (decodedJwt.payload as Record<string, unknown>)
        : decodedJwt;

    const status = Number(signedBody.status);
    if (status !== 2 && status !== 6) {
      return { error: 0 };
    }

    if (!ctxQuery) {
      return { error: 1 };
    }

    let ctxPayload: OnlyOfficeCallbackCtxPayload;
    try {
      ctxPayload = jwt.verify(ctxQuery, cfg.jwtSecret, {
        algorithms: ["HS256"],
      }) as OnlyOfficeCallbackCtxPayload;
    } catch {
      throw new UnauthorizedException("Invalid ONLYOFFICE callback context");
    }

    if (
      ctxPayload?.typ !== "onlyoffice_cb" ||
      !Number.isSafeInteger(ctxPayload.fileId) ||
      ctxPayload.fileId < 1
    ) {
      throw new UnauthorizedException("Invalid ONLYOFFICE callback context");
    }

    try {
      const downloadUrl =
        typeof signedBody.url === "string" ? signedBody.url.trim() : "";
      if (!downloadUrl) {
        return { error: 1 };
      }

      let parsedUrl: URL;
      try {
        parsedUrl = new URL(downloadUrl);
      } catch {
        return { error: 1 };
      }
      const allowedOrigin = new URL(cfg.internalUrl).origin;
      if (
        (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") ||
        parsedUrl.origin !== allowedOrigin
      ) {
        // Strict origin pin blocks SSRF to internal/metadata endpoints.
        return { error: 1 };
      }

      const file = await this.prisma.file.findFirst({
        where: { id: ctxPayload.fileId },
      });
      if (!file || !file.url || isExternalUrl(file.url)) {
        return { error: 1 };
      }
      if (await this.isQuotationExportOrReadOnlyFile(file)) {
        return { error: 1 };
      }

      const callbackKey =
        typeof signedBody.key === "string" ? signedBody.key.trim() : "";
      if (!callbackKey || callbackKey !== computeOnlyOfficeDocumentKey(file)) {
        return { error: 1 };
      }

      const rawUsers = Array.isArray(signedBody.users) ? signedBody.users : [];
      const candidateUserIds = rawUsers
        .map((u) => Number(u))
        .filter((n) => Number.isSafeInteger(n) && n >= 1 && n <= MAX_INT32);
      const actorsToVerify =
        candidateUserIds.length > 0 ? candidateUserIds : [ctxPayload.userId];

      let anyAuthorized = false;
      for (const uid of actorsToVerify) {
        try {
          const actor = await this.authz.loadActor(uid);
          await this.authz.assertFileAccess(actor, file.id, "write");
          anyAuthorized = true;
          break;
        } catch {
          // Try next acting user in list.
        }
      }
      if (!anyAuthorized) {
        return { error: 1 };
      }

      const maxBytes = getMaxUploadBytes();
      const response = await fetch(parsedUrl.toString(), {
        signal: AbortSignal.timeout(CALLBACK_DOWNLOAD_TIMEOUT_MS),
        redirect: "error",
      });
      if (!response.ok || !response.body) {
        return { error: 1 };
      }

      const contentLengthHeader = response.headers.get("content-length");
      if (contentLengthHeader) {
        const declared = Number(contentLengthHeader);
        if (Number.isFinite(declared) && declared > maxBytes) {
          return { error: 1 };
        }
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      const reader = response.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => undefined);
            return { error: 1 };
          }
          chunks.push(Buffer.from(value));
        }
      } finally {
        reader.releaseLock();
      }

      if (totalBytes === 0) {
        return { error: 1 };
      }

      const targetPath = resolveStoredUploadPath(UPLOAD_DIR, file.url, "File path");
      const relSegments = file.url
        .normalize("NFC")
        .slice("/uploads/".length)
        .split("/");
      const parentSegments = relSegments.slice(0, -1);
      const tmpName = `.oo-tmp-${randomUUID()}-${basename(targetPath)}`.slice(0, 140);
      const tmpPath = resolveSafeInsideUploads(
        UPLOAD_DIR,
        [...parentSegments, tmpName],
        { allowRoot: false },
      );

      try {
        await writeFile(tmpPath, Buffer.concat(chunks));
        await rename(tmpPath, targetPath);
      } catch (err) {
        await unlink(tmpPath).catch(() => undefined);
        throw err;
      }

      await this.prisma.file.update({
        where: { id: file.id },
        data: { size: totalBytes },
      });

      return { error: 0 };
    } catch {
      return { error: 1 };
    }
  }
}
