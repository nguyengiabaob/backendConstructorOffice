import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  ServiceUnavailableException,
} from "@nestjs/common";
import { extname } from "node:path";

export type DrawingUnit = "mm" | "cm" | "m";

export const CAD_DRAWING_EXTENSIONS = new Set([".dwg", ".dxf"]);

export interface CadLayerSummary {
  name: string;
  entity_count: number;
  entity_types: Record<string, number>;
  total_length_m: number;
  closed_polyline_count: number;
  total_closed_area_m2: number;
}

export interface CadBlockSummary {
  name: string;
  count: number;
  layers: Record<string, number>;
  attrib_samples: Array<Record<string, string>>;
}

export interface CadTextSample {
  layer: string;
  text: string;
}

export interface CadPaperSpaceLayout {
  name: string;
  entity_count: number;
  texts: string[];
}

export interface CadExtractionResult {
  source_format?: string;
  converted_from_dwg?: boolean;
  dxf_version?: string | null;
  insunits_code?: number;
  unit: string;
  unit_source: string;
  scale_to_meters: number;
  modelspace_entity_count: number;
  layer_count: number;
  block_type_count: number;
  total_length_m: number;
  total_closed_area_m2: number;
  bounds_m?: {
    min_x_m: number;
    min_y_m: number;
    max_x_m: number;
    max_y_m: number;
    width_m: number;
    height_m: number;
  } | null;
  layers: CadLayerSummary[];
  blocks: CadBlockSummary[];
  texts: CadTextSample[];
  paperspace_layouts: CadPaperSpaceLayout[];
  warnings: string[];
  preview_png_base64?: string | null;
}

export interface CadExtractOptions {
  drawingUnit?: DrawingUnit;
  renderPreview?: boolean;
}

const DEFAULT_TIMEOUT_MS = 90_000;
const DEFAULT_MAX_BYTES = 50 * 1024 * 1024;

function getExtractorBaseUrl(): string | null {
  const raw = process.env.CAD_EXTRACTOR_URL?.trim();
  if (!raw) return null;
  return raw.replace(/\/+$/, "");
}

function getExtractorTimeoutMs(): number {
  const parsed = Number(process.env.CAD_EXTRACTOR_TIMEOUT_MS);
  if (Number.isFinite(parsed) && parsed >= 5_000 && parsed <= 300_000) {
    return Math.floor(parsed);
  }
  return DEFAULT_TIMEOUT_MS;
}

function getExtractorMaxBytes(): number {
  const parsed = Number(process.env.CAD_EXTRACTOR_MAX_MB);
  if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 200) {
    return Math.floor(parsed) * 1024 * 1024;
  }
  return DEFAULT_MAX_BYTES;
}

export function isCadDrawingFile(fileNameOrPath: string): boolean {
  return CAD_DRAWING_EXTENSIONS.has(extname(fileNameOrPath || "").toLowerCase());
}

@Injectable()
export class CadExtractorClientService {
  public isConfigured(): boolean {
    return getExtractorBaseUrl() !== null;
  }

  public async extractFromBuffer(
    buffer: Buffer,
    fileName: string,
    options?: CadExtractOptions,
  ): Promise<CadExtractionResult> {
    const baseUrl = getExtractorBaseUrl();
    if (!baseUrl) {
      throw new ServiceUnavailableException(
        "CAD extractor sidecar is not configured (set CAD_EXTRACTOR_URL).",
      );
    }

    if (!buffer || buffer.byteLength === 0) {
      throw new BadRequestException("CAD file buffer is empty");
    }

    const maxBytes = getExtractorMaxBytes();
    if (buffer.byteLength > maxBytes) {
      throw new BadRequestException(
        `CAD file "${fileName}" exceeds maximum size of ${Math.round(maxBytes / (1024 * 1024))} MB`,
      );
    }

    const ext = extname(fileName || "").toLowerCase();
    if (!CAD_DRAWING_EXTENSIONS.has(ext)) {
      throw new BadRequestException(
        `Unsupported CAD drawing format "${ext || "(none)"}". Only .dwg and .dxf are supported.`,
      );
    }

    const form = new FormData();
    const blob = new Blob([new Uint8Array(buffer)], {
      type: "application/octet-stream",
    });
    form.append("file", blob, fileName);
    if (options?.drawingUnit) {
      form.append("drawing_unit", options.drawingUnit);
    }
    if (options?.renderPreview) {
      form.append("render_preview", "true");
    }

    const headers: Record<string, string> = {};
    const secret = process.env.CAD_EXTRACTOR_SECRET?.trim();
    if (secret) {
      headers["X-Extractor-Secret"] = secret;
    }

    let response: Response;
    try {
      response = await fetch(`${baseUrl}/extract`, {
        method: "POST",
        headers,
        body: form,
        signal: AbortSignal.timeout(getExtractorTimeoutMs()),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? "");
      throw new ServiceUnavailableException(
        `CAD extractor sidecar unreachable or timed out: ${msg}`,
      );
    }

    const rawText = await response.text();
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : null;
    } catch {
      parsed = null;
    }

    if (!response.ok) {
      const detail =
        (typeof parsed?.detail === "string" && parsed.detail) ||
        (typeof parsed?.message === "string" && parsed.message) ||
        rawText.slice(0, 300) ||
        `HTTP ${response.status}`;

      if (response.status >= 400 && response.status < 500) {
        throw new BadRequestException(`CAD extraction error: ${detail}`);
      }
      throw new BadGatewayException(`CAD extractor failed: ${detail}`);
    }

    if (!parsed || !Array.isArray(parsed.layers)) {
      throw new BadGatewayException(
        "CAD extractor returned an invalid extraction payload",
      );
    }

    return parsed as unknown as CadExtractionResult;
  }

  public summarizeForLlm(result: CadExtractionResult): Record<string, unknown> {
    const { preview_png_base64: _ignored, ...rest } = result;
    return rest;
  }

  public buildCompactPreviewMeta(
    result: CadExtractionResult,
    format: string,
  ): Record<string, unknown> {
    return {
      format,
      converter: "dwg-dxf-sidecar",
      has3d: false,
      dxfVersion: result.dxf_version ?? null,
      unit: result.unit,
      unitSource: result.unit_source,
      modelspaceEntityCount: result.modelspace_entity_count,
      layerCount: result.layer_count,
      blockTypeCount: result.block_type_count,
      totalLengthM: result.total_length_m,
      totalClosedAreaM2: result.total_closed_area_m2,
      boundsM: result.bounds_m ?? null,
      layers: result.layers.slice(0, 25),
      blocks: result.blocks.slice(0, 25),
      texts: result.texts.slice(0, 40),
      paperspaceLayouts: result.paperspace_layouts.slice(0, 5),
      warnings: result.warnings ?? [],
    };
  }
}
