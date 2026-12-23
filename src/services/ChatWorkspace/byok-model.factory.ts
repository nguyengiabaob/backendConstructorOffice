import { BadRequestException, Injectable } from "@nestjs/common";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import type { LanguageModel } from "ai";
import {
  assertValidLlmProvider,
  type LlmProviderId,
} from "./llm-key-vault.service";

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
      { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash" },
      { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro" },
      { id: "gemini-2.0-flash", label: "Gemini 2.0 Flash" },
    ],
  },
  {
    id: "anthropic",
    label: "Anthropic Claude",
    models: [
      { id: "claude-sonnet-4-20250514", label: "Claude Sonnet 4" },
      { id: "claude-3-7-sonnet-latest", label: "Claude 3.7 Sonnet" },
      { id: "claude-3-5-haiku-latest", label: "Claude 3.5 Haiku" },
    ],
  },
  {
    id: "openai",
    label: "OpenAI ChatGPT",
    models: [
      { id: "gpt-4.1-mini", label: "GPT-4.1 Mini" },
      { id: "gpt-4.1", label: "GPT-4.1" },
      { id: "gpt-4o", label: "GPT-4o" },
      { id: "o4-mini", label: "o4-mini" },
    ],
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    models: [
      { id: "google/gemini-2.5-flash", label: "Google Gemini 2.5 Flash" },
      { id: "anthropic/claude-sonnet-4", label: "Anthropic Claude Sonnet 4" },
      { id: "openai/gpt-4.1", label: "OpenAI GPT-4.1" },
      { id: "deepseek/deepseek-chat-v3-0324", label: "DeepSeek Chat V3" },
    ],
  },
] as const;

@Injectable()
export class ByokModelFactory {
  public getCatalog(): readonly LlmProviderCatalogItem[] {
    return LLM_PROVIDER_CATALOG;
  }

  public getDefaultModel(provider: LlmProviderId): string {
    const entry = LLM_PROVIDER_CATALOG.find((p) => p.id === provider);
    return entry?.models[0]?.id ?? "gemini-2.5-flash";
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
}
