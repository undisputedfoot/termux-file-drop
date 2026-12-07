"""
Pure-Python Document, Image Metadata & PDF/DOCX Studio Tools.
Zero external dependencies required:
  - Inspect & strip EXIF/GPS/XMP/Info/XML metadata (JPEG, PNG, PDF, DOCX/PPTX/XLSX)
  - PDF Page Inspector, Merger, Page Rotator/Extractor/Deleter, Text Watermark Stamper
  - PDF <-> DOCX Converter (and DOCX -> PDF / Text -> PDF & DOCX)
"""

import os
import re
import io
import zlib
import struct
import zipfile
import xml.etree.ElementTree as ET
from datetime import datetime


# ============================================================================
# 1. METADATA INSPECTOR & SCRUBBER (JPEG, PNG, PDF, DOCX/PPTX/XLSX)
# ============================================================================

def _parse_tiff_exif(tiff_bytes):
    """Parse key EXIF/GPS tags from a raw TIFF header inside JPEG APP1 or PNG eXIf."""
    info = {}
    if len(tiff_bytes) < 8:
        return info
    endian = "<" if tiff_bytes[:2] == b"II" else (">" if tiff_bytes[:2] == b"MM" else None)
    if not endian:
        return info
    if struct.unpack_from(endian + "H", tiff_bytes, 2)[0] != 42:
        return info
    ifd0_off = struct.unpack_from(endian + "I", tiff_bytes, 4)[0]

    TAG_NAMES = {
        0x010F: "Camera Make",
        0x0110: "Camera Model",
        0x0131: "Software",
        0x0132: "DateTime",
        0x013B: "Artist",
        0x8298: "Copyright",
        0x9003: "Date Taken",
        0x9004: "Date Digitized",
        0xA430: "Camera Owner",
        0xA431: "Serial Number",
    }

    TYPE_SIZES = {1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8}

    def read_ifd(offset):
        entries = []
        if offset <= 0 or offset + 2 > len(tiff_bytes):
            return entries
        count = struct.unpack_from(endian + "H", tiff_bytes, offset)[0]
        pos = offset + 2
        for _ in range(min(count, 200)):
            if pos + 12 > len(tiff_bytes):
                break
            tag, typ, cnt, val_or_off = struct.unpack_from(endian + "HHII", tiff_bytes, pos)
            pos += 12
            unit_sz = TYPE_SIZES.get(typ, 1)
            total_sz = cnt * unit_sz
            if total_sz <= 4:
                raw_val = tiff_bytes[pos - 4:pos - 4 + total_sz]
            else:
                if val_or_off + total_sz > len(tiff_bytes):
                    continue
                raw_val = tiff_bytes[val_or_off:val_or_off + total_sz]
            entries.append((tag, typ, cnt, raw_val, val_or_off))
        return entries

    def decode_ascii(raw):
        return raw.split(b"\x00", 1)[0].decode("utf-8", errors="ignore").strip()

    def decode_rationals(raw, cnt):
        vals = []
        for i in range(cnt):
            if i * 8 + 8 > len(raw):
                break
            num, den = struct.unpack_from(endian + "II", raw, i * 8)
            vals.append(num / den if den else 0.0)
        return vals

    exif_off = 0
    gps_off = 0
    for tag, typ, cnt, raw, val_off in read_ifd(ifd0_off):
        if tag == 0x8769:
            exif_off = val_off
        elif tag == 0x8825:
            gps_off = val_off
        elif tag in TAG_NAMES and typ == 2:
            val = decode_ascii(raw)
            if val:
                info[TAG_NAMES[tag]] = val

    if exif_off:
        for tag, typ, cnt, raw, _ in read_ifd(exif_off):
            if tag in TAG_NAMES and typ == 2:
                val = decode_ascii(raw)
                if val:
                    info[TAG_NAMES[tag]] = val

    if gps_off:
        gps = {}
        for tag, typ, cnt, raw, _ in read_ifd(gps_off):
            if tag == 1 and typ == 2:
                gps["lat_ref"] = decode_ascii(raw)
            elif tag == 2 and typ == 5 and cnt == 3:
                d, m, s = decode_rationals(raw, 3)
                gps["lat"] = d + m / 60.0 + s / 3600.0
            elif tag == 3 and typ == 2:
                gps["lon_ref"] = decode_ascii(raw)
            elif tag == 4 and typ == 5 and cnt == 3:
                d, m, s = decode_rationals(raw, 3)
                gps["lon"] = d + m / 60.0 + s / 3600.0
        if "lat" in gps and "lon" in gps:
            lat = -gps["lat"] if gps.get("lat_ref") == "S" else gps["lat"]
            lon = -gps["lon"] if gps.get("lon_ref") == "W" else gps["lon"]
            info["GPS Location"] = f"{lat:.6f}, {lon:.6f}"

    return info


def _inspect_jpeg(raw_bytes):
    meta = {"Format": "JPEG Image"}
    if not raw_bytes.startswith(b"\xff\xd8"):
        return meta
    pos = 2
    segments = []
    while pos + 4 <= len(raw_bytes):
        if raw_bytes[pos] != 0xFF:
            break
        while pos < len(raw_bytes) and raw_bytes[pos] == 0xFF:
            pos += 1
        if pos >= len(raw_bytes):
            break
        marker = raw_bytes[pos]
        pos += 1
        if marker in (0xD8, 0xD9) or (0xD0 <= marker <= 0xD7):
            continue
        if marker == 0xDA:  # Start of Scan
            break
        if pos + 2 > len(raw_bytes):
            break
        seg_len = struct.unpack_from(">H", raw_bytes, pos)[0]
        seg_data = raw_bytes[pos + 2:pos + seg_len]
        pos += seg_len

        if marker in (0xC0, 0xC2) and len(seg_data) >= 5:
            h, w = struct.unpack_from(">HH", seg_data, 1)
            meta["Dimensions"] = f"{w} x {h} px"
        elif marker == 0xE1:
            if seg_data.startswith(b"Exif\x00\x00"):
                segments.append("EXIF")
                meta.update(_parse_tiff_exif(seg_data[6:]))
            elif b"xmp" in seg_data[:64].lower():
                segments.append("XMP")
        elif 0xE2 <= marker <= 0xEF:
            segments.append(f"APP{marker - 0xE0}")
        elif marker == 0xFE:
            segments.append("Comment")
            txt = seg_data.decode("utf-8", errors="ignore").strip()
            if txt:
                meta["Comment"] = txt[:200]
    if segments:
        meta["Metadata Blocks"] = ", ".join(sorted(set(segments)))
    return meta


def _strip_jpeg_metadata(raw_bytes):
    if not raw_bytes.startswith(b"\xff\xd8"):
        raise ValueError("Not a valid JPEG file")
    out = bytearray(b"\xff\xd8")
    pos = 2
    while pos < len(raw_bytes):
        if raw_bytes[pos] != 0xFF:
            out.extend(raw_bytes[pos:])
            break
        marker_start = pos
        while pos < len(raw_bytes) and raw_bytes[pos] == 0xFF:
            pos += 1
        if pos >= len(raw_bytes):
            break
        marker = raw_bytes[pos]
        pos += 1
        if marker == 0xD9:
            out.extend(b"\xff\xd9")
            break
        if marker == 0xDA:  # Start of scan -> copy rest of file verbatim
            out.extend(raw_bytes[marker_start:])
            break
        if pos + 2 > len(raw_bytes):
            break
        seg_len = struct.unpack_from(">H", raw_bytes, pos)[0]
        end_pos = pos + seg_len
        # Strip APP1..APP15 (0xE1..0xEF) and COM (0xFE); keep JFIF APP0, DQT, DHT, SOF, DRI
        if not ((0xE1 <= marker <= 0xEF) or marker == 0xFE):
            out.extend(raw_bytes[marker_start:end_pos])
        pos = end_pos
    return bytes(out)


def _inspect_png(raw_bytes):
    meta = {"Format": "PNG Image"}
    if not raw_bytes.startswith(b"\x89PNG\r\n\x1a\n"):
        return meta
    pos = 8
    extra_chunks = []
    while pos + 12 <= len(raw_bytes):
        length = struct.unpack_from(">I", raw_bytes, pos)[0]
        ctype = raw_bytes[pos + 4:pos + 8].decode("latin-1", errors="ignore")
        cdata = raw_bytes[pos + 8:pos + 8 + length]
        pos += 12 + length
        if ctype == "IHDR" and len(cdata) >= 8:
            w, h = struct.unpack_from(">II", cdata, 0)
            meta["Dimensions"] = f"{w} x {h} px"
        elif ctype in ("tEXt", "iTXt", "zTXt", "eXIf", "tIME"):
            extra_chunks.append(ctype)
            if ctype == "tEXt" and b"\x00" in cdata:
                k, v = cdata.split(b"\x00", 1)
                meta[f"PNG:{k.decode('latin-1', errors='ignore')}"] = v.decode("latin-1", errors="ignore")[:160]
            elif ctype == "eXIf":
                meta.update(_parse_tiff_exif(cdata))
        if ctype == "IEND":
            break
    if extra_chunks:
        meta["Metadata Chunks"] = ", ".join(sorted(set(extra_chunks)))
    return meta


def _strip_png_metadata(raw_bytes):
    sig = b"\x89PNG\r\n\x1a\n"
    if not raw_bytes.startswith(sig):
        raise ValueError("Not a valid PNG file")
    out = bytearray(sig)
    pos = 8
    strip_types = {b"tEXt", b"zTXt", b"iTXt", b"eXIf", b"tIME", b"pHYs"}
    while pos + 12 <= len(raw_bytes):
        length = struct.unpack_from(">I", raw_bytes, pos)[0]
        ctype = raw_bytes[pos + 4:pos + 8]
        total_chunk = 12 + length
        if pos + total_chunk > len(raw_bytes):
            break
        if ctype not in strip_types:
            out.extend(raw_bytes[pos:pos + total_chunk])
        pos += total_chunk
        if ctype == b"IEND":
            break
    return bytes(out)


def _inspect_ooxml(raw_bytes):
    meta = {"Format": "Office OpenXML Document"}
    with zipfile.ZipFile(io.BytesIO(raw_bytes), "r") as zf:
        names = set(zf.namelist())
        if "docProps/core.xml" in names:
            root = ET.fromstring(zf.read("docProps/core.xml"))
            for elem in root:
                tag = elem.tag.split("}")[-1]
                if elem.text and elem.text.strip():
                    meta[tag] = elem.text.strip()
        if "docProps/app.xml" in names:
            root = ET.fromstring(zf.read("docProps/app.xml"))
            for elem in root:
                tag = elem.tag.split("}")[-1]
                if tag in ("Application", "AppVersion", "Company", "Pages", "Words") and elem.text:
                    meta[tag] = elem.text.strip()
    return meta


def _strip_ooxml_metadata(raw_bytes):
    clean_core = (
        b'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        b'<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" '
        b'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" '
        b'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"></cp:coreProperties>'
    )
    clean_app = (
        b'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        b'<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"></Properties>'
    )
    buf = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(raw_bytes), "r") as zin, zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zout:
        for item in zin.infolist():
            if item.filename == "docProps/core.xml":
                zout.writestr(item, clean_core)
            elif item.filename == "docProps/app.xml":
                zout.writestr(item, clean_app)
            else:
                zout.writestr(item, zin.read(item.filename))
    return buf.getvalue()


# ============================================================================
# 2. PURE-PYTHON PDF PARSER (CLASSIC XREF + PDF 1.5+ /ObjStm + /XRef)
# ============================================================================

def _parse_pdf_dict_fields(obj_bytes):
    """Extract top-level /Key value pairs from a PDF dictionary snippet."""
    fields = {}
    for key in ("Title", "Author", "Subject", "Keywords", "Creator", "Producer", "CreationDate", "ModDate"):
        m = re.search(rf"/{key}\s*\(([^)]*)\)", obj_bytes.decode("latin-1", errors="ignore"))
        if m:
            val = m.group(1).strip()
            if val:
                fields[key] = val
    return fields


def _decode_pdf_hex_string(hex_str):
    raw = bytes.fromhex(re.sub(r"\s+", "", hex_str))
    if raw.startswith(b"\xfe\xff"):
        return raw[2:].decode("utf-16-be", errors="ignore")
    return raw.decode("latin-1", errors="ignore")


class SimplePdfEngine:
    """Pure-Python PDF object parser supporting classic objects + /ObjStm streams."""

    def __init__(self, raw_bytes):
        self.raw = raw_bytes
        self.objects = {}  # obj_num (int) -> body bytes
        self.trailer_bytes = b""
        self._load()

    def _load(self):
        # 1. Extract all top-level `N G obj ... endobj`
        for m in re.finditer(rb"(?:^|[\r\n])\s*(\d+)\s+(\d+)\s+obj\b(.*?)\bendobj\b", self.raw, re.DOTALL):
            num = int(m.group(1))
            self.objects[num] = m.group(3).strip()

        # 2. Extract trailer dict (classic or /XRef stream)
        tr_m = re.search(rb"trailer\s*<<(.*?)>>", self.raw, re.DOTALL)
        if tr_m:
            self.trailer_bytes = b"<<" + tr_m.group(1) + b">>"
        else:
            # Find /Type /XRef object as trailer
            for num, body in list(self.objects.items()):
                if re.search(rb"/Type\s*/XRef\b", body):
                    self.trailer_bytes = body

        # 3. Unpack /ObjStm compressed object streams (PDF 1.5+)
        for num, body in list(self.objects.items()):
            if not re.search(rb"/Type\s*/ObjStm\b", body):
                continue
            sm = re.search(rb"<<(.*?)>>\s*stream[\r\n]+(.*?)[\r\n]*endstream", body, re.DOTALL)
            if not sm:
                continue
            hdr, stream_bytes = sm.group(1), sm.group(2)
            n_m = re.search(rb"/N\s+(\d+)", hdr)
            f_m = re.search(rb"/First\s+(\d+)", hdr)
            if not n_m or not f_m:
                continue
            n_objs = int(n_m.group(1))
            first_off = int(f_m.group(1))
            try:
                if b"/FlateDecode" in hdr:
                    data = zlib.decompress(stream_bytes)
                else:
                    data = stream_bytes
            except Exception:
                continue
            header_nums = [int(x) for x in data[:first_off].decode("latin-1", errors="ignore").split()]
            pairs = [(header_nums[i * 2], header_nums[i * 2 + 1]) for i in range(min(n_objs, len(header_nums) // 2))]
            body_area = data[first_off:]
            for idx, (inner_num, rel_off) in enumerate(pairs):
                end_off = pairs[idx + 1][1] if idx + 1 < len(pairs) else len(body_area)
                if inner_num not in self.objects:
                    self.objects[inner_num] = body_area[rel_off:end_off].strip()

    def ref_num(self, pattern, data):
        m = re.search(pattern, data)
        return int(m.group(1)) if m else None

    def get_root_num(self):
        return self.ref_num(rb"/Root\s+(\d+)\s+\d+\s+R", self.trailer_bytes)

    def get_info_num(self):
        return self.ref_num(rb"/Info\s+(\d+)\s+\d+\s+R", self.trailer_bytes)

    def get_pages_in_order(self):
        """Return list of dicts for each leaf page in document order."""
        root_num = self.get_root_num()
        if not root_num or root_num not in self.objects:
            # Fallback: find any /Type /Page objects
            return [
                {"num": n, "body": b, "mediabox": b"[0 0 595 842]", "rotate": 0, "resources": b""}
                for n, b in sorted(self.objects.items())
                if re.search(rb"/Type\s*/Page\b(?!s)", b)
            ]
        pages_num = self.ref_num(rb"/Pages\s+(\d+)\s+\d+\s+R", self.objects[root_num])
        if not pages_num:
            return []

        results = []

        def walk(node_num, inherited_box=b"[0 0 595 842]", inherited_rot=0, inherited_res=b""):
            body = self.objects.get(node_num, b"")
            if not body:
                return
            mb_m = re.search(rb"/MediaBox\s*(\[[^\]]+\])", body)
            box = mb_m.group(1) if mb_m else inherited_box
            rot_m = re.search(rb"/Rotate\s+(-?\d+)", body)
            rot = int(rot_m.group(1)) if rot_m else inherited_rot
            res_m = self._extract_dict_value(body, b"/Resources")
            res = res_m if res_m else inherited_res

            if re.search(rb"/Type\s*/Pages\b", body) or re.search(rb"/Kids\s*\[", body):
                kids_m = re.search(rb"/Kids\s*\[(.*?)\]", body, re.DOTALL)
                if kids_m:
                    for k in re.findall(rb"(\d+)\s+\d+\s+R", kids_m.group(1)):
                        walk(int(k), box, rot, res)
            else:
                results.append({"num": node_num, "body": body, "mediabox": box, "rotate": rot, "resources": res})

        walk(pages_num)
        return results

    def _extract_dict_value(self, body, key):
        idx = body.find(key)
        if idx == -1:
            return b""
        rest = body[idx + len(key):].lstrip()
        ref = re.match(rb"^(\d+\s+\d+\s+R)", rest)
        if ref:
            return ref.group(1)
        if rest.startswith(b"<<"):
            depth = 0
            i = 0
            while i < len(rest) - 1:
                if rest[i:i + 2] == b"<<":
                    depth += 1
                    i += 2
                elif rest[i:i + 2] == b">>":
                    depth -= 1
                    i += 2
                    if depth == 0:
                        return rest[:i]
                else:
                    i += 1
        return b""

    def _get_stream_bytes(self, obj_num):
        body = self.objects.get(obj_num, b"")
        m = re.search(rb"<<(.*?)>>\s*stream[\r\n]+(.*?)[\r\n]*endstream", body, re.DOTALL)
        if not m:
            return b""
        hdr, data = m.group(1), m.group(2)
        if b"/FlateDecode" in hdr:
            try:
                return zlib.decompress(data)
            except Exception:
                return data
        return data

    def _parse_tounicode_cmaps(self, page_body, page_res=b""):
        """Extract glyph-to-unicode mappings from ToUnicode CMaps referenced by page fonts."""
        cmap = {}
        search_blobs = [page_body, page_res]
        res_ref = self.ref_num(rb"/Resources\s+(\d+)\s+\d+\s+R", page_body)
        if res_ref:
            search_blobs.append(self.objects.get(res_ref, b""))
        font_refs = set()
        for blob in search_blobs:
            for m in re.findall(rb"(\d+)\s+\d+\s+R", blob):
                font_refs.add(int(m))
        # Expand one hop for Font dict -> individual font objects -> ToUnicode
        more_refs = set(font_refs)
        for ref in list(font_refs):
            obj_b = self.objects.get(ref, b"")
            if b"/Font" in obj_b or b"/Type" in obj_b:
                for m in re.findall(rb"(\d+)\s+\d+\s+R", obj_b):
                    more_refs.add(int(m))
        to_uni_ids = set()
        for ref in more_refs:
            obj_b = self.objects.get(ref, b"")
            tu_m = re.search(rb"/ToUnicode\s+(\d+)\s+\d+\s+R", obj_b)
            if tu_m:
                to_uni_ids.add(int(tu_m.group(1)))

        def hex_to_text(hx):
            hx = re.sub(r"\s+", "", hx)
            if len(hx) % 2:
                hx = "0" + hx
            try:
                raw = bytes.fromhex(hx)
                if len(raw) >= 2 and len(raw) % 2 == 0:
                    return raw.decode("utf-16-be", errors="ignore")
                return raw.decode("latin-1", errors="ignore")
            except Exception:
                return ""

        for tid in to_uni_ids:
            stream = self._get_stream_bytes(tid).decode("latin-1", errors="ignore")
            for sec in re.findall(r"beginbfchar(.*?)endbfchar", stream, re.DOTALL):
                for src, dst in re.findall(r"<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>", sec):
                    key = int(src, 16)
                    cmap[(key, len(src) // 2)] = hex_to_text(dst)
            for sec in re.findall(r"beginbfrange(.*?)endbfrange", stream, re.DOTALL):
                for m in re.finditer(r"<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(?:<([0-9A-Fa-f]+)>|\[(.*?)\])", sec, re.DOTALL):
                    start_c = int(m.group(1), 16)
                    end_c = int(m.group(2), 16)
                    byte_len = max(1, len(m.group(1)) // 2)
                    if m.group(3):
                        dst_val = int(m.group(3), 16)
                        for code in range(start_c, min(end_c + 1, start_c + 512)):
                            cmap[(code, byte_len)] = chr(dst_val + (code - start_c))
                    elif m.group(4):
                        items = re.findall(r"<([0-9A-Fa-f]+)>", m.group(4))
                        for idx, hx in enumerate(items):
                            cmap[(start_c + idx, byte_len)] = hex_to_text(hx)
        return cmap

    def extract_page_text(self, page_info):
        body = page_info["body"]
        cmap = self._parse_tounicode_cmaps(body, page_info.get("resources", b""))
        content_nums = []
        arr_m = re.search(rb"/Contents\s*\[(.*?)\]", body, re.DOTALL)
        if arr_m:
            content_nums = [int(x) for x in re.findall(rb"(\d+)\s+\d+\s+R", arr_m.group(1))]
        else:
            one_m = re.search(rb"/Contents\s+(\d+)\s+\d+\s+R", body)
            if one_m:
                content_nums = [int(one_m.group(1))]

        def decode_hex_token(hx_bytes):
            hx = re.sub(r"\s+", "", hx_bytes.decode("ascii", errors="ignore"))
            if cmap:
                # Prefer 2-byte codes if any 2-byte keys exist, else 1-byte
                has2 = any(bl == 2 for _, bl in cmap)
                step = 4 if (has2 and len(hx) % 4 == 0) else 2
                out = []
                matched = False
                for i in range(0, len(hx) - step + 1, step):
                    val = int(hx[i:i + step], 16)
                    ch = cmap.get((val, step // 2))
                    if ch is not None:
                        out.append(ch)
                        matched = True
                    elif step == 4 and (val, 1) in cmap:
                        out.append(cmap[(val, 1)])
                        matched = True
                    elif 32 <= val <= 126:
                        out.append(chr(val))
                if matched:
                    return "".join(out)
            txt = _decode_pdf_hex_string(hx)
            return "".join(ch for ch in txt if ch == "\n" or ch == "\t" or ord(ch) >= 32)

        def decode_lit_token(raw_lit):
            s = raw_lit[1:-1].replace(b"\\(", b"(").replace(b"\\)", b")").replace(b"\\\\", b"\\")
            if cmap:
                # Some PDFs put raw 1-byte or 2-byte codes in literal strings
                has2 = any(bl == 2 for _, bl in cmap)
                if has2 and len(s) % 2 == 0 and b"\x00" in s:
                    out = []
                    for i in range(0, len(s), 2):
                        code = (s[i] << 8) | s[i + 1]
                        out.append(cmap.get((code, 2), chr(code) if 32 <= code <= 126 else ""))
                    joined = "".join(out)
                    if joined.strip():
                        return joined
                if any((b, 1) in cmap for b in s):
                    return "".join(cmap.get((b, 1), chr(b) if 32 <= b <= 126 else "") for b in s)
            txt = s.decode("latin-1", errors="ignore")
            return "".join(ch for ch in txt if ch == "\n" or ch == "\t" or ord(ch) >= 32)

        raw_streams = b"\n".join(self._get_stream_bytes(n) for n in content_nums)
        lines = []
        cur_line = []
        token_re = re.compile(
            rb"(\((?:\\.|[^\\()])*\))\s*Tj|"
            rb"<([0-9A-Fa-f\s]+)>\s*Tj|"
            rb"\[(.*?)\]\s*TJ|"
            rb"\b(T\*|ET)\b|"
            rb"-?\d+(?:\.\d+)?\s+(-?\d+(?:\.\d+)?)\s+Td",
            re.DOTALL,
        )
        for m in token_re.finditer(raw_streams):
            if m.group(1):
                cur_line.append(decode_lit_token(m.group(1)))
            elif m.group(2):
                cur_line.append(decode_hex_token(m.group(2)))
            elif m.group(3):
                for part in re.finditer(rb"\((?:\\.|[^\\()])*\)|<([0-9A-Fa-f\s]+)>", m.group(3)):
                    tok = part.group(0)
                    if tok.startswith(b"("):
                        cur_line.append(decode_lit_token(tok))
                    else:
                        cur_line.append(decode_hex_token(part.group(1)))
            elif m.group(4) or (m.group(5) and float(m.group(5)) != 0.0):
                joined = "".join(cur_line).strip()
                if joined:
                    lines.append(joined)
                cur_line = []
        if cur_line:
            joined = "".join(cur_line).strip()
            if joined:
                lines.append(joined)
        return "\n".join(lines)


def _inspect_pdf(raw_bytes):
    meta = {"Format": "PDF Document"}
    eng = SimplePdfEngine(raw_bytes)
    pages = eng.get_pages_in_order()
    meta["Pages"] = str(len(pages))
    info_num = eng.get_info_num()
    if info_num and info_num in eng.objects:
        meta.update(_parse_pdf_dict_fields(eng.objects[info_num]))
    # Check XMP metadata presence
    if b"<x:xmpmeta" in raw_bytes or b"/Metadata" in raw_bytes:
        meta["XMP Metadata"] = "Present"
    return meta


def _collect_reachable_objects(eng, root_nums):
    """BFS all object numbers referenced starting from `root_nums`."""
    visited = set()
    stack = [n for n in root_nums if n in eng.objects]
    while stack:
        n = stack.pop()
        if n in visited:
            continue
        visited.add(n)
        body = eng.objects.get(n, b"")
        for ref in re.findall(rb"(\d+)\s+\d+\s+R", body):
            rn = int(ref)
            if rn not in visited and rn in eng.objects:
                stack.append(rn)
    return sorted(visited)


def _serialize_pdf(objects_map, root_num, info_num=None):
    """Write a clean PDF 1.4 byte stream from {obj_num: body_bytes}."""
    buf = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    max_num = max(objects_map.keys()) if objects_map else 0
    offsets = {0: 0}
    for num in sorted(objects_map.keys()):
        offsets[num] = len(buf)
        buf.extend(f"{num} 0 obj\n".encode("ascii"))
        buf.extend(objects_map[num])
        buf.extend(b"\nendobj\n")

    xref_pos = len(buf)
    buf.extend(f"xref\n0 {max_num + 1}\n".encode("ascii"))
    buf.extend(b"0000000000 65535 f \n")
    for i in range(1, max_num + 1):
        if i in offsets:
            buf.extend(f"{offsets[i]:010d} 00000 n \n".encode("ascii"))
        else:
            buf.extend(b"0000000000 65535 f \n")
    info_part = f" /Info {info_num} 0 R" if info_num else ""
    buf.extend(f"trailer\n<< /Size {max_num + 1} /Root {root_num} 0 R{info_part} >>\nstartxref\n{xref_pos}\n%%EOF\n".encode("ascii"))
    return bytes(buf)


def _strip_pdf_metadata(raw_bytes):
    eng = SimplePdfEngine(raw_bytes)
    root_num = eng.get_root_num()
    if not root_num or root_num not in eng.objects:
        raise ValueError("Could not parse PDF catalog")

    # Remove /Metadata reference from catalog
    cat = re.sub(rb"/Metadata\s+\d+\s+\d+\s+R", b"", eng.objects[root_num])
    eng.objects[root_num] = cat
    reachable = _collect_reachable_objects(eng, [root_num])
    clean_objs = {n: eng.objects[n] for n in reachable}
    return _serialize_pdf(clean_objs, root_num, info_num=None)


# ============================================================================
# 3. PUBLIC METADATA API
# ============================================================================

def inspect_metadata(filename, raw_bytes):
    ext = os.path.splitext(filename)[1].lower()
    if ext in (".jpg", ".jpeg"):
        return _inspect_jpeg(raw_bytes)
    if ext == ".png":
        return _inspect_png(raw_bytes)
    if ext == ".pdf":
        return _inspect_pdf(raw_bytes)
    if ext in (".docx", ".pptx", ".xlsx"):
        return _inspect_ooxml(raw_bytes)
    return {"Format": ext.lstrip(".").upper() or "Binary", "Size": f"{len(raw_bytes)} bytes"}


def strip_metadata(filename, raw_bytes):
    ext = os.path.splitext(filename)[1].lower()
    if ext in (".jpg", ".jpeg"):
        return _strip_jpeg_metadata(raw_bytes)
    if ext == ".png":
        return _strip_png_metadata(raw_bytes)
    if ext == ".pdf":
        return _strip_pdf_metadata(raw_bytes)
    if ext in (".docx", ".pptx", ".xlsx"):
        return _strip_ooxml_metadata(raw_bytes)
    raise ValueError(f"Metadata stripping is not supported for {ext} files")


# ============================================================================
# 4. PDF EDITOR (PAGE INFO, EXTRACT/DELETE/REORDER/ROTATE, WATERMARK, MERGE)
# ============================================================================

def get_pdf_info(raw_bytes):
    eng = SimplePdfEngine(raw_bytes)
    pages = eng.get_pages_in_order()
    out = []
    for idx, p in enumerate(pages, start=1):
        txt = eng.extract_page_text(p)
        out.append({
            "page": idx,
            "rotate": p["rotate"],
            "mediabox": p["mediabox"].decode("latin-1", errors="ignore"),
            "preview": txt[:180].replace("\n", " "),
        })
    return {"page_count": len(out), "pages": out}


def _make_watermark_stream(text, page_box_bytes):
    nums = [float(x) for x in re.findall(rb"-?\d+(?:\.\d+)?", page_box_bytes)]
    w = abs(nums[2] - nums[0]) if len(nums) >= 4 else 595.0
    h = abs(nums[3] - nums[1]) if len(nums) >= 4 else 842.0
    safe = text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
    # Stamp crisp diagonal banner + footer badge
    x = max(36, w * 0.14)
    y = h * 0.5
    stream = (
        f"q\n0.75 0.15 0.25 rg\nBT\n/FStamp 28 Tf\n"
        f"0.866 0.5 -0.5 0.866 {x:.1f} {y:.1f} Tm\n({safe}) Tj\nET\nQ\n"
    ).encode("latin-1", errors="ignore")
    return stream


def _rebuild_pdf_from_pages(page_tuples):
    """Build a clean PDF from [(eng, page_info, new_rotate, watermark_text), ...]."""
    out_objs = {}
    next_id = 3  # 1 = Catalog, 2 = Pages
    page_ids = []

    for eng, pinfo, rot_val, wm_text in page_tuples:
        # Collect all objects reachable from this page's body (excluding /Parent)
        body_clean = re.sub(rb"/Parent\s+\d+\s+\d+\s+R", b"", pinfo["body"])
        refs = [int(r) for r in re.findall(rb"(\d+)\s+\d+\s+R", body_clean)]
        res_refs = [int(r) for r in re.findall(rb"(\d+)\s+\d+\s+R", pinfo["resources"])]
        sub_ids = _collect_reachable_objects(eng, refs + res_refs)

        id_map = {}
        for old_id in sub_ids:
            id_map[old_id] = next_id
            next_id += 1

        def remap(b):
            return re.sub(
                rb"(\d+)\s+(\d+)\s+R",
                lambda m: f"{id_map.get(int(m.group(1)), int(m.group(1)))} 0 R".encode("ascii"),
                b,
            )

        for old_id, new_id in id_map.items():
            raw_obj = eng.objects[old_id]
            # Split dict/header vs stream so binary stream isn't corrupted by regex
            sm = re.search(rb"^(<<.*?>>\s*stream[\r\n]+.*)", raw_obj, re.DOTALL)
            if sm:
                # Only remap the dict part before `stream`
                idx_s = raw_obj.find(b"stream")
                out_objs[new_id] = remap(raw_obj[:idx_s]) + raw_obj[idx_s:]
            else:
                out_objs[new_id] = remap(raw_obj)

        page_id = next_id
        next_id += 1
        page_ids.append(page_id)

        p_body = remap(body_clean).strip()
        # Ensure MediaBox & Resources exist on leaf page
        if not re.search(rb"/MediaBox\b", p_body):
            p_body = p_body[:-2] + b" /MediaBox " + pinfo["mediabox"] + b" >>"
        if not re.search(rb"/Resources\b", p_body) and pinfo["resources"]:
            p_body = p_body[:-2] + b" /Resources " + remap(pinfo["resources"]) + b" >>"

        # Update /Rotate
        p_body = re.sub(rb"/Rotate\s+-?\d+", b"", p_body).strip()
        if rot_val % 360 != 0 and p_body.endswith(b">>"):
            p_body = p_body[:-2] + f" /Rotate {rot_val % 360} >>".encode("ascii")

        # Add watermark stream if requested
        if wm_text:
            wm_font_id = next_id
            wm_stream_id = next_id + 1
            next_id += 2
            out_objs[wm_font_id] = b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>"
            wm_bytes = _make_watermark_stream(wm_text, pinfo["mediabox"])
            out_objs[wm_stream_id] = f"<< /Length {len(wm_bytes)} >>\nstream\n".encode("ascii") + wm_bytes + b"\nendstream"

            # Attach /FStamp font (if /Resources inline or indirect) & append wm_stream_id to /Contents
            res_ref_m = re.search(rb"/Resources\s+(\d+)\s+\d+\s+R", p_body)
            if re.search(rb"/Font\s*<<", p_body):
                p_body = re.sub(rb"(/Font\s*<<)", rf"\1 /FStamp {wm_font_id} 0 R ".encode("ascii"), p_body, count=1)
            elif re.search(rb"/Resources\s*<<", p_body):
                p_body = re.sub(rb"(/Resources\s*<<)", rf"\1 /Font << /FStamp {wm_font_id} 0 R >> ".encode("ascii"), p_body, count=1)
            elif res_ref_m:
                res_oid = int(res_ref_m.group(1))
                res_obj = out_objs.get(res_oid, b"<<>>").strip()
                if re.search(rb"/Font\s*<<", res_obj):
                    res_obj = re.sub(rb"(/Font\s*<<)", rf"\1 /FStamp {wm_font_id} 0 R ".encode("ascii"), res_obj, count=1)
                elif res_obj.endswith(b">>"):
                    res_obj = res_obj[:-2] + f" /Font << /FStamp {wm_font_id} 0 R >> >>".encode("ascii")
                out_objs[res_oid] = res_obj

            c_arr = re.search(rb"/Contents\s*\[(.*?)\]", p_body, re.DOTALL)
            if c_arr:
                p_body = p_body[:c_arr.end(1)] + f" {wm_stream_id} 0 R".encode("ascii") + p_body[c_arr.end(1):]
            else:
                c_one = re.search(rb"/Contents\s+(\d+\s+\d+\s+R)", p_body)
                if c_one:
                    p_body = p_body[:c_one.start()] + b"/Contents [" + c_one.group(1) + f" {wm_stream_id} 0 R]".encode("ascii") + p_body[c_one.end():]
                elif p_body.endswith(b">>"):
                    p_body = p_body[:-2] + f" /Contents [{wm_stream_id} 0 R] >>".encode("ascii")

        p_body = p_body.rstrip()
        if p_body.endswith(b">>"):
            p_body = p_body[:-2] + b" /Parent 2 0 R >>"
        out_objs[page_id] = p_body

    kids_str = " ".join(f"{pid} 0 R" for pid in page_ids)
    out_objs[1] = b"<< /Type /Catalog /Pages 2 0 R >>"
    out_objs[2] = f"<< /Type /Pages /Kids [{kids_str}] /Count {len(page_ids)} >>".encode("ascii")
    return _serialize_pdf(out_objs, root_num=1)


def edit_pdf(raw_bytes, keep_pages=None, rotate_all=0, page_rotations=None, watermark=""):
    """Keep/reorder specified 1-based pages, apply rotations, and optional watermark."""
    eng = SimplePdfEngine(raw_bytes)
    all_pages = eng.get_pages_in_order()
    if not all_pages:
        raise ValueError("No pages found in PDF")

    if not keep_pages:
        keep_pages = list(range(1, len(all_pages) + 1))

    rot_map = page_rotations or {}
    selected = []
    for pnum in keep_pages:
        if 1 <= pnum <= len(all_pages):
            pinfo = all_pages[pnum - 1]
            extra_rot = rot_map.get(str(pnum), rot_map.get(pnum, 0))
            new_rot = (pinfo["rotate"] + int(rotate_all) + int(extra_rot)) % 360
            selected.append((eng, pinfo, new_rot, watermark.strip()))
    if not selected:
        raise ValueError("No valid pages selected")
    return _rebuild_pdf_from_pages(selected)


def merge_pdfs(pdf_bytes_list):
    """Merge multiple PDF byte blobs into one PDF."""
    selected = []
    for raw in pdf_bytes_list:
        eng = SimplePdfEngine(raw)
        for pinfo in eng.get_pages_in_order():
            selected.append((eng, pinfo, pinfo["rotate"], ""))
    if not selected:
        raise ValueError("No pages found to merge")
    return _rebuild_pdf_from_pages(selected)


# ============================================================================
# 5. PDF <-> DOCX CONVERTER & PURE-PYTHON TEXT/DOCX/PDF BUILDER
# ============================================================================

def _wrap_text_lines(text, max_chars=86):
    lines = []
    for raw_line in text.replace("\r\n", "\n").split("\n"):
        if not raw_line.strip():
            lines.append("")
            continue
        words = raw_line.split(" ")
        cur = ""
        for w in words:
            if not cur:
                cur = w
            elif len(cur) + 1 + len(w) <= max_chars:
                cur += " " + w
            else:
                lines.append(cur)
                cur = w
        if cur:
            lines.append(cur)
    return lines


def text_to_pdf(text, title=""):
    """Render plain text / headings into a clean multi-page PDF 1.4."""
    pages = [[]]
    if title:
        pages[0].append(("H", title))
        pages[0].append(("B", ""))
    for raw in text.replace("\r\n", "\n").split("\n"):
        if raw == "\f":
            pages.append([])
            continue
        if raw.startswith("# "):
            pages[-1].append(("H", raw[2:].strip()))
        elif raw.startswith("## "):
            pages[-1].append(("H2", raw[3:].strip()))
        else:
            for wl in _wrap_text_lines(raw, 86):
                pages[-1].append(("B", wl))
    # Paginate cleanly (44 lines per page within each forced-break section)
    paginated = []
    for sec in pages:
        for i in range(0, max(1, len(sec)), 44):
            paginated.append(sec[i:i + 44])
    pages = paginated or [[]]
    out_objs = {
        1: b"<< /Type /Catalog /Pages 2 0 R >>",
        3: b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        4: b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>",
    }
    next_id = 5
    page_ids = []

    for pg_idx, pg_lines in enumerate(pages, start=1):
        cmds = ["BT", "50 785 Td"]
        y_moved = 0
        for kind, line in pg_lines:
            safe = line.encode("latin-1", errors="replace").decode("latin-1")
            safe = safe.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
            if kind == "H":
                cmds.append("/F2 16 Tf")
                cmds.append(f"({safe}) Tj")
                cmds.append("0 -22 Td")
            elif kind == "H2":
                cmds.append("/F2 13 Tf")
                cmds.append(f"({safe}) Tj")
                cmds.append("0 -18 Td")
            else:
                cmds.append("/F1 11 Tf")
                if safe:
                    cmds.append(f"({safe}) Tj")
                cmds.append("0 -15 Td")
            y_moved += 1
        cmds.append("ET")
        cmds.append(f"BT /F1 9 Tf 280 28 Td (Page {pg_idx}) Tj ET")
        stream_bytes = "\n".join(cmds).encode("latin-1")

        cid = next_id
        pid = next_id + 1
        next_id += 2
        out_objs[cid] = f"<< /Length {len(stream_bytes)} >>\nstream\n".encode("ascii") + stream_bytes + b"\nendstream"
        out_objs[pid] = (
            f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] "
            f"/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents {cid} 0 R >>"
        ).encode("ascii")
        page_ids.append(pid)

    kids = " ".join(f"{p} 0 R" for p in page_ids)
    out_objs[2] = f"<< /Type /Pages /Kids [{kids}] /Count {len(page_ids)} >>".encode("ascii")
    return _serialize_pdf(out_objs, root_num=1)


def _xml_esc(s):
    return (
        s.replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
    )


def build_docx_from_pages(pages_text_list):
    """Build a valid OpenXML .docx archive from a list of per-page strings."""
    paragraphs = []
    for idx, page_txt in enumerate(pages_text_list):
        if idx > 0:
            paragraphs.append('<w:p><w:r><w:br w:type="page"/></w:r></w:p>')
        for line in page_txt.replace("\r\n", "\n").split("\n"):
            cleaned = "".join(ch for ch in line if ch == "\t" or ord(ch) >= 32)
            if cleaned.startswith("# "):
                paragraphs.append(
                    f'<w:p><w:r><w:rPr><w:b/><w:sz w:val="32"/></w:rPr>'
                    f'<w:t xml:space="preserve">{_xml_esc(cleaned[2:])}</w:t></w:r></w:p>'
                )
            else:
                paragraphs.append(
                    f'<w:p><w:r><w:t xml:space="preserve">{_xml_esc(cleaned)}</w:t></w:r></w:p>'
                )

    document_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        f'<w:body>{"".join(paragraphs)}<w:sectPr/></w:body></w:document>'
    ).encode("utf-8")

    content_types = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/>'
        '<Override PartName="/word/document.xml" '
        'ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
        '</Types>'
    ).encode("utf-8")

    rels = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" '
        'Target="word/document.xml"/>'
        '</Relationships>'
    ).encode("utf-8")

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", content_types)
        zf.writestr("_rels/.rels", rels)
        zf.writestr("word/document.xml", document_xml)
    return buf.getvalue()


def pdf_to_docx(pdf_bytes):
    eng = SimplePdfEngine(pdf_bytes)
    pages = eng.get_pages_in_order()
    if not pages:
        raise ValueError("No pages found in PDF")
    page_texts = []
    for i, p in enumerate(pages, start=1):
        txt = eng.extract_page_text(p)
        page_texts.append(txt if txt.strip() else f"[Page {i}]")
    return build_docx_from_pages(page_texts)


def docx_to_text(docx_bytes):
    with zipfile.ZipFile(io.BytesIO(docx_bytes), "r") as zf:
        if "word/document.xml" not in zf.namelist():
            raise ValueError("Invalid DOCX file (missing word/document.xml)")
        root = ET.fromstring(zf.read("word/document.xml"))

    ns = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
    lines = []
    for p in root.iter(f"{ns}p"):
        is_heading = False
        pstyle = p.find(f".//{ns}pStyle")
        if pstyle is not None:
            val = pstyle.attrib.get(f"{ns}val", "")
            if "Heading" in val or "Title" in val:
                is_heading = True
        texts = [t.text for t in p.iter(f"{ns}t") if t.text]
        line = "".join(texts).strip()
        has_page_break = any(
            br.attrib.get(f"{ns}type") == "page" for br in p.iter(f"{ns}br")
        )
        if has_page_break and not line:
            lines.append("\f")
        elif line and is_heading:
            lines.append(f"# {line}")
        else:
            lines.append(line)
    return "\n".join(lines)


def docx_to_pdf(docx_bytes, title=""):
    return text_to_pdf(docx_to_text(docx_bytes), title=title)
