const MIN_SECRET_LENGTH = 32;
const KEYGEN_HINT =
  'Generate one with: node -e "console.log(require(\'crypto\').randomBytes(48).toString(\'hex\'))"';

function readRequiredSecret(name: string): string {
  const value = process.env[name]?.trim() ?? "";
  if (!value) {
    throw new Error(
      `Missing required environment variable ${name}. ${KEYGEN_HINT}`,
    );
  }
  if (value.length < MIN_SECRET_LENGTH) {
    throw new Error(
      `Environment variable ${name} must be at least ${MIN_SECRET_LENGTH} characters long. ${KEYGEN_HINT}`,
    );
  }
  return value;
}

export function getAccessTokenSecret(): string {
  return readRequiredSecret("ACCESS_TOKEN_SECRET");
}

export function getRefreshTokenSecret(): string {
  return readRequiredSecret("REFRESH_TOKEN_SECRET");
}

export function getLlmKeyEncryptionSecret(): string {
  return readRequiredSecret("LLM_KEY_ENCRYPTION_SECRET");
}

// Optional read-only decryption fallback during BYOK encryption key rotation.
export function getLlmKeyEncryptionSecretPrevious(): string | null {
  const value = process.env.LLM_KEY_ENCRYPTION_SECRET_PREVIOUS?.trim();
  return value ? value : null;
}

export function validateRequiredSecrets(): void {
  const errors: string[] = [];
  let accessSecret: string | undefined;
  let refreshSecret: string | undefined;

  try {
    accessSecret = getAccessTokenSecret();
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }

  try {
    refreshSecret = getRefreshTokenSecret();
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }

  try {
    getLlmKeyEncryptionSecret();
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }

  if (accessSecret && refreshSecret && accessSecret === refreshSecret) {
    errors.push(
      "REFRESH_TOKEN_SECRET must be different from ACCESS_TOKEN_SECRET.",
    );
  }

  if (errors.length > 0) {
    throw new Error(
      `Invalid security configuration:\n- ${errors.join("\n- ")}`,
    );
  }
}
