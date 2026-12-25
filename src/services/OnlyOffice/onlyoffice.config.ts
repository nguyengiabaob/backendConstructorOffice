import { createHash } from "node:crypto";

const MIN_ONLYOFFICE_JWT_SECRET_LENGTH = 32;

export type OfficeDocumentType = "word" | "cell" | "slide";

export const OFFICE_DOCUMENT_TYPES: Record<string, OfficeDocumentType> = {
  doc: "word",
  docx: "word",
  odt: "word",
  rtf: "word",
  txt: "word",
  xls: "cell",
  xlsx: "cell",
  ods: "cell",
  csv: "cell",
  ppt: "slide",
  pptx: "slide",
  odp: "slide",
};

export interface OnlyOfficeEnabledConfig {
  configured: true;
  publicUrl: string;
  internalUrl: string;
  backendUrl: string;
  jwtSecret: string;
}

export type OnlyOfficeConfig = { configured: false } | OnlyOfficeEnabledConfig;

function parseHttpBaseUrl(raw: string, envName: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${envName} must be a valid http(s) URL`);
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
    throw new Error(`${envName} must be a valid http(s) URL`);
  }
  return trimmed;
}

export function getOnlyOfficeConfig(): OnlyOfficeConfig {
  const rawPublic = process.env.ONLYOFFICE_PUBLIC_URL?.trim() ?? "";
  if (!rawPublic) {
    return { configured: false };
  }

  const publicUrl = parseHttpBaseUrl(rawPublic, "ONLYOFFICE_PUBLIC_URL");
  const rawInternal = process.env.ONLYOFFICE_INTERNAL_URL?.trim() || publicUrl;
  const internalUrl = parseHttpBaseUrl(rawInternal, "ONLYOFFICE_INTERNAL_URL");

  const rawBackend = process.env.ONLYOFFICE_BACKEND_URL?.trim() ?? "";
  if (!rawBackend) {
    throw new Error(
      "ONLYOFFICE_BACKEND_URL is required when ONLYOFFICE_PUBLIC_URL is set",
    );
  }
  const backendUrl = parseHttpBaseUrl(rawBackend, "ONLYOFFICE_BACKEND_URL");

  const jwtSecret = process.env.ONLYOFFICE_JWT_SECRET?.trim() ?? "";
  if (jwtSecret.length < MIN_ONLYOFFICE_JWT_SECRET_LENGTH) {
    throw new Error(
      `ONLYOFFICE_JWT_SECRET must be at least ${MIN_ONLYOFFICE_JWT_SECRET_LENGTH} characters long when ONLYOFFICE_PUBLIC_URL is set`,
    );
  }

  return {
    configured: true,
    publicUrl,
    internalUrl,
    backendUrl,
    jwtSecret,
  };
}

export function resolveOfficeDocumentType(
  extWithoutDot: string,
): OfficeDocumentType | null {
  return OFFICE_DOCUMENT_TYPES[extWithoutDot.trim().toLowerCase()] ?? null;
}

export function computeOnlyOfficeDocumentKey(file: {
  id: number;
  updatedAt: Date | string;
  size: number;
}): string {
  const updatedMs =
    file.updatedAt instanceof Date
      ? file.updatedAt.getTime()
      : new Date(file.updatedAt).getTime();
  return createHash("sha256")
    .update(`${file.id}:${Number.isFinite(updatedMs) ? updatedMs : 0}:${file.size}`)
    .digest("hex")
    .slice(0, 32);
}
