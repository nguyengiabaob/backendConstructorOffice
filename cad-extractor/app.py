"""FastAPI sidecar service for DWG/DXF BOQ geometry & text extraction."""

from __future__ import annotations

import hmac
import os
from typing import Optional

import ezdxf
from fastapi import FastAPI, File, Form, Header, HTTPException, UploadFile

from dxf_extractor import CadExtractionError, extract_cad_file, is_libredwg_available

app = FastAPI(title="ConstructorOffice CAD Extractor", version="1.0.0")

MAX_UPLOAD_MB = max(5, min(200, int(os.getenv("CAD_EXTRACTOR_MAX_MB", "50"))))
MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024


def _verify_secret(x_extractor_secret: Optional[str]) -> None:
    expected = (os.getenv("CAD_EXTRACTOR_SECRET") or "").strip()
    if not expected:
        return
    provided = (x_extractor_secret or "").strip()
    if not provided or not hmac.compare_digest(provided, expected):
        raise HTTPException(status_code=401, detail="Invalid or missing X-Extractor-Secret header.")


@app.get("/health")
def health() -> dict[str, object]:
    return {
        "status": "ok",
        "ezdxf_version": getattr(ezdxf, "__version__", "unknown"),
        "libredwg_available": is_libredwg_available(),
    }


@app.post("/extract")
async def extract(
    file: UploadFile = File(...),
    drawing_unit: Optional[str] = Form(default=None),
    render_preview: bool = Form(default=False),
    x_extractor_secret: Optional[str] = Header(default=None, alias="X-Extractor-Secret"),
) -> dict[str, object]:
    _verify_secret(x_extractor_secret)

    content = await file.read(MAX_UPLOAD_BYTES + 1)
    if len(content) > MAX_UPLOAD_BYTES:
        raise HTTPException(
            status_code=413,
            detail=f"File exceeds the maximum allowed size of {MAX_UPLOAD_MB} MB.",
        )

    try:
        return extract_cad_file(
            file_bytes=content,
            filename=file.filename or "drawing.dxf",
            drawing_unit=drawing_unit,
            render_preview=render_preview,
        )
    except CadExtractionError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.message) from exc
