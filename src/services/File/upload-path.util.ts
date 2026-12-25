import { BadRequestException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

const MAX_SEGMENT_LENGTH = 150;
// Keeps segments well under Linux NAME_MAX (255 bytes) even with a 36-char UUID prefix.
export const MAX_SEGMENT_BYTES = 180;
const MAX_STORED_FILE_BYTES = 255;
// Rejects path separators, null bytes, control characters, and Windows-invalid filename chars.
const INVALID_SEGMENT_CHARS = /[<>:"|?*/\\\x00-\x1f\x7f]/;
// Rejects Windows reserved device names including spaces before an extension (e.g. "CON .txt").
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])\s*(\..*)?$/i;

export function assertValidSegmentName(raw: unknown, label = "Name"): string {
  if (typeof raw !== "string") {
    throw new BadRequestException(`${label} must be a string`);
  }

  const normalized = raw.normalize("NFC").trim();
  if (!normalized || normalized.length > MAX_SEGMENT_LENGTH) {
    throw new BadRequestException(
      `${label} must contain 1 to ${MAX_SEGMENT_LENGTH} characters`,
    );
  }

  if (Buffer.byteLength(normalized, "utf8") > MAX_SEGMENT_BYTES) {
    throw new BadRequestException(
      `${label} must not exceed ${MAX_SEGMENT_BYTES} UTF-8 bytes`,
    );
  }

  if (normalized === "." || normalized === "..") {
    throw new BadRequestException(`${label} cannot be "." or ".."`);
  }

  if (INVALID_SEGMENT_CHARS.test(normalized)) {
    throw new BadRequestException(`${label} contains invalid characters`);
  }

  // Windows silently strips trailing dots/spaces (".. " -> "..", "foo." -> "foo").
  if (/[. ]$/.test(normalized)) {
    throw new BadRequestException(`${label} cannot end with a dot or space`);
  }

  if (WINDOWS_RESERVED_NAME.test(normalized)) {
    throw new BadRequestException(`${label} uses a reserved device name`);
  }

  return normalized;
}

export function isValidSegmentName(raw: string): boolean {
  try {
    assertValidSegmentName(raw);
    return true;
  } catch {
    return false;
  }
}

function assertStrictlyContained(
  base: string,
  candidate: string,
  allowRoot: boolean,
): void {
  const rel = relative(base, candidate);
  if (rel === "") {
    if (allowRoot) return;
    throw new BadRequestException("Invalid path: cannot target uploads root");
  }
  if (
    rel === ".." ||
    rel.startsWith(`..${sep}`) ||
    rel.startsWith("../") ||
    rel.startsWith("..\\") ||
    isAbsolute(rel)
  ) {
    throw new BadRequestException("Invalid path: escapes uploads directory");
  }
}

function assertRealpathContained(root: string, candidate: string): void {
  let rootStat: ReturnType<typeof lstatSync>;
  try {
    rootStat = lstatSync(root);
  } catch (error: any) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return;
    throw error;
  }

  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch {
    if (rootStat.isSymbolicLink()) {
      throw new BadRequestException(
        "Invalid path: uploads root symlink cannot be resolved safely",
      );
    }
    return;
  }

  const rel = relative(root, candidate);
  if (!rel) return;

  const segments = rel.split(sep).filter(Boolean);
  let stepPath = root;
  let deepestExisting: string | null = null;

  for (const segment of segments) {
    stepPath = join(stepPath, segment);
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(stepPath);
    } catch (error: any) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
        break;
      }
      throw new BadRequestException("Invalid path: cannot inspect target path");
    }

    if (stat.isSymbolicLink()) {
      let resolvedLink: string;
      try {
        resolvedLink = realpathSync(stepPath);
      } catch {
        throw new BadRequestException(
          "Invalid path: symlink target cannot be resolved safely",
        );
      }
      assertStrictlyContained(realRoot, resolvedLink, false);
      deepestExisting = resolvedLink;
    } else {
      deepestExisting = stepPath;
    }
  }

  if (deepestExisting) {
    let realExisting: string;
    try {
      realExisting = realpathSync(deepestExisting);
    } catch {
      throw new BadRequestException(
        "Invalid path: target path cannot be resolved safely",
      );
    }
    assertStrictlyContained(realRoot, realExisting, false);
  }
}

export function parseUploadRelativePath(
  storedPath: unknown,
  label = "Path",
): string[] {
  if (typeof storedPath !== "string") {
    throw new BadRequestException(`${label} must be a string`);
  }

  const normalized = storedPath.normalize("NFC");
  if (!normalized.startsWith("/uploads/")) {
    throw new BadRequestException(`${label} must be inside /uploads/`);
  }

  if (normalized.includes("\\") || normalized.includes("\0")) {
    throw new BadRequestException(`${label} contains invalid characters`);
  }

  const rest = normalized.slice("/uploads/".length);
  if (!rest) {
    throw new BadRequestException(`${label} cannot target /uploads/ root`);
  }

  return rest.split("/").map((segment) => assertValidSegmentName(segment, label));
}

export function parseRelativeFolderInput(rawFolder?: string): string[] {
  if (rawFolder === undefined || rawFolder === null) return [];
  if (typeof rawFolder !== "string") {
    throw new BadRequestException("Folder path must be a string");
  }

  const trimmed = rawFolder.normalize("NFC").trim();
  if (!trimmed) return [];

  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0") ||
    /^[a-zA-Z]:/.test(trimmed) ||
    isAbsolute(trimmed)
  ) {
    throw new BadRequestException("Invalid folder path");
  }

  return trimmed
    .split("/")
    .map((segment) => assertValidSegmentName(segment, "Folder path"));
}

export function resolveSafeInsideUploads(
  uploadDir: string,
  target: string | string[],
  options?: { allowRoot?: boolean },
): string {
  const allowRoot = options?.allowRoot ?? false;
  const root = resolve(uploadDir);

  let relPath: string;
  if (Array.isArray(target)) {
    const validated = target.map((segment) =>
      assertValidSegmentName(segment, "Path segment"),
    );
    relPath = validated.join(sep);
  } else {
    if (typeof target !== "string" || target.includes("\0")) {
      throw new BadRequestException("Invalid path");
    }
    const normalized = target.normalize("NFC");
    if (!normalized) {
      if (!allowRoot) {
        throw new BadRequestException("Invalid path: cannot target uploads root");
      }
      relPath = "";
    } else {
      if (
        normalized.startsWith("/") ||
        normalized.startsWith("\\") ||
        /^[a-zA-Z]:/.test(normalized) ||
        isAbsolute(normalized)
      ) {
        throw new BadRequestException("Invalid path");
      }
      // Reject traversal segments upfront without touching disk.
      const segments = normalized.split(/[\\/]/);
      for (const segment of segments) {
        assertValidSegmentName(segment, "Path segment");
      }
      relPath = segments.join(sep);
    }
  }

  const candidate = relPath ? resolve(root, relPath) : root;
  assertStrictlyContained(root, candidate, allowRoot);
  assertRealpathContained(root, candidate);
  return candidate;
}

function truncateUtf8AndChars(
  value: string,
  maxBytes: number,
  maxChars: number,
): string {
  if (maxBytes <= 0 || maxChars <= 0) return "";
  let bytes = 0;
  let chars = 0;
  let out = "";
  for (const ch of value) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > maxBytes || chars + ch.length > maxChars) break;
    out += ch;
    bytes += chBytes;
    chars += ch.length;
  }
  return out;
}

export function buildSafeStoredFileName(
  originalName: string | undefined,
  maxBytes = Math.min(MAX_SEGMENT_BYTES, MAX_STORED_FILE_BYTES),
  maxChars = MAX_SEGMENT_LENGTH,
): string {
  const prefix = `${randomUUID()}-`;
  const rawBase = basename((originalName || "file").normalize("NFC"))
    .replace(/[^a-zA-Z0-9._-]/g, "_");
  const rawExt = extname(rawBase);
  const ext =
    rawExt && rawExt !== "." && Buffer.byteLength(rawExt, "utf8") <= 32 && rawExt.length <= 32
      ? rawExt.replace(/[. ]+$/, "")
      : "";
  const rawStem = ext ? rawBase.slice(0, rawBase.length - rawExt.length) : rawBase;
  const maxStemBytes = maxBytes - Buffer.byteLength(prefix, "utf8") - Buffer.byteLength(ext, "utf8");
  const maxStemChars = maxChars - prefix.length - ext.length;
  const stem =
    truncateUtf8AndChars(rawStem, Math.max(0, maxStemBytes), Math.max(0, maxStemChars)).replace(
      /[. ]+$/,
      "",
    ) || "file";
  const candidate = `${prefix}${stem}${ext}`.replace(/[. ]+$/, "");
  return assertValidSegmentName(candidate, "File name");
}

export function resolveStoredUploadPath(
  uploadDir: string,
  storedPath: unknown,
  label = "Path",
): string {
  const segments = parseUploadRelativePath(storedPath, label);
  return resolveSafeInsideUploads(uploadDir, segments, { allowRoot: false });
}
