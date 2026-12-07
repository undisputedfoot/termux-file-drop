#!/usr/bin/env python3
"""
Termux & Cloud File Drop Server
Supports offline Wi-Fi/Hotspot sharing, Cloudflare Tunnel, Render/HF Spaces,
Supabase Storage, folders, previews, Range streaming, ZIP downloads,
shareable links, and isolated Guest Spaces.
"""

import os
import re
import sys
import json
import shutil
import queue
import socket
import zipfile
import tempfile
import urllib.parse
import subprocess
import threading
import atexit
from http.server import HTTPServer, BaseHTTPRequestHandler
from socketserver import ThreadingMixIn

from storage import (
    LocalStorage,
    SupabaseStorage,
    clean_rel_path,
    join_rel,
    format_size,
    search_content,
)
from auth import AccessManager
from workspace import WorkspaceFeatures, WebhookManager
from webauthn import WebAuthnManager
import doc_tools

BASE_DIR = os.path.dirname(os.path.abspath(__file__))

IS_CLOUD = any(
    os.environ.get(var)
    for var in ("RENDER", "SPACE_ID", "RAILWAY_ENVIRONMENT", "FLY_APP_NAME", "KOYEB_APP_NAME")
)
DEFAULT_PORT = "7860" if os.environ.get("SPACE_ID") else "8080"
PORT = int(os.environ.get("PORT", DEFAULT_PORT))

SHARED_DIR = os.environ.get("SHARED_DIR", os.path.join(BASE_DIR, "shared"))
ENABLE_TUNNEL = os.environ.get(
    "ENABLE_TUNNEL", "0" if IS_CLOUD else "1"
).lower() not in ["0", "false", "no"]
ACCESS_PIN = os.environ.get("ACCESS_PIN", "").strip()
ALLOW_GUEST_SPACES = os.environ.get("ALLOW_GUEST_SPACES", "1").lower() not in ["0", "false", "no"]
CLOUD_QUOTA_MB = int(os.environ.get("CLOUD_QUOTA_MB", "1024"))
GUEST_QUOTA_MB = int(os.environ.get("GUEST_QUOTA_MB", "100"))

SUPABASE_URL = os.environ.get("SUPABASE_URL", "").strip().rstrip("/")
SUPABASE_KEY = os.environ.get("SUPABASE_KEY", "").strip()
SUPABASE_BUCKET = os.environ.get("SUPABASE_BUCKET", "files").strip()

STORAGE = (
    SupabaseStorage(SUPABASE_URL, SUPABASE_KEY, SUPABASE_BUCKET)
    if (SUPABASE_URL and SUPABASE_KEY)
    else LocalStorage(SHARED_DIR, is_cloud=IS_CLOUD)
)
WEBAUTHN = WebAuthnManager(STORAGE)
AUTH = AccessManager(STORAGE, access_pin=ACCESS_PIN, allow_guest_spaces=ALLOW_GUEST_SPACES, webauthn=WEBAUTHN)
FEATURES = WorkspaceFeatures(STORAGE)
WEBHOOKS = WebhookManager(STORAGE)

tunnel_process = None


def cleanup_tunnel():
    global tunnel_process
    if tunnel_process and tunnel_process.poll() is None:
        try:
            tunnel_process.terminate()
            tunnel_process.wait(timeout=2)
        except Exception:
            try:
                tunnel_process.kill()
            except Exception:
                pass


atexit.register(cleanup_tunnel)


def get_network_interfaces():
    """Return active non-loopback IPv4 interfaces, prioritizing Wi-Fi/Hotspot."""
    if IS_CLOUD:
        return []
    interfaces = []
    try:
        out = subprocess.check_output(["ifconfig"], text=True, stderr=subprocess.DEVNULL)
        current_iface = None
        for line in out.splitlines():
            if line and not line[0].isspace():
                current_iface = line.split(":")[0].strip()
            elif current_iface and "inet " in line:
                match = re.search(r"inet\s+(\d+\.\d+\.\d+\.\d+)", line)
                if match:
                    ip = match.group(1)
                    if ip != "127.0.0.1":
                        interfaces.append({"iface": current_iface, "ip": ip})
    except Exception:
        pass

    if not interfaces:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            s.connect(("8.8.8.8", 80))
            ip = s.getsockname()[0]
            if ip and ip != "127.0.0.1":
                interfaces.append({"iface": "lan", "ip": ip})
        except Exception:
            pass
        finally:
            s.close()

    def priority(item):
        name = item["iface"].lower()
        if name.startswith(("wlan", "ap", "swlan", "softap")):
            return 0
        if name.startswith(("eth", "rndis", "usb")):
            return 1
        if name.startswith("rmnet"):
            return 3
        return 2

    interfaces.sort(key=priority)
    return interfaces


class ThreadedHTTPServer(ThreadingMixIn, HTTPServer):
    daemon_threads = True


class FileShareHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format, *args):
        sys.stderr.write(f"[{self.log_date_time_string()}] {args[0]} - {args[1]}\n")

    def send_json(self, data, status=200):
        body = json.dumps(data).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def send_static(self, filename, content_type):
        filepath = os.path.join(BASE_DIR, filename)
        if not os.path.isfile(filepath):
            self.send_error(404, "Not Found")
            return
        with open(filepath, "rb") as f:
            content = f.read()
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(content)))
        self.end_headers()
        self.wfile.write(content)

    def read_json_body(self, max_bytes=1048576):
        length = int(self.headers.get("Content-Length", 0))
        if length <= 0 or length > max_bytes:
            raise ValueError("Invalid JSON request size")
        raw = self.rfile.read(length)
        return json.loads(raw.decode("utf-8"))

    def _scope_prefix_for(self, ctx, view):
        if ctx["role"] == "owner" and view == "guests":
            return "_guests"
        return ctx["scope_prefix"]

    def _resolve_target(self, ctx, user_path, view="files", allow_empty=True):
        """Translate workspace-relative path to full storage path safely."""
        if ctx["role"] == "owner" and view == "guests":
            cleaned = clean_rel_path(user_path, allow_empty=allow_empty)
            full = join_rel("_guests", cleaned) if cleaned else "_guests"
            return AUTH.scope_path(ctx, full, allow_empty=True, allow_owner_guests=True)
        return AUTH.scope_path(ctx, user_path, allow_empty=allow_empty)

    def _strip_scope(self, ctx, full_path, view="files"):
        """Strip internal workspace prefix so UI only sees relative paths."""
        prefix = self._scope_prefix_for(ctx, view)
        if not prefix:
            return full_path
        if full_path == prefix:
            return ""
        if full_path.startswith(prefix + "/"):
            return full_path[len(prefix) + 1:]
        return full_path

    def _request_rp_origin(self):
        host_hdr = (self.headers.get("X-Forwarded-Host") or self.headers.get("Host") or "localhost").split(",")[0].strip()
        rp_id = host_hdr.split(":")[0]
        origin_hdr = (self.headers.get("Origin") or "").strip()
        if origin_hdr:
            return rp_id, origin_hdr
        proto = (self.headers.get("X-Forwarded-Proto") or ("https" if IS_CLOUD else "http")).split(",")[0].strip()
        return rp_id, f"{proto}://{host_hdr}"

    def _snapshot_before_overwrite(self, ctx, view, target):
        m_scope, m_path = self._meta_scope_for(ctx, view, target)
        scope_pref = f"_guests/{m_scope[len('guest_'):]}" if m_scope.startswith("guest_") else ""
        try:
            FEATURES.snapshot_existing(m_scope, scope_pref, target, m_path)
        except Exception:
            pass

    def _require_auth(self, parsed):
        qs = urllib.parse.parse_qs(parsed.query)
        ctx = AUTH.resolve_context(self.headers, qs)
        if ctx is None:
            self.send_json(
                {
                    "error": "Authentication required",
                    "pin_required": AUTH.is_owner_pin_protected(),
                    "has_recovery_code": AUTH.has_recovery_code(),
                    "allow_guest_spaces": ALLOW_GUEST_SPACES,
                    "has_passkeys": WEBAUTHN.has_passkeys(),
                    "share_password_required": AUTH.is_share_password_locked(self.headers, qs),
                },
                401,
            )
            return None, qs
        return ctx, qs

    def _check_folder_lock(self, ctx, qs, view, user_rel_path, respond=True):
        """Enforce Locked Folders for `files` view. Returns (locked_dir, hint) or (None, '')."""
        if view != "files" or ctx["role"] == "share":
            return None, ""
        tokens = AUTH.extract_folder_tokens(self.headers, qs)
        locked_dir, hint = AUTH.required_locked_ancestor(ctx, user_rel_path, tokens)
        if locked_dir and respond:
            self.send_json(
                {"error": "Folder is locked", "locked_folder": locked_dir, "hint": hint},
                423,
            )
        return locked_dir, hint

    def _save_generated_bytes(self, ctx, view, dir_rel, filename, raw_bytes):
        """Save generated/converted document bytes into workspace and emit live update."""
        safe_name = clean_rel_path(filename, allow_empty=False).rsplit("/", 1)[-1]
        base_dir = clean_rel_path(dir_rel, allow_empty=True)
        rel_out = join_rel(base_dir, safe_name) if base_dir else safe_name
        target = self._resolve_target(ctx, rel_out, view=view, allow_empty=False)
        self._snapshot_before_overwrite(ctx, view, target)
        STORAGE.save_bytes(target, raw_bytes)
        m_scope, m_path = self._meta_scope_for(ctx, view, target)
        FEATURES.log_activity(m_scope, ctx["space_name"], "created doc", m_path)
        FEATURES.events.publish(m_scope, "files_updated", {"action": "doc", "path": m_path})
        return self._strip_scope(ctx, target, view=view), len(raw_bytes)

    def _read_workspace_bytes(self, ctx, qs, view, raw_rel, max_bytes=25 * 1024 * 1024):
        """Read a workspace file into memory safely after folder-lock verification."""
        locked_dir, _ = self._check_folder_lock(ctx, qs, view, raw_rel, respond=True)
        if locked_dir:
            return None, None, None
        target = self._resolve_target(ctx, raw_rel, view=view, allow_empty=False)
        raw = STORAGE.read_bytes(target)
        if raw is None:
            self.send_json({"error": "File not found"}, 404)
            return None, None, None
        if len(raw) > max_bytes:
            self.send_json({"error": f"File exceeds {max_bytes // (1024 * 1024)} MB studio limit"}, 413)
            return None, None, None
        return target, raw, self._strip_scope(ctx, target, view=view)

    def _meta_scope_for(self, ctx, view, full_path):
        """Return (meta_space_key, meta_item_rel_path) for storing stars/reactions/comments."""
        if ctx["role"] == "owner" and view == "guests" and full_path.startswith("_guests/"):
            sub = full_path[len("_guests/"):]
            if "/" in sub:
                slug, inner = sub.split("/", 1)
                return f"guest_{slug}", inner
            return f"guest_{sub}", ""
        if ctx["role"] == "share":
            return "owner", full_path
        return ctx["space_key"], self._strip_scope(ctx, full_path, view=view)

    def _get_workspace_storage_stats(self, ctx):
        if ctx and ctx.get("role") == "guest" and GUEST_QUOTA_MB > 0:
            quota_bytes = GUEST_QUOTA_MB * 1024 * 1024
            try:
                used = STORAGE.get_usage_bytes(ctx["scope_prefix"])
            except Exception:
                used = 0
            pct = round((used / quota_bytes) * 100, 1)
            return {
                "mode": f"Guest Quota ({GUEST_QUOTA_MB} MB)",
                "used": format_size(used),
                "total": format_size(quota_bytes),
                "free": format_size(max(0, quota_bytes - used)),
                "used_bytes": used,
                "quota_bytes": quota_bytes,
                "percent_used": min(100.0, pct),
            }
        return STORAGE.get_stats(quota_bytes=CLOUD_QUOTA_MB * 1024 * 1024)

    def _check_guest_quota(self, ctx, incoming_bytes):
        if ctx.get("role") != "guest" or GUEST_QUOTA_MB <= 0:
            return True
        quota_bytes = GUEST_QUOTA_MB * 1024 * 1024
        used = STORAGE.get_usage_bytes(ctx["scope_prefix"])
        if used + incoming_bytes > quota_bytes:
            self.send_json(
                {"error": f"Guest space quota exceeded (limit: {GUEST_QUOTA_MB} MB)"},
                413,
            )
            return False
        return True

    def _delete_target(self, ctx, raw_path, view="files"):
        target = self._resolve_target(ctx, raw_path, view=view, allow_empty=False)
        if ctx["role"] == "owner" and view == "guests" and target.startswith("_guests/"):
            sub = target[len("_guests/"):]
            if "/" not in sub:
                deleted = AUTH.delete_guest_space(sub)
                return {"permanent": True, "deleted": deleted}
            slug, inner_rel = sub.split("/", 1)
            rec = FEATURES.move_to_trash(f"guest_{slug}", f"_guests/{slug}", target, inner_rel)
            return {"permanent": False, "record": rec}
        rec = FEATURES.move_to_trash(ctx["space_key"], ctx["scope_prefix"], target, raw_path)
        return {"permanent": False, "record": rec}

    def _require_writable(self, ctx):
        if ctx.get("read_only"):
            self.send_json({"error": "Read-only share link cannot modify files"}, 403)
            return False
        return True

    def _require_owner(self, ctx):
        if ctx.get("role") != "owner":
            self.send_json({"error": "Owner permission required"}, 403)
            return False
        return True

    def _serve_file_stream(self, ctx, qs, raw_path, inline=False):
        view = qs.get("view", ["files"])[0]
        locked_dir, hint = self._check_folder_lock(ctx, qs, view, raw_path, respond=False)
        if locked_dir:
            self.send_json({"error": "Folder is locked", "locked_folder": locked_dir, "hint": hint}, 423)
            return
        try:
            target = self._resolve_target(ctx, raw_path, view=view, allow_empty=False)
            if ctx["role"] == "owner" and view == "guests" and target == "_guests":
                raise ValueError("Cannot download root")
        except (ValueError, PermissionError) as err:
            self.send_error(403, str(err))
            return

        range_header = self.headers.get("Range")
        try:
            info = STORAGE.open_download(target, range_header=range_header)
        except Exception as err:
            self.send_error(500, f"Error opening file: {err}")
            return

        if info is None:
            self.send_error(404, "File Not Found")
            return

        fname = os.path.basename(target).replace('"', "")
        disp = "inline" if inline else "attachment"
        should_count = (not inline) and (not range_header or range_header.startswith("bytes=0-"))
        completed = False
        try:
            with info["stream"]:
                self.send_response(info["status"])
                self.send_header("Content-Type", info["content_type"] if inline else "application/octet-stream")
                self.send_header("Content-Disposition", f'{disp}; filename="{fname}"')
                self.send_header("Accept-Ranges", "bytes")
                if info["content_range"]:
                    self.send_header("Content-Range", info["content_range"])
                if info["size"] is not None:
                    self.send_header("Content-Length", str(info["size"]))
                self.end_headers()
                shutil.copyfileobj(info["stream"], self.wfile, 65536)
                completed = True
        except (BrokenPipeError, ConnectionResetError):
            pass

        if completed and should_count:
            meta_scope, meta_path = self._meta_scope_for(ctx, view, target)
            if meta_path:
                actor = ctx["space_name"] if ctx["role"] != "share" else "Share Link"
                FEATURES.increment_download(meta_scope, meta_path, actor=actor)
            if ctx["role"] == "share" and ctx.get("share_info"):
                _, burn_path = AUTH.record_share_download(ctx["share_info"]["token"])
                WEBHOOKS.notify("download", f"⬇️ Share link downloaded: {meta_path}")
                if burn_path:
                    STORAGE.delete_item(burn_path)
                    FEATURES.events.publish("owner", "files_updated", {"action": "burned", "path": burn_path})
                    WEBHOOKS.notify("download", f"💣 Burn-After-Reading deleted: {burn_path}")

    def _stream_zip_pairs(self, file_pairs, zip_filename="termux-drop-files.zip"):
        if not file_pairs:
            self.send_json({"error": "No files found"}, 404)
            return

        fd, tmp_zip = tempfile.mkstemp(prefix="drop_bundle_", suffix=".zip")
        os.close(fd)
        try:
            with zipfile.ZipFile(tmp_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
                for storage_rel, arc_name in file_pairs:
                    dl = STORAGE.open_download(storage_rel)
                    if dl is None:
                        continue
                    with dl["stream"] as src, zf.open(arc_name, "w") as dst:
                        shutil.copyfileobj(src, dst, 65536)

            zip_size = os.stat(tmp_zip).st_size
            self.send_response(200)
            self.send_header("Content-Type", "application/zip")
            self.send_header("Content-Disposition", f'attachment; filename="{zip_filename}"')
            self.send_header("Content-Length", str(zip_size))
            self.end_headers()
            with open(tmp_zip, "rb") as f:
                shutil.copyfileobj(f, self.wfile, 65536)
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            if os.path.exists(tmp_zip):
                os.remove(tmp_zip)

    def _serve_zip(self, ctx, qs, paths_list, view="files"):
        if not paths_list:
            self.send_json({"error": "No items selected"}, 400)
            return
        file_pairs = []
        seen_arc = set()
        try:
            tokens = AUTH.extract_folder_tokens(self.headers, qs)
            for raw in paths_list:
                target = self._resolve_target(ctx, raw, view=view, allow_empty=False)
                for storage_rel, arc_rel in STORAGE.list_recursive_files(target):
                    rel_in_space = self._strip_scope(ctx, storage_rel, view=view)
                    locked_anc, _ = AUTH.required_locked_ancestor(ctx, rel_in_space, tokens) if (view == "files" and ctx["role"] != "share") else (None, "")
                    if locked_anc:
                        continue
                    candidate = arc_rel
                    idx = 1
                    while candidate in seen_arc:
                        root_p, ext_p = os.path.splitext(arc_rel)
                        candidate = f"{root_p}_{idx}{ext_p}"
                        idx += 1
                    seen_arc.add(candidate)
                    file_pairs.append((storage_rel, candidate))
        except (ValueError, PermissionError) as err:
            self.send_json({"error": str(err)}, 403)
            return
        self._stream_zip_pairs(file_pairs, "termux-drop-files.zip")

    def _enrich_items(self, ctx, view, raw_items):
        meta_cache = {}
        locks_map = AUTH.get_locked_folders(ctx["space_key"]) if (view == "files" and ctx["role"] != "share") else {}
        tokens = AUTH.extract_folder_tokens(self.headers, {}) if locks_map else []
        items = []
        for item in raw_items:
            item_copy = dict(item)
            rel_in_space = self._strip_scope(ctx, item["path"], view=view)
            item_copy["path"] = rel_in_space
            if item.get("is_dir") and rel_in_space in locks_map:
                item_copy["locked"] = True
                item_copy["lock_hint"] = locks_map[rel_in_space].get("hint", "")
                item_copy["unlocked"] = any(AUTH.verify_folder_token(ctx["space_key"], rel_in_space, t) for t in tokens)
            else:
                item_copy["locked"] = False
                item_copy["unlocked"] = True
            m_scope, m_path = self._meta_scope_for(ctx, view, item["path"])
            if m_scope not in meta_cache:
                meta_cache[m_scope] = FEATURES.get_item_meta_map(m_scope)
            meta = meta_cache[m_scope].get(m_path, {})
            item_copy["starred"] = bool(meta.get("starred"))
            item_copy["downloads"] = int(meta.get("downloads", 0))
            item_copy["reactions"] = meta.get("reactions", {})
            item_copy["comments"] = meta.get("comments", [])
            items.append(item_copy)
        return items

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        qs = urllib.parse.parse_qs(parsed.query)

        if path == "/health":
            self.send_json({"status": "ok", "storage": STORAGE.mode_label})
            return

        if path in ("/", "/index.html"):
            self.send_static("index.html", "text/html; charset=utf-8")
            return
        if path == "/styles.css":
            self.send_static("styles.css", "text/css; charset=utf-8")
            return
        if path == "/app.js":
            self.send_static("app.js", "application/javascript; charset=utf-8")
            return
        if path == "/qr.js":
            self.send_static("qr.js", "application/javascript; charset=utf-8")
            return
        if path == "/crypto.js":
            self.send_static("crypto.js", "application/javascript; charset=utf-8")
            return
        if path == "/p2p.js":
            self.send_static("p2p.js", "application/javascript; charset=utf-8")
            return
        if path == "/extras.js":
            self.send_static("extras.js", "application/javascript; charset=utf-8")
            return
        if path == "/docstudio.js":
            self.send_static("docstudio.js", "application/javascript; charset=utf-8")
            return
        if path == "/manual.js":
            self.send_static("manual.js", "application/javascript; charset=utf-8")
            return
        if path == "/manifest.webmanifest":
            self.send_static("manifest.webmanifest", "application/manifest+json; charset=utf-8")
            return
        if path == "/icon.svg":
            self.send_static("icon.svg", "image/svg+xml")
            return
        if path == "/sw.js":
            self.send_static("sw.js", "application/javascript; charset=utf-8")
            return

        if path == "/api/session":
            ctx = AUTH.resolve_context(self.headers, qs)
            if ctx is None:
                self.send_json({
                    "authorized": False,
                    "pin_required": AUTH.is_owner_pin_protected(),
                    "has_recovery_code": AUTH.has_recovery_code(),
                    "allow_guest_spaces": ALLOW_GUEST_SPACES,
                    "has_passkeys": WEBAUTHN.has_passkeys(),
                    "share_password_required": AUTH.is_share_password_locked(self.headers, qs),
                    "storage": self._get_workspace_storage_stats(None),
                })
                return
            self.send_json({
                "authorized": True,
                "role": ctx["role"],
                "read_only": ctx["read_only"],
                "space_name": ctx["space_name"],
                "pin_required": AUTH.is_owner_pin_protected(),
                "has_recovery_code": AUTH.has_recovery_code(),
                "allow_guest_spaces": ALLOW_GUEST_SPACES,
                "has_passkeys": WEBAUTHN.has_passkeys(),
                "share_info": ctx["share_info"],
                "storage": self._get_workspace_storage_stats(ctx),
            })
            return

        if path == "/api/p2p/poll":
            code = qs.get("code", [""])[0]
            role = qs.get("role", [""])[0]
            since = int(qs.get("since", ["0"])[0] or 0)
            try:
                msgs, nxt = FEATURES.p2p.poll_signals(code, role, since)
                if msgs is None:
                    self.send_json({"error": "Room not found or expired"}, 404)
                else:
                    self.send_json({"messages": msgs, "next": nxt})
            except ValueError as err:
                self.send_json({"error": str(err)}, 400)
            return

        ctx, qs = self._require_auth(parsed)
        if ctx is None:
            return

        if path == "/api/events":
            sub_key = "owner" if ctx["role"] == "share" else ctx["space_key"]
            q_sub = FEATURES.events.subscribe(sub_key)
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("X-Accel-Buffering", "no")
            self.send_header("Connection", "close")
            self.end_headers()
            try:
                self.wfile.write(b"event: connected\ndata: {}\n\n")
                self.wfile.flush()
                while True:
                    try:
                        ev = q_sub.get(timeout=20)
                        line = f"event: {ev['type']}\ndata: {json.dumps(ev)}\n\n".encode("utf-8")
                        self.wfile.write(line)
                        self.wfile.flush()
                    except queue.Empty:
                        self.wfile.write(b": keepalive\n\n")
                        self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, OSError):
                pass
            finally:
                FEATURES.events.unsubscribe(sub_key, q_sub)
            return

        if path == "/api/files":
            view = qs.get("view", ["files"])[0]
            if view == "guests" and ctx["role"] != "owner":
                self.send_json({"error": "Owner permission required"}, 403)
                return

            req_dir = qs.get("dir", [""])[0]
            if req_dir:
                locked_dir, _ = self._check_folder_lock(ctx, qs, view, req_dir, respond=True)
                if locked_dir:
                    return
            try:
                if ctx["role"] == "share" and ctx["share_info"]["type"] == "file":
                    target_file = ctx["share_info"]["path"]
                    parent_dir = target_file.rsplit("/", 1)[0] if "/" in target_file else ""
                    fname = target_file.rsplit("/", 1)[-1]
                    entries = STORAGE.list_dir(parent_dir, include_reserved=True)
                    matched = [e for e in entries if e["name"] == fname and not e["is_dir"]]
                    meta_map = FEATURES.get_item_meta_map("owner")
                    for m in matched:
                        meta = meta_map.get(target_file, {})
                        m["path"] = fname
                        m["starred"] = bool(meta.get("starred"))
                        m["downloads"] = int(meta.get("downloads", 0))
                        m["reactions"] = meta.get("reactions", {})
                        m["comments"] = meta.get("comments", [])
                    items = matched
                    clean_dir = ""
                else:
                    target_dir = self._resolve_target(ctx, req_dir, view=view, allow_empty=True)
                    include_res = (ctx["role"] in ("guest", "share")) or (view == "guests")
                    raw_items = STORAGE.list_dir(target_dir, include_reserved=include_res)
                    items = self._enrich_items(ctx, view, raw_items)
                    clean_dir = clean_rel_path(req_dir)
            except (ValueError, PermissionError) as err:
                self.send_json({"error": str(err)}, 403)
                return
            except Exception as err:
                self.send_json({"error": str(err)}, 500)
                return

            local_urls = [
                {"iface": item["iface"], "url": f"http://{item['ip']}:{PORT}"}
                for item in get_network_interfaces()
                if not item["iface"].lower().startswith("rmnet")
            ]

            self.send_json({
                "dir": clean_dir,
                "view": view,
                "role": ctx["role"],
                "read_only": ctx["read_only"],
                "space_name": ctx["space_name"],
                "files": items,
                "storage": self._get_workspace_storage_stats(ctx),
                "local_urls": local_urls,
            })
            return

        if path == "/api/search":
            view = qs.get("view", ["files"])[0]
            q = qs.get("q", [""])[0].strip()
            include_content = qs.get("content", ["0"])[0] == "1"
            if view == "guests" and ctx["role"] != "owner":
                self.send_json({"error": "Owner permission required"}, 403)
                return
            if not q:
                self.send_json({"files": [], "query": ""})
                return
            try:
                base_prefix = self._scope_prefix_for(ctx, view)
                include_res = (ctx["role"] in ("guest", "share")) or (view == "guests")
                raw_matches = STORAGE.search_items(base_prefix, q, include_reserved=include_res)
                by_path = {m["path"]: m for m in raw_matches}
                if include_content:
                    for cm in search_content(STORAGE, base_prefix, q, include_reserved=include_res):
                        if cm["path"] in by_path:
                            by_path[cm["path"]]["snippet"] = cm["snippet"]
                        else:
                            by_path[cm["path"]] = cm
                items = self._enrich_items(ctx, view, list(by_path.values()))
                if view == "files" and ctx["role"] != "share":
                    tokens = AUTH.extract_folder_tokens(self.headers, qs)
                    items = [
                        it for it in items
                        if AUTH.required_locked_ancestor(ctx, it["path"], tokens)[0] is None
                        or AUTH.required_locked_ancestor(ctx, it["path"], tokens)[0] == it["path"]
                    ]
                self.send_json({"files": items, "query": q})
            except Exception as err:
                self.send_json({"error": str(err)}, 500)
            return

        if path == "/api/backup":
            if ctx["role"] == "share":
                self.send_json({"error": "Not available on share link"}, 403)
                return
            try:
                include_res = ctx["role"] == "guest"
                stats = STORAGE.walk_file_stats(ctx["scope_prefix"], include_reserved=include_res)
                tokens = AUTH.extract_folder_tokens(self.headers, qs)
                pairs = []
                for rel_path, _ in stats:
                    arc = self._strip_scope(ctx, rel_path, view="files")
                    if AUTH.required_locked_ancestor(ctx, arc, tokens)[0] is None:
                        pairs.append((rel_path, arc))
                self._stream_zip_pairs(pairs, "termux-drop-backup.zip")
            except Exception as err:
                self.send_json({"error": str(err)}, 500)
            return

        if path.startswith("/download/"):
            raw_rel = urllib.parse.unquote(path[len("/download/"):])
            inline = qs.get("inline", ["0"])[0] == "1"
            self._serve_file_stream(ctx, qs, raw_rel, inline=inline)
            return

        if path.startswith("/preview/"):
            raw_rel = urllib.parse.unquote(path[len("/preview/"):])
            self._serve_file_stream(ctx, qs, raw_rel, inline=True)
            return

        if path == "/api/zip":
            view = qs.get("view", ["files"])[0]
            paths_list = qs.get("path", [])
            self._serve_zip(ctx, qs, paths_list, view=view)
            return

        if path == "/api/shares":
            if not self._require_owner(ctx):
                return
            self.send_json({"shares": AUTH.list_shares()})
            return

        if path == "/api/guests":
            if not self._require_owner(ctx):
                return
            self.send_json({"guests": AUTH.list_guest_spaces()})
            return

        if path == "/api/doc/meta":
            view = qs.get("view", ["files"])[0]
            raw_rel = qs.get("path", [""])[0]
            try:
                target, raw, rel_clean = self._read_workspace_bytes(ctx, qs, view, raw_rel)
                if raw is None:
                    return
                meta = doc_tools.inspect_metadata(os.path.basename(target), raw)
                self.send_json({"path": rel_clean, "size": len(raw), "meta": meta})
            except (ValueError, PermissionError) as err:
                self.send_json({"error": str(err)}, 400)
            except Exception as err:
                self.send_json({"error": str(err)}, 500)
            return

        if path == "/api/doc/pdf-info":
            view = qs.get("view", ["files"])[0]
            raw_rel = qs.get("path", [""])[0]
            try:
                target, raw, rel_clean = self._read_workspace_bytes(ctx, qs, view, raw_rel)
                if raw is None:
                    return
                info = doc_tools.get_pdf_info(raw)
                self.send_json({"path": rel_clean, **info})
            except (ValueError, PermissionError) as err:
                self.send_json({"error": str(err)}, 400)
            except Exception as err:
                self.send_json({"error": str(err)}, 500)
            return

        if path == "/api/notes":
            if ctx["role"] == "share":
                self.send_json({"notes": []})
                return
            self.send_json({"notes": FEATURES.list_notes(ctx["space_key"])})
            return

        if path == "/api/trash":
            if ctx["role"] == "share":
                self.send_json({"items": []})
                return
            self.send_json({"items": FEATURES.list_trash(ctx["space_key"])})
            return

        if path == "/api/analytics":
            if ctx["role"] == "share":
                self.send_json({"breakdown": None, "activity": []})
                return
            include_res = ctx["role"] == "guest"
            breakdown = FEATURES.compute_breakdown(ctx["scope_prefix"], include_reserved=include_res)
            activity = FEATURES.get_activity(ctx["space_key"])
            self.send_json({"breakdown": breakdown, "activity": activity})
            return

        if path == "/api/versions":
            view = qs.get("view", ["files"])[0]
            raw_rel = qs.get("path", [""])[0]
            try:
                target = self._resolve_target(ctx, raw_rel, view=view, allow_empty=False)
                m_scope, m_path = self._meta_scope_for(ctx, view, target)
                self.send_json({"versions": FEATURES.list_versions(m_scope, m_path)})
            except (ValueError, PermissionError) as err:
                self.send_json({"error": str(err)}, 400)
            return

        if path == "/api/versions/download":
            view = qs.get("view", ["files"])[0]
            raw_rel = qs.get("path", [""])[0]
            ver_id = qs.get("id", [""])[0]
            try:
                target = self._resolve_target(ctx, raw_rel, view=view, allow_empty=False)
                m_scope, m_path = self._meta_scope_for(ctx, view, target)
                ver = FEATURES.get_version(m_scope, m_path, ver_id)
                if not ver:
                    self.send_error(404, "Version not found")
                    return
                info = STORAGE.open_download(ver["version_path"])
                if not info:
                    self.send_error(404, "Version file missing")
                    return
                fname = os.path.basename(m_path).replace('"', "")
                with info["stream"]:
                    self.send_response(200)
                    self.send_header("Content-Type", "application/octet-stream")
                    self.send_header("Content-Disposition", f'attachment; filename="v_{ver_id}_{fname}"')
                    if info["size"] is not None:
                        self.send_header("Content-Length", str(info["size"]))
                    self.end_headers()
                    shutil.copyfileobj(info["stream"], self.wfile, 65536)
            except Exception as err:
                self.send_error(400, str(err))
            return

        if path == "/api/webhooks":
            if not self._require_owner(ctx):
                return
            self.send_json({"config": WEBHOOKS.get_config()})
            return

        if path == "/api/webauthn/passkeys":
            if not self._require_owner(ctx):
                return
            self.send_json({"passkeys": WEBAUTHN.list_passkeys()})
            return

        self.send_error(404, "Not Found")

    def do_PUT(self):
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path != "/api/upload-raw":
            self.send_error(404)
            return

        ctx, qs = self._require_auth(parsed)
        if ctx is None or not self._require_writable(ctx):
            return

        view = qs.get("view", ["files"])[0]
        raw_path = qs.get("path", [""])[0]
        if self._check_folder_lock(ctx, qs, view, raw_path, respond=True)[0]:
            return
        try:
            target = self._resolve_target(ctx, raw_path, view=view, allow_empty=False)
            content_length = int(self.headers.get("Content-Length", -1))
            if content_length < 0:
                raise ValueError("Content-Length header required")
            if not self._check_guest_quota(ctx, content_length):
                return
            self._snapshot_before_overwrite(ctx, view, target)
            STORAGE.save_stream(target, self.rfile, content_length)
            rel_saved = self._strip_scope(ctx, target, view=view)
            m_scope, m_path = self._meta_scope_for(ctx, view, target)
            FEATURES.log_activity(m_scope, ctx["space_name"], "uploaded", m_path)
            FEATURES.events.publish(m_scope, "files_updated", {"action": "upload", "path": m_path})
            WEBHOOKS.notify("upload", f"⬆️ {ctx['space_name']} uploaded: {m_path} ({format_size(content_length)})")
            self.send_json({"status": "ok", "saved": rel_saved})
        except (ValueError, PermissionError) as err:
            self.send_json({"error": str(err)}, 400)
        except Exception as err:
            self.send_json({"error": str(err)}, 500)

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path == "/api/p2p/create":
            try:
                code = FEATURES.p2p.create_room()
                self.send_json({"status": "ok", "code": code})
            except Exception as err:
                self.send_json({"error": str(err)}, 500)
            return

        if path == "/api/p2p/signal":
            try:
                body = self.read_json_body()
                FEATURES.p2p.post_signal(body.get("code", ""), body.get("target", ""), body.get("msg"))
                self.send_json({"status": "ok"})
            except KeyError as err:
                self.send_json({"error": str(err)}, 404)
            except ValueError as err:
                self.send_json({"error": str(err)}, 400)
            return

        if path == "/api/webauthn/login-options":
            if not WEBAUTHN.has_passkeys():
                self.send_json({"error": "No passkeys registered"}, 404)
                return
            rp_id, _ = self._request_rp_origin()
            self.send_json(WEBAUTHN.begin_login(rp_id))
            return

        if path == "/api/webauthn/login-verify":
            try:
                body = self.read_json_body()
                rp_id, origin = self._request_rp_origin()
                token = WEBAUTHN.finish_login(rp_id, origin, body)
                self.send_json({"status": "ok", "token": token})
            except PermissionError as err:
                self.send_json({"error": str(err)}, 403)
            except Exception as err:
                self.send_json({"error": str(err)}, 400)
            return

        if path == "/api/auth/recover":
            try:
                body = self.read_json_body()
                AUTH.verify_and_reset_owner_pin(
                    body.get("recovery_code", ""),
                    body.get("new_pin", ""),
                )
                self.send_json({"status": "ok"})
            except PermissionError as err:
                self.send_json({"error": str(err)}, 403)
            except ValueError as err:
                self.send_json({"error": str(err)}, 400)
            except Exception as err:
                self.send_json({"error": str(err)}, 500)
            return

        if path == "/api/guest/auth":
            try:
                body = self.read_json_body()
                res = AUTH.open_or_create_guest_space(body.get("space", ""), body.get("pin", ""))
                if res.get("created"):
                    WEBHOOKS.notify("guest", f"👥 New Guest Space created: {res['space']}")
                self.send_json({"status": "ok", **res})
            except PermissionError as err:
                self.send_json({"error": str(err)}, 403)
            except ValueError as err:
                self.send_json({"error": str(err)}, 400)
            except Exception as err:
                self.send_json({"error": str(err)}, 500)
            return

        ctx, qs = self._require_auth(parsed)
        if ctx is None:
            return

        if path == "/api/zip":
            try:
                body = self.read_json_body()
                self._serve_zip(ctx, qs, body.get("paths", []), view=body.get("view", "files"))
            except Exception as err:
                self.send_json({"error": str(err)}, 400)
            return

        if path == "/api/upload-sign":
            if not self._require_writable(ctx):
                return
            try:
                body = self.read_json_body()
                view = body.get("view", "files")
                raw_path = body.get("path", "")
                if self._check_folder_lock(ctx, qs, view, raw_path, respond=True)[0]:
                    return
                size = int(body.get("size", 0) or 0)
                target = self._resolve_target(ctx, raw_path, view=view, allow_empty=False)
                if not self._check_guest_quota(ctx, size):
                    return
                self._snapshot_before_overwrite(ctx, view, target)
                signed = STORAGE.create_signed_upload_url(target)
                if not signed:
                    self.send_json({"direct": False})
                else:
                    self.send_json({"direct": True, "url": signed["url"], "token": signed["token"], "path": self._strip_scope(ctx, target, view=view)})
            except (ValueError, PermissionError) as err:
                self.send_json({"error": str(err)}, 400)
            except Exception as err:
                self.send_json({"error": str(err)}, 500)
            return

        if path == "/api/upload-complete":
            if not self._require_writable(ctx):
                return
            try:
                body = self.read_json_body()
                view = body.get("view", "files")
                raw_path = body.get("path", "")
                target = self._resolve_target(ctx, raw_path, view=view, allow_empty=False)
                if hasattr(STORAGE, "invalidate_cache"):
                    STORAGE.invalidate_cache()
                m_scope, m_path = self._meta_scope_for(ctx, view, target)
                FEATURES.log_activity(m_scope, ctx["space_name"], "uploaded", m_path)
                FEATURES.events.publish(m_scope, "files_updated", {"action": "upload", "path": m_path})
                WEBHOOKS.notify("upload", f"⬆️ {ctx['space_name']} uploaded: {m_path}")
                self.send_json({"status": "ok"})
            except Exception as err:
                self.send_json({"error": str(err)}, 400)
            return

        if path == "/api/upload":
            if not self._require_writable(ctx):
                return
            view = qs.get("view", ["files"])[0]
            rel_dir = qs.get("dir", [""])[0]
            if self._check_folder_lock(ctx, qs, view, rel_dir, respond=True)[0]:
                return
            content_type = self.headers.get("Content-Type", "")
            if not content_type.startswith("multipart/form-data"):
                self.send_json({"error": "Expected multipart/form-data"}, 400)
                return
            try:
                boundary = content_type.split("boundary=")[1].strip().encode()
                content_length = int(self.headers.get("Content-Length", 0))
                if not self._check_guest_quota(ctx, content_length):
                    return
                body = self.rfile.read(content_length)
                parts = body.split(b"--" + boundary)
                saved = []
                for part in parts:
                    if b'filename="' in part:
                        headers_part, file_data = part.split(b"\r\n\r\n", 1)
                        if file_data.endswith(b"\r\n"):
                            file_data = file_data[:-2]
                        headers_str = headers_part.decode("utf-8", errors="ignore")
                        for line in headers_str.split("\r\n"):
                            if "filename=" in line:
                                fn = os.path.basename(line.split('filename="')[1].split('"')[0])
                                if fn:
                                    rel_file = join_rel(rel_dir, fn)
                                    target = self._resolve_target(ctx, rel_file, view=view, allow_empty=False)
                                    self._snapshot_before_overwrite(ctx, view, target)
                                    STORAGE.save_bytes(target, file_data)
                                    saved.append(self._strip_scope(ctx, target, view=view))
                if saved:
                    FEATURES.events.publish(ctx["space_key"], "files_updated", {"action": "upload"})
                self.send_json({"status": "ok", "saved": saved})
            except Exception as err:
                self.send_json({"error": f"Upload failed: {err}"}, 500)
            return

        if path == "/api/meta/react":
            try:
                body = self.read_json_body()
                view = body.get("view", "files")
                if self._check_folder_lock(ctx, qs, view, body.get("path", ""), respond=True)[0]:
                    return
                target = self._resolve_target(ctx, body.get("path", ""), view=view, allow_empty=False)
                m_scope, m_path = self._meta_scope_for(ctx, view, target)
                reacts = FEATURES.add_reaction(m_scope, m_path, body.get("emoji", ""), actor=ctx["space_name"])
                self.send_json({"status": "ok", "reactions": reacts})
            except ValueError as err:
                self.send_json({"error": str(err)}, 400)
            except PermissionError as err:
                self.send_json({"error": str(err)}, 403)
            return

        if path == "/api/meta/comment":
            try:
                body = self.read_json_body()
                view = body.get("view", "files")
                if self._check_folder_lock(ctx, qs, view, body.get("path", ""), respond=True)[0]:
                    return
                target = self._resolve_target(ctx, body.get("path", ""), view=view, allow_empty=False)
                m_scope, m_path = self._meta_scope_for(ctx, view, target)
                author = body.get("author") or ctx["space_name"]
                comment = FEATURES.add_comment(m_scope, m_path, author, body.get("text", ""))
                self.send_json({"status": "ok", "comment": comment})
            except ValueError as err:
                self.send_json({"error": str(err)}, 400)
            except PermissionError as err:
                self.send_json({"error": str(err)}, 403)
            return

        if path == "/api/room/party":
            try:
                body = self.read_json_body()
                sub_key = "owner" if ctx["role"] == "share" else ctx["space_key"]
                FEATURES.events.publish(sub_key, "party_sync", {
                    "path": body.get("path", ""),
                    "action": body.get("action", "play"),
                    "time": float(body.get("time", 0) or 0),
                    "sender": body.get("sender", ""),
                })
                self.send_json({"status": "ok"})
            except Exception as err:
                self.send_json({"error": str(err)}, 400)
            return

        if path == "/api/room/draw":
            try:
                body = self.read_json_body()
                sub_key = "owner" if ctx["role"] == "share" else ctx["space_key"]
                FEATURES.events.publish(sub_key, "draw_stroke", {
                    "room": body.get("room", "whiteboard"),
                    "strokes": body.get("strokes", []),
                    "clear": bool(body.get("clear", False)),
                    "sender": body.get("sender", ""),
                })
                self.send_json({"status": "ok"})
            except Exception as err:
                self.send_json({"error": str(err)}, 400)
            return

        if path == "/api/folder/unlock":
            try:
                body = self.read_json_body()
                if ctx["role"] == "share":
                    raise PermissionError("Folder unlock is not available on share links")
                token = AUTH.unlock_folder(ctx["space_key"], body.get("path", ""), body.get("pin", ""))
                self.send_json({"status": "ok", "folder": clean_rel_path(body.get("path", "")), "token": token})
            except PermissionError as err:
                self.send_json({"error": str(err)}, 403)
            except ValueError as err:
                self.send_json({"error": str(err)}, 400)
            return

        if path == "/api/folder/recover-lock":
            try:
                body = self.read_json_body()
                if ctx["role"] == "share":
                    raise PermissionError("Not available on share links")
                res = AUTH.recover_folder_lock(
                    ctx,
                    body.get("path", ""),
                    owner_pin=body.get("owner_pin", ""),
                    recovery_code=body.get("recovery_code", ""),
                    remove_lock=bool(body.get("remove_lock", False)),
                    new_pin=body.get("new_pin", ""),
                )
                self.send_json({"status": "ok", "folder": clean_rel_path(body.get("path", "")), **res})
            except PermissionError as err:
                self.send_json({"error": str(err)}, 403)
            except ValueError as err:
                self.send_json({"error": str(err)}, 400)
            return

        if not self._require_writable(ctx):
            return

        if path == "/api/mkdir":
            try:
                body = self.read_json_body()
                view = body.get("view", "files")
                if self._check_folder_lock(ctx, qs, view, body.get("path", ""), respond=True)[0]:
                    return
                target = self._resolve_target(ctx, body.get("path", ""), view=view, allow_empty=False)
                STORAGE.create_folder(target)
                m_scope, m_path = self._meta_scope_for(ctx, view, target)
                FEATURES.log_activity(m_scope, ctx["space_name"], "created folder", m_path)
                FEATURES.events.publish(m_scope, "files_updated", {"action": "mkdir", "path": m_path})
                self.send_json({"status": "ok", "path": self._strip_scope(ctx, target, view=view)})
            except (ValueError, PermissionError) as err:
                self.send_json({"error": str(err)}, 400)
            except Exception as err:
                self.send_json({"error": str(err)}, 500)
            return

        if path == "/api/move":
            try:
                body = self.read_json_body()
                view = body.get("view", "files")
                qs_local = urllib.parse.parse_qs(parsed.query)
                if self._check_folder_lock(ctx, qs_local, view, body.get("src", ""), respond=True)[0]:
                    return
                if self._check_folder_lock(ctx, qs_local, view, body.get("dst", ""), respond=True)[0]:
                    return
                src = self._resolve_target(ctx, body.get("src", ""), view=view, allow_empty=False)
                dst = self._resolve_target(ctx, body.get("dst", ""), view=view, allow_empty=False)
                STORAGE.move_item(src, dst)
                m_scope, m_src = self._meta_scope_for(ctx, view, src)
                _, m_dst = self._meta_scope_for(ctx, view, dst)
                FEATURES.rename_meta(m_scope, m_src, m_dst)
                FEATURES.log_activity(m_scope, ctx["space_name"], "moved/renamed", f"{m_src} -> {m_dst}")
                FEATURES.events.publish(m_scope, "files_updated", {"action": "move"})
                self.send_json({"status": "ok"})
            except FileNotFoundError as err:
                self.send_json({"error": str(err)}, 404)
            except FileExistsError as err:
                self.send_json({"error": str(err)}, 409)
            except (ValueError, PermissionError) as err:
                self.send_json({"error": str(err)}, 400)
            except Exception as err:
                self.send_json({"error": str(err)}, 500)
            return

        if path == "/api/delete-batch":
            try:
                body = self.read_json_body()
                view = body.get("view", "files")
                qs_local = urllib.parse.parse_qs(parsed.query)
                for p in body.get("paths", []):
                    if self._check_folder_lock(ctx, qs_local, view, p, respond=True)[0]:
                        return
                deleted = []
                trashed = []
                for p in body.get("paths", []):
                    res = self._delete_target(ctx, p, view=view)
                    if res.get("permanent"):
                        if res.get("deleted"):
                            deleted.append(p)
                    elif res.get("record"):
                        deleted.append(p)
                        trashed.append(res["record"])
                self.send_json({"status": "ok", "deleted": deleted, "trashed": trashed})
            except (ValueError, PermissionError) as err:
                self.send_json({"error": str(err)}, 400)
            except Exception as err:
                self.send_json({"error": str(err)}, 500)
            return

        if path == "/api/notes":
            try:
                body = self.read_json_body()
                note = FEATURES.add_note(ctx["space_key"], body.get("text", ""))
                self.send_json({"status": "ok", "note": note})
            except ValueError as err:
                self.send_json({"error": str(err)}, 400)
            except Exception as err:
                self.send_json({"error": str(err)}, 500)
            return

        if path == "/api/trash/restore":
            try:
                body = self.read_json_body()
                restored = FEATURES.restore_item(ctx["space_key"], body.get("id", ""))
                if not restored:
                    self.send_json({"error": "Trash item not found"}, 404)
                else:
                    self.send_json({"status": "ok", "restored": restored})
            except Exception as err:
                self.send_json({"error": str(err)}, 500)
            return

        if path == "/api/trash/empty":
            try:
                FEATURES.empty_trash(ctx["space_key"], ctx["scope_prefix"])
                self.send_json({"status": "ok"})
            except Exception as err:
                self.send_json({"error": str(err)}, 500)
            return

        if path == "/api/meta/star":
            try:
                body = self.read_json_body()
                view = body.get("view", "files")
                if self._check_folder_lock(ctx, qs, view, body.get("path", ""), respond=True)[0]:
                    return
                target = self._resolve_target(ctx, body.get("path", ""), view=view, allow_empty=False)
                m_scope, m_path = self._meta_scope_for(ctx, view, target)
                starred = FEATURES.toggle_star(m_scope, m_path, actor=ctx["space_name"])
                self.send_json({"status": "ok", "starred": starred})
            except (ValueError, PermissionError) as err:
                self.send_json({"error": str(err)}, 400)
            return

        if path == "/api/versions/restore":
            try:
                body = self.read_json_body()
                view = body.get("view", "files")
                raw_rel = body.get("path", "")
                ver_id = body.get("id", "")
                target = self._resolve_target(ctx, raw_rel, view=view, allow_empty=False)
                m_scope, m_path = self._meta_scope_for(ctx, view, target)
                scope_pref = f"_guests/{m_scope[len('guest_'):]}" if m_scope.startswith("guest_") else ""
                ver = FEATURES.restore_version(m_scope, scope_pref, target, m_path, ver_id)
                if not ver:
                    self.send_json({"error": "Version not found"}, 404)
                else:
                    FEATURES.log_activity(m_scope, ctx["space_name"], "restored version of", m_path)
                    self.send_json({"status": "ok", "version": ver})
            except Exception as err:
                self.send_json({"error": str(err)}, 400)
            return

        if path == "/api/webhooks":
            if not self._require_owner(ctx):
                return
            try:
                cfg = WEBHOOKS.save_config(self.read_json_body())
                self.send_json({"status": "ok", "config": cfg})
            except Exception as err:
                self.send_json({"error": str(err)}, 400)
            return

        if path == "/api/webhooks/test":
            if not self._require_owner(ctx):
                return
            WEBHOOKS.notify("test", "🔔 Termux Drop webhook test alert!", force=True)
            self.send_json({"status": "ok"})
            return

        if path == "/api/webauthn/register-options":
            if not self._require_owner(ctx):
                return
            rp_id, _ = self._request_rp_origin()
            self.send_json(WEBAUTHN.begin_register(rp_id))
            return

        if path == "/api/webauthn/register-verify":
            if not self._require_owner(ctx):
                return
            try:
                body = self.read_json_body()
                rp_id, origin = self._request_rp_origin()
                pk = WEBAUTHN.finish_register(rp_id, origin, body)
                self.send_json({"status": "ok", "passkey": pk})
            except Exception as err:
                self.send_json({"error": str(err)}, 400)
            return

        if path == "/api/shares":
            if not self._require_owner(ctx):
                return
            try:
                body = self.read_json_body()
                rec = AUTH.create_share(
                    target_path=body.get("path", ""),
                    share_type=body.get("type", "file"),
                    ttl_hours=float(body.get("ttl_hours", 0) or 0),
                    label=body.get("label", ""),
                    alias=body.get("alias", ""),
                    password=body.get("password", ""),
                    max_downloads=int(body.get("max_downloads", 0) or 0),
                    burn_file=bool(body.get("burn_file", False)),
                )
                self.send_json({"status": "ok", "share": rec})
            except (ValueError, PermissionError) as err:
                self.send_json({"error": str(err)}, 400)
            except Exception as err:
                self.send_json({"error": str(err)}, 500)
            return

        if path == "/api/recovery/generate":
            if not self._require_owner(ctx):
                return
            code = AUTH.generate_recovery_code()
            self.send_json({"status": "ok", "recovery_code": code})
            return

        if path == "/api/guests/reset-pin":
            if not self._require_owner(ctx):
                return
            try:
                body = self.read_json_body()
                AUTH.reset_guest_pin(body.get("slug", ""), body.get("new_pin", ""))
                self.send_json({"status": "ok"})
            except ValueError as err:
                self.send_json({"error": str(err)}, 400)
            return

        if path == "/api/folder/lock":
            try:
                body = self.read_json_body()
                target = self._resolve_target(ctx, body.get("path", ""), view="files", allow_empty=False)
                if not STORAGE.is_dir(target):
                    raise ValueError("Selected path is not a folder")
                res = AUTH.lock_folder(ctx["space_key"], body.get("path", ""), body.get("pin", ""), hint=body.get("hint", ""))
                self.send_json({"status": "ok", **res})
            except (ValueError, PermissionError) as err:
                self.send_json({"error": str(err)}, 400)
            except Exception as err:
                self.send_json({"error": str(err)}, 500)
            return

        if path == "/api/folder/remove-lock":
            try:
                body = self.read_json_body()
                removed = AUTH.remove_folder_lock(ctx["space_key"], body.get("path", ""), body.get("pin", ""))
                self.send_json({"status": "ok", "removed": removed})
            except PermissionError as err:
                self.send_json({"error": str(err)}, 403)
            except ValueError as err:
                self.send_json({"error": str(err)}, 400)
            return

        if path == "/api/doc/strip-meta":
            try:
                body = self.read_json_body()
                view = body.get("view", "files")
                qs_local = urllib.parse.parse_qs(parsed.query)
                target, raw, rel_clean = self._read_workspace_bytes(ctx, qs_local, view, body.get("path", ""))
                if raw is None:
                    return
                cleaned = doc_tools.strip_metadata(os.path.basename(target), raw)
                dir_rel = rel_clean.rsplit("/", 1)[0] if "/" in rel_clean else ""
                orig_name = rel_clean.rsplit("/", 1)[-1]
                out_name = body.get("out_name") or (orig_name if body.get("overwrite") else f"clean_{orig_name}")
                saved_path, saved_size = self._save_generated_bytes(ctx, view, dir_rel, out_name, cleaned)
                new_meta = doc_tools.inspect_metadata(out_name, cleaned)
                self.send_json({"status": "ok", "path": saved_path, "size": saved_size, "meta": new_meta})
            except (ValueError, PermissionError) as err:
                self.send_json({"error": str(err)}, 400)
            except Exception as err:
                self.send_json({"error": str(err)}, 500)
            return

        if path == "/api/doc/pdf-edit":
            try:
                body = self.read_json_body()
                view = body.get("view", "files")
                qs_local = urllib.parse.parse_qs(parsed.query)
                target, raw, rel_clean = self._read_workspace_bytes(ctx, qs_local, view, body.get("path", ""))
                if raw is None:
                    return
                edited = doc_tools.edit_pdf(
                    raw,
                    keep_pages=body.get("keep_pages"),
                    rotate_all=int(body.get("rotate_all", 0) or 0),
                    page_rotations=body.get("page_rotations") or {},
                    watermark=body.get("watermark", ""),
                )
                dir_rel = rel_clean.rsplit("/", 1)[0] if "/" in rel_clean else ""
                orig_name = rel_clean.rsplit("/", 1)[-1]
                stem = orig_name[:-4] if orig_name.lower().endswith(".pdf") else orig_name
                out_name = body.get("out_name") or (orig_name if body.get("overwrite") else f"{stem}_edited.pdf")
                if not out_name.lower().endswith(".pdf"):
                    out_name += ".pdf"
                saved_path, saved_size = self._save_generated_bytes(ctx, view, dir_rel, out_name, edited)
                self.send_json({"status": "ok", "path": saved_path, "size": saved_size})
            except (ValueError, PermissionError) as err:
                self.send_json({"error": str(err)}, 400)
            except Exception as err:
                self.send_json({"error": str(err)}, 500)
            return

        if path == "/api/doc/pdf-merge":
            try:
                body = self.read_json_body()
                view = body.get("view", "files")
                qs_local = urllib.parse.parse_qs(parsed.query)
                paths_list = body.get("paths") or []
                if len(paths_list) < 2:
                    raise ValueError("Select at least 2 PDF files to merge")
                blobs = []
                first_dir = ""
                for idx, rel in enumerate(paths_list):
                    _, raw, rel_clean = self._read_workspace_bytes(ctx, qs_local, view, rel)
                    if raw is None:
                        return
                    if idx == 0:
                        first_dir = rel_clean.rsplit("/", 1)[0] if "/" in rel_clean else ""
                    blobs.append(raw)
                merged = doc_tools.merge_pdfs(blobs)
                dir_rel = body.get("dir", first_dir)
                out_name = body.get("out_name") or "merged_document.pdf"
                if not out_name.lower().endswith(".pdf"):
                    out_name += ".pdf"
                saved_path, saved_size = self._save_generated_bytes(ctx, view, dir_rel, out_name, merged)
                self.send_json({"status": "ok", "path": saved_path, "size": saved_size})
            except (ValueError, PermissionError) as err:
                self.send_json({"error": str(err)}, 400)
            except Exception as err:
                self.send_json({"error": str(err)}, 500)
            return

        if path == "/api/doc/convert":
            try:
                body = self.read_json_body()
                view = body.get("view", "files")
                mode = (body.get("mode") or "").strip().lower()
                qs_local = urllib.parse.parse_qs(parsed.query)

                if mode == "pdf_to_docx":
                    target, raw, rel_clean = self._read_workspace_bytes(ctx, qs_local, view, body.get("path", ""))
                    if raw is None:
                        return
                    out_bytes = doc_tools.pdf_to_docx(raw)
                    dir_rel = rel_clean.rsplit("/", 1)[0] if "/" in rel_clean else ""
                    stem = os.path.splitext(rel_clean.rsplit("/", 1)[-1])[0]
                    out_name = body.get("out_name") or f"{stem}.docx"
                    if not out_name.lower().endswith(".docx"):
                        out_name += ".docx"
                    saved_path, saved_size = self._save_generated_bytes(ctx, view, dir_rel, out_name, out_bytes)
                    self.send_json({"status": "ok", "path": saved_path, "size": saved_size})
                elif mode == "docx_to_pdf":
                    target, raw, rel_clean = self._read_workspace_bytes(ctx, qs_local, view, body.get("path", ""))
                    if raw is None:
                        return
                    stem = os.path.splitext(rel_clean.rsplit("/", 1)[-1])[0]
                    out_bytes = doc_tools.docx_to_pdf(raw, title=body.get("title") or stem)
                    dir_rel = rel_clean.rsplit("/", 1)[0] if "/" in rel_clean else ""
                    out_name = body.get("out_name") or f"{stem}.pdf"
                    if not out_name.lower().endswith(".pdf"):
                        out_name += ".pdf"
                    saved_path, saved_size = self._save_generated_bytes(ctx, view, dir_rel, out_name, out_bytes)
                    self.send_json({"status": "ok", "path": saved_path, "size": saved_size})
                elif mode == "docx_to_text":
                    _, raw, _ = self._read_workspace_bytes(ctx, qs_local, view, body.get("path", ""))
                    if raw is None:
                        return
                    self.send_json({"status": "ok", "text": doc_tools.docx_to_text(raw)})
                elif mode == "text_to_pdf":
                    title = (body.get("title") or "").strip()
                    out_bytes = doc_tools.text_to_pdf(body.get("text", ""), title=title)
                    out_name = body.get("out_name") or ((title or "document") + ".pdf")
                    if not out_name.lower().endswith(".pdf"):
                        out_name += ".pdf"
                    saved_path, saved_size = self._save_generated_bytes(ctx, view, body.get("dir", ""), out_name, out_bytes)
                    self.send_json({"status": "ok", "path": saved_path, "size": saved_size})
                elif mode == "text_to_docx":
                    title = (body.get("title") or "").strip()
                    txt = (f"# {title}\n\n" if title else "") + (body.get("text", "") or "")
                    out_bytes = doc_tools.build_docx_from_pages([txt])
                    out_name = body.get("out_name") or ((title or "document") + ".docx")
                    if not out_name.lower().endswith(".docx"):
                        out_name += ".docx"
                    saved_path, saved_size = self._save_generated_bytes(ctx, view, body.get("dir", ""), out_name, out_bytes)
                    self.send_json({"status": "ok", "path": saved_path, "size": saved_size})
                else:
                    raise ValueError(f"Unsupported conversion mode: {mode}")
            except (ValueError, PermissionError) as err:
                self.send_json({"error": str(err)}, 400)
            except Exception as err:
                self.send_json({"error": str(err)}, 500)
            return

        self.send_error(404)

    def do_DELETE(self):
        parsed = urllib.parse.urlparse(self.path)
        ctx, qs = self._require_auth(parsed)
        if ctx is None:
            return

        if parsed.path.startswith("/api/webauthn/passkeys/"):
            if not self._require_owner(ctx):
                return
            cred_id = urllib.parse.unquote(parsed.path[len("/api/webauthn/passkeys/"):])
            if WEBAUTHN.delete_passkey(cred_id):
                self.send_json({"status": "deleted"})
            else:
                self.send_json({"error": "Passkey not found"}, 404)
            return

        if parsed.path.startswith("/api/shares/"):
            if not self._require_owner(ctx):
                return
            token = urllib.parse.unquote(parsed.path[len("/api/shares/"):])
            if AUTH.revoke_share(token):
                self.send_json({"status": "revoked"})
            else:
                self.send_json({"error": "Share not found"}, 404)
            return

        if parsed.path.startswith("/api/guests/"):
            if not self._require_owner(ctx):
                return
            slug = urllib.parse.unquote(parsed.path[len("/api/guests/"):])
            if AUTH.delete_guest_space(slug):
                self.send_json({"status": "deleted"})
            else:
                self.send_json({"error": "Guest space not found"}, 404)
            return

        if parsed.path.startswith("/api/notes/"):
            if not self._require_writable(ctx):
                return
            note_id = urllib.parse.unquote(parsed.path[len("/api/notes/"):])
            if FEATURES.delete_note(ctx["space_key"], note_id):
                self.send_json({"status": "deleted"})
            else:
                self.send_json({"error": "Note not found"}, 404)
            return

        if parsed.path.startswith("/api/trash/"):
            if not self._require_writable(ctx):
                return
            trash_id = urllib.parse.unquote(parsed.path[len("/api/trash/"):])
            if FEATURES.delete_forever(ctx["space_key"], trash_id):
                self.send_json({"status": "deleted"})
            else:
                self.send_json({"error": "Trash item not found"}, 404)
            return

        if parsed.path.startswith("/api/delete/"):
            if not self._require_writable(ctx):
                return
            view = qs.get("view", ["files"])[0]
            raw_rel = urllib.parse.unquote(parsed.path[len("/api/delete/"):])
            try:
                res = self._delete_target(ctx, raw_rel, view=view)
                if res.get("permanent"):
                    if res.get("deleted"):
                        self.send_json({"status": "deleted", "name": raw_rel})
                    else:
                        self.send_json({"error": "File not found"}, 404)
                elif res.get("record"):
                    self.send_json({"status": "trashed", "name": raw_rel, "record": res["record"]})
                else:
                    self.send_json({"error": "File not found"}, 404)
            except (ValueError, PermissionError) as err:
                self.send_json({"error": str(err)}, 403)
            except Exception as err:
                self.send_json({"error": str(err)}, 500)
            return

        self.send_error(404)


def start_cloudflare_tunnel(port, timeout=8.0):
    """Start cloudflared tunnel in background and return the public URL if online."""
    global tunnel_process
    cf_bin = shutil.which("cloudflared")
    if not cf_bin:
        termux_bin = "/data/user/0/ai.antigem/files/usr/bin/cloudflared"
        if os.path.isfile(termux_bin):
            cf_bin = termux_bin
    if not cf_bin:
        return None

    result = {"url": None}
    found_event = threading.Event()

    def _run():
        global tunnel_process
        try:
            tunnel_process = subprocess.Popen(
                [cf_bin, "tunnel", "--url", f"http://127.0.0.1:{port}"],
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                bufsize=1,
            )
            for line in iter(tunnel_process.stdout.readline, ""):
                match = re.search(r"https://[a-zA-Z0-9-]+\.trycloudflare\.com", line)
                if match:
                    result["url"] = match.group(0)
                    found_event.set()
                    break
        except Exception as e:
            sys.stderr.write(f"Cloudflare Tunnel launch error: {e}\n")
        finally:
            found_event.set()

    threading.Thread(target=_run, daemon=True).start()
    found_event.wait(timeout=timeout)
    return result["url"]


def main():
    interfaces = [i for i in get_network_interfaces() if not i["iface"].lower().startswith("rmnet")]
    server = ThreadedHTTPServer(("0.0.0.0", PORT), FileShareHandler)
    server_thread = threading.Thread(target=server.serve_forever, daemon=True)
    server_thread.start()

    print("\n" + "=" * 60)
    print("  🚀 Termux Drop Server Started")
    print("=" * 60)
    print(f"  • Port:            {PORT}")
    print(f"  • Storage Mode:    {STORAGE.mode_label}")
    if not (SUPABASE_URL and SUPABASE_KEY):
        print(f"  • Shared Folder:   {SHARED_DIR}")
    if ACCESS_PIN:
        print("  • Access PIN:      Enabled")
    if ALLOW_GUEST_SPACES:
        print("  • Guest Spaces:    Enabled")

    if not IS_CLOUD:
        print("\n  📶 OFFLINE / HOTSPOT / WI-FI ACCESS (No Internet Needed):")
        if interfaces:
            for item in interfaces:
                print(f"  👉  http://{item['ip']}:{PORT}  ({item['iface']})")
        else:
            print(f"  👉  Turn on Hotspot or Wi-Fi, then check http://localhost:{PORT}")

    public_url = None
    if ENABLE_TUNNEL:
        print("\n  ⏳ Checking internet for Cloudflare Tunnel...")
        public_url = start_cloudflare_tunnel(PORT)

    print("\n" + "=" * 60)
    if IS_CLOUD:
        print("  ☁️  CLOUD MODE ACTIVE")
    elif public_url:
        print("  🌐 WORLDWIDE PUBLIC ACCESS (Internet Active):")
        print(f"  👉  {public_url}")
    else:
        print("  📡 OFFLINE MODE READY (Using Local Wi-Fi / Hotspot Only)")
    print("=" * 60)
    print("\n  Press Ctrl+C to stop the server.\n")

    try:
        while True:
            server_thread.join(timeout=1.0)
    except KeyboardInterrupt:
        print("\nStopping server...")
        cleanup_tunnel()
        server.shutdown()
        server.server_close()
        print("Server stopped cleanly.")


if __name__ == "__main__":
    main()
