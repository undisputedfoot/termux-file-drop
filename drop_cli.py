#!/usr/bin/env python3
"""
Termux Drop CLI & Sync Tool
Upload files from Android Share menu, sync local folders to cloud,
send clipboard notes, and download full vault backups.
"""

import os
import sys
import json
import time
import argparse
import http.client
import urllib.parse
import urllib.request
import urllib.error

CONFIG_DIR = os.path.join(os.path.expanduser("~"), ".config", "termux-drop")
CONFIG_PATH = os.path.join(CONFIG_DIR, "config.json")


def load_config():
    if not os.path.isfile(CONFIG_PATH):
        return {}
    try:
        with open(CONFIG_PATH, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


def save_config(url, pin):
    os.makedirs(CONFIG_DIR, exist_ok=True)
    data = {"url": url.rstrip("/"), "pin": pin}
    with open(CONFIG_PATH, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2)
    try:
        os.chmod(CONFIG_PATH, 0o600)
    except OSError:
        pass
    print(f"Saved config to {CONFIG_PATH}")


def resolve_conn(args):
    cfg = load_config()
    url = (getattr(args, "url", None) or os.environ.get("DROP_URL") or cfg.get("url") or "").rstrip("/")
    pin = getattr(args, "pin", None) or os.environ.get("DROP_PIN") or cfg.get("pin") or ""
    if not url:
        sys.exit("Error: Server URL not configured. Run: python3 drop_cli.py config --url https://... --pin ...")
    return url, pin


def wake_server(base_url, retries=6):
    for i in range(retries):
        try:
            with urllib.request.urlopen(f"{base_url}/health", timeout=15) as r:
                if r.status == 200:
                    return
        except Exception:
            if i == 0:
                print("Waking up cloud server...")
            time.sleep(5)


def upload_file(base_url, pin, local_path, remote_path):
    if not os.path.isfile(local_path):
        print(f"Skipping missing file: {local_path}")
        return False
    size = os.stat(local_path).st_size
    parsed = urllib.parse.urlparse(base_url)
    q = urllib.parse.urlencode({"path": remote_path})
    target = f"{parsed.path.rstrip('/')}/api/upload-raw?{q}"

    conn_cls = http.client.HTTPSConnection if parsed.scheme == "https" else http.client.HTTPConnection
    conn = conn_cls(parsed.netloc, timeout=300)
    try:
        headers = {
            "Content-Type": "application/octet-stream",
            "Content-Length": str(size),
        }
        if pin:
            headers["X-Access-Pin"] = pin
        conn.putrequest("PUT", target)
        for k, v in headers.items():
            conn.putheader(k, v)
        conn.endheaders()

        with open(local_path, "rb") as f:
            while True:
                chunk = f.read(65536)
                if not chunk:
                    break
                conn.send(chunk)

        resp = conn.getresponse()
        body = resp.read().decode("utf-8", errors="ignore")
        if resp.status >= 400:
            print(f"Failed ({resp.status}) {remote_path}: {body}")
            return False
        print(f"Uploaded: {remote_path} ({size} bytes)")
        return True
    finally:
        conn.close()


def cmd_upload(args):
    base_url, pin = resolve_conn(args)
    wake_server(base_url)
    dest = (args.dest or "").strip("/")
    for fpath in args.files:
        name = os.path.basename(fpath)
        remote = f"{dest}/{name}" if dest else name
        upload_file(base_url, pin, fpath, remote)


def cmd_sync_up(args):
    base_url, pin = resolve_conn(args)
    wake_server(base_url)
    local_dir = os.path.abspath(args.dir)
    if not os.path.isdir(local_dir):
        sys.exit(f"Directory not found: {local_dir}")

    count = 0
    for root, dirs, files in os.walk(local_dir):
        dirs[:] = [d for d in dirs if d not in ("_guests", "_drop_meta", "_trash", "__pycache__", ".git")]
        for fname in sorted(files):
            if fname in (".folder", ".emptyFolderPlaceholder"):
                continue
            abs_p = os.path.join(root, fname)
            rel_p = os.path.relpath(abs_p, local_dir).replace(os.sep, "/")
            if upload_file(base_url, pin, abs_p, rel_p):
                count += 1
    print(f"Sync complete: uploaded {count} file(s).")


def cmd_backup(args):
    base_url, pin = resolve_conn(args)
    wake_server(base_url)
    headers = {"X-Access-Pin": pin} if pin else {}
    req = urllib.request.Request(f"{base_url}/api/backup", headers=headers, method="GET")
    with urllib.request.urlopen(req, timeout=300) as resp, open(args.out, "wb") as out:
        while True:
            chunk = resp.read(65536)
            if not chunk:
                break
            out.write(chunk)
    print(f"Backup saved to {args.out}")


def cmd_note(args):
    base_url, pin = resolve_conn(args)
    wake_server(base_url)
    headers = {"Content-Type": "application/json"}
    if pin:
        headers["X-Access-Pin"] = pin
    data = json.dumps({"text": args.text}).encode("utf-8")
    req = urllib.request.Request(f"{base_url}/api/notes", data=data, headers=headers, method="POST")
    with urllib.request.urlopen(req, timeout=20) as resp:
        print("Clipboard note saved:", resp.read().decode("utf-8"))


def cmd_recovery_key(args):
    base_url, pin = resolve_conn(args)
    wake_server(base_url)
    headers = {"Content-Type": "application/json"}
    if pin:
        headers["X-Access-Pin"] = pin
    req = urllib.request.Request(f"{base_url}/api/recovery/generate", data=b"{}", headers=headers, method="POST")
    with urllib.request.urlopen(req, timeout=20) as resp:
        out = json.loads(resp.read().decode("utf-8"))
        print("Emergency Recovery Key (save this somewhere safe!):")
        print("  ", out.get("recovery_code", ""))


def cmd_reset_pin(args):
    base_url, _ = resolve_conn(args)
    wake_server(base_url)
    data = json.dumps({"recovery_code": args.code, "new_pin": args.new_pin}).encode("utf-8")
    req = urllib.request.Request(
        f"{base_url}/api/auth/recover",
        data=data,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=20) as resp:
        print("Owner PIN reset:", resp.read().decode("utf-8"))


def main():
    parser = argparse.ArgumentParser(description="Termux Drop CLI & Cloud Sync")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_cfg = sub.add_parser("config", help="Save server URL and Owner PIN")
    p_cfg.add_argument("--url", required=True)
    p_cfg.add_argument("--pin", default="")

    p_up = sub.add_parser("upload", help="Upload file(s) to Termux Drop")
    p_up.add_argument("files", nargs="+")
    p_up.add_argument("--dest", default="")
    p_up.add_argument("--url")
    p_up.add_argument("--pin")

    p_sync = sub.add_parser("sync-up", help="Sync local folder up to cloud")
    p_sync.add_argument("--dir", default=os.path.join(os.path.dirname(os.path.abspath(__file__)), "shared"))
    p_sync.add_argument("--url")
    p_sync.add_argument("--pin")

    p_bak = sub.add_parser("backup", help="Download full vault ZIP backup")
    p_bak.add_argument("--out", default="termux-drop-backup.zip")
    p_bak.add_argument("--url")
    p_bak.add_argument("--pin")

    p_note = sub.add_parser("note", help="Send text or URL to Clipboard Drop")
    p_note.add_argument("text")
    p_note.add_argument("--url")
    p_note.add_argument("--pin")

    p_rec = sub.add_parser("recovery-key", help="Generate a new Emergency Owner Recovery Key")
    p_rec.add_argument("--url")
    p_rec.add_argument("--pin")

    p_rst = sub.add_parser("reset-pin", help="Reset forgotten Owner PIN using Emergency Recovery Key")
    p_rst.add_argument("--code", required=True)
    p_rst.add_argument("--new-pin", required=True)
    p_rst.add_argument("--url")

    args = parser.parse_args()
    if args.cmd == "config":
        save_config(args.url, args.pin)
    elif args.cmd == "upload":
        cmd_upload(args)
    elif args.cmd == "sync-up":
        cmd_sync_up(args)
    elif args.cmd == "backup":
        cmd_backup(args)
    elif args.cmd == "note":
        cmd_note(args)
    elif args.cmd == "recovery-key":
        cmd_recovery_key(args)
    elif args.cmd == "reset-pin":
        cmd_reset_pin(args)


if __name__ == "__main__":
    main()
