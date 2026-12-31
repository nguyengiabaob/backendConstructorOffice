import { BadRequestException } from "@nestjs/common";
import ExcelJS from "exceljs";
import { extname } from "node:path";

export const SPREADSHEET_EXTENSIONS = new Set([".xlsx", ".csv"]);

const MAX_SPREADSHEET_BYTES = 20 * 1024 * 1024;
const MAX_SHEETS = 10;
const MAX_ROWS_PER_SHEET = 400;
const MAX_COLS_PER_ROW = 30;
const MAX_CELL_CHARS = 300;
const MAX_TOTAL_OUTPUT_CHARS = 120_000;

export interface ExtractedSpreadsheetSheet {
  name: string;
  rowCount: number;
  truncated: boolean;
  headers: string[];
  rows: string[][];
}

export interface ExtractedSpreadsheetResult {
  fileName: string;
  format: "xlsx" | "csv";
  sheetCount: number;
  totalRows: number;
  truncated: boolean;
  sheets: ExtractedSpreadsheetSheet[];
}

export function isSpreadsheetFile(fileNameOrPath: string): boolean {
  return SPREADSHEET_EXTENSIONS.has(extname(fileNameOrPath || "").toLowerCase());
}

function formatCellValue(raw: unknown): string {
  if (raw === null || raw === undefined) return "";
  if (typeof raw === "string") {
    return raw.replace(/\r?\n/g, " ").trim().slice(0, MAX_CELL_CHARS);
  }
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? String(raw) : "";
  }
  if (typeof raw === "boolean") {
    return raw ? "TRUE" : "FALSE";
  }
  if (raw instanceof Date) {
    return Number.isFinite(raw.getTime()) ? raw.toISOString().slice(0, 10) : "";
  }
  if (typeof raw === "object") {
    const rec = raw as Record<string, unknown>;
    if ("result" in rec && rec.result !== undefined) {
      return formatCellValue(rec.result);
    }
    if (Array.isArray(rec.richText)) {
      const joined = rec.richText
        .map((segment) =>
          segment && typeof segment === "object" && typeof (segment as any).text === "string"
            ? (segment as any).text
            : "",
        )
        .join("");
      return joined.replace(/\r?\n/g, " ").trim().slice(0, MAX_CELL_CHARS);
    }
    if (typeof rec.text === "string") {
      return rec.text.replace(/\r?\n/g, " ").trim().slice(0, MAX_CELL_CHARS);
    }
    if (typeof rec.formula === "string") {
      return `=${rec.formula}`.slice(0, MAX_CELL_CHARS);
    }
  }
  return String(raw).replace(/\r?\n/g, " ").trim().slice(0, MAX_CELL_CHARS);
}

function trimTrailingEmptyCells(row: string[]): string[] {
  let end = row.length;
  while (end > 0 && row[end - 1] === "") {
    end -= 1;
  }
  return row.slice(0, end);
}

function detectCsvDelimiter(sample: string): "," | ";" {
  const firstLine = sample.split(/\r?\n/, 1)[0] ?? "";
  let commas = 0;
  let semis = 0;
  let inQuotes = false;
  for (let i = 0; i < firstLine.length; i++) {
    const ch = firstLine[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (!inQuotes && ch === ",") commas++;
    else if (!inQuotes && ch === ";") semis++;
  }
  return semis > commas ? ";" : ",";
}

function parseCsvRows(rawText: string): string[][] {
  const text = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
  const delimiter = detectCsvDelimiter(text);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field.replace(/\r?\n/g, " ").trim().slice(0, MAX_CELL_CHARS));
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(field.replace(/\r?\n/g, " ").trim().slice(0, MAX_CELL_CHARS));
      field = "";
      const cleaned = trimTrailingEmptyCells(row.slice(0, MAX_COLS_PER_ROW));
      if (cleaned.length > 0) {
        rows.push(cleaned);
      }
      row = [];
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field.replace(/\r?\n/g, " ").trim().slice(0, MAX_CELL_CHARS));
    const cleaned = trimTrailingEmptyCells(row.slice(0, MAX_COLS_PER_ROW));
    if (cleaned.length > 0) {
      rows.push(cleaned);
    }
  }

  return rows;
}

export async function extractBoqSpreadsheet(
  buffer: Buffer,
  fileName: string,
): Promise<ExtractedSpreadsheetResult> {
  if (!buffer || buffer.byteLength === 0) {
    throw new BadRequestException(`Spreadsheet "${fileName}" is empty`);
  }
  if (buffer.byteLength > MAX_SPREADSHEET_BYTES) {
    throw new BadRequestException(
      `Spreadsheet "${fileName}" exceeds the 20 MB limit`,
    );
  }

  const ext = extname(fileName || "").toLowerCase();
  if (ext === ".csv") {
    const allRows = parseCsvRows(buffer.toString("utf8"));
    const truncated = allRows.length > MAX_ROWS_PER_SHEET;
    const kept = allRows.slice(0, MAX_ROWS_PER_SHEET);
    const headers = kept[0] ?? [];
    return {
      fileName,
      format: "csv",
      sheetCount: 1,
      totalRows: kept.length,
      truncated,
      sheets: [
        {
          name: "CSV",
          rowCount: kept.length,
          truncated,
          headers,
          rows: kept,
        },
      ],
    };
  }

  if (ext !== ".xlsx") {
    throw new BadRequestException(
      `Unsupported spreadsheet format "${ext || "(none)"}". Only .xlsx and .csv are supported.`,
    );
  }

  const workbook = new ExcelJS.Workbook();
  try {
    // ExcelJS typing expects Node Buffer/ArrayBuffer; cast avoids Buffer<ArrayBufferLike> mismatch in @types/node 25.
    await workbook.xlsx.load(buffer as unknown as Parameters<ExcelJS.Xlsx["load"]>[0]);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err ?? "");
    throw new BadRequestException(
      `Failed to read .xlsx workbook "${fileName}": ${msg}`,
    );
  }

  const sheets: ExtractedSpreadsheetSheet[] = [];
  let totalRows = 0;
  let globalTruncated = workbook.worksheets.length > MAX_SHEETS;

  for (const worksheet of workbook.worksheets.slice(0, MAX_SHEETS)) {
    const rows: string[][] = [];
    let sheetTruncated = false;

    worksheet.eachRow({ includeEmpty: false }, (row) => {
      if (rows.length >= MAX_ROWS_PER_SHEET) {
        sheetTruncated = true;
        return;
      }
      const values: string[] = [];
      const colLimit = Math.min(row.cellCount, MAX_COLS_PER_ROW);
      for (let c = 1; c <= colLimit; c++) {
        values.push(formatCellValue(row.getCell(c).value));
      }
      const cleaned = trimTrailingEmptyCells(values);
      if (cleaned.length > 0) {
        rows.push(cleaned);
      }
    });

    if (sheetTruncated) globalTruncated = true;
    totalRows += rows.length;
    sheets.push({
      name: worksheet.name,
      rowCount: rows.length,
      truncated: sheetTruncated,
      headers: rows[0] ?? [],
      rows,
    });
  }

  return {
    fileName,
    format: "xlsx",
    sheetCount: workbook.worksheets.length,
    totalRows,
    truncated: globalTruncated,
    sheets,
  };
}

export function formatSpreadsheetForLlm(
  extracted: ExtractedSpreadsheetResult,
): string {
  const parts: string[] = [
    `File: ${extracted.fileName} (${extracted.format.toUpperCase()}, ${extracted.sheetCount} sheet(s), ${extracted.totalRows} row(s)${extracted.truncated ? ", truncated" : ""})`,
  ];

  let charCount = parts[0].length;
  for (const sheet of extracted.sheets) {
    const headerLine = `\n### Sheet: ${sheet.name} (${sheet.rowCount} rows${sheet.truncated ? ", truncated" : ""})`;
    if (charCount + headerLine.length > MAX_TOTAL_OUTPUT_CHARS) {
      parts.push("\n...[spreadsheet output truncated]");
      break;
    }
    parts.push(headerLine);
    charCount += headerLine.length;

    for (let r = 0; r < sheet.rows.length; r++) {
      const line = `${r + 1}\t${sheet.rows[r].join("\t")}`;
      if (charCount + line.length + 1 > MAX_TOTAL_OUTPUT_CHARS) {
        parts.push("...[remaining rows truncated]");
        charCount = MAX_TOTAL_OUTPUT_CHARS;
        break;
      }
      parts.push(line);
      charCount += line.length + 1;
    }
    if (charCount >= MAX_TOTAL_OUTPUT_CHARS) break;
  }

  return parts.join("\n");
}
