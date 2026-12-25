import {
  Body,
  Controller,
  DefaultValuePipe,
  Get,
  Inject,
  Injectable,
  Param,
  ParseIntPipe,
  Post,
  Query,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import type { Request } from "express";
import { FileInterceptor } from "@nestjs/platform-express";
import {
  IFileService,
  UpdateFileData,
  UploadedFileData,
} from "../IService/IFileService";
import { FILE_SERVICE } from "../TokenServices/Project.Token";
import { GuardMiddleware } from "../middlewares/guard.middleware";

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
  constructor(@Inject(FILE_SERVICE) private fileService: IFileService) {}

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

  @Post("createFile")
  @UseInterceptors(
    FileInterceptor("file", { limits: { fileSize: 50 * 1024 * 1024 } }),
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
}
