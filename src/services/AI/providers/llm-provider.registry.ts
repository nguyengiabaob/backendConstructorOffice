import {
  BadRequestException,
  Injectable,
  ServiceUnavailableException,
} from "@nestjs/common";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import type { LanguageModel } from "ai";

export type AiProviderId = "google" | "openai";

export interface AiModelOption {
  id: string;
  label: string;
}

export interface AiProviderInfo {
  id: AiProviderId;
  label: string;
  configured: boolean;
  models: AiModelOption[];
}

export interface AiProvidersResponse {
  defaultProvider: AiProviderId;
  defaultModel: string;
  providers: AiProviderInfo[];
}

export interface ResolvedLlmModel {
  provider: AiProviderId;
  model: string;
  languageModel: LanguageModel;
}

const PROVIDER_CATALOG: Record<
  AiProviderId,
  { label: string; models: AiModelOption[] }
> = {
  google: {
    label: "Google Gemini",
    models: [
      { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash" },
      { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro" },
    ],
  },
  openai: {
    label: "OpenAI ChatGPT",
    models: [
      { id: "gpt-4.1-mini", label: "GPT-4.1 Mini" },
      { id: "gpt-4.1", label: "GPT-4.1" },
      { id: "gpt-4o", label: "GPT-4o" },
    ],
  },
};

export class AiProviderError extends ServiceUnavailableException {
  readonly code: string;
  constructor(message: string, code: string) {
    super({ message, code });
    this.code = code;
  }
}

@Injectable()
export class LlmProviderRegistry {
  private getApiKey(provider: AiProviderId): string | undefined {
    if (provider === "google") {
      return (
        process.env.GEMINI_API_KEY?.trim() ||
        process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim() ||
        undefined
      );
    }
    return process.env.OPENAI_API_KEY?.trim() || undefined;
  }

  public getDefaultProvider(): AiProviderId {
    const raw = process.env.AI_DEFAULT_PROVIDER?.trim().toLowerCase();
    if (raw === "google" || raw === "openai") return raw;
    return "google";
  }

  public getDefaultModel(provider: AiProviderId = this.getDefaultProvider()): string {
    const envModel = process.env.AI_DEFAULT_MODEL?.trim();
    const allowed = PROVIDER_CATALOG[provider].models;
    if (envModel && allowed.some((m) => m.id === envModel)) {
      return envModel;
    }
    return allowed[0].id;
  }

  public getProvidersInfo(): AiProvidersResponse {
    const defaultProvider = this.getDefaultProvider();
    const defaultModel = this.getDefaultModel(defaultProvider);
    const providers: AiProviderInfo[] = (
      Object.keys(PROVIDER_CATALOG) as AiProviderId[]
    ).map((id) => ({
      id,
      label: PROVIDER_CATALOG[id].label,
      configured: Boolean(this.getApiKey(id)),
      models: PROVIDER_CATALOG[id].models,
    }));

    return {
      defaultProvider,
      defaultModel,
      providers,
    };
  }

  public resolveModel(
    providerInput?: string,
    modelInput?: string,
  ): ResolvedLlmModel {
    const providerKey = (
      providerInput?.trim().toLowerCase() || this.getDefaultProvider()
    ) as AiProviderId;

    const catalogEntry = PROVIDER_CATALOG[providerKey];
    if (!catalogEntry) {
      throw new BadRequestException({
        message: `Unsupported AI provider "${providerInput}". Allowed providers: google, openai.`,
        code: "UNSUPPORTED_PROVIDER",
      });
    }

    const modelId =
      modelInput?.trim() ||
      (providerKey === this.getDefaultProvider()
        ? this.getDefaultModel(providerKey)
        : catalogEntry.models[0].id);

    if (!catalogEntry.models.some((m) => m.id === modelId)) {
      const allowedList = catalogEntry.models.map((m) => m.id).join(", ");
      throw new BadRequestException({
        message: `Unsupported model "${modelId}" for provider "${providerKey}". Allowed models: ${allowedList}.`,
        code: "UNSUPPORTED_MODEL",
      });
    }

    const apiKey = this.getApiKey(providerKey);
    if (!apiKey) {
      const envHint =
        providerKey === "google"
          ? "GEMINI_API_KEY (or GOOGLE_GENERATIVE_AI_API_KEY)"
          : "OPENAI_API_KEY";
      throw new AiProviderError(
        `${catalogEntry.label} is not configured on the server. Missing ${envHint}.`,
        "PROVIDER_NOT_CONFIGURED",
      );
    }

    const languageModel: LanguageModel =
      providerKey === "google"
        ? createGoogleGenerativeAI({ apiKey })(modelId)
        : createOpenAI({ apiKey })(modelId);

    return {
      provider: providerKey,
      model: modelId,
      languageModel,
    };
  }
}
