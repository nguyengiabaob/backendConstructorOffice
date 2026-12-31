import { Injectable, Optional } from "@nestjs/common";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, extname, resolve } from "node:path";
import { promisify } from "node:util";
import * as CFB from "cfb";
import {
  buildInstancedScene,
  extractThumbnail,
  toInstancedGLB,
} from "openskp";
import {
  buildSafeStoredFileName,
  resolveSafeInsideUploads,
  resolveStoredUploadPath,
} from "./upload-path.util";
import { CadExtractorClientService } from "../Project/cad-extractor-client.service";

const execFileAsync = promisify(execFile);

const UPLOAD_DIR = resolve(process.cwd(), "uploads");
const PREVIEWS_SEGMENT = "previews";
const MAX_EXTRACTED_PNG_BYTES = 10 * 1024 * 1024;
const CLI_CONVERT_TIMEOUT_MS = 120_000;
const CLI_MAX_BUFFER_BYTES = 4 * 1024 * 1024;

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);
const IEND_TYPE = Buffer.from("IEND", "ascii");
const GLB_MAGIC = Buffer.from("glTF", "ascii");

export const CAD_EXTENSIONS = new Set([
  ".rvt",
  ".rfa",
  ".skp",
  ".glb",
  ".gltf",
  ".ifc",
  ".dwg",
  ".dxf",
]);

export type CadConversionStatus =
  | "NONE"
  | "PENDING"
  | "READY"
  | "PARTIAL"
  | "FAILED";

export interface CadPreviewResult {
  previewUrl: string | null;
  previewMimeType: string | null;
  previewMetaJson: Record<string, unknown> | null;
  conversionStatus: CadConversionStatus;
  conversionError: string | null;
}

export interface CadPreviewInput {
  url?: string | null;
  originalName?: string | null;
  fileName?: string | null;
}

export interface CadConversionContext {
  file: CadPreviewInput;
  ext: string;
  uploadDir: string;
  buffer?: Buffer;
}

export interface ICadConverter {
  readonly id: string;
  supports(ext: string): boolean;
  convert(ctx: CadConversionContext): Promise<CadPreviewResult>;
}

export function getCadExtension(input: CadPreviewInput): string {
  for (const candidate of [input.originalName, input.fileName, input.url]) {
    if (typeof candidate === "string" && candidate.trim()) {
      const ext = extname(candidate.trim()).toLowerCase();
      if (ext) return ext;
    }
  }
  return "";
}

export function isCadExtension(ext: string): boolean {
  return CAD_EXTENSIONS.has(ext.toLowerCase());
}

function sanitizeErrorMessage(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  const cleaned = raw
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    // Strip absolute POSIX or Windows paths from user-facing error text.
    .replace(/[a-zA-Z]:\\[^\s"']+/g, "[path]")
    .replace(/\/(?:[\w.-]+\/)+[\w.-]+/g, "[path]")
    .trim();
  if (!cleaned) return fallback;
  return cleaned.length > 220 ? `${cleaned.slice(0, 217)}...` : cleaned;
}

function sanitizeMetaValue(raw: string): string {
  return raw
    .replace(/[\x00-\x1f\x7f]/g, "")
    .trim()
    .slice(0, 200);
}

function findCfbEntry(
  container: CFB.CFB$Container,
  targetName: string,
): CFB.CFB$Entry | null {
  const needle = targetName.toLowerCase();
  const fullPaths = container.FullPaths ?? [];
  for (let i = 0; i < fullPaths.length; i++) {
    const p = fullPaths[i] ?? "";
    const leaf = p.split("/").filter(Boolean).pop() ?? "";
    if (leaf.toLowerCase() === needle) {
      const entry = container.FileIndex?.[i];
      if (entry && entry.content) return entry;
    }
  }
  const direct = CFB.find(container, targetName);
  return direct && direct.content ? direct : null;
}

function toNodeBuffer(content: CFB.CFB$Blob | Uint8Array): Buffer {
  return Buffer.isBuffer(content) ? content : Buffer.from(content);
}

export function extractPngFromStream(stream: Buffer): Buffer | null {
  const start = stream.indexOf(PNG_SIGNATURE);
  if (start === -1) return null;

  let offset = start + PNG_SIGNATURE.length;
  while (offset + 12 <= stream.length) {
    const length = stream.readUInt32BE(offset);
    const type = stream.subarray(offset + 4, offset + 8);
    const chunkEnd = offset + 12 + length;
    if (
      chunkEnd > stream.length ||
      chunkEnd - start > MAX_EXTRACTED_PNG_BYTES
    ) {
      return null;
    }
    if (type.equals(IEND_TYPE)) {
      const png = stream.subarray(start, chunkEnd);
      if (png.length < 24 || png.length > MAX_EXTRACTED_PNG_BYTES) {
        return null;
      }
      return Buffer.from(png);
    }
    offset = chunkEnd;
  }
  return null;
}

function decodeBasicFileInfo(raw: Buffer): string {
  // Revit BasicFileInfo is typically UTF-16LE (sometimes with BOM).
  let buf = raw;
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    buf = buf.subarray(2);
    return buf.toString("utf16le");
  }
  if (buf.length >= 2) {
    let zeroHighBytes = 0;
    const samplePairs = Math.min(Math.floor(buf.length / 2), 64);
    for (let i = 0; i < samplePairs; i++) {
      if (buf[i * 2 + 1] === 0) zeroHighBytes += 1;
    }
    if (zeroHighBytes >= Math.max(2, Math.floor(samplePairs * 0.4))) {
      return buf.toString("utf16le");
    }
  }
  return buf.toString("utf8");
}

function safeBaseName(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, "/");
  return sanitizeMetaValue(basename(normalized));
}

export function parseRevitBasicFileInfo(
  raw: Buffer,
  format: "rvt" | "rfa",
): Record<string, unknown> {
  const text = decodeBasicFileInfo(raw).replace(/\0/g, "");
  const kv = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) continue;
    const key = sanitizeMetaValue(line.slice(0, colonIdx)).toLowerCase();
    const val = sanitizeMetaValue(line.slice(colonIdx + 1));
    if (key && val) {
      kv.set(key, val);
    }
  }

  const meta: Record<string, unknown> = { format };
  const revitVersion = kv.get("format") ?? kv.get("revit build");
  if (revitVersion) meta.revitVersion = revitVersion;
  const build = kv.get("build");
  if (build) meta.build = build;
  const worksharing = kv.get("worksharing");
  if (worksharing) meta.worksharing = worksharing;
  const username = kv.get("username");
  if (username) meta.username = username;
  const centralPath = kv.get("central model path");
  if (centralPath) meta.centralFileName = safeBaseName(centralPath);
  const locale = kv.get("locale when saved");
  if (locale) meta.locale = locale;
  return meta;
}

async function savePreviewBuffer(
  uploadDir: string,
  templateName: string,
  bytes: Buffer | Uint8Array,
): Promise<string> {
  const storedName = buildSafeStoredFileName(templateName);
  const previewsDir = resolveSafeInsideUploads(
    uploadDir,
    [PREVIEWS_SEGMENT],
    { allowRoot: false },
  );
  const outPath = resolveSafeInsideUploads(
    uploadDir,
    [PREVIEWS_SEGMENT, storedName],
    { allowRoot: false },
  );
  await mkdir(previewsDir, { recursive: true });
  await writeFile(outPath, bytes);
  return `/uploads/${PREVIEWS_SEGMENT}/${storedName}`;
}

async function loadSourceBytes(ctx: CadConversionContext): Promise<Buffer> {
  if (ctx.buffer) return ctx.buffer;
  if (!ctx.file.url) {
    throw new Error("Source file is missing");
  }
  const sourcePath = resolveStoredUploadPath(
    ctx.uploadDir,
    ctx.file.url,
    "File path",
  );
  return readFile(sourcePath);
}

class WebNative3dConverter implements ICadConverter {
  readonly id = "web-native-3d";

  supports(ext: string): boolean {
    return ext === ".glb" || ext === ".gltf" || ext === ".ifc";
  }

  async convert(ctx: CadConversionContext): Promise<CadPreviewResult> {
    const mimeMap: Record<string, string> = {
      ".glb": "model/gltf-binary",
      ".gltf": "model/gltf+json",
      ".ifc": "application/x-step",
    };
    return {
      previewUrl: null,
      previewMimeType: mimeMap[ctx.ext] ?? "application/octet-stream",
      previewMetaJson: {
        format: ctx.ext.slice(1),
        converter: this.id,
        has3d: true,
      },
      conversionStatus: "READY",
      conversionError: null,
    };
  }
}

class OpenSkpConverter implements ICadConverter {
  readonly id = "openskp";

  supports(ext: string): boolean {
    return ext === ".skp";
  }

  async convert(ctx: CadConversionContext): Promise<CadPreviewResult> {
    let sourceBuf: Buffer;
    try {
      sourceBuf = await loadSourceBytes(ctx);
    } catch (err) {
      return {
        previewUrl: null,
        previewMimeType: null,
        previewMetaJson: { format: "skp", converter: this.id, has3d: false },
        conversionStatus: "FAILED",
        conversionError: sanitizeErrorMessage(err, "Source .skp file is missing"),
      };
    }

    try {
      const scene = buildInstancedScene(sourceBuf);
      const glbBytes = toNodeBuffer(toInstancedGLB(scene, { textures: true }));
      if (glbBytes.length < 12 || !glbBytes.subarray(0, 4).equals(GLB_MAGIC)) {
        throw new Error("OpenSKP produced an invalid GLB payload");
      }
      const previewUrl = await savePreviewBuffer(
        ctx.uploadDir,
        "skp-preview.glb",
        glbBytes,
      );
      return {
        previewUrl,
        previewMimeType: "model/gltf-binary",
        previewMetaJson: {
          format: "skp",
          converter: this.id,
          has3d: true,
          meshCount: scene.meshResources.length,
        },
        conversionStatus: "READY",
        conversionError: null,
      };
    } catch (openSkpError) {
      const cliResult = await this.tryExternalSkpCli(ctx);
      if (cliResult) return cliResult;

      // Fallback: extract embedded thumbnail if available before marking FAILED.
      try {
        const thumb = extractThumbnail(sourceBuf);
        if (thumb && thumb.data?.length) {
          const isJpeg = thumb.mimeType === "image/jpeg";
          const previewUrl = await savePreviewBuffer(
            ctx.uploadDir,
            isJpeg ? "skp-thumb.jpg" : "skp-thumb.png",
            thumb.data,
          );
          return {
            previewUrl,
            previewMimeType: thumb.mimeType || "image/png",
            previewMetaJson: {
              format: "skp",
              converter: this.id,
              has3d: false,
              hasThumbnail: true,
              width: thumb.width,
              height: thumb.height,
              note: "Embedded SketchUp thumbnail extracted; 3D geometry conversion failed for this version.",
            },
            conversionStatus: "PARTIAL",
            conversionError: sanitizeErrorMessage(
              openSkpError,
              "OpenSKP 3D conversion failed",
            ),
          };
        }
      } catch {
        // Ignore thumbnail fallback failure and report the primary OpenSKP error.
      }

      return {
        previewUrl: null,
        previewMimeType: null,
        previewMetaJson: { format: "skp", converter: this.id, has3d: false },
        conversionStatus: "FAILED",
        conversionError: sanitizeErrorMessage(
          openSkpError,
          "Failed to parse or convert SketchUp file",
        ),
      };
    }
  }

  private async tryExternalSkpCli(
    ctx: CadConversionContext,
  ): Promise<CadPreviewResult | null> {
    const bin = process.env.SKP_CONVERTER_BIN?.trim();
    if (!bin || !ctx.file.url) return null;

    const inputPath = resolveStoredUploadPath(
      ctx.uploadDir,
      ctx.file.url,
      "File path",
    );
    const tmpSegment = `tmp-${randomUUID()}`;
    const tmpDir = resolveSafeInsideUploads(
      ctx.uploadDir,
      [PREVIEWS_SEGMENT, tmpSegment],
      { allowRoot: false },
    );
    const outBase = `model-${randomUUID()}`;

    try {
      await mkdir(tmpDir, { recursive: true });
      await execFileAsync(bin, [inputPath, tmpDir, outBase, "glb", "draco"], {
        timeout: CLI_CONVERT_TIMEOUT_MS,
        maxBuffer: CLI_MAX_BUFFER_BYTES,
        windowsHide: true,
      });
      const entries = await readdir(tmpDir);
      const glbName = entries.find((e) => extname(e).toLowerCase() === ".glb");
      if (!glbName) return null;

      const generatedPath = resolveSafeInsideUploads(
        ctx.uploadDir,
        [PREVIEWS_SEGMENT, tmpSegment, glbName],
        { allowRoot: false },
      );
      const storedName = buildSafeStoredFileName("skp-preview.glb");
      const finalPath = resolveSafeInsideUploads(
        ctx.uploadDir,
        [PREVIEWS_SEGMENT, storedName],
        { allowRoot: false },
      );
      await rename(generatedPath, finalPath);
      return {
        previewUrl: `/uploads/${PREVIEWS_SEGMENT}/${storedName}`,
        previewMimeType: "model/gltf-binary",
        previewMetaJson: {
          format: "skp",
          converter: "skp-cli",
          has3d: true,
        },
        conversionStatus: "READY",
        conversionError: null,
      };
    } catch {
      return null;
    } finally {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

class RevitCadConverter implements ICadConverter {
  readonly id = "rvt-cfb-rvt-rs";

  supports(ext: string): boolean {
    return ext === ".rvt" || ext === ".rfa";
  }

  async convert(ctx: CadConversionContext): Promise<CadPreviewResult> {
    const format = ctx.ext === ".rfa" ? "rfa" : "rvt";

    // Step A: Pure-JS OLE2 extraction via cfb (thumbnail + BasicFileInfo metadata).
    let container: CFB.CFB$Container | null = null;
    let cfbError: string | null = null;
    try {
      const sourceBytes = await loadSourceBytes(ctx);
      container = CFB.read(sourceBytes, { type: "buffer" });
      if (
        !container ||
        !Array.isArray(container.FullPaths) ||
        container.FullPaths.length === 0
      ) {
        throw new Error("Invalid OLE2 container");
      }
    } catch (err) {
      cfbError = sanitizeErrorMessage(
        err,
        "Corrupted or unsupported Revit OLE2 file",
      );
    }

    let pngBuffer: Buffer | null = null;
    let meta: Record<string, unknown> = { format };
    let hasMeta = false;

    if (container) {
      const previewEntry = findCfbEntry(container, "RevitPreview4.0");
      if (previewEntry?.content) {
        pngBuffer = extractPngFromStream(toNodeBuffer(previewEntry.content));
      }
      const infoEntry = findCfbEntry(container, "BasicFileInfo");
      if (infoEntry?.content) {
        meta = parseRevitBasicFileInfo(toNodeBuffer(infoEntry.content), format);
        hasMeta = Object.keys(meta).length > 1;
      }
    }

    // Step B: Optional rvt-rs Linux CLI -> full 3D .glb (takes priority for previewUrl when available).
    const rvtRsBin = process.env.RVT_RS_BIN?.trim();
    let rvtRsError: string | null = null;
    if (rvtRsBin && ctx.file.url) {
      const glbOutcome = await this.runRvtRsCli(rvtRsBin, ctx);
      if (glbOutcome.ok) {
        return {
          previewUrl: glbOutcome.previewUrl,
          previewMimeType: "model/gltf-binary",
          previewMetaJson: {
            ...meta,
            converter: "rvt-rs",
            has3d: true,
            hasThumbnail: Boolean(pngBuffer),
          },
          conversionStatus: "READY",
          conversionError: null,
        };
      }
      rvtRsError = glbOutcome.error;
    }

    // Graceful fallback to Step A (PNG thumbnail + BasicFileInfo metadata).
    let previewUrl: string | null = null;
    let previewMimeType: string | null = null;
    if (pngBuffer) {
      previewUrl = await savePreviewBuffer(
        ctx.uploadDir,
        "revit-preview.png",
        pngBuffer,
      );
      previewMimeType = "image/png";
    }

    if (!previewUrl && !hasMeta) {
      return {
        previewUrl: null,
        previewMimeType: null,
        previewMetaJson: { format, converter: "cfb", has3d: false },
        conversionStatus: "FAILED",
        conversionError:
          rvtRsError ??
          cfbError ??
          "No RevitPreview4.0 thumbnail or BasicFileInfo stream found",
      };
    }

    return {
      previewUrl,
      previewMimeType,
      previewMetaJson: {
        ...meta,
        converter: "cfb",
        hasThumbnail: Boolean(previewUrl),
        has3d: false,
        note: "Embedded thumbnail & metadata extracted locally; configure RVT_RS_BIN (rvt-rs) on Linux or export .ifc/.glb for interactive 3D.",
      },
      conversionStatus: "PARTIAL",
      conversionError: rvtRsError,
    };
  }

  private async runRvtRsCli(
    bin: string,
    ctx: CadConversionContext,
  ): Promise<{ ok: true; previewUrl: string } | { ok: false; error: string }> {
    let inputPath: string;
    try {
      inputPath = resolveStoredUploadPath(
        ctx.uploadDir,
        ctx.file.url,
        "File path",
      );
    } catch (err) {
      return {
        ok: false,
        error: sanitizeErrorMessage(err, "Invalid Revit file path"),
      };
    }

    const tmpSegment = `tmp-${randomUUID()}`;
    const tmpDir = resolveSafeInsideUploads(
      ctx.uploadDir,
      [PREVIEWS_SEGMENT, tmpSegment],
      { allowRoot: false },
    );
    const tmpGlbPath = resolveSafeInsideUploads(
      ctx.uploadDir,
      [PREVIEWS_SEGMENT, tmpSegment, "output.glb"],
      { allowRoot: false },
    );

    try {
      await mkdir(tmpDir, { recursive: true });
      const isJs = extname(bin).toLowerCase() === ".js";
      await execFileAsync(
        isJs ? process.execPath : bin,
        isJs ? [bin, inputPath, tmpGlbPath] : [inputPath, tmpGlbPath],
        {
          timeout: CLI_CONVERT_TIMEOUT_MS,
          maxBuffer: CLI_MAX_BUFFER_BYTES,
          windowsHide: true,
        },
      );
      const info = await stat(tmpGlbPath);
      if (!info.isFile() || info.size < 12) {
        return { ok: false, error: "rvt-rs did not produce a valid .glb file" };
      }
      const storedName = buildSafeStoredFileName("revit-preview.glb");
      const finalPath = resolveSafeInsideUploads(
        ctx.uploadDir,
        [PREVIEWS_SEGMENT, storedName],
        { allowRoot: false },
      );
      await rename(tmpGlbPath, finalPath);
      return {
        ok: true,
        previewUrl: `/uploads/${PREVIEWS_SEGMENT}/${storedName}`,
      };
    } catch (err) {
      return {
        ok: false,
        error: sanitizeErrorMessage(err, "rvt-rs conversion failed"),
      };
    } finally {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

class DwgDxfConverter implements ICadConverter {
  readonly id = "dwg-dxf-sidecar";

  constructor(private readonly client: CadExtractorClientService) {}

  supports(ext: string): boolean {
    return ext === ".dwg" || ext === ".dxf";
  }

  async convert(ctx: CadConversionContext): Promise<CadPreviewResult> {
    const format = ctx.ext === ".dwg" ? "dwg" : "dxf";
    if (!this.client.isConfigured()) {
      return {
        previewUrl: null,
        previewMimeType: null,
        previewMetaJson: {
          format,
          converter: this.id,
          has3d: false,
          note: "CAD_EXTRACTOR_URL is not configured; DWG/DXF extraction skipped.",
        },
        conversionStatus: "NONE",
        conversionError: null,
      };
    }

    let sourceBuf: Buffer;
    try {
      sourceBuf = await loadSourceBytes(ctx);
    } catch (err) {
      return {
        previewUrl: null,
        previewMimeType: null,
        previewMetaJson: { format, converter: this.id, has3d: false },
        conversionStatus: "FAILED",
        conversionError: sanitizeErrorMessage(
          err,
          `Source ${ctx.ext} file is missing`,
        ),
      };
    }

    try {
      const fileName =
        ctx.file.originalName || ctx.file.fileName || `drawing${ctx.ext}`;
      const extracted = await this.client.extractFromBuffer(
        sourceBuf,
        fileName,
        { renderPreview: true },
      );

      let previewUrl: string | null = null;
      let previewMimeType: string | null = null;
      if (extracted.preview_png_base64) {
        const pngBuf = Buffer.from(extracted.preview_png_base64, "base64");
        if (
          pngBuf.length >= 24 &&
          pngBuf.length <= MAX_EXTRACTED_PNG_BYTES &&
          pngBuf.subarray(0, 8).equals(PNG_SIGNATURE)
        ) {
          previewUrl = await savePreviewBuffer(
            ctx.uploadDir,
            `${format}-preview.png`,
            pngBuf,
          );
          previewMimeType = "image/png";
        }
      }

      const meta = this.client.buildCompactPreviewMeta(extracted, format);
      return {
        previewUrl,
        previewMimeType,
        previewMetaJson: {
          ...meta,
          hasThumbnail: Boolean(previewUrl),
        },
        conversionStatus: previewUrl ? "READY" : "PARTIAL",
        conversionError: null,
      };
    } catch (err) {
      return {
        previewUrl: null,
        previewMimeType: null,
        previewMetaJson: { format, converter: this.id, has3d: false },
        conversionStatus: "FAILED",
        conversionError: sanitizeErrorMessage(
          err,
          "CAD extractor sidecar is unavailable or failed to parse drawing",
        ),
      };
    }
  }
}

@Injectable()
export class CadPreviewService {
  // Ordered pluggable adapters; future Autodesk APS / Trimble providers can register here.
  private readonly converters: ICadConverter[];

  constructor(@Optional() cadExtractorClient?: CadExtractorClientService) {
    const client = cadExtractorClient ?? new CadExtractorClientService();
    this.converters = [
      new WebNative3dConverter(),
      new OpenSkpConverter(),
      new RevitCadConverter(),
      new DwgDxfConverter(client),
    ];
  }

  public registerConverter(converter: ICadConverter): void {
    this.converters.unshift(converter);
  }

  public convertWebNative3d(
    ctx: CadConversionContext,
  ): Promise<CadPreviewResult> {
    return new WebNative3dConverter().convert(ctx);
  }

  public convertSkp(ctx: CadConversionContext): Promise<CadPreviewResult> {
    return new OpenSkpConverter().convert(ctx);
  }

  public convertRvt(ctx: CadConversionContext): Promise<CadPreviewResult> {
    return new RevitCadConverter().convert(ctx);
  }

  async processFile(
    file: CadPreviewInput,
    options?: { buffer?: Buffer; uploadDir?: string },
  ): Promise<CadPreviewResult> {
    const uploadDir = options?.uploadDir
      ? resolve(options.uploadDir)
      : UPLOAD_DIR;
    const ext = getCadExtension(file);
    const converter = this.converters.find((c) => c.supports(ext));
    if (!converter) {
      return {
        previewUrl: null,
        previewMimeType: null,
        previewMetaJson: null,
        conversionStatus: "NONE",
        conversionError: null,
      };
    }

    return converter.convert({
      file,
      ext,
      uploadDir,
      buffer: options?.buffer,
    });
  }

  async deletePreviewSafely(
    previewUrl: string | null | undefined,
    uploadDir: string = UPLOAD_DIR,
  ): Promise<void> {
    if (!previewUrl || /^https?:\/\//i.test(previewUrl)) return;
    try {
      const targetPath = resolveStoredUploadPath(
        uploadDir,
        previewUrl,
        "Preview path",
      );
      await unlink(targetPath).catch((err: NodeJS.ErrnoException) => {
        if (err?.code !== "ENOENT") throw err;
      });
    } catch {
      // Never block file deletion/regeneration if an old preview path is already invalid/missing.
    }
  }
}

export function getMaxUploadBytes(): number {
  const parsed = Number(process.env.MAX_UPLOAD_MB);
  const mb =
    Number.isFinite(parsed) && parsed > 0
      ? Math.min(500, Math.max(10, Math.floor(parsed)))
      : 150;
  return mb * 1024 * 1024;
}
