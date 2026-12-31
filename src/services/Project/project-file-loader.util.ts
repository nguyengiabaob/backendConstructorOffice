import {
  BadRequestException,
  NotFoundException,
} from "@nestjs/common";
import { readFile, stat } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { resolveStoredUploadPath } from "../File/upload-path.util";

export const DEFAULT_UPLOAD_DIR = resolve(process.cwd(), "uploads");
const REMOTE_FALLBACK_TIMEOUT_MS = 30_000;

export interface StoredFileLike {
  id?: number;
  url?: string | null;
  fileName?: string | null;
  originalName?: string | null;
  mimeType?: string | null;
}

export function getDisplayFileName(file: StoredFileLike): string {
  return (
    file.originalName?.trim() ||
    file.fileName?.trim() ||
    (file.id ? `file-${file.id}` : "file")
  );
}

export function getFileExtension(file: StoredFileLike): string {
  for (const candidate of [file.originalName, file.fileName, file.url]) {
    if (typeof candidate === "string" && candidate.trim()) {
      const ext = extname(candidate.trim().split("?")[0]).toLowerCase();
      if (ext) return ext;
    }
  }
  return "";
}

export async function readStoredFileBuffer(
  file: StoredFileLike,
  options?: { maxBytes?: number; uploadDir?: string },
): Promise<Buffer> {
  const maxBytes = options?.maxBytes ?? 25 * 1024 * 1024;
  const uploadDir = options?.uploadDir
    ? resolve(options.uploadDir)
    : DEFAULT_UPLOAD_DIR;
  const displayName = getDisplayFileName(file);

  if (!file.url || typeof file.url !== "string" || !file.url.trim()) {
    throw new NotFoundException(`File "${displayName}" has no stored content`);
  }

  const rawUrl = file.url.trim();
  if (/^https?:\/\//i.test(rawUrl)) {
    throw new BadRequestException(
      `External URL files ("${displayName}") cannot be read directly by the AI extractor`,
    );
  }

  const filePath = resolveStoredUploadPath(uploadDir, rawUrl, "File path");
  try {
    const info = await stat(filePath);
    if (!info.isFile()) {
      throw new NotFoundException(`File "${displayName}" not found on disk`);
    }
    if (info.size > maxBytes) {
      throw new BadRequestException(
        `File "${displayName}" exceeds maximum allowed size (${Math.round(maxBytes / (1024 * 1024))} MB)`,
      );
    }
    return await readFile(filePath);
  } catch (err: any) {
    if (err?.code !== "ENOENT") {
      throw err;
    }

    // Optional read fallback to REMOTE_API_URL for split storage deployments.
    const remoteBase = process.env.REMOTE_API_URL?.trim().replace(/\/+$/, "");
    if (!remoteBase) {
      throw new NotFoundException(`File "${displayName}" not found on disk`);
    }

    const remoteUrl = `${remoteBase}${rawUrl.startsWith("/") ? rawUrl : `/${rawUrl}`}`;
    const res = await fetch(remoteUrl, {
      method: "GET",
      headers: { "x-remote-file-proxy": "1" },
      signal: AbortSignal.timeout(REMOTE_FALLBACK_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new NotFoundException(
        `File "${displayName}" not found locally or on remote storage`,
      );
    }
    const contentLength = Number(res.headers.get("content-length"));
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      throw new BadRequestException(
        `File "${displayName}" exceeds maximum allowed size (${Math.round(maxBytes / (1024 * 1024))} MB)`,
      );
    }
    const arr = await res.arrayBuffer();
    if (arr.byteLength > maxBytes) {
      throw new BadRequestException(
        `File "${displayName}" exceeds maximum allowed size (${Math.round(maxBytes / (1024 * 1024))} MB)`,
      );
    }
    return Buffer.from(arr);
  }
}
