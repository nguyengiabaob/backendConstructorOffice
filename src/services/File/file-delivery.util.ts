import {
  BadGatewayException,
  BadRequestException,
  NotFoundException,
} from "@nestjs/common";
import { createReadStream, type ReadStream, statSync } from "node:fs";
import { extname } from "node:path";
import { Readable } from "node:stream";
import type { Request, Response } from "express";
import type { FileDownloadTarget } from "../../IService/IFileService";
import { resolveStoredUploadPath } from "./upload-path.util";

const REMOTE_FILE_PROXY_HEADER = "x-remote-file-proxy";
const REMOTE_FILE_PROXY_TIMEOUT_MS = 30_000;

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

export function getRemoteApiBaseUrl(
  rawUrl: string | undefined = process.env.REMOTE_API_URL,
): string | null {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return null;
  const parsed = new URL(parseExternalHttpUrl(trimmed));
  const cleanPath = parsed.pathname.replace(/\/+$/, "").replace(/\/api$/i, "");
  return `${parsed.origin}${cleanPath}`;
}

export function isFileNotFoundOnDiskError(error: unknown): boolean {
  return (
    error instanceof NotFoundException &&
    error.message === "File not found on disk"
  );
}

export async function proxyRemoteFileDownload(
  req: Pick<Request, "headers">,
  res: Response,
  remoteApiPath: string,
  options?: {
    forwardAuth?: boolean;
    fetchImpl?: typeof fetch;
    remoteBaseUrl?: string;
  },
): Promise<boolean> {
  if (!remoteApiPath.startsWith("/api/") || CONTROL_CHAR_REGEX.test(remoteApiPath)) {
    throw new BadRequestException("Invalid remote file path");
  }
  if (req.headers?.[REMOTE_FILE_PROXY_HEADER]) {
    return false;
  }

  let baseUrl: string | null;
  try {
    baseUrl = getRemoteApiBaseUrl(options?.remoteBaseUrl);
  } catch {
    throw new BadGatewayException("Invalid REMOTE_API_URL configuration");
  }
  if (!baseUrl) return false;

  const headers: Record<string, string> = {
    [REMOTE_FILE_PROXY_HEADER]: "1",
  };
  const auth = req.headers?.authorization;
  if (options?.forwardAuth && typeof auth === "string" && auth.trim()) {
    headers.authorization = auth;
  }

  const fetchFn = options?.fetchImpl ?? fetch;
  let upstream: globalThis.Response;
  try {
    upstream = await fetchFn(`${baseUrl}${remoteApiPath}`, {
      method: "GET",
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(REMOTE_FILE_PROXY_TIMEOUT_MS),
    });
  } catch {
    throw new BadGatewayException("Failed to fetch file from remote server");
  }

  if (upstream.status === 404) {
    await upstream.body?.cancel().catch(() => undefined);
    return false;
  }
  if (upstream.status === 401 || upstream.status === 403) {
    await upstream.body?.cancel().catch(() => undefined);
    throw new BadGatewayException(
      "Remote file server rejected authentication (check that ACCESS_TOKEN_SECRET matches REMOTE_API_URL)",
    );
  }
  if (!upstream.ok || !upstream.body) {
    await upstream.body?.cancel().catch(() => undefined);
    throw new BadGatewayException(
      `Remote file server returned HTTP ${upstream.status}`,
    );
  }

  const { mimeType, unsafeInline } = normalizeServedMimeType(
    upstream.headers.get("content-type"),
  );
  const rawDisposition = upstream.headers.get("content-disposition") ?? "";
  const safeRawDisposition =
    rawDisposition && !CONTROL_CHAR_REGEX.test(rawDisposition)
      ? rawDisposition.trim()
      : "";
  const disposition: "inline" | "attachment" =
    !unsafeInline && /^inline\b/i.test(safeRawDisposition)
      ? "inline"
      : "attachment";
  const finalDisposition = safeRawDisposition
    ? safeRawDisposition.replace(/^(inline|attachment)\b/i, disposition)
    : disposition;

  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader(
    "Content-Security-Policy",
    buildFileContentSecurityPolicy(mimeType, disposition),
  );
  res.setHeader("Content-Type", mimeType);
  res.setHeader("Content-Disposition", finalDisposition);

  const contentLength = upstream.headers.get("content-length");
  if (contentLength && /^\d+$/.test(contentLength.trim())) {
    res.setHeader("Content-Length", contentLength.trim());
  }

  const stream = Readable.fromWeb(upstream.body as any);
  const cleanup = () => {
    if (!stream.destroyed) stream.destroy();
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
  stream.once("close", detachResListeners);
  stream.on("error", () => {
    detachResListeners();
    if (!(res as any).headersSent) {
      if (typeof (res as any).status === "function" && typeof (res as any).json === "function") {
        (res as any)
          .status(502)
          .json({ statusCode: 502, message: "Failed to stream file from remote server" });
      } else {
        (res as any).statusCode = 502;
        res.end("Failed to stream file from remote server");
      }
    } else if (!(res as any).writableEnded) {
      if (typeof (res as any).destroy === "function") (res as any).destroy();
      else res.end();
    }
  });

  stream.pipe(res);
  return true;
}
