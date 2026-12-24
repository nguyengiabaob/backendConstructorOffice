import crypto from "node:crypto";
import { BadRequestException, Injectable } from "@nestjs/common";
import { PrismaService } from "../../../shared/Database/prisma.service";
import {
  getLlmKeyEncryptionSecret,
  getLlmKeyEncryptionSecretPrevious,
} from "../../config/secrets";

export class LlmKeyDecryptionError extends Error {
  public readonly code = "DECRYPTION_FAILED" as const;

  constructor(
    message = "Stored API key could not be decrypted. Please re-save your BYOK API key in Settings.",
  ) {
    super(message);
    this.name = "LlmKeyDecryptionError";
  }
}

export type LlmProviderId = "google" | "anthropic" | "openai" | "openrouter";

export const VALID_LLM_PROVIDERS: readonly LlmProviderId[] = [
  "google",
  "anthropic",
  "openai",
  "openrouter",
] as const;

const MAX_KEY_LENGTH = 4096;
const MAX_LABEL_LENGTH = 120;

export function isValidLlmProvider(value: unknown): value is LlmProviderId {
  return (
    typeof value === "string" &&
    (VALID_LLM_PROVIDERS as readonly string[]).includes(value)
  );
}

export function assertValidLlmProvider(value: unknown): LlmProviderId {
  if (!isValidLlmProvider(value)) {
    throw new BadRequestException(
      `Unsupported provider "${String(value)}". Supported: ${VALID_LLM_PROVIDERS.join(", ")}`,
    );
  }
  return value;
}

export interface EncryptedKeyPayload {
  encryptedKey: string;
  iv: string;
  authTag: string;
}

export interface ProviderKeyStatus {
  provider: LlmProviderId;
  hasKey: boolean;
  keyHint: string | null;
  label: string | null;
  updatedAt: Date | null;
}

@Injectable()
export class LlmKeyVaultService {
  constructor(private readonly prisma: PrismaService) {}

  private deriveKey(secret: string): Buffer {
    return crypto.createHash("sha256").update(secret).digest();
  }

  private getEncryptionKey(): Buffer {
    return this.deriveKey(getLlmKeyEncryptionSecret());
  }

  private decryptWithKey(payload: EncryptedKeyPayload, key: Buffer): string {
    const iv = Buffer.from(payload.iv, "base64");
    const authTag = Buffer.from(payload.authTag, "base64");
    const ciphertext = Buffer.from(payload.encryptedKey, "base64");

    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(authTag);

    const plaintext = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]);
    return plaintext.toString("utf8");
  }

  public buildKeyHint(rawKey: string): string {
    const trimmed = rawKey.trim();
    if (trimmed.length <= 4) {
      return "****";
    }
    if (trimmed.length <= 8) {
      return `${trimmed.slice(0, 2)}...${trimmed.slice(-2)}`;
    }
    return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
  }

  public encrypt(rawKey: string): EncryptedKeyPayload {
    const key = this.getEncryptionKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    const ciphertext = Buffer.concat([
      cipher.update(rawKey, "utf8"),
      cipher.final(),
    ]);
    const authTag = cipher.getAuthTag();

    return {
      encryptedKey: ciphertext.toString("base64"),
      iv: iv.toString("base64"),
      authTag: authTag.toString("base64"),
    };
  }

  public decrypt(payload: EncryptedKeyPayload): string {
    const primaryKey = this.getEncryptionKey();
    try {
      return this.decryptWithKey(payload, primaryKey);
    } catch {
      const previousSecret = getLlmKeyEncryptionSecretPrevious();
      if (previousSecret) {
        try {
          return this.decryptWithKey(payload, this.deriveKey(previousSecret));
        } catch {
          // Fall through to typed decryption error below.
        }
      }
      throw new LlmKeyDecryptionError();
    }
  }

  public async saveKey(
    userId: number,
    providerInput: unknown,
    rawKeyInput: unknown,
    labelInput?: unknown,
  ) {
    const provider = assertValidLlmProvider(providerInput);
    if (typeof rawKeyInput !== "string") {
      throw new BadRequestException("apiKey is required");
    }
    const rawKey = rawKeyInput.trim();
    if (!rawKey || rawKey.length > MAX_KEY_LENGTH) {
      throw new BadRequestException(
        `apiKey must be 1 to ${MAX_KEY_LENGTH} characters`,
      );
    }

    let label: string | null = null;
    if (labelInput !== undefined && labelInput !== null) {
      if (typeof labelInput !== "string") {
        throw new BadRequestException("label must be a string");
      }
      const trimmedLabel = labelInput.trim();
      if (trimmedLabel.length > MAX_LABEL_LENGTH) {
        throw new BadRequestException(
          `label must be at most ${MAX_LABEL_LENGTH} characters`,
        );
      }
      label = trimmedLabel || null;
    }

    const keyHint = this.buildKeyHint(rawKey);
    const { encryptedKey, iv, authTag } = this.encrypt(rawKey);

    const saved = await this.prisma.userLlmKey.upsert({
      where: {
        userId_provider: { userId, provider },
      },
      create: {
        userId,
        provider,
        label,
        keyHint,
        encryptedKey,
        iv,
        authTag,
      },
      update: {
        label,
        keyHint,
        encryptedKey,
        iv,
        authTag,
      },
      select: {
        provider: true,
        label: true,
        keyHint: true,
        updatedAt: true,
      },
    });

    return {
      provider: saved.provider as LlmProviderId,
      hasKey: true,
      keyHint: saved.keyHint,
      label: saved.label,
      updatedAt: saved.updatedAt,
    };
  }

  public async deleteKey(userId: number, providerInput: unknown) {
    const provider = assertValidLlmProvider(providerInput);
    await this.prisma.userLlmKey.deleteMany({
      where: { userId, provider },
    });
    return { provider, deleted: true };
  }

  public async listProviderStatus(
    userId: number,
  ): Promise<Map<LlmProviderId, ProviderKeyStatus>> {
    const rows = await this.prisma.userLlmKey.findMany({
      where: { userId },
      select: {
        provider: true,
        label: true,
        keyHint: true,
        updatedAt: true,
      },
    });

    const map = new Map<LlmProviderId, ProviderKeyStatus>();
    for (const provider of VALID_LLM_PROVIDERS) {
      map.set(provider, {
        provider,
        hasKey: false,
        keyHint: null,
        label: null,
        updatedAt: null,
      });
    }

    for (const row of rows) {
      if (!isValidLlmProvider(row.provider)) continue;
      map.set(row.provider, {
        provider: row.provider,
        hasKey: true,
        keyHint: row.keyHint,
        label: row.label,
        updatedAt: row.updatedAt,
      });
    }

    return map;
  }

  public async resolveRawKey(
    userId: number,
    providerInput: unknown,
    ephemeralApiKey?: unknown,
  ): Promise<string | null> {
    const provider = assertValidLlmProvider(providerInput);
    if (typeof ephemeralApiKey === "string" && ephemeralApiKey.trim()) {
      const trimmed = ephemeralApiKey.trim();
      if (trimmed.length > MAX_KEY_LENGTH) {
        throw new BadRequestException(
          `ephemeralApiKey must be at most ${MAX_KEY_LENGTH} characters`,
        );
      }
      return trimmed;
    }

    const record = await this.prisma.userLlmKey.findUnique({
      where: {
        userId_provider: { userId, provider },
      },
      select: {
        encryptedKey: true,
        iv: true,
        authTag: true,
      },
    });

    if (!record) return null;
    return this.decrypt(record);
  }
}
