"""
Storage backends for Termux & Cloud File Drop.
Supports LocalStorage (Termux / local filesystem) and SupabaseStorage (REST API).
"""

import os
import re
import json
import time
import zlib
import shutil
import tempfile
import mimetypes
import http.client
import urllib.parse
import urllib.request
import urllib.error
from datetime import datetime

RESERVED_TOP_DIRS = {"_guests", "_drop_meta", "_trash", "_versions"}
RESERVED_INNER_DIRS = {"_trash", "_versions"}
TEXT_SEARCH_EXTS = {
    "txt", "md", "csv", "json", "py", "js", "html", "css",
    "log", "yml", "yaml", "xml", "sh", "sql", "ini", "conf",
}

EXTRA_MIME_TYPES = {
    ".pdf": "application/pdf",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
    ".m4v": "video/x-m4v",
    ".mkv": "video/x-matroska",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".ogg": "audio/ogg",
    ".m4a": "audio/mp4",
    ".flac": "audio/flac",
    ".svg": "image/svg+xml",
    ".webp": "image/webp",
    ".md": "text/plain; charset=utf-8",
    ".py": "text/plain; charset=utf-8",
    ".js": "text/plain; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".sh": "text/plain; charset=utf-8",
    ".log": "text/plain; charset=utf-8",
    ".yml": "text/plain; charset=utf-8",
    ".yaml": "text/plain; charset=utf-8",
}


def format_size(size_bytes):
    """Format bytes to human readable string."""
    if size_bytes < 1024:
        return f"{size_bytes} B"
    if size_bytes < 1024 * 1024:
        return f"{size_bytes / 1024:.1f} KB"
    if size_bytes < 1024 * 1024 * 1024:
        return f"{size_bytes / (1024 * 1024):.1f} MB"
    return f"{size_bytes / (1024 * 1024 * 1024):.2f} GB"


def guess_mime(filename):
    """Return a browser-friendly MIME type for preview/streaming."""
    ext = os.path.splitext(filename)[1].lower()
    if ext in EXTRA_MIME_TYPES:
        return EXTRA_MIME_TYPES[ext]
    guessed, _ = mimetypes.guess_type(filename)
    return guessed or "application/octet-stream"


def clean_rel_path(raw_path, allow_empty=True):
    """Normalize and validate a POSIX-style relative path."""
    if raw_path is None:
        raw_path = ""
    if "\x00" in raw_path or "\\" in raw_path:
        raise ValueError("Invalid characters in path")
    parts = [p for p in raw_path.strip("/").split("/") if p != ""]
    for part in parts:
        if part in (".", "..") or any(ord(c) < 32 for c in part):
            raise ValueError("Unsafe path segment")
    cleaned = "/".join(parts)
    if not cleaned and not allow_empty:
        raise ValueError("Path cannot be empty")
    return cleaned


def join_rel(*parts):
    """Join relative POSIX path parts cleanly."""
    cleaned = [clean_rel_path(p) for p in parts if p]
    return "/".join(p for p in cleaned if p)


def parse_range_header(range_header, total_size):
    """Parse HTTP Range header ('bytes=start-end'). Returns (start, end) or None."""
    if not range_header or not total_size or not range_header.startswith("bytes="):
        return None
    spec = range_header[len("bytes="):].split(",")[0].strip()
    if "-" not in spec:
        return None
    start_str, end_str = spec.split("-", 1)
    try:
        if start_str == "":
            suffix_len = int(end_str)
            if suffix_len <= 0:
                return None
            start = max(0, total_size - suffix_len)
            end = total_size - 1
        else:
            start = int(start_str)
            end = int(end_str) if end_str else total_size - 1
        if start < 0 or end < start or start >= total_size:
            return None
        end = min(end, total_size - 1)
        return start, end
    except ValueError:
        return None


class _BoundedReader:
    """Wrap a binary file object to read at most `remaining` bytes."""

    def __init__(self, fp, remaining):
        self.fp = fp
        self.remaining = remaining

    def read(self, size=-1):
        if self.remaining <= 0:
            return b""
        to_read = self.remaining if (size < 0 or size > self.remaining) else size
        chunk = self.fp.read(to_read)
        self.remaining -= len(chunk)
        return chunk

    def close(self):
        self.fp.close()

    def __enter__(self):
        return self

    def __exit__(self, *args):
        self.close()


def _copy_exact_stream(src, dst, remaining, chunk_size=65536):
    """Copy `remaining` bytes from `src` to `dst` in bounded chunks."""
    while remaining > 0:
        chunk = src.read(min(chunk_size, remaining))
        if not chunk:
            break
        dst.write(chunk)
        remaining -= len(chunk)
    return remaining


class LocalStorage:
    """Store shared files and folders on the local filesystem."""

    def __init__(self, base_dir, is_cloud=False):
        self.base_dir = os.path.abspath(base_dir)
        os.makedirs(self.base_dir, exist_ok=True)
        self.mode_label = "Cloud Disk (Ephemeral)" if is_cloud else "Local Storage"

    def _abs_path(self, rel_path):
        cleaned = clean_rel_path(rel_path)
        full = os.path.abspath(os.path.join(self.base_dir, cleaned))
        if full != self.base_dir and not full.startswith(self.base_dir + os.sep):
            raise ValueError("Path escapes storage root")
        return full, cleaned

    def list_dir(self, rel_dir="", include_reserved=False, hide_trash=True):
        target, rel_dir = self._abs_path(rel_dir)
        if not os.path.isdir(target):
            return []
        items = []
        for entry in sorted(os.listdir(target), key=lambda x: x.lower()):
            if entry in (".folder", ".emptyFolderPlaceholder"):
                continue
            if hide_trash and entry in RESERVED_INNER_DIRS:
                continue
            if rel_dir == "" and not include_reserved and entry in RESERVED_TOP_DIRS:
                continue
            full_path = os.path.join(target, entry)
            item_rel = join_rel(rel_dir, entry)
            if os.path.isdir(full_path):
                stat = os.stat(full_path)
                items.append({
                    "name": entry,
                    "path": item_rel,
                    "is_dir": True,
                    "size": "Folder",
                    "bytes": 0,
                    "mtime": datetime.fromtimestamp(stat.st_mtime).strftime("%Y-%m-%d %H:%M"),
                    "mtime_ts": int(stat.st_mtime),
                })
            elif os.path.isfile(full_path):
                stat = os.stat(full_path)
                items.append({
                    "name": entry,
                    "path": item_rel,
                    "is_dir": False,
                    "size": format_size(stat.st_size),
                    "bytes": stat.st_size,
                    "mtime": datetime.fromtimestamp(stat.st_mtime).strftime("%Y-%m-%d %H:%M"),
                    "mtime_ts": int(stat.st_mtime),
                })
        items.sort(key=lambda x: (not x["is_dir"], x["name"].lower()))
        return items

    def list_recursive_files(self, rel_path):
        full, rel_path = self._abs_path(rel_path)
        if os.path.isfile(full):
            return [(rel_path, os.path.basename(rel_path))]
        if not os.path.isdir(full):
            return []
        results = []
        base_name = os.path.basename(rel_path)
        for root, _, files in os.walk(full):
            for fname in sorted(files):
                if fname in (".folder", ".emptyFolderPlaceholder"):
                    continue
                abs_file = os.path.join(root, fname)
                sub_rel = os.path.relpath(abs_file, full).replace(os.sep, "/")
                storage_rel = join_rel(rel_path, sub_rel)
                arc_rel = join_rel(base_name, sub_rel) if base_name else sub_rel
                results.append((storage_rel, arc_rel))
        return results

    def exists(self, rel_path):
        full, _ = self._abs_path(rel_path)
        return os.path.exists(full)

    def is_dir(self, rel_path):
        full, _ = self._abs_path(rel_path)
        return os.path.isdir(full)

    def create_folder(self, rel_dir):
        full, _ = self._abs_path(rel_dir)
        os.makedirs(full, exist_ok=True)

    def walk_file_stats(self, prefix="", include_reserved=False):
        """Return list of (rel_path, size_bytes) for files under prefix."""
        target, clean_pref = self._abs_path(prefix)
        if os.path.isfile(target):
            return [(clean_pref, os.stat(target).st_size)]
        if not os.path.isdir(target):
            return []
        results = []
        for root, dirs, files in os.walk(target):
            if not include_reserved and root == self.base_dir:
                dirs[:] = [d for d in dirs if d not in RESERVED_TOP_DIRS]
            else:
                dirs[:] = [d for d in dirs if d not in RESERVED_INNER_DIRS]
            for fname in files:
                if fname in (".folder", ".emptyFolderPlaceholder"):
                    continue
                abs_f = os.path.join(root, fname)
                try:
                    sz = os.stat(abs_f).st_size
                except OSError:
                    continue
                sub = os.path.relpath(abs_f, self.base_dir).replace(os.sep, "/")
                results.append((sub, sz))
        return results

    def search_items(self, prefix="", query="", include_reserved=False, limit=200):
        """Recursively search files and folders matching query under prefix."""
        q = (query or "").strip().lower()
        target, _ = self._abs_path(prefix)
        if not q or not os.path.isdir(target):
            return []
        matches = []
        for root, dirs, files in os.walk(target):
            if not include_reserved and root == self.base_dir:
                dirs[:] = [d for d in dirs if d not in RESERVED_TOP_DIRS]
            else:
                dirs[:] = [d for d in dirs if d not in RESERVED_INNER_DIRS]
            for dname in sorted(dirs):
                if q in dname.lower():
                    abs_d = os.path.join(root, dname)
                    stat = os.stat(abs_d)
                    rel = os.path.relpath(abs_d, self.base_dir).replace(os.sep, "/")
                    matches.append({
                        "name": dname,
                        "path": rel,
                        "is_dir": True,
                        "size": "Folder",
                        "bytes": 0,
                        "mtime": datetime.fromtimestamp(stat.st_mtime).strftime("%Y-%m-%d %H:%M"),
                        "mtime_ts": int(stat.st_mtime),
                    })
                    if len(matches) >= limit:
                        return matches
            for fname in sorted(files):
                if fname in (".folder", ".emptyFolderPlaceholder"):
                    continue
                if q in fname.lower():
                    abs_f = os.path.join(root, fname)
                    stat = os.stat(abs_f)
                    rel = os.path.relpath(abs_f, self.base_dir).replace(os.sep, "/")
                    matches.append({
                        "name": fname,
                        "path": rel,
                        "is_dir": False,
                        "size": format_size(stat.st_size),
                        "bytes": stat.st_size,
                        "mtime": datetime.fromtimestamp(stat.st_mtime).strftime("%Y-%m-%d %H:%M"),
                        "mtime_ts": int(stat.st_mtime),
                    })
                    if len(matches) >= limit:
                        return matches
        return matches

    def create_signed_upload_url(self, rel_path):
        return None

    def get_usage_bytes(self, prefix=""):
        target, _ = self._abs_path(prefix)
        if os.path.isfile(target):
            return os.stat(target).st_size
        if not os.path.isdir(target):
            return 0
        total = 0
        for root, _, files in os.walk(target):
            for fname in files:
                try:
                    total += os.stat(os.path.join(root, fname)).st_size
                except OSError:
                    pass
        return total

    def get_stats(self, quota_bytes=0):
        try:
            total, used, free = shutil.disk_usage(self.base_dir)
            return {
                "mode": self.mode_label,
                "total": format_size(total),
                "used": format_size(used),
                "free": format_size(free),
                "used_bytes": used,
                "quota_bytes": quota_bytes,
                "percent_used": round((used / total) * 100, 1) if total else 0,
            }
        except Exception:
            return {"mode": self.mode_label, "total": "N/A", "used": "N/A", "free": "N/A", "used_bytes": 0, "quota_bytes": quota_bytes, "percent_used": 0}

    def save_bytes(self, rel_path, data):
        full, _ = self._abs_path(rel_path)
        os.makedirs(os.path.dirname(full), exist_ok=True)
        tmp_path = full + ".tmp"
        with open(tmp_path, "wb") as out:
            out.write(data)
        os.replace(tmp_path, full)

    def read_bytes(self, rel_path):
        full, _ = self._abs_path(rel_path)
        if not os.path.isfile(full):
            return None
        with open(full, "rb") as f:
            return f.read()

    def save_stream(self, rel_path, stream, content_length):
        full, _ = self._abs_path(rel_path)
        parent = os.path.dirname(full)
        os.makedirs(parent, exist_ok=True)
        fd, tmp_path = tempfile.mkstemp(dir=parent, prefix=".upload_")
        try:
            with os.fdopen(fd, "wb") as out:
                left = _copy_exact_stream(stream, out, content_length)
                if left > 0:
                    raise IOError("Incomplete upload stream")
            os.replace(tmp_path, full)
        except Exception:
            if os.path.exists(tmp_path):
                os.remove(tmp_path)
            raise

    def copy_item(self, src_rel, dst_rel):
        src_full, _ = self._abs_path(src_rel)
        dst_full, _ = self._abs_path(dst_rel)
        if not os.path.isfile(src_full):
            raise FileNotFoundError("Source file not found")
        os.makedirs(os.path.dirname(dst_full), exist_ok=True)
        shutil.copy2(src_full, dst_full)

    def move_item(self, src_rel, dst_rel):
        src_full, src_clean = self._abs_path(src_rel)
        dst_full, dst_clean = self._abs_path(dst_rel)
        if not os.path.exists(src_full):
            raise FileNotFoundError("Source not found")
        if src_clean == dst_clean:
            return
        if os.path.isdir(src_full) and dst_clean.startswith(src_clean + "/"):
            raise ValueError("Cannot move a folder inside itself")
        if os.path.exists(dst_full):
            raise FileExistsError("Destination already exists")
        os.makedirs(os.path.dirname(dst_full), exist_ok=True)
        shutil.move(src_full, dst_full)

    def delete_item(self, rel_path):
        full, _ = self._abs_path(rel_path)
        if os.path.isdir(full):
            shutil.rmtree(full)
            return True
        if os.path.isfile(full):
            os.remove(full)
            return True
        return False

    def open_download(self, rel_path, range_header=None):
        full, clean = self._abs_path(rel_path)
        if not os.path.isfile(full):
            return None
        total_size = os.stat(full).st_size
        ctype = guess_mime(clean)
        byte_range = parse_range_header(range_header, total_size)
        fp = open(full, "rb")
        if byte_range:
            start, end = byte_range
            fp.seek(start)
            length = end - start + 1
            return {
                "stream": _BoundedReader(fp, length),
                "size": length,
                "total_size": total_size,
                "content_type": ctype,
                "status": 206,
                "content_range": f"bytes {start}-{end}/{total_size}",
            }
        return {
            "stream": fp,
            "size": total_size,
            "total_size": total_size,
            "content_type": ctype,
            "status": 200,
            "content_range": None,
        }


class SupabaseStorage:
    """Persist shared files and virtual folders in a Supabase Storage bucket."""

    def __init__(self, url, key, bucket):
        self.url = url.rstrip("/")
        self.key = key
        self.bucket = bucket
        self.mode_label = f"Supabase Cloud ({bucket})"
        parsed = urllib.parse.urlparse(self.url)
        self._scheme = parsed.scheme or "https"
        self._netloc = parsed.netloc
        self._base_path = parsed.path.rstrip("/")
        self._usage_cache = {}

    def _headers(self, extra=None):
        headers = {"apikey": self.key}
        if self.key.count(".") == 2:
            headers["Authorization"] = f"Bearer {self.key}"
        if extra:
            headers.update(extra)
        return headers

    def _object_url(self, rel_path):
        cleaned = clean_rel_path(rel_path, allow_empty=False)
        encoded = urllib.parse.quote(cleaned, safe="/")
        return f"{self.url}/storage/v1/object/{self.bucket}/{encoded}"

    def _list_raw(self, prefix):
        endpoint = f"{self.url}/storage/v1/object/list/{self.bucket}"
        all_items = []
        offset = 0
        limit = 1000
        while True:
            payload = json.dumps({
                "prefix": prefix,
                "limit": limit,
                "offset": offset,
                "sortBy": {"column": "name", "order": "asc"},
            }).encode("utf-8")
            req = urllib.request.Request(
                endpoint,
                data=payload,
                headers=self._headers({"Content-Type": "application/json"}),
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=20) as resp:
                batch = json.loads(resp.read().decode("utf-8"))
            all_items.extend(batch)
            if len(batch) < limit:
                break
            offset += limit
        return all_items

    def list_dir(self, rel_dir="", include_reserved=False, hide_trash=True):
        rel_dir = clean_rel_path(rel_dir)
        raw_items = self._list_raw(rel_dir)
        items = []
        seen_names = set()
        for item in raw_items:
            name = item.get("name", "")
            if not name or name in (".folder", ".emptyFolderPlaceholder"):
                continue
            if hide_trash and name == "_trash":
                continue
            if rel_dir == "" and not include_reserved and name in RESERVED_TOP_DIRS:
                continue
            if name in seen_names:
                continue
            seen_names.add(name)

            meta = item.get("metadata")
            item_rel = join_rel(rel_dir, name)
            updated = item.get("updated_at") or item.get("created_at") or ""
            mtime = updated[:16].replace("T", " ") if updated else ""
            mtime_ts = 0
            if updated:
                try:
                    mtime_ts = int(datetime.fromisoformat(updated.replace("Z", "+00:00")).timestamp())
                except Exception:
                    mtime_ts = 0

            if not isinstance(meta, dict):
                items.append({
                    "name": name,
                    "path": item_rel,
                    "is_dir": True,
                    "size": "Folder",
                    "bytes": 0,
                    "mtime": mtime,
                    "mtime_ts": mtime_ts,
                })
            else:
                size_bytes = int(meta.get("size", 0))
                items.append({
                    "name": name,
                    "path": item_rel,
                    "is_dir": False,
                    "size": format_size(size_bytes),
                    "bytes": size_bytes,
                    "mtime": mtime,
                    "mtime_ts": mtime_ts,
                })
        items.sort(key=lambda x: (not x["is_dir"], x["name"].lower()))
        return items

    def _collect_keys_under(self, rel_path, include_markers=True):
        """Return all object keys under a prefix (or [rel_path] if it's a file)."""
        rel_path = clean_rel_path(rel_path, allow_empty=False)
        parent = rel_path.rsplit("/", 1)[0] if "/" in rel_path else ""
        base_name = rel_path.rsplit("/", 1)[-1]
        siblings = self._list_raw(parent)
        matched = next((it for it in siblings if it.get("name") == base_name), None)
        if matched is None:
            return [], False
        if isinstance(matched.get("metadata"), dict):
            return [rel_path], False

        keys = []
        stack = [rel_path]
        while stack:
            cur = stack.pop()
            for child in self._list_raw(cur):
                cname = child.get("name", "")
                if not cname:
                    continue
                child_rel = join_rel(cur, cname)
                if isinstance(child.get("metadata"), dict):
                    if include_markers or cname not in (".folder", ".emptyFolderPlaceholder"):
                        keys.append(child_rel)
                else:
                    stack.append(child_rel)
        return keys, True

    def list_recursive_files(self, rel_path):
        rel_path = clean_rel_path(rel_path, allow_empty=False)
        keys, is_folder = self._collect_keys_under(rel_path, include_markers=False)
        if not keys:
            return []
        if not is_folder:
            return [(keys[0], os.path.basename(keys[0]))]
        base_name = os.path.basename(rel_path)
        results = []
        for k in sorted(keys):
            sub = k[len(rel_path) + 1:] if k.startswith(rel_path + "/") else os.path.basename(k)
            arc = join_rel(base_name, sub)
            results.append((k, arc))
        return results

    def exists(self, rel_path):
        rel_path = clean_rel_path(rel_path, allow_empty=False)
        parent = rel_path.rsplit("/", 1)[0] if "/" in rel_path else ""
        base_name = rel_path.rsplit("/", 1)[-1]
        return any(it.get("name") == base_name for it in self._list_raw(parent))

    def is_dir(self, rel_path):
        rel_path = clean_rel_path(rel_path)
        if rel_path == "":
            return True
        parent = rel_path.rsplit("/", 1)[0] if "/" in rel_path else ""
        base_name = rel_path.rsplit("/", 1)[-1]
        for it in self._list_raw(parent):
            if it.get("name") == base_name and not isinstance(it.get("metadata"), dict):
                return True
        return False

    def create_folder(self, rel_dir):
        rel_dir = clean_rel_path(rel_dir, allow_empty=False)
        self.save_bytes(join_rel(rel_dir, ".folder"), b"")

    def walk_file_stats(self, prefix="", include_reserved=False):
        """Return list of (rel_path, size_bytes) for files under prefix."""
        prefix = clean_rel_path(prefix)
        results = []
        stack = [prefix]
        while stack:
            cur = stack.pop()
            for child in self._list_raw(cur):
                cname = child.get("name", "")
                if not cname or cname in (".folder", ".emptyFolderPlaceholder"):
                    continue
                if cur == "" and not include_reserved and cname in RESERVED_TOP_DIRS:
                    continue
                if cname in RESERVED_INNER_DIRS and not include_reserved:
                    continue
                child_rel = join_rel(cur, cname)
                meta = child.get("metadata")
                if isinstance(meta, dict):
                    results.append((child_rel, int(meta.get("size", 0))))
                else:
                    stack.append(child_rel)
        return results

    def search_items(self, prefix="", query="", include_reserved=False, limit=200):
        """Recursively search files and folders matching query under prefix."""
        q = (query or "").strip().lower()
        prefix = clean_rel_path(prefix)
        if not q:
            return []
        matches = []
        stack = [prefix]
        while stack and len(matches) < limit:
            cur = stack.pop()
            for child in self._list_raw(cur):
                cname = child.get("name", "")
                if not cname or cname in (".folder", ".emptyFolderPlaceholder"):
                    continue
                if cur == "" and not include_reserved and cname in RESERVED_TOP_DIRS:
                    continue
                if cname in RESERVED_INNER_DIRS and not include_reserved:
                    continue
                child_rel = join_rel(cur, cname)
                meta = child.get("metadata")
                is_dir = not isinstance(meta, dict)
                if not is_dir:
                    pass
                else:
                    stack.append(child_rel)
                if q in cname.lower():
                    updated = child.get("updated_at") or child.get("created_at") or ""
                    mtime = updated[:16].replace("T", " ") if updated else ""
                    mtime_ts = 0
                    if updated:
                        try:
                            mtime_ts = int(datetime.fromisoformat(updated.replace("Z", "+00:00")).timestamp())
                        except Exception:
                            mtime_ts = 0
                    sz = 0 if is_dir else int(meta.get("size", 0))
                    matches.append({
                        "name": cname,
                        "path": child_rel,
                        "is_dir": is_dir,
                        "size": "Folder" if is_dir else format_size(sz),
                        "bytes": sz,
                        "mtime": mtime,
                        "mtime_ts": mtime_ts,
                    })
                    if len(matches) >= limit:
                        break
        return matches

    def create_signed_upload_url(self, rel_path):
        """Generate a direct-to-Supabase signed upload URL."""
        cleaned = clean_rel_path(rel_path, allow_empty=False)
        encoded = urllib.parse.quote(cleaned, safe="/")
        endpoint = f"{self.url}/storage/v1/object/upload/sign/{self.bucket}/{encoded}"
        payload = json.dumps({"upsert": True}).encode("utf-8")
        req = urllib.request.Request(
            endpoint,
            data=payload,
            headers=self._headers({"Content-Type": "application/json", "x-upsert": "true"}),
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=15) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        signed_rel = data.get("url", "")
        if not signed_rel:
            return None
        full_url = signed_rel if signed_rel.startswith("http") else f"{self.url}/storage/v1{signed_rel}"
        return {"url": full_url, "token": data.get("token", "")}

    def invalidate_cache(self):
        self._usage_cache.clear()

    def get_usage_bytes(self, prefix=""):
        prefix = clean_rel_path(prefix)
        now = time.time()
        cached = self._usage_cache.get(prefix)
        if cached and (now - cached[1]) < 15.0:
            return cached[0]

        total = 0
        stack = [prefix]
        while stack:
            cur = stack.pop()
            for child in self._list_raw(cur):
                cname = child.get("name", "")
                if not cname:
                    continue
                meta = child.get("metadata")
                if isinstance(meta, dict):
                    total += int(meta.get("size", 0))
                else:
                    stack.append(join_rel(cur, cname))
        self._usage_cache[prefix] = (total, now)
        return total

    def get_stats(self, quota_bytes=1024 * 1024 * 1024):
        try:
            used = self.get_usage_bytes("")
        except Exception:
            used = 0
        pct = round((used / quota_bytes) * 100, 1) if quota_bytes else 0
        free_bytes = max(0, quota_bytes - used) if quota_bytes else 0
        return {
            "mode": self.mode_label,
            "total": format_size(quota_bytes) if quota_bytes else "Cloud",
            "used": format_size(used),
            "free": format_size(free_bytes),
            "used_bytes": used,
            "quota_bytes": quota_bytes,
            "percent_used": min(100.0, pct),
        }

    def save_bytes(self, rel_path, data):
        ctype = guess_mime(rel_path)
        req = urllib.request.Request(
            self._object_url(rel_path),
            data=data,
            headers=self._headers({
                "Content-Type": ctype,
                "x-upsert": "true",
            }),
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=60):
            pass
        self._usage_cache.clear()

    def read_bytes(self, rel_path):
        req = urllib.request.Request(
            self._object_url(rel_path),
            headers=self._headers(),
            method="GET",
        )
        try:
            with urllib.request.urlopen(req, timeout=20) as resp:
                return resp.read()
        except urllib.error.HTTPError as err:
            if err.code in (400, 404):
                return None
            raise

    def save_stream(self, rel_path, stream, content_length):
        """Buffer stream into a temp file on disk (not RAM) and upload via http.client."""
        cleaned = clean_rel_path(rel_path, allow_empty=False)
        encoded = urllib.parse.quote(cleaned, safe="/")
        target_path = f"{self._base_path}/storage/v1/object/{self.bucket}/{encoded}"
        ctype = guess_mime(cleaned)

        fd, tmp_path = tempfile.mkstemp(prefix="supa_up_")
        try:
            with os.fdopen(fd, "wb") as out:
                left = _copy_exact_stream(stream, out, content_length)
                if left > 0:
                    raise IOError("Incomplete upload stream")
            actual_size = os.stat(tmp_path).st_size

            conn_cls = http.client.HTTPSConnection if self._scheme == "https" else http.client.HTTPConnection
            conn = conn_cls(self._netloc, timeout=300)
            try:
                headers = self._headers({
                    "Content-Type": ctype,
                    "Content-Length": str(actual_size),
                    "x-upsert": "true",
                })
                conn.putrequest("POST", target_path)
                for h_key, h_val in headers.items():
                    conn.putheader(h_key, h_val)
                conn.endheaders()

                with open(tmp_path, "rb") as f:
                    while True:
                        chunk = f.read(65536)
                        if not chunk:
                            break
                        conn.send(chunk)

                resp = conn.getresponse()
                resp_body = resp.read().decode("utf-8", errors="ignore")
                if resp.status >= 400:
                    raise RuntimeError(f"Supabase upload failed ({resp.status}): {resp_body}")
                self._usage_cache.clear()
            finally:
                conn.close()
        finally:
            if os.path.exists(tmp_path):
                os.remove(tmp_path)

    def copy_item(self, src_rel, dst_rel):
        src_clean = clean_rel_path(src_rel, allow_empty=False)
        dst_clean = clean_rel_path(dst_rel, allow_empty=False)
        endpoint = f"{self.url}/storage/v1/object/copy"
        payload = json.dumps({
            "bucketId": self.bucket,
            "sourceKey": src_clean,
            "destinationKey": dst_clean,
        }).encode("utf-8")
        req = urllib.request.Request(
            endpoint,
            data=payload,
            headers=self._headers({"Content-Type": "application/json"}),
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=30):
            pass
        self._usage_cache.clear()

    def _move_single_key(self, src_key, dst_key):
        endpoint = f"{self.url}/storage/v1/object/move"
        payload = json.dumps({
            "bucketId": self.bucket,
            "sourceKey": src_key,
            "destinationKey": dst_key,
        }).encode("utf-8")
        req = urllib.request.Request(
            endpoint,
            data=payload,
            headers=self._headers({"Content-Type": "application/json"}),
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=30):
            pass

    def move_item(self, src_rel, dst_rel):
        src_clean = clean_rel_path(src_rel, allow_empty=False)
        dst_clean = clean_rel_path(dst_rel, allow_empty=False)
        if src_clean == dst_clean:
            return
        keys, is_folder = self._collect_keys_under(src_clean, include_markers=True)
        if not keys:
            raise FileNotFoundError("Source not found")
        if is_folder and dst_clean.startswith(src_clean + "/"):
            raise ValueError("Cannot move a folder inside itself")
        if self.exists(dst_clean):
            raise FileExistsError("Destination already exists")

        if not is_folder:
            self._move_single_key(keys[0], dst_clean)
        else:
            for k in keys:
                suffix = k[len(src_clean):]
                self._move_single_key(k, dst_clean + suffix)
        self._usage_cache.clear()

    def delete_item(self, rel_path):
        rel_clean = clean_rel_path(rel_path, allow_empty=False)
        keys, _ = self._collect_keys_under(rel_clean, include_markers=True)
        if not keys:
            return False
        endpoint = f"{self.url}/storage/v1/object/{self.bucket}"
        for idx in range(0, len(keys), 100):
            batch = keys[idx:idx + 100]
            payload = json.dumps({"prefixes": batch}).encode("utf-8")
            req = urllib.request.Request(
                endpoint,
                data=payload,
                headers=self._headers({"Content-Type": "application/json"}),
                method="DELETE",
            )
            with urllib.request.urlopen(req, timeout=30):
                pass
        self._usage_cache.clear()
        return True

    def open_download(self, rel_path, range_header=None):
        req_headers = self._headers()
        if range_header:
            req_headers["Range"] = range_header
        req = urllib.request.Request(
            self._object_url(rel_path),
            headers=req_headers,
            method="GET",
        )
        try:
            resp = urllib.request.urlopen(req, timeout=60)
            length_hdr = resp.headers.get("Content-Length")
            size = int(length_hdr) if length_hdr and length_hdr.isdigit() else None
            return {
                "stream": resp,
                "size": size,
                "total_size": size,
                "content_type": guess_mime(rel_path),
                "status": resp.status,
                "content_range": resp.headers.get("Content-Range"),
            }
        except urllib.error.HTTPError as err:
            if err.code in (400, 404):
                return None
            raise


def extract_pdf_text(raw_bytes):
    """Best-effort pure-Python text extraction from PDF streams (uncompressed + FlateDecode)."""
    chunks = []
    for m in re.finditer(rb"stream[\r\n]+(.*?)[\r\n]*endstream", raw_bytes, re.DOTALL):
        stream_data = m.group(1)
        try:
            text_bytes = zlib.decompress(stream_data)
        except Exception:
            text_bytes = stream_data
        # Extract literal strings inside (...) Tj / TJ operators
        for s in re.findall(rb"\(([^()]{1,300})\)\s*Tj", text_bytes):
            chunks.append(s.decode("latin-1", errors="ignore"))
        for arr in re.findall(rb"\[(.*?)\]\s*TJ", text_bytes, re.DOTALL):
            for s in re.findall(rb"\(([^()]{1,200})\)", arr):
                chunks.append(s.decode("latin-1", errors="ignore"))
    if not chunks:
        # Fallback: printable strings inside uncompressed PDFs
        return raw_bytes.decode("latin-1", errors="ignore")
    return " ".join(chunks)


def search_content(storage, prefix, query, include_reserved=False, limit=40):
    """Search inside text, code, markdown, and PDF files under prefix."""
    q = (query or "").strip().lower()
    if len(q) < 2:
        return []
    matches = []
    for rel_path, sz in storage.walk_file_stats(prefix, include_reserved=include_reserved):
        if sz > 1048576:  # skip >1 MB files during content scan
            continue
        ext = os.path.splitext(rel_path)[1].lower().lstrip(".")
        if ext not in TEXT_SEARCH_EXTS and ext != "pdf":
            continue
        raw = storage.read_bytes(rel_path)
        if not raw:
            continue
        text = extract_pdf_text(raw) if ext == "pdf" else raw.decode("utf-8", errors="ignore")
        idx = text.lower().find(q)
        if idx == -1:
            continue
        start = max(0, idx - 45)
        end = min(len(text), idx + len(q) + 75)
        snippet = " ".join(text[start:end].split())
        matches.append({
            "name": os.path.basename(rel_path),
            "path": rel_path,
            "is_dir": False,
            "size": format_size(sz),
            "bytes": sz,
            "mtime": "",
            "mtime_ts": 0,
            "snippet": snippet,
        })
        if len(matches) >= limit:
            break
    return matches
