import {
  Body,
  Controller,
  Delete,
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
  CreateLanguageData,
  ILanguageService,
  SetTranslationsData,
} from "../IService/ILanguageService";
import { LANGUAGE_SERVICE } from "../TokenServices/Project.Token";
import { GuardMiddleware } from "../middlewares/guard.middleware";

@Controller("language")
@UseGuards(GuardMiddleware)
@Injectable()
export class LanguageController {
  constructor(
    @Inject(LANGUAGE_SERVICE) private languageService: ILanguageService,
  ) {}

  @Get()
  async getLanguages(
    @Query("companyId", new ParseIntPipe({ optional: true })) companyId?: number,
    @Req() req?: Request,
  ) {
    return this.languageService.getLanguages(
      companyId,
      Number((req as any)?.user?.sub),
    );
  }

  @Post()
  async createLanguage(
    @Body() data: CreateLanguageData,
    @Req() req?: Request,
  ) {
    return this.languageService.createLanguage(
      data,
      Number((req as any)?.user?.sub),
    );
  }

  @Delete(":id")
  async deleteLanguage(
    @Param("id", ParseIntPipe) id: number,
    @Req() req?: Request,
  ) {
    return this.languageService.deleteLanguage(
      id,
      Number((req as any)?.user?.sub),
    );
  }

  @Get("translations")
  async getTranslations(
    @Query("companyId", new ParseIntPipe({ optional: true })) companyId: number | undefined,
    @Query("lang") lang: string,
    @Req() req?: Request,
  ) {
    return this.languageService.getTranslations(
      companyId,
      lang,
      Number((req as any)?.user?.sub),
    );
  }

  @Post("translations")
  async setTranslations(
    @Body() data: SetTranslationsData,
    @Req() req?: Request,
  ) {
    return this.languageService.setTranslations(
      data,
      Number((req as any)?.user?.sub),
    );
  }
}
