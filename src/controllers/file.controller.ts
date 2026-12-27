import {
  Body,
  Controller,
  DefaultValuePipe,
  Delete,
  Get,
  Inject,
  Injectable,
  Param,
  ParseIntPipe,
  Post,
  Query,
  Req,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { FileInterceptor } from "@nestjs/platform-express";
import {
  IFileService,
  UpdateFileData,
  UploadedFileData,
} from "../IService/IFileService";
import { FILE_SERVICE } from "../TokenServices/Project.Token";
import { GuardMiddleware } from "../middlewares/guard.middleware";
import {
  isFileNotFoundOnDiskError,
  proxyRemoteFileDownload,
  sendFileDownloadResponse,
} from "../services/File/file-delivery.util";
import { getMaxUploadBytes } from "../services/File/cad-preview.service";
import {
  type CreateFileShareLinkInput,
  FileShareService,
} from "../services/File/file-share.service";
import {
  applyRateLimitHeaders,
  createRestRateLimitException,
  DEFAULT_RATE_LIMIT_WINDOW_MS,
  RateLimitService,
} from "../services/RateLimit/rate-limit.service";

const SHARE_LINK_CREATE_RATE_LIMIT = 20;
const SHARE_LINK_REVOKE_RATE_LIMIT = 30;
const GENERATE_PREVIEW_RATE_LIMIT = 10;

// Multipart fields arrive as strings; Number(NaN) fails id() validation in the service.
const optNum = (value: unknown) =>
  value === undefined ||
  value === null ||
  value === "" ||
  value === "null" ||
  value === "undefined"
    ? undefined
    : Number(value);

const optStr = (value: unknown) =>
  typeof value === "string" && !value.trim() ? undefined : (value as string | undefined);

@Controller("file")
@UseGuards(GuardMiddleware)
@Injectable()
export class FileController {
  private readonly rateLimit: RateLimitService;

  constructor(
    @Inject(FILE_SERVICE) private fileService: IFileService,
    private readonly fileShareService?: FileShareService,
    rateLimit?: RateLimitService,
  ) {
    this.rateLimit = rateLimit ?? new RateLimitService();
  }

  private enforceShareRateLimit(
    res: Response | undefined,
    key: string,
    limit: number,
  ): void {
    const rl = this.rateLimit.checkAndIncrement(
      key,
      limit,
      DEFAULT_RATE_LIMIT_WINDOW_MS,
    );
    if (!rl.allowed && res) {
      throw createRestRateLimitException(
        res,
        rl,
        "RATE_LIMITED",
        "Too many share link requests. Please retry shortly.",
      );
    }
    if (res) {
      applyRateLimitHeaders(res, rl);
    }
  }

  @Get("getFiles")
  async getFiles(
    @Query("projectId", new ParseIntPipe({ optional: true }))
    projectId?: number,
    @Query("taskId", new ParseIntPipe({ optional: true }))
    taskId?: number,
    @Query("folderId", new ParseIntPipe({ optional: true }))
    folderId?: number,
    @Query("search") search?: string,
    @Query("mimeType") mimeType?: string,
    @Query("uploadedBy", new ParseIntPipe({ optional: true }))
    uploadedBy?: number,
    @Query("page", new DefaultValuePipe(1), ParseIntPipe) page: number = 1,
    @Query("pageSize", new DefaultValuePipe(10), ParseIntPipe)
    pageSize: number = 10,
    @Req() req?: Request,
  ) {
    return this.fileService.getFiles(
      {
        projectId,
        taskId,
        folderId,
        search,
        mimeType,
        uploadedBy,
        page,
        pageSize,
      },
      Number((req as any)?.user?.sub),
    );
  }

  @Get("getFile/:id")
  async getFile(@Param("id", ParseIntPipe) id: number, @Req() req?: Request) {
    return this.fileService.getFile(id, Number((req as any)?.user?.sub));
  }

  @Get("download/:id")
  async downloadFile(
    @Param("id", ParseIntPipe) id: number,
    @Req() req: Request,
    @Res() res: Response,
    @Query("variant") variant?: string,
  ) {
    try {
      const target = await this.fileService.prepareFileDownload(
        id,
        Number((req as any)?.user?.sub),
        variant,
      );
      sendFileDownloadResponse(res, target);
    } catch (error) {
      if (isFileNotFoundOnDiskError(error)) {
        const qs = variant ? `?variant=${encodeURIComponent(variant)}` : "";
        const proxied = await proxyRemoteFileDownload(
          req,
          res,
          `/api/file/download/${id}${qs}`,
          { forwardAuth: true },
        );
        if (proxied) return;
      }
      throw error;
    }
  }

  @Post(":id/generate-preview")
  async generatePreview(
    @Param("id", ParseIntPipe) id: number,
    @Req() req?: Request,
    @Res({ passthrough: true }) res?: Response,
  ) {
    const userId = Number((req as any)?.user?.sub);
    this.enforceShareRateLimit(
      res,
      `file-preview:user:${userId}`,
      GENERATE_PREVIEW_RATE_LIMIT,
    );
    return this.fileService.generatePreview(id, userId);
  }

  @Post("createFile")
  @UseInterceptors(
    FileInterceptor("file", { limits: { fileSize: getMaxUploadBytes() } }),
  )
  async createFile(
    @UploadedFile() file: UploadedFileData | undefined,
    @Body() body: Record<string, any> = {},
    @Req() req?: Request,
  ) {
    return this.fileService.createFile(
      {
        projectId: optNum(body?.projectId),
        taskId: optNum(body?.taskId),
        folderId: optNum(body?.folderId),
        folder: optStr(body?.folder),
        fileName: optStr(body?.fileName),
        originalName: optStr(body?.originalName),
        mimeType: optStr(body?.mimeType),
        size: optNum(body?.size),
        url: optStr(body?.url),
        description: body?.description,
      },
      undefined,
      file,
      Number((req as any)?.user?.sub),
    );
  }

  @Post("updateFile/:id")
  async updateFile(
    @Param("id", ParseIntPipe) id: number,
    @Body() data: UpdateFileData,
    @Req() req?: Request,
  ) {
    return this.fileService.updateFile(
      id,
      data,
      Number((req as any)?.user?.sub),
    );
  }

  @Get("getFolders")
  async getFolders(
    @Query("projectId", new ParseIntPipe({ optional: true }))
    projectId?: number,
    @Query("taskId", new ParseIntPipe({ optional: true }))
    taskId?: number,
    @Query("parentId", new ParseIntPipe({ optional: true }))
    parentId?: number,
    @Req() req?: Request,
  ) {
    return this.fileService.getFolders(
      { projectId, taskId, parentId },
      Number((req as any)?.user?.sub),
    );
  }

  @Post("createFolder")
  async createFolder(
    @Body()
    body: {
      name: string;
      parentId?: number;
      projectId?: number;
      taskId?: number;
    },
    @Req() req?: Request,
  ) {
    return this.fileService.createFolder(
      {
        name: body?.name,
        parentId: optNum(body?.parentId),
        projectId: optNum(body?.projectId),
        taskId: optNum(body?.taskId),
      },
      undefined,
      Number((req as any)?.user?.sub),
    );
  }

  @Post("updateFolder")
  async updateFolder(
    @Body() body: { id?: number; oldName?: string; newName: string },
    @Req() req?: Request,
  ) {
    const target = body.id ?? body.oldName;
    return this.fileService.updateFolder(
      target as any,
      body.newName,
      Number((req as any)?.user?.sub),
    );
  }

  @Post("deleteFolder")
  async deleteFolder(
    @Body() body: { id?: number; name?: string },
    @Req() req?: Request,
  ) {
    const target = body.id ?? body.name;
    return this.fileService.deleteFolder(
      target as any,
      Number((req as any)?.user?.sub),
    );
  }

  @Post("deleteFolder/:id")
  async deleteFolderById(
    @Param("id", ParseIntPipe) id: number,
    @Req() req?: Request,
  ) {
    return this.fileService.deleteFolder(id, Number((req as any)?.user?.sub));
  }

  @Post("deleteFile/:id")
  async deleteFile(
    @Param("id", ParseIntPipe) id: number,
    @Req() req?: Request,
  ) {
    return this.fileService.deleteFile(id, Number((req as any)?.user?.sub));
  }

  @Post(":id/share-links")
  async createShareLink(
    @Param("id", ParseIntPipe) id: number,
    @Body() body: CreateFileShareLinkInput = {},
    @Req() req?: Request,
    @Res({ passthrough: true }) res?: Response,
  ) {
    const userId = Number((req as any)?.user?.sub);
    this.enforceShareRateLimit(
      res,
      `file-share-create:user:${userId}`,
      SHARE_LINK_CREATE_RATE_LIMIT,
    );
    return this.fileShareService!.createShareLink(id, body ?? {}, userId);
  }

  @Get(":id/share-links")
  async listShareLinks(
    @Param("id", ParseIntPipe) id: number,
    @Req() req?: Request,
  ) {
    return this.fileShareService!.listShareLinks(
      id,
      Number((req as any)?.user?.sub),
    );
  }

  @Delete("share-links/:linkId")
  async revokeShareLink(
    @Param("linkId", ParseIntPipe) linkId: number,
    @Req() req?: Request,
    @Res({ passthrough: true }) res?: Response,
  ) {
    const userId = Number((req as any)?.user?.sub);
    this.enforceShareRateLimit(
      res,
      `file-share-revoke:user:${userId}`,
      SHARE_LINK_REVOKE_RATE_LIMIT,
    );
    return this.fileShareService!.revokeShareLink(linkId, userId);
  }
}
