import { BadRequestException, NotFoundException } from "@nestjs/common";
import { createReadStream, type ReadStream, statSync } from "node:fs";
import { extname } from "node:path";
import type { Response } from "express";
import type { FileDownloadTarget } from "../../IService/IFileService";
import { resolveStoredUploadPath } from "./upload-path.util";

const CONTROL_CHAR_REGEX = /[\x00-\x1F\x7F]/;
const MIME_ESSENCE_REGEX = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/;

const UNSAFE_INLINE_EXTS = new Set([
  ".html",
  ".htm",
  ".shtml",
  ".xhtml",
  ".xht",
  ".svg",
  ".svgz",
  ".xml",
  ".xsl",
  ".xslt",
  ".js",
  ".mjs",
  ".cjs",
  ".mht",
  ".mhtml",
  ".swf",
  ".htc",
  ".jsp",
  ".asp",
  ".aspx",
  ".php",
  ".phtml",
]);

const UNSAFE_INLINE_MIMES = new Set([
  "text/html",
  "image/svg+xml",
  "application/xhtml+xml",
  "text/javascript",
  "application/javascript",
  "application/x-javascript",
  "text/ecmascript",
  "application/ecmascript",
  "application/xml",
  "text/xml",
  "text/xsl",
  "application/xslt+xml",
  "multipart/related",
  "message/rfc822",
  "application/x-shockwave-flash",
]);

const SAFE_INLINE_MIMES = new Set([
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/bmp",
  "image/x-icon",
  "image/vnd.microsoft.icon",
  "text/plain",
  "audio/mpeg",
  "audio/mp4",
  "audio/ogg",
  "audio/wav",
  "audio/webm",
  "video/mp4",
  "video/webm",
  "video/ogg",
  "model/gltf-binary",
  "model/gltf+json",
  "application/x-step",
]);

export function hasControlChars(value: string): boolean {
  return CONTROL_CHAR_REGEX.test(value);
}

export function parseExternalHttpUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || CONTROL_CHAR_REGEX.test(trimmed)) {
    throw new BadRequestException("Invalid file URL");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new BadRequestException("Invalid file URL");
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    !parsed.hostname
  ) {
    throw new BadRequestException("Unsupported file URL protocol");
  }
  return parsed.toString();
}

export function isValidExternalHttpUrl(rawUrl: string): boolean {
  try {
    parseExternalHttpUrl(rawUrl);
    return true;
  } catch {
    return false;
  }
}

export function normalizeServedMimeType(rawMime: string | null | undefined): {
  mimeType: string;
  unsafeInline: boolean;
} {
  if (typeof rawMime !== "string" || CONTROL_CHAR_REGEX.test(rawMime)) {
    return { mimeType: "application/octet-stream", unsafeInline: true };
  }
  const essence = rawMime.split(";")[0].trim().toLowerCase();
  if (!essence || !MIME_ESSENCE_REGEX.test(essence)) {
    return { mimeType: "application/octet-stream", unsafeInline: true };
  }
  const unsafeInline =
    UNSAFE_INLINE_MIMES.has(essence) ||
    essence.endsWith("+xml") ||
    !SAFE_INLINE_MIMES.has(essence);
  return { mimeType: essence, unsafeInline };
}

export function resolveFileDownloadTarget(
  file: {
    url?: string | null;
    originalName?: string | null;
    fileName?: string | null;
    mimeType?: string | null;
  },
  uploadDir: string,
  options?: { forceDownload?: boolean },
): FileDownloadTarget {
  if (!file.url) {
    throw new NotFoundException("File has no downloadable content");
  }

  const rawUrl = file.url.trim();
  if (/^[a-z][a-z0-9+.-]*:/i.test(rawUrl)) {
    return { kind: "redirect", url: parseExternalHttpUrl(rawUrl) };
  }

  const filePath = resolveStoredUploadPath(uploadDir, rawUrl, "File path");
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(filePath);
  } catch {
    throw new NotFoundException("File not found on disk");
  }
  if (!stat.isFile()) {
    throw new NotFoundException("File not found on disk");
  }

  const displayName =
    (file.originalName || file.fileName || "download")
      .replace(/[\x00-\x1F\x7F"\\]/g, "_")
      .trim() || "download";
  const nameExt = extname(displayName).toLowerCase();
  const pathExt = extname(filePath).toLowerCase();
  const { mimeType, unsafeInline } = normalizeServedMimeType(file.mimeType);
  const forceAttachment =
    Boolean(options?.forceDownload) ||
    unsafeInline ||
    UNSAFE_INLINE_EXTS.has(nameExt) ||
    UNSAFE_INLINE_EXTS.has(pathExt);

  return {
    kind: "local",
    filePath,
    mimeType,
    disposition: forceAttachment ? "attachment" : "inline",
    downloadName: displayName,
  };
}

export function buildFileContentSecurityPolicy(
  mimeType: string,
  disposition: "inline" | "attachment",
): string {
  const { mimeType: normalized, unsafeInline } =
    normalizeServedMimeType(mimeType);
  if (disposition === "attachment" || unsafeInline) {
    return "default-src 'none'; sandbox";
  }
  if (normalized === "application/pdf") {
    // Avoid `sandbox` on inline PDF so Chromium's native PDF viewer keeps working.
    return "default-src 'none'; object-src 'self'; style-src 'unsafe-inline'";
  }
  return "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox";
}

export function sendFileDownloadResponse(
  res: Response,
  target: FileDownloadTarget,
  streamFactory: (filePath: string) => ReadStream = createReadStream,
): ReadStream | void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Referrer-Policy", "no-referrer");

  if (target.kind === "redirect") {
    const safeUrl = parseExternalHttpUrl(target.url);
    res.redirect(302, safeUrl);
    return;
  }

  const { mimeType, unsafeInline } = normalizeServedMimeType(target.mimeType);
  const cleanName =
    (target.downloadName || "download")
      .replace(/[\x00-\x1F\x7F"\\]/g, "_")
      .trim() || "download";
  const disposition: "inline" | "attachment" =
    target.disposition === "attachment" ||
    unsafeInline ||
    UNSAFE_INLINE_EXTS.has(extname(cleanName).toLowerCase()) ||
    UNSAFE_INLINE_EXTS.has(extname(target.filePath).toLowerCase())
      ? "attachment"
      : "inline";

  const asciiFallback = cleanName.replace(/[^\x20-\x7E]/g, "_");
  const encodedName = encodeURIComponent(cleanName);

  res.setHeader(
    "Content-Security-Policy",
    buildFileContentSecurityPolicy(mimeType, disposition),
  );
  res.setHeader("Content-Type", mimeType);
  res.setHeader(
    "Content-Disposition",
    `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encodedName}`,
  );

  const readStream = streamFactory(target.filePath);
  const cleanup = () => {
    if (!readStream.destroyed) {
      readStream.destroy();
    }
  };
  const detachResListeners = () => {
    if (typeof (res as any).off === "function") {
      (res as any).off("close", cleanup);
      (res as any).off("error", cleanup);
    } else if (typeof (res as any).removeListener === "function") {
      (res as any).removeListener("close", cleanup);
      (res as any).removeListener("error", cleanup);
    }
  };

  if (typeof (res as any).once === "function") {
    (res as any).once("close", cleanup);
    (res as any).once("error", cleanup);
  }
  readStream.once("close", detachResListeners);
  readStream.on("error", (err: NodeJS.ErrnoException) => {
    detachResListeners();
    if (!(res as any).headersSent) {
      const status = err?.code === "ENOENT" ? 404 : 500;
      const message =
        status === 404 ? "File not found on disk" : "Failed to read file";
      if (typeof (res as any).removeHeader === "function") {
        (res as any).removeHeader("Content-Disposition");
        (res as any).removeHeader("Content-Type");
      }
      if (
        typeof (res as any).status === "function" &&
        typeof (res as any).json === "function"
      ) {
        (res as any).status(status).json({ statusCode: status, message });
      } else {
        (res as any).statusCode = status;
        res.end(message);
      }
    } else if (!(res as any).writableEnded) {
      if (typeof (res as any).destroy === "function") {
        (res as any).destroy();
      } else {
        res.end();
      }
    }
  });

  readStream.pipe(res);
  return readStream;
}
