"""DXF & DWG geometric/semantic extractor using LibreDWG (dwg2dxf) + ezdxf."""

from __future__ import annotations

import base64
import io
import math
import shutil
import subprocess
import tempfile
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any

import ezdxf
from ezdxf import recover
from ezdxf.math import area as polygon_area

from tcvn3_vni import decode_cad_text

# AutoCAD $INSUNITS -> meters conversion factor
INSUNITS_MAP: dict[int, tuple[str, float]] = {
    1: ("in", 0.0254),
    2: ("ft", 0.3048),
    4: ("mm", 0.001),
    5: ("cm", 0.01),
    6: ("m", 1.0),
    14: ("dm", 0.1),
}

UNIT_OVERRIDE_MAP: dict[str, float] = {
    "mm": 0.001,
    "cm": 0.01,
    "m": 1.0,
}

MAX_LAYERS_OUTPUT = 80
MAX_BLOCKS_OUTPUT = 120
MAX_BLOCK_ATTRIB_SAMPLES = 5
MAX_TEXT_SAMPLES = 150
MAX_TEXT_CHARS = 200
MAX_PAPERSPACE_TEXTS = 60
DWG2DXF_TIMEOUT_SEC = 60


class CadExtractionError(Exception):
    """Actionable error raised when a DWG/DXF file cannot be converted or parsed."""

    def __init__(self, message: str, status_code: int = 422):
        super().__init__(message)
        self.message = message
        self.status_code = status_code


def is_libredwg_available() -> bool:
    return shutil.which("dwg2dxf") is not None


def _round4(value: float) -> float:
    return round(float(value), 4)


def _polyline_length_and_area(entity: Any, scale: float) -> tuple[float, float, bool]:
    """Return (length_m, area_m2, is_closed) for LWPOLYLINE or POLYLINE."""
    etype = entity.dxftype()
    is_closed = False
    points: list[tuple[float, float]] = []

    if etype == "LWPOLYLINE":
        is_closed = bool(getattr(entity, "closed", False))
        # Use bulge-aware flattening when curves exist, fallback to vertices.
        try:
            pts_3d = list(entity.flattening(distance=0.5))
            points = [(float(p.x), float(p.y)) for p in pts_3d]
        except Exception:
            points = [(float(p[0]), float(p[1])) for p in entity.get_points("xy")]
    elif etype == "POLYLINE":
        is_closed = bool(getattr(entity, "is_closed", False))
        try:
            points = [(float(v.dxf.location.x), float(v.dxf.location.y)) for v in entity.vertices]
        except Exception:
            points = []

    if len(points) < 2:
        return 0.0, 0.0, False

    # Detect implicit closure when start and end vertices coincide.
    if not is_closed and len(points) >= 3:
        dx = points[0][0] - points[-1][0]
        dy = points[0][1] - points[-1][1]
        if math.hypot(dx, dy) <= 1e-6:
            is_closed = True

    length_raw = 0.0
    for idx in range(len(points) - 1):
        length_raw += math.hypot(
            points[idx + 1][0] - points[idx][0],
            points[idx + 1][1] - points[idx][1],
        )
    if is_closed and len(points) >= 3:
        dx = points[0][0] - points[-1][0]
        dy = points[0][1] - points[-1][1]
        if math.hypot(dx, dy) > 1e-6:
            length_raw += math.hypot(dx, dy)

    area_raw = 0.0
    if is_closed and len(points) >= 3:
        try:
            area_raw = abs(float(polygon_area(points)))
        except Exception:
            area_raw = 0.0

    return length_raw * scale, area_raw * (scale * scale), is_closed


def _entity_length_and_area(entity: Any, scale: float) -> tuple[float, float, bool]:
    """Compute (length_m, closed_area_m2, is_closed_area) for a single entity."""
    etype = entity.dxftype()
    try:
        if etype == "LINE":
            s = entity.dxf.start
            e = entity.dxf.end
            dist = math.sqrt((e.x - s.x) ** 2 + (e.y - s.y) ** 2 + (e.z - s.z) ** 2)
            return dist * scale, 0.0, False

        if etype in ("LWPOLYLINE", "POLYLINE"):
            return _polyline_length_and_area(entity, scale)

        if etype == "CIRCLE":
            r = abs(float(entity.dxf.radius))
            return (2.0 * math.pi * r) * scale, (math.pi * r * r) * (scale * scale), True

        if etype == "ARC":
            r = abs(float(entity.dxf.radius))
            start_deg = float(entity.dxf.start_angle)
            end_deg = float(entity.dxf.end_angle)
            sweep = (end_deg - start_deg) % 360.0
            if sweep == 0.0:
                sweep = 360.0
            return (r * math.radians(sweep)) * scale, 0.0, False

        if etype == "SPLINE":
            pts = list(entity.flattening(distance=1.0))
            if len(pts) >= 2:
                length_raw = sum(
                    math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].y - pts[i].y)
                    for i in range(len(pts) - 1)
                )
                return length_raw * scale, 0.0, False
    except Exception:
        return 0.0, 0.0, False

    return 0.0, 0.0, False


def _update_bounds(bounds: dict[str, float], entity: Any) -> None:
    etype = entity.dxftype()
    coords: list[tuple[float, float]] = []
    try:
        if etype == "LINE":
            coords.append((float(entity.dxf.start.x), float(entity.dxf.start.y)))
            coords.append((float(entity.dxf.end.x), float(entity.dxf.end.y)))
        elif etype == "LWPOLYLINE":
            coords.extend((float(p[0]), float(p[1])) for p in entity.get_points("xy"))
        elif etype in ("CIRCLE", "ARC"):
            cx, cy = float(entity.dxf.center.x), float(entity.dxf.center.y)
            r = abs(float(entity.dxf.radius))
            coords.extend([(cx - r, cy - r), (cx + r, cy + r)])
        elif etype == "INSERT":
            coords.append((float(entity.dxf.insert.x), float(entity.dxf.insert.y)))
    except Exception:
        return

    for x, y in coords:
        if not (math.isfinite(x) and math.isfinite(y)):
            continue
        if x < bounds["min_x"]:
            bounds["min_x"] = x
        if x > bounds["max_x"]:
            bounds["max_x"] = x
        if y < bounds["min_y"]:
            bounds["min_y"] = y
        if y > bounds["max_y"]:
            bounds["max_y"] = y


def _extract_entity_text(entity: Any) -> str | None:
    etype = entity.dxftype()
    try:
        if etype == "TEXT":
            return str(entity.dxf.text or "")
        if etype == "MTEXT":
            plain = entity.plain_text() if hasattr(entity, "plain_text") else str(entity.text or "")
            return str(plain or "")
        if etype == "DIMENSION":
            override = str(getattr(entity.dxf, "text", "") or "")
            if override and override != "<>":
                return override
            meas = entity.get_measurement() if hasattr(entity, "get_measurement") else None
            if isinstance(meas, (int, float)) and math.isfinite(meas):
                return f"DIM={round(meas, 2)}"
    except Exception:
        return None
    return None


def _render_preview_png(doc: Any) -> str | None:
    """Render ModelSpace to a PNG base64 string using ezdxf matplotlib backend."""
    try:
        import matplotlib

        matplotlib.use("Agg")
        import matplotlib.pyplot as plt
        from ezdxf.addons.drawing import Frontend, RenderContext
        from ezdxf.addons.drawing.matplotlib import MatplotlibBackend

        fig = plt.figure(figsize=(10, 7), dpi=120)
        ax = fig.add_axes([0, 0, 1, 1])
        ctx = RenderContext(doc)
        out = MatplotlibBackend(ax)
        Frontend(ctx, out).draw_layout(doc.modelspace(), finalize=True)
        buf = io.BytesIO()
        fig.savefig(buf, format="png", dpi=120, bbox_inches="tight")
        plt.close(fig)
        return base64.b64encode(buf.getvalue()).decode("ascii")
    except Exception:
        return None


def convert_dwg_to_dxf(dwg_path: Path, out_dir: Path, timeout_sec: int = DWG2DXF_TIMEOUT_SEC) -> Path:
    """Convert .dwg to .dxf using LibreDWG's dwg2dxf CLI."""
    if not is_libredwg_available():
        raise CadExtractionError(
            "LibreDWG (dwg2dxf) is not installed on this extractor host; upload a .dxf file or run inside the cad-extractor Docker image.",
            status_code=503,
        )

    dxf_path = out_dir / f"{dwg_path.stem}.dxf"
    cmd = ["dwg2dxf", "-y", "-o", str(dxf_path), str(dwg_path)]
    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=timeout_sec,
            check=False,
        )
    except subprocess.TimeoutExpired as exc:
        raise CadExtractionError(
            f"DWG to DXF conversion timed out after {timeout_sec}s. Simplify the drawing or export to .dxf directly.",
            status_code=422,
        ) from exc
    except OSError as exc:
        raise CadExtractionError(
            f"Failed to execute dwg2dxf: {exc}",
            status_code=500,
        ) from exc

    if not dxf_path.exists() or dxf_path.stat().st_size == 0:
        stderr_snippet = (proc.stderr or proc.stdout or "").strip()[:300]
        raise CadExtractionError(
            "Unable to convert .dwg to .dxf via LibreDWG (possibly unsupported AutoCAD version or corrupt file). "
            "Try saving as AutoCAD 2013/2018 .dxf."
            + (f" Details: {stderr_snippet}" if stderr_snippet else ""),
            status_code=422,
        )

    return dxf_path


def extract_dxf(
    dxf_path: Path,
    drawing_unit: str | None = None,
    render_preview: bool = False,
) -> dict[str, Any]:
    """Parse a .dxf file with ezdxf and return structured BOQ-ready metrics."""
    warnings: list[str] = []

    try:
        doc = ezdxf.readfile(str(dxf_path))
    except Exception:
        try:
            doc, auditor = recover.readfile(str(dxf_path))
            if auditor.has_errors:
                warnings.append(
                    f"DXF required recovery mode ({len(auditor.errors)} minor syntax issue(s) repaired)."
                )
        except Exception as exc:
            raise CadExtractionError(
                f"Failed to parse DXF file (corrupt or unsupported format): {exc}",
                status_code=422,
            ) from exc

    raw_insunits = int(doc.header.get("$INSUNITS", 0) or 0)
    dwg_codepage = str(doc.header.get("$DWGCODEPAGE", "") or "") or None
    insunits_info = INSUNITS_MAP.get(raw_insunits)

    style_fonts: dict[str, str] = {}
    try:
        for style in doc.styles:
            sname = str(getattr(style.dxf, "name", "") or "")
            sfont = str(getattr(style.dxf, "font", "") or "")
            if sname and sfont:
                style_fonts[sname.lower()] = sfont
    except Exception:
        pass

    def _entity_font(entity: Any) -> str | None:
        style_name = str(getattr(entity.dxf, "style", "") or "").lower()
        return style_fonts.get(style_name) if style_name else None

    override = (drawing_unit or "").strip().lower() or None
    if override is not None:
        if override not in UNIT_OVERRIDE_MAP:
            raise CadExtractionError(
                f"Invalid drawing_unit '{drawing_unit}'. Expected one of: mm, cm, m.",
                status_code=400,
            )
        effective_unit = override
        scale = UNIT_OVERRIDE_MAP[override]
        unit_source = "override"
    elif insunits_info is not None:
        effective_unit, scale = insunits_info
        unit_source = "insunits"
    else:
        effective_unit = "mm"
        scale = 0.001
        unit_source = "default_mm"
        warnings.append(
            f"$INSUNITS is unset/unknown ({raw_insunits}); defaulted to 'mm'. Pass drawing_unit ('mm', 'cm', or 'm') if quantities look scaled by 10x/1000x."
        )

    layer_stats: dict[str, dict[str, Any]] = defaultdict(
        lambda: {
            "entity_count": 0,
            "entity_types": Counter(),
            "total_length_m": 0.0,
            "closed_polyline_count": 0,
            "total_closed_area_m2": 0.0,
        }
    )
    block_stats: dict[str, dict[str, Any]] = defaultdict(
        lambda: {
            "count": 0,
            "layers": Counter(),
            "attrib_samples": [],
        }
    )

    encoding_counts: Counter[str] = Counter()
    seen_texts: set[str] = set()
    modelspace_texts: list[dict[str, str]] = []
    total_modelspace_entities = 0
    bounds = {
        "min_x": float("inf"),
        "min_y": float("inf"),
        "max_x": float("-inf"),
        "max_y": float("-inf"),
    }

    msp = doc.modelspace()
    for entity in msp:
        total_modelspace_entities += 1
        etype = entity.dxftype()
        layer_name = str(getattr(entity.dxf, "layer", "0") or "0")
        decoded_layer, layer_enc = decode_cad_text(layer_name)
        if layer_enc != "utf-8":
            encoding_counts[layer_enc] += 1
        layer_key = decoded_layer or layer_name

        lstat = layer_stats[layer_key]
        lstat["entity_count"] += 1
        lstat["entity_types"][etype] += 1

        _update_bounds(bounds, entity)

        length_m, area_m2, is_closed = _entity_length_and_area(entity, scale)
        if length_m > 0.0:
            lstat["total_length_m"] += length_m
        if is_closed and area_m2 > 0.0:
            lstat["closed_polyline_count"] += 1
            lstat["total_closed_area_m2"] += area_m2

        if etype == "INSERT":
            raw_bname = str(getattr(entity.dxf, "name", "") or "UNNAMED")
            bname, benc = decode_cad_text(raw_bname)
            if benc != "utf-8":
                encoding_counts[benc] += 1
            bname = bname or raw_bname
            bstat = block_stats[bname]
            bstat["count"] += 1
            bstat["layers"][layer_key] += 1

            if len(bstat["attrib_samples"]) < MAX_BLOCK_ATTRIB_SAMPLES:
                attribs = getattr(entity, "attribs", [])
                if attribs:
                    sample: dict[str, str] = {}
                    for attr in attribs:
                        tag = str(getattr(attr.dxf, "tag", "") or "").strip()
                        val_raw = str(getattr(attr.dxf, "text", "") or "")
                        val, venc = decode_cad_text(val_raw)
                        if venc != "utf-8":
                            encoding_counts[venc] += 1
                        if tag and val:
                            sample[tag[:40]] = val[:MAX_TEXT_CHARS]
                    if sample:
                        bstat["attrib_samples"].append(sample)

        raw_text = _extract_entity_text(entity)
        if raw_text:
            decoded, enc = decode_cad_text(
                raw_text, font_name=_entity_font(entity), codepage=dwg_codepage
            )
            if enc != "utf-8":
                encoding_counts[enc] += 1
            if decoded:
                snippet = decoded[:MAX_TEXT_CHARS]
                dedup_key = f"{layer_key}::{snippet}"
                if dedup_key not in seen_texts and len(modelspace_texts) < MAX_TEXT_SAMPLES:
                    seen_texts.add(dedup_key)
                    modelspace_texts.append({"layer": layer_key, "text": snippet})

    # PaperSpace layouts (title blocks, sheet names, drawing scales).
    paperspace_layouts: list[dict[str, Any]] = []
    for layout in doc.layouts:
        if layout.is_modelspace:
            continue
        ps_entity_count = 0
        ps_texts: list[str] = []
        ps_seen: set[str] = set()
        for entity in layout:
            ps_entity_count += 1
            raw_text = _extract_entity_text(entity)
            if raw_text:
                decoded, enc = decode_cad_text(
                    raw_text, font_name=_entity_font(entity), codepage=dwg_codepage
                )
                if enc != "utf-8":
                    encoding_counts[enc] += 1
                if decoded:
                    snippet = decoded[:MAX_TEXT_CHARS]
                    if snippet not in ps_seen and len(ps_texts) < MAX_PAPERSPACE_TEXTS:
                        ps_seen.add(snippet)
                        ps_texts.append(snippet)
            elif entity.dxftype() == "INSERT":
                for attr in getattr(entity, "attribs", []):
                    tag = str(getattr(attr.dxf, "tag", "") or "").strip()
                    val, enc = decode_cad_text(str(getattr(attr.dxf, "text", "") or ""))
                    if enc != "utf-8":
                        encoding_counts[enc] += 1
                    if tag and val:
                        entry = f"{tag}: {val[:MAX_TEXT_CHARS]}"
                        if entry not in ps_seen and len(ps_texts) < MAX_PAPERSPACE_TEXTS:
                            ps_seen.add(entry)
                            ps_texts.append(entry)

        paperspace_layouts.append(
            {
                "name": layout.name,
                "entity_count": ps_entity_count,
                "texts": ps_texts,
            }
        )

    sorted_layers = sorted(
        layer_stats.items(),
        key=lambda kv: (kv[1]["entity_count"], kv[1]["total_length_m"], kv[1]["total_closed_area_m2"]),
        reverse=True,
    )
    layers_truncated = len(sorted_layers) > MAX_LAYERS_OUTPUT
    layers_output = [
        {
            "name": name,
            "entity_count": stat["entity_count"],
            "entity_types": dict(stat["entity_types"]),
            "total_length_m": _round4(stat["total_length_m"]),
            "closed_polyline_count": stat["closed_polyline_count"],
            "total_closed_area_m2": _round4(stat["total_closed_area_m2"]),
        }
        for name, stat in sorted_layers[:MAX_LAYERS_OUTPUT]
    ]

    sorted_blocks = sorted(block_stats.items(), key=lambda kv: kv[1]["count"], reverse=True)
    blocks_truncated = len(sorted_blocks) > MAX_BLOCKS_OUTPUT
    blocks_output = [
        {
            "name": name,
            "count": stat["count"],
            "layers": dict(stat["layers"]),
            "attrib_samples": stat["attrib_samples"],
        }
        for name, stat in sorted_blocks[:MAX_BLOCKS_OUTPUT]
    ]

    if layers_truncated:
        warnings.append(f"Layer list truncated to top {MAX_LAYERS_OUTPUT} of {len(sorted_layers)} layers.")
    if blocks_truncated:
        warnings.append(f"Block list truncated to top {MAX_BLOCKS_OUTPUT} of {len(sorted_blocks)} blocks.")
    if encoding_counts:
        detected = ", ".join(f"{k}({v})" for k, v in encoding_counts.items())
        warnings.append(f"Decoded legacy Vietnamese CAD text encodings: {detected}.")

    has_bounds = math.isfinite(bounds["min_x"]) and math.isfinite(bounds["max_x"])
    bounds_m = (
        {
            "min_x_m": _round4(bounds["min_x"] * scale),
            "min_y_m": _round4(bounds["min_y"] * scale),
            "max_x_m": _round4(bounds["max_x"] * scale),
            "max_y_m": _round4(bounds["max_y"] * scale),
            "width_m": _round4((bounds["max_x"] - bounds["min_x"]) * scale),
            "height_m": _round4((bounds["max_y"] - bounds["min_y"]) * scale),
        }
        if has_bounds
        else None
    )

    result: dict[str, Any] = {
        "dxf_version": getattr(doc, "dxfversion", None),
        "insunits_code": raw_insunits,
        "unit": effective_unit,
        "unit_source": unit_source,
        "scale_to_meters": scale,
        "modelspace_entity_count": total_modelspace_entities,
        "layer_count": len(sorted_layers),
        "block_type_count": len(sorted_blocks),
        "total_length_m": _round4(sum(s["total_length_m"] for s in layer_stats.values())),
        "total_closed_area_m2": _round4(sum(s["total_closed_area_m2"] for s in layer_stats.values())),
        "bounds_m": bounds_m,
        "layers": layers_output,
        "blocks": blocks_output,
        "texts": modelspace_texts,
        "paperspace_layouts": paperspace_layouts,
        "warnings": warnings,
    }

    if render_preview:
        preview_b64 = _render_preview_png(doc)
        if preview_b64:
            result["preview_png_base64"] = preview_b64
        else:
            warnings.append("Preview PNG rendering was skipped or failed for this drawing.")

    return result


def extract_cad_file(
    file_bytes: bytes,
    filename: str,
    drawing_unit: str | None = None,
    render_preview: bool = False,
) -> dict[str, Any]:
    """Extract CAD metrics from .dwg or .dxf bytes inside an isolated temp directory."""
    if not file_bytes:
        raise CadExtractionError("Uploaded CAD file is empty.", status_code=400)

    ext = Path(filename or "").suffix.lower()
    if ext not in (".dwg", ".dxf"):
        raise CadExtractionError(
            f"Unsupported CAD extension '{ext or '(none)'}'. Only .dwg and .dxf are supported.",
            status_code=400,
        )

    with tempfile.TemporaryDirectory(prefix="cad_ext_") as tmp_dir_str:
        tmp_dir = Path(tmp_dir_str)
        input_path = tmp_dir / f"input{ext}"
        input_path.write_bytes(file_bytes)

        dxf_path = input_path
        converted_from_dwg = False
        if ext == ".dwg":
            dxf_path = convert_dwg_to_dxf(input_path, tmp_dir)
            converted_from_dwg = True

        result = extract_dxf(
            dxf_path,
            drawing_unit=drawing_unit,
            render_preview=render_preview,
        )
        result["source_format"] = ext.lstrip(".")
        result["converted_from_dwg"] = converted_from_dwg
        return result
