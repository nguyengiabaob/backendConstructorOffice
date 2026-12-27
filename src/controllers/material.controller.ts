import {
  Body,
  Controller,
  DefaultValuePipe,
  Get,
  Injectable,
  Param,
  ParseIntPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import type { Request } from "express";
import type {
  CreateMaterialCatalogData,
  CreateMaterialTransactionData,
  CreateSupplierData,
  MaterialTxStatus,
  MaterialTxType,
  UpdateMaterialCatalogData,
  UpdateSupplierData,
  UpsertProjectMaterialPlanData,
} from "../IService/IMaterialService";
import { GuardMiddleware } from "../middlewares/guard.middleware";
import { MaterialService } from "../services/Material/material.service";

@Controller("materials")
@UseGuards(GuardMiddleware)
@Injectable()
export class MaterialController {
  constructor(private readonly materialService: MaterialService) {}

  // Static-prefix routes MUST stay above parameterized routes to prevent collisions.
  @Get("catalog")
  async listCatalog(
    @Query("search") search?: string,
    @Query("category") category?: string,
    @Query("activeOnly") activeOnly?: string,
    @Req() req?: Request,
  ) {
    return this.materialService.listCatalog(
      {
        search,
        category,
        activeOnly: activeOnly === undefined ? true : activeOnly !== "false",
      },
      Number((req as any)?.user?.sub),
    );
  }

  @Post("catalog/create")
  async createCatalogItem(
    @Body() data: CreateMaterialCatalogData,
    @Req() req?: Request,
  ) {
    return this.materialService.createCatalogItem(
      data,
      Number((req as any)?.user?.sub),
    );
  }

  @Post("catalog/:id/update")
  async updateCatalogItem(
    @Param("id", ParseIntPipe) id: number,
    @Body() data: UpdateMaterialCatalogData,
    @Req() req?: Request,
  ) {
    return this.materialService.updateCatalogItem(
      id,
      data,
      Number((req as any)?.user?.sub),
    );
  }

  @Post("catalog/:id/delete")
  async deleteCatalogItem(
    @Param("id", ParseIntPipe) id: number,
    @Req() req?: Request,
  ) {
    return this.materialService.deleteCatalogItem(
      id,
      Number((req as any)?.user?.sub),
    );
  }

  @Get("suppliers")
  async listSuppliers(
    @Query("search") search?: string,
    @Query("activeOnly") activeOnly?: string,
    @Req() req?: Request,
  ) {
    return this.materialService.listSuppliers(
      {
        search,
        activeOnly: activeOnly === undefined ? true : activeOnly !== "false",
      },
      Number((req as any)?.user?.sub),
    );
  }

  @Post("suppliers/create")
  async createSupplier(
    @Body() data: CreateSupplierData,
    @Req() req?: Request,
  ) {
    return this.materialService.createSupplier(
      data,
      Number((req as any)?.user?.sub),
    );
  }

  @Post("suppliers/:id/update")
  async updateSupplier(
    @Param("id", ParseIntPipe) id: number,
    @Body() data: UpdateSupplierData,
    @Req() req?: Request,
  ) {
    return this.materialService.updateSupplier(
      id,
      data,
      Number((req as any)?.user?.sub),
    );
  }

  @Post("suppliers/:id/delete")
  async deleteSupplier(
    @Param("id", ParseIntPipe) id: number,
    @Req() req?: Request,
  ) {
    return this.materialService.deleteSupplier(
      id,
      Number((req as any)?.user?.sub),
    );
  }

  @Post("transactions/:txId/post")
  async postTransaction(
    @Param("txId", ParseIntPipe) txId: number,
    @Req() req?: Request,
  ) {
    return this.materialService.postTransaction(
      txId,
      Number((req as any)?.user?.sub),
    );
  }

  @Post("transactions/:txId/cancel")
  async cancelTransaction(
    @Param("txId", ParseIntPipe) txId: number,
    @Req() req?: Request,
  ) {
    return this.materialService.cancelTransaction(
      txId,
      Number((req as any)?.user?.sub),
    );
  }

  @Get("projects/:projectId/summary")
  async getProjectSummary(
    @Param("projectId", ParseIntPipe) projectId: number,
    @Req() req?: Request,
  ) {
    return this.materialService.getProjectSummary(
      projectId,
      Number((req as any)?.user?.sub),
    );
  }

  @Post("projects/:projectId/plans/upsert")
  async upsertProjectMaterialPlan(
    @Param("projectId", ParseIntPipe) projectId: number,
    @Body() data: UpsertProjectMaterialPlanData,
    @Req() req?: Request,
  ) {
    return this.materialService.upsertProjectMaterialPlan(
      projectId,
      data,
      Number((req as any)?.user?.sub),
    );
  }

  @Post("projects/:projectId/plans/:planId/delete")
  async deleteProjectMaterialPlan(
    @Param("projectId", ParseIntPipe) projectId: number,
    @Param("planId", ParseIntPipe) planId: number,
    @Req() req?: Request,
  ) {
    return this.materialService.deleteProjectMaterialPlan(
      projectId,
      planId,
      Number((req as any)?.user?.sub),
    );
  }

  @Get("projects/:projectId/transactions")
  async listTransactions(
    @Param("projectId", ParseIntPipe) projectId: number,
    @Query("type") type?: MaterialTxType,
    @Query("status") status?: MaterialTxStatus,
    @Query("milestoneId", new ParseIntPipe({ optional: true }))
    milestoneId?: number,
    @Query("page", new DefaultValuePipe(1), ParseIntPipe) page: number = 1,
    @Query("pageSize", new DefaultValuePipe(50), ParseIntPipe)
    pageSize: number = 50,
    @Req() req?: Request,
  ) {
    return this.materialService.listTransactions(
      projectId,
      { type, status, milestoneId, page, pageSize },
      Number((req as any)?.user?.sub),
    );
  }

  @Post("projects/:projectId/transactions/create")
  async createTransaction(
    @Param("projectId", ParseIntPipe) projectId: number,
    @Body() data: CreateMaterialTransactionData,
    @Req() req?: Request,
  ) {
    return this.materialService.createTransaction(
      projectId,
      data,
      Number((req as any)?.user?.sub),
    );
  }
}
