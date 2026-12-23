import { BadRequestException, Injectable } from "@nestjs/common";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import type { LanguageModel, ToolSet } from "ai";
import {
  assertValidLlmProvider,
  type LlmProviderId,
} from "./llm-key-vault.service";
import { shouldUseOpenRouterWebSearch } from "./mcp-intent-router";

export interface WebSearchModelConfig {
  model: LanguageModel;
  tools?: ToolSet;
  webSearchActive: boolean;
}

export interface LlmModelCatalogItem {
  id: string;
  label: string;
}

export interface LlmProviderCatalogItem {
  id: LlmProviderId;
  label: string;
  models: LlmModelCatalogItem[];
}

const MAX_MODEL_ID_LENGTH = 120;

export const LLM_PROVIDER_CATALOG: readonly LlmProviderCatalogItem[] = [
  {
    id: "google",
    label: "Google Gemini",
    models: [
      { id: "gemini-3.5-flash-lite", label: "Gemini 3.5 Flash-Lite" },
      { id: "gemini-3.6-flash", label: "Gemini 3.6 Flash" },
      { id: "gemini-3-flash-preview", label: "Gemini 3 Flash Preview" },
      { id: "gemini-3.1-pro", label: "Gemini 3.1 Pro" },
    ],
  },
  {
    id: "openai",
    label: "OpenAI ChatGPT",
    models: [
      { id: "gpt-6.1-terra", label: "GPT-6.1 Terra" },
      { id: "gpt-6.2-sol", label: "GPT-6.2 Sol" },
      { id: "gpt-6-luna", label: "GPT-6 Luna" },
      { id: "gpt-4.1-mini", label: "GPT-4.1 mini" },
      { id: "gpt-4o", label: "GPT-4o" },
    ],
  },
  {
    id: "anthropic",
    label: "Anthropic Claude",
    models: [
      { id: "claude-sonnet-5-6", label: "Claude Sonnet 5.6" },
      { id: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
      { id: "claude-opus-5-6", label: "Claude Opus 5.6" },
      { id: "claude-sonnet-4-20250514", label: "Claude Sonnet 4" },
    ],
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    models: [
      {
        id: "google/gemini-3.5-flash-lite",
        label: "Gemini 3.5 Flash-Lite (OpenRouter)",
      },
      {
        id: "anthropic/claude-sonnet-5-6",
        label: "Claude Sonnet 5.6 (OpenRouter)",
      },
      { id: "openai/gpt-6.2-sol", label: "GPT-6.2 Sol (OpenRouter)" },
      {
        id: "deepseek/deepseek-chat-v3-0324",
        label: "DeepSeek V3 (OpenRouter)",
      },
    ],
  },
] as const;

@Injectable()
export class ByokModelFactory {
  public getCatalog(): readonly LlmProviderCatalogItem[] {
    return LLM_PROVIDER_CATALOG;
  }

  public getCatalogModels(provider: LlmProviderId): LlmModelCatalogItem[] {
    const entry = LLM_PROVIDER_CATALOG.find((p) => p.id === provider);
    return entry ? entry.models.map((m) => ({ ...m })) : [];
  }

  public getDefaultModel(provider: LlmProviderId): string {
    const entry = LLM_PROVIDER_CATALOG.find((p) => p.id === provider);
    return entry?.models[0]?.id ?? "gemini-3.5-flash-lite";
  }

  public normalizeModelId(modelInput: unknown): string {
    if (typeof modelInput !== "string") {
      throw new BadRequestException("model is required");
    }
    const model = modelInput.trim();
    if (!model || model.length > MAX_MODEL_ID_LENGTH) {
      throw new BadRequestException(
        `model must be 1 to ${MAX_MODEL_ID_LENGTH} characters`,
      );
    }
    return model;
  }

  public createModel(
    providerInput: unknown,
    modelInput: unknown,
    apiKey: string,
  ): LanguageModel {
    const provider = assertValidLlmProvider(providerInput);
    const modelId = this.normalizeModelId(modelInput);

    switch (provider) {
      case "google": {
        const google = createGoogleGenerativeAI({ apiKey });
        return google(modelId);
      }
      case "anthropic": {
        const anthropic = createAnthropic({ apiKey });
        return anthropic(modelId);
      }
      case "openai": {
        const openai = createOpenAI({ apiKey });
        return openai(modelId);
      }
      case "openrouter": {
        // Use OpenAI Chat Completions API for broad OpenRouter model compatibility.
        const openrouter = createOpenAI({
          apiKey,
          baseURL: "https://openrouter.ai/api/v1",
        });
        return openrouter.chat(modelId);
      }
    }
  }

  public resolveWebSearchConfig(
    providerInput: unknown,
    apiKey: string,
    modelInput: unknown,
    message: string,
  ): WebSearchModelConfig {
    const provider = assertValidLlmProvider(providerInput);
    const modelId = this.normalizeModelId(modelInput);

    switch (provider) {
      case "google": {
        const google = createGoogleGenerativeAI({ apiKey });
        return {
          model: google(modelId),
          tools: {
            google_search: google.tools.googleSearch({}),
          },
          webSearchActive: true,
        };
      }
      case "openai": {
        const openai = createOpenAI({ apiKey });
        return {
          model: openai(modelId),
          tools: {
            web_search: openai.tools.webSearch({
              searchContextSize: "medium",
            }),
          },
          webSearchActive: true,
        };
      }
      case "anthropic": {
        const anthropic = createAnthropic({ apiKey });
        return {
          model: anthropic(modelId),
          tools: {
            web_search: anthropic.tools.webSearch_20250305({ maxUses: 3 }),
          },
          webSearchActive: true,
        };
      }
      case "openrouter": {
        const alreadyOnline = modelId.endsWith(":online");
        const useOnline = alreadyOnline || shouldUseOpenRouterWebSearch(message);
        const resolvedModelId =
          useOnline && !alreadyOnline ? `${modelId}:online` : modelId;
        const openrouter = createOpenAI({
          apiKey,
          baseURL: "https://openrouter.ai/api/v1",
        });
        return {
          model: openrouter.chat(resolvedModelId),
          webSearchActive: useOnline,
        };
      }
    }
  }
}
