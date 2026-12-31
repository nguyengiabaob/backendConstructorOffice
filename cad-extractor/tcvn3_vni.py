"""Legacy Vietnamese TCVN3 (ABC) and VNI-Windows CAD text decoder.

Converts TCVN3/VNI-encoded AutoCAD TEXT/MTEXT/ATTRIB strings to UTF-8 while
never mangling standard ASCII or valid Vietnamese UTF-8 (including strings
whose Vietnamese accents happen to fall in Latin-1, such as "Sàn bê tông",
"Móng", "Thép Ø10", "Báo giá", "Hoà phát").
"""

from __future__ import annotations

import re

# Standard Unicode Vietnamese characters outside Latin-1; presence guarantees UTF-8.
_UNICODE_VI_RE = re.compile(
    r"[\u0102\u0103\u0110\u0111\u0128\u0129\u0168\u0169\u01A0\u01A1\u01AF\u01B0\u1EA0-\u1EF9]"
)

# Embedded MTEXT font prefix detector (e.g. \f.VnArial|b0|i0; or \fVNI-Times|b0;).
_MTEXT_FONT_RE = re.compile(r"\\[fF]([^;|]+)")

# AutoCAD MTEXT formatting escape sequences (e.g. \fArial|b0|i0; \H2.5; \C1; \W0.8; { }).
_MTEXT_INLINE_CODE_RE = re.compile(r"\\(?:[fFAcCHpPQTW][^;]*;|[LlOoKk~])")
_MTEXT_STACK_RE = re.compile(r"\\S([^;^#/]*)[#^/]([^;]*);")

# TCVN3 (ABC) single-character mapping table (Latin-1 codepoints 0xA1..0xFE).
_TCVN3_MAP: dict[str, str] = {
    "\u00a1": "Ă",
    "\u00a2": "Â",
    "\u00a3": "Ê",
    "\u00a4": "Ô",
    "\u00a5": "Ơ",
    "\u00a6": "Ư",
    "\u00a7": "Đ",
    "\u00a8": "ă",
    "\u00a9": "â",
    "\u00aa": "ê",
    "\u00ab": "ô",
    "\u00ac": "ơ",
    "\u00ad": "ư",
    "\u00ae": "đ",
    "\u00b5": "à",
    "\u00b6": "ả",
    "\u00b7": "ã",
    "\u00b8": "á",
    "\u00b9": "ạ",
    "\u00bb": "ằ",
    "\u00bc": "ẳ",
    "\u00bd": "ẵ",
    "\u00be": "ắ",
    "\u00c6": "ặ",
    "\u00c7": "ầ",
    "\u00c8": "ẩ",
    "\u00c9": "ẫ",
    "\u00ca": "ấ",
    "\u00cb": "ậ",
    "\u00cc": "è",
    "\u00ce": "ẻ",
    "\u00cf": "ẽ",
    "\u00d0": "é",
    "\u00d1": "ẹ",
    "\u00d2": "ề",
    "\u00d3": "ể",
    "\u00d4": "ễ",
    "\u00d5": "ế",
    "\u00d6": "ệ",
    "\u00d7": "ì",
    "\u00d8": "ỉ",
    "\u00dc": "ĩ",
    "\u00dd": "í",
    "\u00de": "ị",
    "\u00df": "ò",
    "\u00e1": "ỏ",
    "\u00e2": "õ",
    "\u00e3": "ó",
    "\u00e4": "ọ",
    "\u00e5": "ồ",
    "\u00e6": "ổ",
    "\u00e7": "ỗ",
    "\u00e8": "ố",
    "\u00e9": "ộ",
    "\u00ea": "ờ",
    "\u00eb": "ở",
    "\u00ec": "ỡ",
    "\u00ed": "ớ",
    "\u00ee": "ợ",
    "\u00ef": "ù",
    "\u00f1": "ủ",
    "\u00f2": "ũ",
    "\u00f3": "ú",
    "\u00f4": "ụ",
    "\u00f5": "ừ",
    "\u00f6": "ử",
    "\u00f7": "ữ",
    "\u00f8": "ứ",
    "\u00f9": "ự",
    "\u00fa": "ỳ",
    "\u00fb": "ỷ",
    "\u00fc": "ỹ",
    "\u00fd": "ý",
    "\u00fe": "ỵ",
}

# VNI-Windows 2-character sequences (matched before single-char VNI tokens).
_VNI_TWO_CHAR: dict[str, str] = {
    "a\u00f9": "á",
    "a\u00f8": "à",
    "a\u00fb": "ả",
    "a\u00f5": "ã",
    "a\u00ef": "ạ",
    "a\u00ea": "ă",
    "a\u00e9": "ắ",
    "a\u00e8": "ằ",
    "a\u00fa": "ẳ",
    "a\u00fc": "ẵ",
    "a\u00eb": "ặ",
    "a\u00e2": "â",
    "a\u00e1": "ấ",
    "a\u00e0": "ầ",
    "a\u00e5": "ẩ",
    "a\u00e3": "ẫ",
    "a\u00e4": "ậ",
    "A\u00d9": "Á",
    "A\u00d8": "À",
    "A\u00db": "Ả",
    "A\u00d5": "Ã",
    "A\u00cf": "Ạ",
    "A\u00ca": "Ă",
    "A\u00c9": "Ắ",
    "A\u00c8": "Ằ",
    "A\u00da": "Ẳ",
    "A\u00dc": "Ẵ",
    "A\u00cb": "Ặ",
    "A\u00c2": "Â",
    "A\u00c1": "Ấ",
    "A\u00c0": "Ầ",
    "A\u00c5": "Ẩ",
    "A\u00c3": "Ẫ",
    "A\u00c4": "Ậ",
    "e\u00f9": "é",
    "e\u00f8": "è",
    "e\u00fb": "ẻ",
    "e\u00f5": "ẽ",
    "e\u00ef": "ẹ",
    "e\u00e2": "ê",
    "e\u00e1": "ế",
    "e\u00e0": "ề",
    "e\u00e5": "ể",
    "e\u00e3": "ễ",
    "e\u00e4": "ệ",
    "E\u00d9": "É",
    "E\u00d8": "È",
    "E\u00db": "Ẻ",
    "E\u00d5": "Ẽ",
    "E\u00cf": "Ẹ",
    "E\u00c2": "Ê",
    "E\u00c1": "Ế",
    "E\u00c0": "Ề",
    "E\u00c5": "Ể",
    "E\u00c3": "Ễ",
    "E\u00c4": "Ệ",
    "o\u00f9": "ó",
    "o\u00f8": "ò",
    "o\u00fb": "ỏ",
    "o\u00f5": "õ",
    "o\u00ef": "ọ",
    "o\u00e2": "ô",
    "o\u00e1": "ố",
    "o\u00e0": "ồ",
    "o\u00e5": "ổ",
    "o\u00e3": "ỗ",
    "o\u00e4": "ộ",
    "O\u00d9": "Ó",
    "O\u00d8": "Ò",
    "O\u00db": "Ỏ",
    "O\u00d5": "Õ",
    "O\u00cf": "Ọ",
    "O\u00c2": "Ô",
    "O\u00c1": "Ố",
    "O\u00c0": "Ồ",
    "O\u00c5": "Ổ",
    "O\u00c3": "Ỗ",
    "O\u00c4": "Ộ",
    "\u00f4\u00f9": "ớ",
    "\u00f4\u00f8": "ờ",
    "\u00f4\u00fb": "ở",
    "\u00f4\u00f5": "ỡ",
    "\u00f4\u00ef": "ợ",
    "\u00d4\u00d9": "Ớ",
    "\u00d4\u00d8": "Ờ",
    "\u00d4\u00db": "Ở",
    "\u00d4\u00d5": "Ỡ",
    "\u00d4\u00cf": "Ợ",
    "u\u00f9": "ú",
    "u\u00f8": "ù",
    "u\u00fb": "ủ",
    "u\u00f5": "ũ",
    "u\u00ef": "ụ",
    "U\u00d9": "Ú",
    "U\u00d8": "Ù",
    "U\u00db": "Ủ",
    "U\u00d5": "Ũ",
    "U\u00cf": "Ụ",
    "\u00f6\u00f9": "ứ",
    "\u00f6\u00f8": "ừ",
    "\u00f6\u00fb": "ử",
    "\u00f6\u00f5": "ữ",
    "\u00f6\u00ef": "ự",
    "\u00d6\u00d9": "Ứ",
    "\u00d6\u00d8": "Ừ",
    "\u00d6\u00db": "Ử",
    "\u00d6\u00d5": "Ữ",
    "\u00d6\u00cf": "Ự",
    "y\u00f9": "ý",
    "y\u00f8": "ỳ",
    "y\u00fb": "ỷ",
    "y\u00f5": "ỹ",
    "Y\u00d9": "Ý",
    "Y\u00d8": "Ỳ",
    "Y\u00db": "Ỷ",
    "Y\u00d5": "Ỹ",
}

_VNI_ONE_CHAR: dict[str, str] = {
    "\u00f1": "đ",
    "\u00d1": "Đ",
    "\u00f4": "ơ",
    "\u00d4": "Ơ",
    "\u00f6": "ư",
    "\u00d6": "Ư",
    "\u00ed": "í",
    "\u00ec": "ì",
    "\u00e6": "ỉ",
    "\u00f3": "ĩ",
    "\u00f2": "ị",
    "\u00cd": "Í",
    "\u00cc": "Ì",
    "\u00c6": "Ỉ",
    "\u00d3": "Ĩ",
    "\u00d2": "Ị",
    "\u00ee": "ỵ",
    "\u00ce": "Ỵ",
}

# Valid Latin-1 Vietnamese vowels (must NEVER trigger TCVN3/VNI detection on their own).
_LATIN1_VI_VOWELS = set(
    "àáâãèéêìíòóôõùúý"
    "ÀÁÂÃÈÉÊÌÍÒÓÔÕÙÚÝ"
)

# Common engineering symbols in Latin-1 that must NEVER trigger TCVN3/VNI detection.
_ENGINEERING_SYMBOLS = set("°±²³×÷Øøµ·")

# TCVN3 codepoints that NEVER occur in valid Vietnamese UTF-8 or common engineering symbols.
_TCVN3_STRONG_SIGNATURES = (
    set(_TCVN3_MAP.keys()) - _LATIN1_VI_VOWELS - _ENGINEERING_SYMBOLS
)

# Valid Vietnamese UTF-8 vowel digraphs that overlap with VNI 2-char encodings (e.g. "Hoà", "Toán", "Quá").
_VALID_VI_UTF8_DIGRAPHS = {
    "oà", "oá", "oã", "oè", "oé",
    "OÀ", "OÁ", "OÃ", "OÈ", "OÉ",
    "Oà", "Oá", "Oã", "Oè", "Oé",
    "uà", "uá", "uâ", "uê", "uô", "uý", "uỳ",
    "UÀ", "UÁ", "UÂ", "UÊ", "UÔ", "UÝ", "UỲ",
    "Uà", "Uá", "Uâ", "Uê", "Uô", "Uý", "Uỳ",
    "iê", "yê", "IÊ", "YÊ", "Iê", "Yê",
}

# Unambiguous VNI 2-char sequences (never occur in valid Vietnamese UTF-8 spelling).
_VNI_UNAMBIGUOUS_PAIRS = set(_VNI_TWO_CHAR.keys()) - _VALID_VI_UTF8_DIGRAPHS

# Legacy font patterns (.VnArial, .VnTime, VnAvant -> TCVN3; VNI-Times, VNI-Helve -> VNI).
_TCVN3_FONT_RE = re.compile(r"^(?:\.?vn|tcvn)", re.IGNORECASE)
_VNI_FONT_RE = re.compile(r"^vni[-_ ]", re.IGNORECASE)


def _hint_from_font(font_name: str | None) -> str | None:
    if not font_name:
        return None
    name = font_name.strip()
    if not name:
        return None
    if _VNI_FONT_RE.match(name):
        return "vni"
    if _TCVN3_FONT_RE.match(name):
        return "tcvn3"
    return None


def _extract_mtext_font_hint(raw: str) -> str | None:
    for match in _MTEXT_FONT_RE.finditer(raw or ""):
        hint = _hint_from_font(match.group(1))
        if hint:
            return hint
    return None


def strip_mtext_formatting(text: str) -> str:
    """Strip AutoCAD MTEXT inline control codes and normalize special %% codes."""
    if not text:
        return ""
    cleaned = text.replace("\\P", "\n").replace("\\p", "\n")
    cleaned = _MTEXT_STACK_RE.sub(r"\1/\2", cleaned)
    cleaned = _MTEXT_INLINE_CODE_RE.sub("", cleaned)
    cleaned = cleaned.replace("{", "").replace("}", "")
    cleaned = re.sub(r"%%c", "Ø", cleaned, flags=re.IGNORECASE)
    cleaned = re.sub(r"%%d", "°", cleaned, flags=re.IGNORECASE)
    cleaned = re.sub(r"%%p", "±", cleaned, flags=re.IGNORECASE)
    cleaned = re.sub(r"%%u", "", cleaned, flags=re.IGNORECASE)
    return re.sub(r"[ \t]+", " ", cleaned).strip()


def detect_legacy_encoding(
    text: str,
    font_name: str | None = None,
    codepage: str | None = None,
) -> str:
    """Detect whether text is UTF-8, VNI-Windows, or TCVN3 without mangling valid UTF-8."""
    if not text or text.isascii():
        return "utf-8"

    # Non-Latin-1 Vietnamese Unicode codepoints prove the string is already UTF-8.
    if _UNICODE_VI_RE.search(text):
        return "utf-8"

    non_ascii = [ch for ch in text if ord(ch) > 127]
    if not non_ascii:
        return "utf-8"

    # Pure engineering symbols like "Ø10", "±0.000", "200×300", "90°" stay UTF-8.
    if all(ch in _ENGINEERING_SYMBOLS for ch in non_ascii):
        return "utf-8"

    # Explicit legacy font hint (.Vn* -> TCVN3, VNI-* -> VNI) overrides heuristics.
    font_hint = _hint_from_font(font_name)
    if font_hint:
        return font_hint

    # If every non-ASCII character is either a valid Latin-1 Vietnamese vowel or
    # engineering symbol AND there are no unambiguous VNI pairs, treat as UTF-8.
    vni_pair_hits = sum(
        1 for i in range(len(text) - 1) if text[i : i + 2] in _VNI_UNAMBIGUOUS_PAIRS
    )
    vni_d_hits = len(
        re.findall(r"[\u00f1\u00d1][aeiouyAEIOUY\u00f4\u00d4\u00f6\u00d6]", text)
    )
    tcvn3_hits = sum(1 for ch in non_ascii if ch in _TCVN3_STRONG_SIGNATURES)

    if vni_pair_hits > 0 or (vni_d_hits > 0 and tcvn3_hits == 0):
        return "vni"

    if tcvn3_hits > 0:
        return "tcvn3"

    # Legacy ANSI_1258 / ANSI_1252 codepage alone is NOT sufficient to flip valid
    # Latin-1 Vietnamese UTF-8 without strong legacy signatures or font hints.
    _ = codepage
    return "utf-8"


def tcvn3_to_utf8(text: str) -> str:
    return "".join(_TCVN3_MAP.get(ch, ch) for ch in text)


def vni_to_utf8(text: str) -> str:
    out: list[str] = []
    i = 0
    n = len(text)
    while i < n:
        if i + 1 < n:
            pair = text[i : i + 2]
            mapped = _VNI_TWO_CHAR.get(pair)
            if mapped is not None:
                out.append(mapped)
                i += 2
                continue
        ch = text[i]
        out.append(_VNI_ONE_CHAR.get(ch, ch))
        i += 1
    return "".join(out)


def decode_cad_text(
    raw: str,
    font_name: str | None = None,
    codepage: str | None = None,
) -> tuple[str, str]:
    """Strip MTEXT formatting and decode TCVN3/VNI legacy text if detected.

    Returns (decoded_text, encoding) where encoding is 'utf-8', 'tcvn3', or 'vni'.
    """
    inline_hint = _extract_mtext_font_hint(raw)
    effective_font = font_name
    if not effective_font and inline_hint == "tcvn3":
        effective_font = ".VnArial"
    elif not effective_font and inline_hint == "vni":
        effective_font = "VNI-Times"

    cleaned = strip_mtext_formatting(raw)
    if not cleaned:
        return "", "utf-8"

    enc = detect_legacy_encoding(cleaned, font_name=effective_font, codepage=codepage)
    if enc == "tcvn3":
        return tcvn3_to_utf8(cleaned), "tcvn3"
    if enc == "vni":
        return vni_to_utf8(cleaned), "vni"
    return cleaned, "utf-8"
