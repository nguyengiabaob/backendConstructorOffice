"""Unit tests for DXF extractor and legacy Vietnamese TCVN3/VNI decoding."""

from __future__ import annotations

import math
import sys
import unittest
from pathlib import Path

import ezdxf

# Allow running directly via `python -m unittest` from repo root or cad-extractor/
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from dxf_extractor import CadExtractionError, extract_cad_file, extract_dxf
from tcvn3_vni import decode_cad_text


class TestTcvn3VniDecoding(unittest.TestCase):
    def test_preserves_standard_utf8_and_ascii(self) -> None:
        for sample in (
            "Mặt bằng tầng 1 - Diện tích 120m² Ø10 ±0.000",
            "Sàn bê tông",
            "Móng",
            "Thép Ø10",
            "Báo giá",
            "Hoà phát",
            "Toán khối lượng quán cà phê xuân quê buôn luôn quý",
        ):
            decoded, enc = decode_cad_text(sample)
            self.assertEqual(enc, "utf-8", f"Expected utf-8 for {sample!r}, got {enc!r}")
            self.assertEqual(decoded, sample, f"UTF-8 text was mangled for {sample!r}")

        ascii_sample = "WALL_200MM 4500x3200"
        decoded_ascii, enc_ascii = decode_cad_text(ascii_sample)
        self.assertEqual(enc_ascii, "utf-8")
        self.assertEqual(decoded_ascii, ascii_sample)

    def test_decodes_tcvn3_to_utf8(self) -> None:
        # "MÆt b»ng tÇng 1" in TCVN3 -> "Mặt bằng tầng 1"
        tcvn3_sample = "M\u00c6t b\u00bbng t\u00c7ng 1"
        decoded, enc = decode_cad_text(tcvn3_sample)
        self.assertEqual(enc, "tcvn3")
        self.assertEqual(decoded, "Mặt bằng tầng 1")

        # "B¸o gi¸" in TCVN3 -> "Báo giá"
        decoded_bg, enc_bg = decode_cad_text("B\u00b8o gi\u00b8")
        self.assertEqual(enc_bg, "tcvn3")
        self.assertEqual(decoded_bg, "Báo giá")

        # Explicit .VnArial font hint decodes even Latin-1-only TCVN3 text ("Mãng" -> "Móng")
        decoded_hint, enc_hint = decode_cad_text("M\u00e3ng", font_name=".VnArial")
        self.assertEqual(enc_hint, "tcvn3")
        self.assertEqual(decoded_hint, "Móng")

    def test_decodes_vni_windows_to_utf8(self) -> None:
        # "Maët baèng taàng 1 - Ñaø kieàng" in VNI-Windows
        vni_sample = "Ma\u00ebt ba\u00e8ng ta\u00e0ng 1 - \u00d1a\u00f8 kie\u00e0ng"
        decoded, enc = decode_cad_text(vni_sample)
        self.assertEqual(enc, "vni")
        self.assertEqual(decoded, "Mặt bằng tầng 1 - Đà kiềng")

        # "Saøn beâ toâng" in VNI-Windows -> "Sàn bê tông"
        decoded_sb, enc_sb = decode_cad_text("Sa\u00f8n be\u00e2 to\u00e2ng")
        self.assertEqual(enc_sb, "vni")
        self.assertEqual(decoded_sb, "Sàn bê tông")

    def test_strips_mtext_codes(self) -> None:
        raw = r"{\fArial|b1;Cột BTCT %%c200\PTầng 1}"
        decoded, enc = decode_cad_text(raw)
        self.assertEqual(enc, "utf-8")
        self.assertIn("Cột BTCT Ø200", decoded)
        self.assertIn("Tầng 1", decoded)


class TestDxfExtractor(unittest.TestCase):
    def _build_sample_dxf_bytes(self, insunits: int = 4) -> bytes:
        doc = ezdxf.new("R2010")
        doc.header["$INSUNITS"] = insunits

        msp = doc.modelspace()
        # Closed 5000mm x 4000mm room rectangle -> area 20 m², perimeter 18 m
        msp.add_lwpolyline(
            [(0, 0), (5000, 0), (5000, 4000), (0, 4000)],
            close=True,
            dxfattribs={"layer": "A-FLOOR"},
        )
        # 3000mm wall line -> length 3.0 m
        msp.add_line((0, 0), (3000, 0), dxfattribs={"layer": "A-WALL"})
        # Circle radius 1000mm -> length 2*pi m, area pi m²
        msp.add_circle((1000, 1000), radius=1000, dxfattribs={"layer": "S-COLUMN"})

        # Block definition with ATTRIB
        blk = doc.blocks.new(name="DOOR_D1")
        blk.add_line((0, 0), (900, 0))
        blk.add_attdef("TYPE", (0, 0))
        blk.add_attdef("WIDTH", (0, 100))

        ins1 = msp.add_blockref("DOOR_D1", (1000, 0), dxfattribs={"layer": "A-DOOR"})
        ins1.add_attrib("TYPE", "Cửa gỗ 1 cánh")
        ins1.add_attrib("WIDTH", "900mm")
        ins2 = msp.add_blockref("DOOR_D1", (2500, 0), dxfattribs={"layer": "A-DOOR"})
        ins2.add_attrib("TYPE", "Cửa gỗ 1 cánh")
        ins2.add_attrib("WIDTH", "900mm")

        # TCVN3 text in modelspace ("T­êng g¹ch 200")
        msp.add_text(
            "T\u00ad\u00eang g\u00b9ch 200",
            dxfattribs={"layer": "A-NOTE"},
        )

        # PaperSpace title block text
        psp = doc.paperspace()
        psp.add_text("BAN VE KIEN TRUC KT-01 - TY LE 1:100", dxfattribs={"layer": "TITLE"})

        import io

        stream = io.StringIO()
        doc.write(stream)
        return stream.getvalue().encode("utf-8")

    def test_extracts_mm_to_meters_area_blocks_and_spaces(self) -> None:
        raw_bytes = self._build_sample_dxf_bytes(insunits=4)
        result = extract_cad_file(raw_bytes, "plan.dxf")

        self.assertEqual(result["unit"], "mm")
        self.assertEqual(result["unit_source"], "insunits")
        self.assertEqual(result["source_format"], "dxf")
        self.assertFalse(result["converted_from_dwg"])

        layers = {layer["name"]: layer for layer in result["layers"]}
        self.assertAlmostEqual(layers["A-FLOOR"]["total_closed_area_m2"], 20.0, places=3)
        self.assertAlmostEqual(layers["A-FLOOR"]["total_length_m"], 18.0, places=3)
        self.assertEqual(layers["A-FLOOR"]["closed_polyline_count"], 1)

        self.assertAlmostEqual(layers["A-WALL"]["total_length_m"], 3.0, places=3)
        self.assertAlmostEqual(layers["S-COLUMN"]["total_closed_area_m2"], math.pi, places=3)
        self.assertAlmostEqual(layers["S-COLUMN"]["total_length_m"], 2.0 * math.pi, places=3)

        blocks = {b["name"]: b for b in result["blocks"]}
        self.assertEqual(blocks["DOOR_D1"]["count"], 2)
        self.assertEqual(blocks["DOOR_D1"]["attrib_samples"][0]["WIDTH"], "900mm")
        self.assertEqual(blocks["DOOR_D1"]["attrib_samples"][0]["TYPE"], "Cửa gỗ 1 cánh")

        # Decoded TCVN3 note in modelspace
        texts = [t["text"] for t in result["texts"]]
        self.assertIn("Tường gạch 200", texts)

        # PaperSpace separated from ModelSpace
        self.assertTrue(len(result["paperspace_layouts"]) >= 1)
        all_ps_texts = [t for layout in result["paperspace_layouts"] for t in layout["texts"]]
        self.assertIn("BAN VE KIEN TRUC KT-01 - TY LE 1:100", all_ps_texts)

    def test_drawing_unit_override_changes_scale(self) -> None:
        raw_bytes = self._build_sample_dxf_bytes(insunits=0)
        # With override "cm": 5000cm x 4000cm -> 50m x 40m = 2000 m²
        result = extract_cad_file(raw_bytes, "plan.dxf", drawing_unit="cm")
        self.assertEqual(result["unit"], "cm")
        self.assertEqual(result["unit_source"], "override")
        layers = {layer["name"]: layer for layer in result["layers"]}
        self.assertAlmostEqual(layers["A-FLOOR"]["total_closed_area_m2"], 2000.0, places=2)

    def test_rejects_unsupported_extension(self) -> None:
        with self.assertRaises(CadExtractionError) as ctx:
            extract_cad_file(b"hello", "drawing.pdf")
        self.assertEqual(ctx.exception.status_code, 400)


if __name__ == "__main__":
    unittest.main()
