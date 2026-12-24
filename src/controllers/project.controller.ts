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
  UseGuards,
} from "@nestjs/common";
import type { Request } from "express";

import {
  CreateProjectData,
  IprojectService,
} from "../IService/IProjectService";
import { PROJECT_SERVICE } from "../TokenServices/Project.Token";
import { GuardMiddleware } from "../middlewares/guard.middleware";

@Controller("project")
@UseGuards(GuardMiddleware)
@Injectable()
export class ProjectController {
  constructor(
    @Inject(PROJECT_SERVICE)
    private projectService: IprojectService,
  ) {}
  @Get("getProjects")
  async getProjects(
    @Query("search") search?: string,
    @Query("page", new DefaultValuePipe(1), ParseIntPipe) page: number = 1,
    @Query("pageSize", new DefaultValuePipe(10), ParseIntPipe)
    pageSize: number = 10,
  ) {
    return this.projectService.getProjects(search, page, pageSize);
  }

  @Get("getProject/:id")
  async getProject(@Param("id", ParseIntPipe) id: number) {
    return this.projectService.getProject(id);
  }

  @Post("createProject")
  async createProject(
    @Body() data: CreateProjectData,
    @Req() req: Request,
  ) {
    return this.projectService.createProject(
      data,
      undefined,
      Number((req as any).user?.sub),
    );
  }
  @Post("updateProject/:id")
  async updateProject(
    @Param("id", ParseIntPipe) id: number,
    @Body() data: CreateProjectData,
  ) {
    return this.projectService.updateProject(id, data);
  }
  @Post("deleteProject/:id")
  async deleteProject(@Param("id") id: string) {
    return this.projectService.deleteProject(id);
  }
}
