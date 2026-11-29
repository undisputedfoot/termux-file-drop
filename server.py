#!/usr/bin/env python3
"""
Wi-Fi & Global File Drop Server for Termux / Android
A modern local and global file sharing server with Cloudflare Tunnel support.
"""

import os
import re
import sys
import html
import json
import shutil
import socket
import urllib.parse
import subprocess
import threading
import atexit
from http.server import HTTPServer, BaseHTTPRequestHandler
from socketserver import ThreadingMixIn
from datetime import datetime

# Default shared folder
SHARED_DIR = os.environ.get("SHARED_DIR", os.path.join(os.path.dirname(os.path.abspath(__file__)), "shared"))
PORT = int(os.environ.get("PORT", 8080))
ENABLE_TUNNEL = os.environ.get("ENABLE_TUNNEL", "1").lower() not in ["0", "false", "no"]

os.makedirs(SHARED_DIR, exist_ok=True)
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


def get_local_ip():
    """Find the best local IP address for LAN access."""
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
    except Exception:
        ip = "127.0.0.1"
    finally:
        s.close()
    return ip


def format_size(size_bytes):
    """Format bytes to human readable string."""
    if size_bytes < 1024:
        return f"{size_bytes} B"
    elif size_bytes < 1024 * 1024:
        return f"{size_bytes / 1024:.1f} KB"
    elif size_bytes < 1024 * 1024 * 1024:
        return f"{size_bytes / (1024 * 1024):.1f} MB"
    else:
        return f"{size_bytes / (1024 * 1024 * 1024):.2f} GB"


def get_disk_stats():
    """Get free and total disk space."""
    try:
        total, used, free = shutil.disk_usage(SHARED_DIR)
        return {
            "total": format_size(total),
            "used": format_size(used),
            "free": format_size(free),
            "percent_used": round((used / total) * 100, 1)
        }
    except Exception:
        return {"total": "N/A", "used": "N/A", "free": "N/A", "percent_used": 0}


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

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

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

        if path == "/api/files":
            files_info = []
            try:
                entries = sorted(os.listdir(SHARED_DIR), key=lambda x: x.lower())
                for entry in entries:
                    full_path = os.path.join(SHARED_DIR, entry)
                    if os.path.isfile(full_path):
                        stat = os.stat(full_path)
                        files_info.append({
                            "name": entry,
                            "size": format_size(stat.st_size),
                            "bytes": stat.st_size,
                            "mtime": datetime.fromtimestamp(stat.st_mtime).strftime("%Y-%m-%d %H:%M")
                        })
            except Exception as e:
                self.send_json({"error": str(e)}, 500)
                return

            self.send_json({
                "files": files_info,
                "storage": get_disk_stats()
            })
            return

        if path.startswith("/download/"):
            filename = urllib.parse.unquote(path[len("/download/"):])
            clean_filename = os.path.basename(filename)
            filepath = os.path.join(SHARED_DIR, clean_filename)

            if not os.path.isfile(filepath):
                self.send_error(404, "File Not Found")
                return

            try:
                stat = os.stat(filepath)
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Disposition", f'attachment; filename="{clean_filename}"')
                self.send_header("Content-Length", str(stat.st_size))
                self.end_headers()

                with open(filepath, "rb") as f:
                    shutil.copyfileobj(f, self.wfile)
            except Exception as e:
                self.send_error(500, f"Error reading file: {e}")
            return

        self.send_error(404, "Not Found")

    def do_DELETE(self):
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path.startswith("/api/delete/"):
            filename = urllib.parse.unquote(parsed.path[len("/api/delete/"):])
            clean_filename = os.path.basename(filename)
            filepath = os.path.join(SHARED_DIR, clean_filename)

            if os.path.isfile(filepath):
                try:
                    os.remove(filepath)
                    self.send_json({"status": "deleted", "name": clean_filename})
                except Exception as e:
                    self.send_json({"error": str(e)}, 500)
            else:
                self.send_json({"error": "File not found"}, 404)
            return

        self.send_error(404)

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path == "/api/upload":
            content_type = self.headers.get("Content-Type", "")
            if not content_type.startswith("multipart/form-data"):
                self.send_json({"error": "Expected multipart/form-data"}, 400)
                return

            try:
                boundary = content_type.split("boundary=")[1].encode()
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
                                    save_path = os.path.join(SHARED_DIR, clean_fn)
                                    with open(save_path, "wb") as out:
                                        out.write(file_data)
                                    saved_files.append(clean_fn)

                self.send_json({"status": "ok", "saved": saved_files})
            except Exception as e:
                self.send_json({"error": f"Upload parsing failed: {e}"}, 500)
            return

        self.send_error(404)


def start_cloudflare_tunnel(port):
    """Start cloudflared tunnel in background and return the public URL."""
    global tunnel_process
    cf_bin = shutil.which("cloudflared")
    if not cf_bin:
        # Check standard Termux path
        termux_bin = "/data/user/0/ai.antigem/files/usr/bin/cloudflared"
        if os.path.isfile(termux_bin):
            cf_bin = termux_bin

    if not cf_bin:
        return None

    try:
        tunnel_process = subprocess.Popen(
            [cf_bin, "tunnel", "--url", f"http://127.0.0.1:{port}"],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            bufsize=1
        )

        tunnel_url = None
        # cloudflared outputs the URL in the first few lines of log
        start_time = datetime.now()
        for line in iter(tunnel_process.stdout.readline, ''):
            match = re.search(r"https://[a-zA-Z0-9-]+\.trycloudflare\.com", line)
            if match:
                tunnel_url = match.group(0)
                break
            if (datetime.now() - start_time).total_seconds() > 15:
                break

        return tunnel_url
    except Exception as e:
        sys.stderr.write(f"Cloudflare Tunnel launch error: {e}\n")
        return None


def main():
    ip = get_local_ip()
    server = ThreadedHTTPServer(("0.0.0.0", PORT), FileShareHandler)
    server_thread = threading.Thread(target=server.serve_forever, daemon=True)
    server_thread.start()

    print("\n" + "=" * 60)
    print("  🚀 Termux Drop Server Started")
    print("=" * 60)
    print(f"  • Local on Phone:  http://localhost:{PORT}")
    print(f"  • Shared Folder:   {SHARED_DIR}")

    public_url = None
    if ENABLE_TUNNEL:
        print("\n  ⏳ Starting Cloudflare Tunnel for worldwide access...")
        public_url = start_cloudflare_tunnel(PORT)

    print("\n" + "=" * 60)
    if public_url:
        print("  🌐 WORLDWIDE PUBLIC ACCESS (PC, Laptop, Any Phone, Anywhere):")
        print(f"  👉  {public_url}")
        print("=" * 60)
        print("  Open this HTTPS link from ANY browser in the world.")
        print("  Works over mobile data, Wi-Fi, across different cities!")
    else:
        print("  🏠 Local Network URL:")
        print(f"  👉  http://{ip}:{PORT}")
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
