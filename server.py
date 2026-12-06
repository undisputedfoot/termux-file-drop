#!/usr/bin/env python3
"""
Termux & Cloud File Drop Server
A zero-dependency file sharing server supporting:
  1. Termux local Wi-Fi / Mobile Hotspot (offline)
  2. Cloudflare Tunnel (remote access from Termux)
  3. Free Cloud hosting (Render / Hugging Face Spaces) + optional Supabase Storage
"""

import os
import re
import sys
import json
import shutil
import socket
import mimetypes
import urllib.parse
import urllib.request
import urllib.error
import subprocess
import threading
import atexit
from http.server import HTTPServer, BaseHTTPRequestHandler
from socketserver import ThreadingMixIn
from datetime import datetime

IS_CLOUD = any(
    os.environ.get(var)
    for var in ("RENDER", "SPACE_ID", "RAILWAY_ENVIRONMENT", "FLY_APP_NAME", "KOYEB_APP_NAME")
)
DEFAULT_PORT = "7860" if os.environ.get("SPACE_ID") else "8080"
PORT = int(os.environ.get("PORT", DEFAULT_PORT))

SHARED_DIR = os.environ.get(
    "SHARED_DIR",
    os.path.join(os.path.dirname(os.path.abspath(__file__)), "shared"),
)
ENABLE_TUNNEL = os.environ.get(
    "ENABLE_TUNNEL", "0" if IS_CLOUD else "1"
).lower() not in ["0", "false", "no"]
ACCESS_PIN = os.environ.get("ACCESS_PIN", "").strip()

SUPABASE_URL = os.environ.get("SUPABASE_URL", "").strip().rstrip("/")
SUPABASE_KEY = os.environ.get("SUPABASE_KEY", "").strip()
SUPABASE_BUCKET = os.environ.get("SUPABASE_BUCKET", "files").strip()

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


def format_size(size_bytes):
    """Format bytes to human readable string."""
    if size_bytes < 1024:
        return f"{size_bytes} B"
    if size_bytes < 1024 * 1024:
        return f"{size_bytes / 1024:.1f} KB"
    if size_bytes < 1024 * 1024 * 1024:
        return f"{size_bytes / (1024 * 1024):.1f} MB"
    return f"{size_bytes / (1024 * 1024 * 1024):.2f} GB"


class LocalStorage:
    """Store shared files on the local filesystem."""

    def __init__(self, base_dir):
        self.base_dir = base_dir
        os.makedirs(self.base_dir, exist_ok=True)
        self.mode_label = "Cloud Disk (Ephemeral)" if IS_CLOUD else "Local Storage"

    def list_files(self):
        files_info = []
        entries = sorted(os.listdir(self.base_dir), key=lambda x: x.lower())
        for entry in entries:
            full_path = os.path.join(self.base_dir, entry)
            if os.path.isfile(full_path):
                stat = os.stat(full_path)
                files_info.append({
                    "name": entry,
                    "size": format_size(stat.st_size),
                    "bytes": stat.st_size,
                    "mtime": datetime.fromtimestamp(stat.st_mtime).strftime("%Y-%m-%d %H:%M"),
                })
        return files_info

    def get_stats(self):
        try:
            total, used, free = shutil.disk_usage(self.base_dir)
            return {
                "mode": self.mode_label,
                "total": format_size(total),
                "used": format_size(used),
                "free": format_size(free),
                "percent_used": round((used / total) * 100, 1),
            }
        except Exception:
            return {"mode": self.mode_label, "total": "N/A", "used": "N/A", "free": "N/A", "percent_used": 0}

    def save_file(self, filename, data):
        save_path = os.path.join(self.base_dir, filename)
        with open(save_path, "wb") as out:
            out.write(data)

    def delete_file(self, filename):
        filepath = os.path.join(self.base_dir, filename)
        if not os.path.isfile(filepath):
            return False
        os.remove(filepath)
        return True

    def open_download(self, filename):
        filepath = os.path.join(self.base_dir, filename)
        if not os.path.isfile(filepath):
            return None, None
        size = os.stat(filepath).st_size
        return open(filepath, "rb"), size


class SupabaseStorage:
    """Persist shared files in a Supabase Storage bucket via REST API."""

    def __init__(self, url, key, bucket):
        self.url = url
        self.key = key
        self.bucket = bucket
        self.mode_label = f"Supabase Cloud ({bucket})"

    def _headers(self, extra=None):
        headers = {"apikey": self.key}
        # Legacy service_role keys are JWTs (start with 'eyJ') and require Bearer auth;
        # new 'sb_secret_...' keys must only be passed in the 'apikey' header.
        if self.key.count(".") == 2:
            headers["Authorization"] = f"Bearer {self.key}"
        if extra:
            headers.update(extra)
        return headers

    def _object_url(self, filename):
        encoded = urllib.parse.quote(filename, safe="")
        return f"{self.url}/storage/v1/object/{self.bucket}/{encoded}"

    def list_files(self):
        endpoint = f"{self.url}/storage/v1/object/list/{self.bucket}"
        payload = json.dumps({
            "prefix": "",
            "limit": 1000,
            "sortBy": {"column": "name", "order": "asc"},
        }).encode("utf-8")
        req = urllib.request.Request(
            endpoint,
            data=payload,
            headers=self._headers({"Content-Type": "application/json"}),
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=15) as resp:
            items = json.loads(resp.read().decode("utf-8"))

        files_info = []
        for item in items:
            name = item.get("name", "")
            meta = item.get("metadata")
            if not name or name == ".emptyFolderPlaceholder" or not isinstance(meta, dict):
                continue
            size_bytes = int(meta.get("size", 0))
            updated = item.get("updated_at") or item.get("created_at") or ""
            mtime = updated[:16].replace("T", " ") if updated else ""
            files_info.append({
                "name": name,
                "size": format_size(size_bytes),
                "bytes": size_bytes,
                "mtime": mtime,
            })
        return files_info

    def get_stats(self):
        return {
            "mode": self.mode_label,
            "total": "Supabase Cloud",
            "used": "Persistent",
            "free": "Cloud Bucket",
            "percent_used": 0,
        }

    def save_file(self, filename, data):
        ctype, _ = mimetypes.guess_type(filename)
        req = urllib.request.Request(
            self._object_url(filename),
            data=data,
            headers=self._headers({
                "Content-Type": ctype or "application/octet-stream",
                "x-upsert": "true",
            }),
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=120):
            pass

    def delete_file(self, filename):
        req = urllib.request.Request(
            self._object_url(filename),
            headers=self._headers(),
            method="DELETE",
        )
        try:
            with urllib.request.urlopen(req, timeout=15):
                return True
        except urllib.error.HTTPError as err:
            if err.code in (400, 404):
                return False
            raise

    def open_download(self, filename):
        req = urllib.request.Request(
            self._object_url(filename),
            headers=self._headers(),
            method="GET",
        )
        try:
            resp = urllib.request.urlopen(req, timeout=60)
            length_hdr = resp.headers.get("Content-Length")
            size = int(length_hdr) if length_hdr and length_hdr.isdigit() else None
            return resp, size
        except urllib.error.HTTPError as err:
            if err.code in (400, 404):
                return None, None
            raise


STORAGE = (
    SupabaseStorage(SUPABASE_URL, SUPABASE_KEY, SUPABASE_BUCKET)
    if (SUPABASE_URL and SUPABASE_KEY)
    else LocalStorage(SHARED_DIR)
)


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
    def log_message(self, format, *args):
        sys.stderr.write(f"[{datetime.now().strftime('%H:%M:%S')}] {args[0]} - {args[1]}\n")

    def send_json(self, data, status=200):
        body = json.dumps(data).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def is_authorized(self, parsed_url):
        """Validate ACCESS_PIN when configured."""
        if not ACCESS_PIN:
            return True
        header_pin = self.headers.get("X-Access-Pin", "").strip()
        if header_pin == ACCESS_PIN:
            return True
        qs = urllib.parse.parse_qs(parsed_url.query)
        query_pin = qs.get("pin", [""])[0].strip()
        return query_pin == ACCESS_PIN

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path == "/health":
            self.send_json({"status": "ok", "storage": STORAGE.mode_label})
            return

        if path in ["/", "/index.html"]:
            html_file = os.path.join(os.path.dirname(os.path.abspath(__file__)), "index.html")
            if os.path.isfile(html_file):
                with open(html_file, "rb") as f:
                    content = f.read()
            else:
                content = b"<h1>Termux Drop Server is running</h1>"
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(content)))
            self.end_headers()
            self.wfile.write(content)
            return

        if not self.is_authorized(parsed):
            self.send_json({"error": "PIN required", "pin_required": True}, 401)
            return

        if path == "/api/files":
            try:
                files_info = STORAGE.list_files()
            except Exception as e:
                self.send_json({"error": str(e)}, 500)
                return

            local_urls = [
                {"iface": item["iface"], "url": f"http://{item['ip']}:{PORT}"}
                for item in get_network_interfaces()
                if not item["iface"].lower().startswith("rmnet")
            ]

            self.send_json({
                "files": files_info,
                "storage": STORAGE.get_stats(),
                "local_urls": local_urls,
                "pin_required": bool(ACCESS_PIN),
            })
            return

        if path.startswith("/download/"):
            filename = urllib.parse.unquote(path[len("/download/"):])
            clean_filename = os.path.basename(filename).replace('"', "")
            if not clean_filename:
                self.send_error(400, "Invalid filename")
                return

            try:
                stream, size = STORAGE.open_download(clean_filename)
                if stream is None:
                    self.send_error(404, "File Not Found")
                    return

                with stream:
                    self.send_response(200)
                    self.send_header("Content-Type", "application/octet-stream")
                    self.send_header("Content-Disposition", f'attachment; filename="{clean_filename}"')
                    if size is not None:
                        self.send_header("Content-Length", str(size))
                    self.end_headers()
                    shutil.copyfileobj(stream, self.wfile, 65536)
            except Exception as e:
                self.send_error(500, f"Error reading file: {e}")
            return

        self.send_error(404, "Not Found")

    def do_DELETE(self):
        parsed = urllib.parse.urlparse(self.path)
        if not self.is_authorized(parsed):
            self.send_json({"error": "PIN required", "pin_required": True}, 401)
            return

        if parsed.path.startswith("/api/delete/"):
            filename = urllib.parse.unquote(parsed.path[len("/api/delete/"):])
            clean_filename = os.path.basename(filename)
            try:
                if STORAGE.delete_file(clean_filename):
                    self.send_json({"status": "deleted", "name": clean_filename})
                else:
                    self.send_json({"error": "File not found"}, 404)
            except Exception as e:
                self.send_json({"error": str(e)}, 500)
            return

        self.send_error(404)

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        if not self.is_authorized(parsed):
            self.send_json({"error": "PIN required", "pin_required": True}, 401)
            return

        if parsed.path == "/api/upload":
            content_type = self.headers.get("Content-Type", "")
            if not content_type.startswith("multipart/form-data"):
                self.send_json({"error": "Expected multipart/form-data"}, 400)
                return

            try:
                boundary = content_type.split("boundary=")[1].strip().encode()
                content_length = int(self.headers.get("Content-Length", 0))

                body = self.rfile.read(content_length)
                parts = body.split(b"--" + boundary)

                saved_files = []
                for part in parts:
                    if b'filename="' in part:
                        headers_part, file_data = part.split(b"\r\n\r\n", 1)
                        if file_data.endswith(b"\r\n"):
                            file_data = file_data[:-2]

                        headers_str = headers_part.decode("utf-8", errors="ignore")
                        for line in headers_str.split("\r\n"):
                            if "filename=" in line:
                                fn = line.split('filename="')[1].split('"')[0]
                                clean_fn = os.path.basename(fn)
                                if clean_fn:
                                    STORAGE.save_file(clean_fn, file_data)
                                    saved_files.append(clean_fn)

                self.send_json({"status": "ok", "saved": saved_files})
            except Exception as e:
                self.send_json({"error": f"Upload parsing failed: {e}"}, 500)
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
        print("  Connect friend's phone to your Hotspot (or same Wi-Fi)")
        print("  and open the Wi-Fi / Hotspot URL shown above.")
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
