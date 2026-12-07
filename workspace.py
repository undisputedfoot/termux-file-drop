"""
Workspace features for Termux & Cloud File Drop:
  - Per-workspace Clipboard Drop (text/link snippets)
  - Per-workspace Trash & Restore (recoverable delete / undo)
  - Per-workspace File Metadata (stars, download counts, reactions, comments, activity log)
  - Storage Breakdown Analytics
  - Real-Time SSE EventBus
  - In-Memory WebRTC P2P Signaling Relay
"""

import os
import json
import time
import queue
import secrets
import threading

from storage import join_rel, format_size

CATEGORY_EXTS = {
    "Documents": {"pdf", "doc", "docx", "ppt", "pptx", "xls", "xlsx", "txt", "md", "csv", "rtf"},
    "Images": {"jpg", "jpeg", "png", "gif", "webp", "svg", "bmp", "heic"},
    "Videos": {"mp4", "mkv", "webm", "mov", "m4v", "avi"},
    "Audio": {"mp3", "wav", "ogg", "m4a", "flac", "aac"},
    "Archives": {"zip", "tar", "gz", "7z", "rar", "apk"},
}

ALLOWED_REACTIONS = {"🔥", "✅", "❤️", "👍", "🎉"}


class EventBus:
    """Thread-safe SSE pub/sub event bus scoped by workspace."""

    def __init__(self):
        self._lock = threading.Lock()
        self._subs = {}  # space_key -> set of queue.Queue

    def subscribe(self, space_key):
        q = queue.Queue(maxsize=64)
        with self._lock:
            self._subs.setdefault(space_key, set()).add(q)
        return q

    def unsubscribe(self, space_key, q):
        with self._lock:
            subs = self._subs.get(space_key)
            if subs:
                subs.discard(q)
                if not subs:
                    del self._subs[space_key]

    def publish(self, space_key, event_type, payload=None):
        msg = {"type": event_type, "ts": int(time.time()), "data": payload or {}}
        targets = {space_key}
        if space_key.startswith("guest_"):
            targets.add("owner")
        with self._lock:
            queues = [q for k in targets for q in self._subs.get(k, ())]
        for q in queues:
            try:
                q.put_nowait(msg)
            except queue.Full:
                pass


class P2PRelay:
    """Lightweight in-memory WebRTC SDP/ICE signaling relay."""

    def __init__(self, ttl_seconds=900):
        self.ttl_seconds = ttl_seconds
        self._lock = threading.Lock()
        self._rooms = {}  # code -> {"created": ts, "sender": [], "receiver": []}

    def _prune_locked(self, now):
        expired = [k for k, v in self._rooms.items() if now - v["created"] > self.ttl_seconds]
        for k in expired:
            del self._rooms[k]

    def create_room(self):
        now = int(time.time())
        with self._lock:
            self._prune_locked(now)
            for _ in range(10):
                code = "".join(secrets.choice("ABCDEFGHJKLMNPQRSTUVWXYZ23456789") for _ in range(6))
                if code not in self._rooms:
                    self._rooms[code] = {"created": now, "sender": [], "receiver": []}
                    return code
        raise RuntimeError("Could not allocate P2P room")

    def post_signal(self, code, target_role, message):
        code = (code or "").strip().upper()
        if target_role not in ("sender", "receiver"):
            raise ValueError("Invalid target role")
        with self._lock:
            room = self._rooms.get(code)
            if not room:
                raise KeyError("Room not found or expired")
            room[target_role].append(message)
            if len(room[target_role]) > 200:
                room[target_role] = room[target_role][-200:]

    def poll_signals(self, code, role, since_idx=0):
        code = (code or "").strip().upper()
        if role not in ("sender", "receiver"):
            raise ValueError("Invalid role")
        with self._lock:
            self._prune_locked(int(time.time()))
            room = self._rooms.get(code)
            if not room:
                return None, since_idx
            msgs = room[role][since_idx:]
            return msgs, since_idx + len(msgs)


class WorkspaceFeatures:
    """Manages clipboard notes, trash, item metadata, analytics, SSE, and P2P."""

    def __init__(self, storage):
        self.storage = storage
        self._lock = threading.Lock()
        self.events = EventBus()
        self.p2p = P2PRelay()

    def _read_json(self, meta_path, default):
        raw = self.storage.read_bytes(meta_path)
        if not raw:
            return default()
        try:
            data = json.loads(raw.decode("utf-8"))
            return data if isinstance(data, type(default())) else default()
        except Exception:
            return default()

    def _write_json(self, meta_path, obj):
        self.storage.save_bytes(meta_path, json.dumps(obj, indent=2).encode("utf-8"))

    # --- Clipboard Notes ---

    def _notes_path(self, scope_key):
        return f"_drop_meta/notes_{scope_key}.json"

    def list_notes(self, scope_key):
        with self._lock:
            return self._read_json(self._notes_path(scope_key), list)

    def add_note(self, scope_key, text):
        cleaned = (text or "").strip()
        if not cleaned:
            raise ValueError("Note cannot be empty")
        if len(cleaned) > 50000:
            raise ValueError("Note exceeds 50,000 character limit")
        note = {
            "id": secrets.token_hex(6),
            "text": cleaned,
            "created_at": int(time.time()),
        }
        meta_path = self._notes_path(scope_key)
        with self._lock:
            items = self._read_json(meta_path, list)
            items.insert(0, note)
            self._write_json(meta_path, items[:50])
        self.events.publish(scope_key, "notes_updated", {"action": "add"})
        return note

    def delete_note(self, scope_key, note_id):
        meta_path = self._notes_path(scope_key)
        with self._lock:
            items = self._read_json(meta_path, list)
            new_items = [it for it in items if it.get("id") != note_id]
            if len(new_items) == len(items):
                return False
            self._write_json(meta_path, new_items)
        self.events.publish(scope_key, "notes_updated", {"action": "delete"})
        return True

    # --- Trash & Restore ---

    def _trash_meta_path(self, scope_key):
        return f"_drop_meta/trash_{scope_key}.json"

    def list_trash(self, scope_key):
        with self._lock:
            return self._read_json(self._trash_meta_path(scope_key), list)

    def move_to_trash(self, scope_key, scope_prefix, full_src_path, rel_display_path):
        is_dir = self.storage.is_dir(full_src_path)
        if not is_dir and not self.storage.exists(full_src_path):
            return None
        trash_id = secrets.token_hex(6)
        base_name = os.path.basename(full_src_path)
        trash_path = join_rel(scope_prefix, "_trash", f"{trash_id}__{base_name}")
        self.storage.move_item(full_src_path, trash_path)
        record = {
            "id": trash_id,
            "name": base_name,
            "original_path": rel_display_path,
            "full_original_path": full_src_path,
            "trash_path": trash_path,
            "is_dir": is_dir,
            "deleted_at": int(time.time()),
        }
        meta_path = self._trash_meta_path(scope_key)
        with self._lock:
            items = self._read_json(meta_path, list)
            items.insert(0, record)
            self._write_json(meta_path, items)
        self.events.publish(scope_key, "files_updated", {"action": "trash", "path": rel_display_path})
        return record

    def restore_item(self, scope_key, trash_id):
        meta_path = self._trash_meta_path(scope_key)
        with self._lock:
            items = self._read_json(meta_path, list)
            rec = next((it for it in items if it.get("id") == trash_id), None)
            if not rec:
                return None

        dest = rec["full_original_path"]
        if self.storage.exists(dest):
            root, ext = os.path.splitext(dest)
            dest = f"{root}_restored_{trash_id[:4]}{ext}"

        if self.storage.exists(rec["trash_path"]):
            self.storage.move_item(rec["trash_path"], dest)

        with self._lock:
            items = self._read_json(meta_path, list)
            self._write_json(meta_path, [it for it in items if it.get("id") != trash_id])
        self.events.publish(scope_key, "files_updated", {"action": "restore", "path": dest})
        return dest

    def delete_forever(self, scope_key, trash_id):
        meta_path = self._trash_meta_path(scope_key)
        with self._lock:
            items = self._read_json(meta_path, list)
            rec = next((it for it in items if it.get("id") == trash_id), None)
            if not rec:
                return False
        self.storage.delete_item(rec["trash_path"])
        with self._lock:
            items = self._read_json(meta_path, list)
            self._write_json(meta_path, [it for it in items if it.get("id") != trash_id])
        self.events.publish(scope_key, "trash_updated", {"action": "delete"})
        return True

    def empty_trash(self, scope_key, scope_prefix):
        trash_root = join_rel(scope_prefix, "_trash")
        self.storage.delete_item(trash_root)
        with self._lock:
            self._write_json(self._trash_meta_path(scope_key), [])
        self.events.publish(scope_key, "trash_updated", {"action": "empty"})

    # --- Item Metadata: Stars, Download Counts, Reactions, Comments, Activity ---

    def _meta_path(self, scope_key):
        return f"_drop_meta/meta_{scope_key}.json"

    def _load_meta_doc(self, scope_key):
        doc = self._read_json(self._meta_path(scope_key), dict)
        doc.setdefault("items", {})
        doc.setdefault("activity", [])
        return doc

    def get_item_meta_map(self, scope_key):
        with self._lock:
            return self._load_meta_doc(scope_key)["items"]

    def get_activity(self, scope_key):
        with self._lock:
            return self._load_meta_doc(scope_key)["activity"]

    def log_activity(self, scope_key, actor, action, target):
        entry = {
            "id": secrets.token_hex(4),
            "actor": actor,
            "action": action,
            "target": target,
            "ts": int(time.time()),
        }
        with self._lock:
            doc = self._load_meta_doc(scope_key)
            doc["activity"].insert(0, entry)
            doc["activity"] = doc["activity"][:60]
            self._write_json(self._meta_path(scope_key), doc)
        self.events.publish(scope_key, "activity_updated", entry)

    def toggle_star(self, scope_key, rel_path, actor="User"):
        with self._lock:
            doc = self._load_meta_doc(scope_key)
            item = doc["items"].setdefault(rel_path, {})
            item["starred"] = not bool(item.get("starred"))
            starred = item["starred"]
            self._write_json(self._meta_path(scope_key), doc)
        self.log_activity(scope_key, actor, "starred" if starred else "unstarred", rel_path)
        self.events.publish(scope_key, "files_updated", {"action": "star", "path": rel_path})
        return starred

    def increment_download(self, scope_key, rel_path, actor="Visitor"):
        with self._lock:
            doc = self._load_meta_doc(scope_key)
            item = doc["items"].setdefault(rel_path, {})
            item["downloads"] = int(item.get("downloads", 0)) + 1
            count = item["downloads"]
            self._write_json(self._meta_path(scope_key), doc)
        self.log_activity(scope_key, actor, "downloaded", rel_path)
        return count

    def add_reaction(self, scope_key, rel_path, emoji, actor="User"):
        if emoji not in ALLOWED_REACTIONS:
            raise ValueError("Unsupported reaction emoji")
        with self._lock:
            doc = self._load_meta_doc(scope_key)
            item = doc["items"].setdefault(rel_path, {})
            reacts = item.setdefault("reactions", {})
            reacts[emoji] = int(reacts.get(emoji, 0)) + 1
            self._write_json(self._meta_path(scope_key), doc)
        self.log_activity(scope_key, actor, f"reacted {emoji} on", rel_path)
        self.events.publish(scope_key, "files_updated", {"action": "react", "path": rel_path})
        return reacts

    def add_comment(self, scope_key, rel_path, author, text):
        cleaned = (text or "").strip()
        if not cleaned:
            raise ValueError("Comment cannot be empty")
        if len(cleaned) > 1000:
            raise ValueError("Comment too long")
        clean_author = (author or "Anon").strip()[:30] or "Anon"
        comment = {
            "id": secrets.token_hex(5),
            "author": clean_author,
            "text": cleaned,
            "ts": int(time.time()),
        }
        with self._lock:
            doc = self._load_meta_doc(scope_key)
            item = doc["items"].setdefault(rel_path, {})
            comments = item.setdefault("comments", [])
            comments.append(comment)
            item["comments"] = comments[-50:]
            self._write_json(self._meta_path(scope_key), doc)
        self.log_activity(scope_key, clean_author, "commented on", rel_path)
        self.events.publish(scope_key, "files_updated", {"action": "comment", "path": rel_path})
        return comment

    def rename_meta(self, scope_key, src_rel, dst_rel):
        with self._lock:
            doc = self._load_meta_doc(scope_key)
            items = doc["items"]
            changed = False
            if src_rel in items:
                items[dst_rel] = items.pop(src_rel)
                changed = True
            prefix = src_rel + "/"
            for key in [k for k in list(items.keys()) if k.startswith(prefix)]:
                items[dst_rel + "/" + key[len(prefix):]] = items.pop(key)
                changed = True
            if changed:
                self._write_json(self._meta_path(scope_key), doc)

    # --- Storage Breakdown Analytics ---

    def compute_breakdown(self, prefix="", include_reserved=False):
        files = self.storage.walk_file_stats(prefix, include_reserved=include_reserved)
        buckets = {cat: {"bytes": 0, "count": 0} for cat in list(CATEGORY_EXTS.keys()) + ["Other"]}
        total_bytes = 0
        for rel_path, sz in files:
            ext = os.path.splitext(rel_path)[1].lower().lstrip(".")
            matched_cat = "Other"
            for cat, exts in CATEGORY_EXTS.items():
                if ext in exts:
                    matched_cat = cat
                    break
            buckets[matched_cat]["bytes"] += sz
            buckets[matched_cat]["count"] += 1
            total_bytes += sz

        rows = []
        for cat, info in buckets.items():
            pct = round((info["bytes"] / total_bytes) * 100, 1) if total_bytes else 0.0
            rows.append({
                "category": cat,
                "bytes": info["bytes"],
                "size": format_size(info["bytes"]),
                "count": info["count"],
                "percent": pct,
            })
        return {"total_bytes": total_bytes, "total_size": format_size(total_bytes), "total_files": len(files), "categories": rows}
