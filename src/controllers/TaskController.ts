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
  CreateTaskData,
  ITaskService,
  TaskPriority,
  TaskStatus,
  TaskType,
  UpdateTaskData,
} from "../IService/ITaskService";
import { TASK_SERVICE } from "../TokenServices/Project.Token";
import { GuardMiddleware } from "../middlewares/guard.middleware";

@Controller("task")
@UseGuards(GuardMiddleware)
@Injectable()
export class TaskController {
  constructor(@Inject(TASK_SERVICE) private taskService: ITaskService) {}

  @Get("getTasks")
  async getTasks(
    @Query("projectId", new ParseIntPipe({ optional: true }))
    projectId?: number,
    @Query("search") search?: string,
    @Query("status") status?: TaskStatus,
    @Query("type") type?: TaskType,
    @Query("priority") priority?: TaskPriority,
    @Query("assigneeId", new ParseIntPipe({ optional: true }))
    assigneeId?: number,
    @Query("milestoneId", new ParseIntPipe({ optional: true }))
    milestoneId?: number,
    @Query("page", new DefaultValuePipe(1), ParseIntPipe) page: number = 1,
    @Query("pageSize", new DefaultValuePipe(10), ParseIntPipe)
    pageSize: number = 10,
    @Req() req?: Request,
  ) {
    return this.taskService.getTasks(
      {
        projectId,
        search,
        status,
        type,
        priority,
        assigneeId,
        milestoneId,
        page,
        pageSize,
      },
      Number((req as any)?.user?.sub),
    );
  }

  @Get("getTask/:id")
  async getTask(@Param("id", ParseIntPipe) id: number, @Req() req?: Request) {
    return this.taskService.getTask(id, Number((req as any)?.user?.sub));
  }

  @Post("createTask")
  async createTask(@Body() data: CreateTaskData, @Req() req: Request) {
    return this.taskService.createTask(
      data,
      undefined,
      Number((req as any).user?.sub),
    );
  }

  @Post("updateTask/:id")
  async updateTask(
    @Param("id", ParseIntPipe) id: number,
    @Body() data: UpdateTaskData,
    @Req() req?: Request,
  ) {
    return this.taskService.updateTask(
      id,
      data,
      Number((req as any)?.user?.sub),
    );
  }

  @Post("deleteTask/:id")
  async deleteTask(
    @Param("id", ParseIntPipe) id: number,
    @Req() req?: Request,
  ) {
    return this.taskService.deleteTask(id, Number((req as any)?.user?.sub));
  }
}
