export interface LanguageData {
  id: number;
  companyId: number;
  code: string;
  name: string;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CreateLanguageData {
  companyId?: number;
  code: string;
  name: string;
  isDefault?: boolean;
}

export interface SetTranslationsData {
  companyId?: number;
  lang: string;
  translations: Record<string, string>;
}

export interface ILanguageService {
  getLanguages(companyId?: number, actorUserId?: number): Promise<LanguageData[]>;
  createLanguage(data: CreateLanguageData, actorUserId?: number): Promise<LanguageData>;
  deleteLanguage(id: number, actorUserId?: number): Promise<void>;
  getTranslations(companyId: number | undefined, lang: string, actorUserId?: number): Promise<Record<string, string>>;
  setTranslations(data: SetTranslationsData, actorUserId?: number): Promise<{ count: number }>;
}
