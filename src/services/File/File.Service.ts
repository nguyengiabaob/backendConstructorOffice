import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
  UnauthorizedException,
} from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import { File, Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { PrismaService } from "../../../shared/Database/prisma.service";
import { getAccessTokenSecret } from "../../config/secrets";
import {
  CreateFileData,
  CreateFolderData,
  FileData,
  FileDownloadTarget,
  FileListData,
  FileListQuery,
  FolderData,
  FolderListQuery,
  IFileService,
  UpdateFileData,
  UploadedFileData,
} from "../../IService/IFileService";
import { ResourceAuthzService } from "../Auth/resource-authz.service";
import { NotificationService } from "../Notification/notification.service";
import {
  hasControlChars,
  parseExternalHttpUrl,
  resolveFileDownloadTarget,
} from "./file-delivery.util";
import {
  CadPreviewService,
  getCadExtension,
  isCadExtension,
} from "./cad-preview.service";
import {
  assertValidSegmentName,
  buildSafeStoredFileName,
  parseRelativeFolderInput,
  parseUploadRelativePath,
  resolveSafeInsideUploads,
  resolveStoredUploadPath,
} from "./upload-path.util";

const UPLOAD_DIR = resolve(process.cwd(), "uploads");

@Injectable()
export class FileService implements IFileService {
  private readonly authz: ResourceAuthzService;
  private readonly cadPreview: CadPreviewService;

  constructor(
    private prisma: PrismaService,
    private jwt: JwtService,
    @Optional() authz?: ResourceAuthzService,
    @Optional() cadPreview?: CadPreviewService,
    @Optional() private readonly notifications?: NotificationService,
  ) {
    this.authz = authz ?? new ResourceAuthzService(prisma);
    this.cadPreview = cadPreview ?? new CadPreviewService();
  }

  private id(value: number): number {
    if (!Number.isSafeInteger(value) || value < 1 || value > 2147483647) {
      throw new BadRequestException("IDs must be positive integers");
    }
    return value;
  }

  private authUserId(accessToken?: string): number {
    if (!accessToken)
      throw new UnauthorizedException("Invalid or missing access token");
    try {
      const payload = this.jwt.verify<{ sub: number; typ?: string }>(
        accessToken,
        { secret: getAccessTokenSecret() },
      );
      if (payload?.typ !== "access") throw new Error();
      return this.id(Number(payload.sub));
    } catch {
      throw new UnauthorizedException("Invalid or missing access token");
    }
  }

  private resolveActorUserId(accessToken?: string, actorUserId?: number): number {
    if (actorUserId !== undefined) {
      try {
        return this.id(actorUserId);
      } catch {
        throw new UnauthorizedException("Invalid actor user ID");
      }
    }
    return this.authUserId(accessToken);
  }

  private toData(
    file: File & {
      folderId?: number | null;
      previewUrl?: string | null;
      previewMimeType?: string | null;
      previewMetaJson?: unknown;
      conversionStatus?: string;
      conversionError?: string | null;
    },
  ): FileData {
    return {
      ...file,
      folderId: file.folderId ?? null,
      previewUrl: file.previewUrl ?? null,
      previewMimeType: file.previewMimeType ?? null,
      previewMetaJson: file.previewMetaJson ?? null,
      conversionStatus: file.conversionStatus ?? "NONE",
      conversionError: file.conversionError ?? null,
      isReadOnly: Boolean((file as any).isReadOnly),
      isSuperseded: Boolean((file as any).isSuperseded),
      createdAt: file.createdAt.toISOString(),
      updatedAt: file.updatedAt.toISOString(),
    };
  }

  private toFolderData(folder: any): FolderData {
    return {
      id: folder.id,
      name: folder.name,
      path: folder.path,
      parentId: folder.parentId ?? null,
      projectId: folder.projectId ?? null,
      taskId: folder.taskId ?? null,
      isDeleted: Boolean(folder.isDeleted),
      createdBy: folder.createdBy,
      createdAt:
        folder.createdAt instanceof Date
          ? folder.createdAt.toISOString()
          : String(folder.createdAt),
      updatedAt:
        folder.updatedAt instanceof Date
          ? folder.updatedAt.toISOString()
          : String(folder.updatedAt),
    };
  }

  private normalize(data: UpdateFileData & { folderId?: number | null }) {
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new BadRequestException("File data is required");
    }
    if (
      data.fileName !== undefined &&
      (typeof data.fileName !== "string" ||
        !data.fileName.trim() ||
        data.fileName.trim().length > 191)
    ) {
      throw new BadRequestException(
        "File name must contain 1 to 191 characters",
      );
    }
    if (data.originalName != null && typeof data.originalName !== "string") {
      throw new BadRequestException("Original name must be a string");
    }
    if (data.mimeType != null) {
      if (typeof data.mimeType !== "string") {
        throw new BadRequestException("Mime type must be a string");
      }
      if (hasControlChars(data.mimeType)) {
        throw new BadRequestException("Mime type contains invalid characters");
      }
    }
    if (
      data.size != null &&
      (typeof data.size !== "number" ||
        !Number.isFinite(data.size) ||
        data.size < 0)
    ) {
      throw new BadRequestException("Size must be a non-negative number");
    }
    let normalizedUrl: string | null | undefined = data.url;
    if (data.url != null) {
      if (typeof data.url !== "string") {
        throw new BadRequestException("URL must be a string");
      }
      const rawUrl = data.url.trim();
      if (!rawUrl) {
        throw new BadRequestException(
          "URL must be a valid http(s) URL or an /uploads/ path",
        );
      }
      if (/^[a-z][a-z0-9+.-]*:/i.test(rawUrl)) {
        try {
          normalizedUrl = parseExternalHttpUrl(rawUrl);
        } catch {
          throw new BadRequestException(
            "URL must be a valid http(s) URL or an /uploads/ path",
          );
        }
      } else {
        if (rawUrl.includes("\\") || rawUrl.includes("\0")) {
          throw new BadRequestException(
            "URL must be a valid http(s) URL or an /uploads/ path",
          );
        }
        const localPath = rawUrl.startsWith("uploads/")
          ? `/${rawUrl}`
          : rawUrl;
        const segments = parseUploadRelativePath(localPath, "URL");
        resolveSafeInsideUploads(UPLOAD_DIR, segments, { allowRoot: false });
        normalizedUrl = this.folderPublicPath(segments);
      }
    }
    if (data.description != null && typeof data.description !== "string") {
      throw new BadRequestException("Description must be a string");
    }
    if (data.taskId != null) this.id(data.taskId);
    if (data.folderId != null) this.id(data.folderId);
    return {
      fileName: data.fileName?.trim(),
      originalName: data.originalName,
      mimeType: data.mimeType,
      size: data.size,
      url: normalizedUrl,
      description: data.description,
      taskId: data.taskId,
      folderId: data.folderId,
    };
  }

  private folderSegments(folder?: string, required = false): string[] {
    const segments = parseRelativeFolderInput(folder);
    if (segments.length === 0 && required) {
      throw new BadRequestException("Folder name is required");
    }
    return segments;
  }

  private folderPublicPath(segments: string[]): string {
    return segments.length > 0 ? `/uploads/${segments.join("/")}` : "/uploads";
  }

  private async findFolder(idOrName: number | string, db: any = this.prisma) {
    const isNum =
      typeof idOrName === "number" ||
      (typeof idOrName === "string" && /^\d+$/.test(idOrName));
    const folder = await db.folder.findFirst({
      where: isNum
        ? { id: Number(idOrName), isDeleted: false }
        : { name: String(idOrName), isDeleted: false },
    });
    if (!folder) throw new NotFoundException("Folder not found");
    return folder;
  }

  async getFiles(
    query: FileListQuery = {},
    actorUserId?: number,
  ): Promise<FileListData> {
    const actor = await this.authz.loadActor(actorUserId);
    const { page = 1, pageSize = 10 } = query;
    if (
      !Number.isSafeInteger(page) ||
      page < 1 ||
      !Number.isInteger(pageSize) ||
      pageSize < 1 ||
      pageSize > 100 ||
      !Number.isSafeInteger((page - 1) * pageSize)
    ) {
      throw new BadRequestException("Invalid pagination");
    }
    if (query.projectId != null) {
      await this.authz.assertProjectAccess(actor, this.id(query.projectId), "read");
    }
    if (query.taskId != null) {
      await this.authz.assertTaskAccess(actor, this.id(query.taskId), "read");
    }
    if (query.folderId != null) {
      await this.authz.assertFolderAccess(actor, this.id(query.folderId), "read");
    }
    if (query.uploadedBy != null) this.id(query.uploadedBy);
    if (query.search !== undefined && typeof query.search !== "string") {
      throw new BadRequestException("Search must be a string");
    }

    const andFilters: Prisma.FileWhereInput[] = [];
    if (actor.role !== "ADMIN") {
      const allowed = await this.authz.getAccessibleProjectIds(actor);
      if (allowed !== "ALL") {
        andFilters.push({
          OR: [
            ...(allowed.length > 0
              ? [
                  { projectId: { in: allowed } },
                  {
                    projectId: null,
                    task: { projectId: { in: allowed }, project: { isDelete: false } },
                  },
                ]
              : []),
            { projectId: null, taskId: null, uploadedBy: actor.userId },
          ],
        });
      }
      const restrictedProjectIds =
        await this.authz.getProjectsWithoutQuotationAccess(actor);
      if (restrictedProjectIds.length > 0) {
        const linkedExportIds: number[] =
          (this.prisma as any).projectQuotation?.findMany
            ? (
                await (this.prisma as any).projectQuotation.findMany({
                  where: {
                    projectId: { in: restrictedProjectIds },
                    exportedFileId: { not: null },
                  },
                  select: { exportedFileId: true },
                })
              )
                .map((q: any) => Number(q.exportedFileId))
                .filter((id: number) => Number.isSafeInteger(id) && id > 0)
            : [];
        andFilters.push({
          NOT: {
            OR: [
              {
                projectId: { in: restrictedProjectIds },
                isReadOnly: true,
              },
              ...(linkedExportIds.length > 0
                ? [{ id: { in: linkedExportIds } }]
                : []),
            ],
          },
        });
      }
    }

    const search = query.search?.trim() ?? "";
    if (search) {
      andFilters.push({
        OR: [
          { fileName: { contains: search } },
          { originalName: { contains: search } },
        ],
      });
    }

    const where: Prisma.FileWhereInput = {
      isSuperseded: false,
      ...(query.projectId != null
        ? { projectId: query.projectId, project: { isDelete: false } }
        : {}),
      ...(query.taskId != null ? { taskId: query.taskId } : {}),
      ...(query.folderId != null ? { folderId: query.folderId } : {}),
      ...(query.uploadedBy != null ? { uploadedBy: query.uploadedBy } : {}),
      ...(query.mimeType ? { mimeType: query.mimeType } : {}),
      ...(andFilters.length > 0 ? { AND: andFilters } : {}),
    };
    const [files, total] = await Promise.all([
      this.prisma.file.findMany({
        where,
        skip: (page - 1) * pageSize,
        take: pageSize,
        orderBy: { id: "desc" },
      }),
      this.prisma.file.count({ where }),
    ]);
    return {
      data: files.map((file) => this.toData(file)),
      page,
      pageSize,
      total,
      totalPages: Math.ceil(total / pageSize),
    };
  }

  async getFile(id: number, actorUserId?: number): Promise<FileData> {
    const actor = await this.authz.loadActor(actorUserId);
    const fileId = this.id(id);
    await this.authz.assertFileAccess(actor, fileId, "read");
    const file = await this.prisma.file.findFirst({
      where: { id: fileId },
    });
    if (!file) throw new NotFoundException("File not found");
    return this.toData(file);
  }

  async createFolder(
    input: string | CreateFolderData,
    accessToken?: string,
    actorUserId?: number,
  ): Promise<FolderData> {
    const data: CreateFolderData =
      typeof input === "string" ? { name: input } : input;
    const folderName = assertValidSegmentName(data?.name, "Folder name");
    const createdBy = this.resolveActorUserId(accessToken, actorUserId);
    const actor = await this.authz.loadActor(createdBy);

    return (this.prisma as any).$transaction(async (db: any) => {
      if (data.parentId != null) {
        await this.authz.assertFolderAccess(
          actor,
          this.id(data.parentId),
          "write",
          db,
        );
      }

      const parent =
        data.parentId != null
          ? await db.folder.findFirst({
              where: { id: this.id(data.parentId), isDeleted: false },
            })
          : null;
      if (data.parentId != null && !parent)
        throw new NotFoundException("Parent folder not found");

      let parentSegments: string[] | null = null;
      if (parent) {
        parentSegments = parseUploadRelativePath(
          parent.path,
          "Parent folder path",
        );
        resolveSafeInsideUploads(UPLOAD_DIR, parentSegments, {
          allowRoot: false,
        });
      }

      const explicitProjectId =
        data.projectId != null ? this.id(data.projectId) : null;
      const explicitTaskId =
        data.taskId != null ? this.id(data.taskId) : null;

      let task: { id: number; projectId: number } | null = null;
      if (explicitTaskId != null) {
        await this.authz.assertTaskAccess(actor, explicitTaskId, "write", db);
        task = await db.task.findUnique({
          where: { id: explicitTaskId },
          select: { id: true, projectId: true },
        });
        if (!task) throw new NotFoundException("Task not found");
      }

      if (parent && explicitProjectId != null && parent.projectId !== explicitProjectId) {
        throw new BadRequestException(
          "Project ID does not match parent folder's project",
        );
      }
      if (task && explicitProjectId != null && task.projectId !== explicitProjectId) {
        throw new BadRequestException(
          "Project ID does not match task's project",
        );
      }
      if (parent && task) {
        if (parent.projectId !== task.projectId) {
          throw new BadRequestException(
            "Task and parent folder must belong to the same project",
          );
        }
        if (parent.taskId != null && parent.taskId !== task.id) {
          throw new BadRequestException(
            "Task does not match parent folder's task",
          );
        }
      }

      const projectId =
        explicitProjectId ?? parent?.projectId ?? task?.projectId ?? null;
      const taskId = explicitTaskId ?? parent?.taskId ?? null;

      if (projectId != null) {
        await this.authz.assertProjectAccess(actor, projectId, "write", db);
      }

      const segments = parentSegments
        ? [...parentSegments, folderName]
        : taskId != null
          ? ["tasks", String(taskId), folderName]
          : projectId != null
            ? ["projects", String(projectId), folderName]
            : [folderName];

      const fullDir = resolveSafeInsideUploads(UPLOAD_DIR, segments, {
        allowRoot: false,
      });
      const publicPath = this.folderPublicPath(segments);
      await mkdir(fullDir, { recursive: true });

      const created = await db.folder.create({
        data: {
          name: folderName,
          path: publicPath,
          parentId: parent?.id ?? null,
          projectId,
          taskId,
          createdBy: actor.userId,
        },
      });
      return this.toFolderData(created);
    });
  }

  async getFolders(
    query: FolderListQuery = {},
    actorUserId?: number,
  ): Promise<FolderData[]> {
    const actor = await this.authz.loadActor(actorUserId);
    if (query.projectId != null) {
      await this.authz.assertProjectAccess(actor, this.id(query.projectId), "read");
    }
    if (query.taskId != null) {
      await this.authz.assertTaskAccess(actor, this.id(query.taskId), "read");
    }
    if (query.parentId != null) {
      await this.authz.assertFolderAccess(actor, this.id(query.parentId), "read");
    }

    const where: any = {
      isDeleted: false,
      ...(query.projectId != null ? { projectId: query.projectId } : {}),
      ...(query.taskId != null ? { taskId: query.taskId } : {}),
      ...(query.parentId !== undefined ? { parentId: query.parentId } : {}),
    };

    if (actor.role !== "ADMIN") {
      const allowed = await this.authz.getAccessibleProjectIds(actor);
      if (allowed !== "ALL") {
        where.AND = [
          {
            OR: [
              ...(allowed.length > 0
                ? [
                    { projectId: { in: allowed } },
                    {
                      projectId: null,
                      task: { projectId: { in: allowed }, project: { isDelete: false } },
                    },
                  ]
                : []),
              { projectId: null, taskId: null, createdBy: actor.userId },
            ],
          },
        ];
      }
    }

    const folders = await (this.prisma as any).folder.findMany({
      where,
      orderBy: { id: "desc" },
    });
    return folders.map((f: any) => this.toFolderData(f));
  }

  async updateFolder(
    idOrOldName: number | string,
    newName: string,
    actorUserId?: number,
  ): Promise<FolderData> {
    const actor = await this.authz.loadActor(actorUserId);
    const sanitized = assertValidSegmentName(newName, "Folder name");

    const folder = await this.findFolder(idOrOldName);
    await this.authz.assertFolderAccess(actor, folder.id, "write");
    const oldSegments = parseUploadRelativePath(folder.path, "Folder path");
    const oldDir = resolveSafeInsideUploads(UPLOAD_DIR, oldSegments, {
      allowRoot: false,
    });

    const newSegments = [...oldSegments.slice(0, -1), sanitized];
    const newDir = resolveSafeInsideUploads(UPLOAD_DIR, newSegments, {
      allowRoot: false,
    });
    const newPublicPath = this.folderPublicPath(newSegments);
    if (oldDir !== newDir) await rename(oldDir, newDir).catch(() => {});

    const updated = await (this.prisma as any).folder.update({
      where: { id: folder.id },
      data: { name: sanitized, path: newPublicPath },
    });
    return this.toFolderData(updated);
  }

  async deleteFolder(
    input: number | string,
    actorUserId?: number,
  ): Promise<void> {
    const actor = await this.authz.loadActor(actorUserId);
    const folder = await this.findFolder(input);
    await this.authz.assertFolderAccess(actor, folder.id, "write");
    resolveStoredUploadPath(UPLOAD_DIR, folder.path, "Folder path");
    await (this.prisma as any).folder.update({
      where: { id: folder.id },
      data: { isDeleted: true },
    });
  }

  async createFile(
    data: CreateFileData,
    accessToken?: string,
    file?: UploadedFileData,
    actorUserId?: number,
  ): Promise<FileData> {
    const values = this.normalize(data);
    if (file && !file.buffer?.length)
      throw new BadRequestException("Uploaded file is empty");
    const fileName =
      values.fileName ?? file?.originalname?.trim().slice(0, 191);
    if (!fileName) throw new BadRequestException("File name is required");
    const uploadedBy = this.resolveActorUserId(accessToken, actorUserId);
    const actor = await this.authz.loadActor(uploadedBy);
    const projectId = data.projectId != null ? this.id(data.projectId) : null;
    let targetSegments = this.folderSegments(data.folder);
    resolveSafeInsideUploads(UPLOAD_DIR, targetSegments, { allowRoot: true });
    const storedName = file
      ? buildSafeStoredFileName(file.originalname)
      : undefined;

    let writtenFilePath: string | undefined;

    let saved: FileData;
    try {
      saved = await (this.prisma as any).$transaction(async (db: any) => {
        const explicitProjectId = projectId;
        const explicitTaskId = values.taskId ?? null;
        let folder: any = null;
        let task: { id: number; projectId: number } | null = null;

        if (explicitProjectId != null) {
          await this.authz.assertProjectAccess(actor, explicitProjectId, "write", db);
        }
        if (explicitTaskId != null) {
          await this.authz.assertTaskAccess(actor, explicitTaskId, "write", db);
          task = await db.task.findUnique({
            where: { id: explicitTaskId },
            select: { id: true, projectId: true },
          });
          if (!task) throw new NotFoundException("Task not found");
        }

        if (values.folderId != null) {
          await this.authz.assertFolderAccess(actor, values.folderId, "write", db);
          folder = await db.folder.findFirst({
            where: { id: values.folderId, isDeleted: false },
          });
          if (!folder) throw new NotFoundException("Folder not found");
          const folderSegments = parseUploadRelativePath(
            folder.path,
            "Folder path",
          );
          resolveSafeInsideUploads(UPLOAD_DIR, folderSegments, {
            allowRoot: false,
          });
          if (!data.folder) targetSegments = folderSegments;
        }

        if (folder && explicitProjectId != null && folder.projectId !== explicitProjectId) {
          throw new BadRequestException(
            "Project ID does not match folder's project",
          );
        }
        if (task && explicitProjectId != null && task.projectId !== explicitProjectId) {
          throw new BadRequestException(
            "Project ID does not match task's project",
          );
        }
        if (folder && task) {
          if (folder.projectId !== task.projectId) {
            throw new BadRequestException(
              "Task and folder must belong to the same project",
            );
          }
          if (folder.taskId != null && folder.taskId !== task.id) {
            throw new BadRequestException(
              "Task does not match folder's task",
            );
          }
        }

        const savedFolderId: number | null = folder?.id ?? null;
        const savedProjectId: number | null =
          explicitProjectId ?? folder?.projectId ?? task?.projectId ?? null;
        const savedTaskId: number | null =
          explicitTaskId ?? folder?.taskId ?? null;

        if (file && storedName) {
          const targetDir = resolveSafeInsideUploads(
            UPLOAD_DIR,
            targetSegments,
            { allowRoot: true },
          );
          const filePath = resolveSafeInsideUploads(
            UPLOAD_DIR,
            [...targetSegments, storedName],
            { allowRoot: false },
          );
          await mkdir(targetDir, { recursive: true });
          await writeFile(filePath, file.buffer);
          writtenFilePath = filePath;
        }

        return this.toData(
          await db.file.create({
            data: {
              ...values,
              fileName,
              originalName:
                values.originalName ?? file?.originalname?.slice(0, 191),
              mimeType: values.mimeType ?? file?.mimetype,
              size: values.size ?? file?.size,
              url: storedName
                ? `${this.folderPublicPath(targetSegments)}/${storedName}`
                : values.url,
              key: randomUUID(),
              projectId: savedProjectId,
              taskId: savedTaskId,
              folderId: savedFolderId,
              uploadedBy: actor.userId,
            },
          }),
        );
      });
    } catch (error) {
      if (writtenFilePath) await unlink(writtenFilePath).catch(() => {});
      throw error;
    }

    let result = saved;
    if (file && isCadExtension(getCadExtension(saved))) {
      try {
        const preview = await this.cadPreview.processFile(saved, {
          buffer: file.buffer,
        });
        const updated = await (this.prisma as any).file.update({
          where: { id: saved.id },
          data: {
            previewUrl: preview.previewUrl,
            previewMimeType: preview.previewMimeType,
            previewMetaJson: preview.previewMetaJson,
            conversionStatus: preview.conversionStatus,
            conversionError: preview.conversionError,
          },
        });
        result = this.toData(updated);
      } catch {
        // Preview extraction must never abort or fail the file upload itself.
      }
    }

    if (this.notifications && result.projectId != null) {
      const project = await this.prisma.project.findUnique({
        where: { id: result.projectId, isDelete: false },
        select: {
          name: true,
          createdBy: true,
          managerIds: true,
          participantIds: true,
        },
      });
      if (project) {
        await this.notifications.notifyUsers({
          userIds: [
            project.createdBy,
            ...this.authz.parseMemberIds(project.managerIds),
            ...this.authz.parseMemberIds(project.participantIds),
          ],
          actorId: actor.userId,
          type: "FILE_UPLOADED",
          title: `New file: ${result.originalName || result.fileName}`,
          body: project.name
            ? `Uploaded to ${project.name}`
            : result.fileName,
          entityType: "FILE",
          entityId: result.id,
          linkUrl: "/files",
        });
      }
    }

    return result;
  }

  async updateFile(
    id: number,
    data: UpdateFileData,
    actorUserId?: number,
  ): Promise<FileData> {
    const actor = await this.authz.loadActor(actorUserId);
    const fileId = this.id(id);
    const values = this.normalize(data);
    return this.prisma.$transaction(async (db) => {
      await this.authz.assertFileAccess(actor, fileId, "write", db);
      const file = await db.file.findFirst({ where: { id: fileId } });
      if (!file) throw new NotFoundException("File not found");
      if ((file as any).isReadOnly === true) {
        throw new ForbiddenException(
          "Không thể chỉnh sửa file chỉ đọc (read-only)",
        );
      }
      let task: { id: number; projectId: number } | null = null;
      let folder: { id: number; projectId: number | null; taskId: number | null } | null = null;

      if (values.taskId != null) {
        await this.authz.assertTaskAccess(actor, values.taskId, "write", db);
        task = await db.task.findUnique({ where: { id: values.taskId } });
        if (!task) throw new NotFoundException("Task not found");
        if (task.projectId !== file.projectId) {
          throw new BadRequestException("Task must belong to same project");
        }
      }
      if (values.folderId != null) {
        await this.authz.assertFolderAccess(actor, values.folderId, "write", db);
        folder = await (db as any).folder.findFirst({
          where: { id: values.folderId, isDeleted: false },
          select: { id: true, projectId: true, taskId: true },
        });
        if (!folder) throw new NotFoundException("Folder not found");
        if (folder.projectId !== file.projectId) {
          throw new BadRequestException("Folder must belong to same project");
        }
      }
      if (folder && task) {
        if (folder.projectId !== task.projectId) {
          throw new BadRequestException(
            "Task and folder must belong to the same project",
          );
        }
        if (folder.taskId != null && folder.taskId !== task.id) {
          throw new BadRequestException(
            "Task does not match folder's task",
          );
        }
      }
      return this.toData(
        await db.file.update({ where: { id: fileId }, data: values }),
      );
    });
  }

  async prepareFileDownload(
    id: number,
    actorUserId?: number,
    variant?: string,
  ): Promise<FileDownloadTarget> {
    const actor = await this.authz.loadActor(actorUserId);
    const fileId = this.id(id);
    await this.authz.assertFileAccess(actor, fileId, "read");
    const file = await this.prisma.file.findFirst({ where: { id: fileId } });
    if (!file) throw new NotFoundException("File not found");

    if (variant === "preview") {
      if (!file.previewUrl) {
        throw new NotFoundException("Preview not available for this file");
      }
      return resolveFileDownloadTarget(
        {
          url: file.previewUrl,
          originalName: file.previewUrl.split("/").pop() || "preview",
          fileName: "preview",
          mimeType: file.previewMimeType,
        },
        UPLOAD_DIR,
      );
    }

    return resolveFileDownloadTarget(file, UPLOAD_DIR);
  }

  async generatePreview(
    id: number,
    actorUserId?: number,
  ): Promise<FileData> {
    const actor = await this.authz.loadActor(actorUserId);
    const fileId = this.id(id);
    await this.authz.assertFileAccess(actor, fileId, "write");
    const file = await this.prisma.file.findFirst({ where: { id: fileId } });
    if (!file) throw new NotFoundException("File not found");

    const preview = await this.cadPreview.processFile(file);
    const updated = await (this.prisma as any).file.update({
      where: { id: fileId },
      data: {
        previewUrl: preview.previewUrl,
        previewMimeType: preview.previewMimeType,
        previewMetaJson: preview.previewMetaJson,
        conversionStatus: preview.conversionStatus,
        conversionError: preview.conversionError,
      },
    });
    if (file.previewUrl && file.previewUrl !== preview.previewUrl) {
      await this.cadPreview.deletePreviewSafely(file.previewUrl);
    }
    return this.toData(updated);
  }

  async deleteFile(id: number, actorUserId?: number): Promise<void> {
    const actor = await this.authz.loadActor(actorUserId);
    const fileId = this.id(id);
    await this.authz.assertFileAccess(actor, fileId, "write");
    const file = await this.prisma.file.findFirst({ where: { id: fileId } });
    if (!file) throw new NotFoundException("File not found");
    if ((file as any).isReadOnly === true) {
      throw new ForbiddenException(
        "Không thể xóa file chỉ đọc (read-only)",
      );
    }
    if (file.url && !/^https?:\/\//i.test(file.url)) {
      resolveStoredUploadPath(UPLOAD_DIR, file.url, "File path");
    }
    if (file.previewUrl) {
      await this.cadPreview.deletePreviewSafely(file.previewUrl);
    }
    await this.prisma.file.delete({ where: { id: fileId } }).catch((error) => {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2025"
      ) {
        throw new NotFoundException("File not found");
      }
      throw error;
    });
  }
}
