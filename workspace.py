"""
Workspace features for Termux & Cloud File Drop:
  - Per-workspace Clipboard Drop (text/link snippets)
  - Per-workspace Trash & Restore (recoverable delete / undo)
"""

import os
import json
import time
import secrets
import threading

from storage import join_rel


class WorkspaceFeatures:
    """Manages isolated clipboard notes and trash bins per workspace."""

    def __init__(self, storage):
        self.storage = storage
        self._lock = threading.Lock()

    def _read_list(self, meta_path):
        raw = self.storage.read_bytes(meta_path)
        if not raw:
            return []
        try:
            data = json.loads(raw.decode("utf-8"))
            return data if isinstance(data, list) else []
        except Exception:
            return []

    def _write_list(self, meta_path, items):
        self.storage.save_bytes(meta_path, json.dumps(items, indent=2).encode("utf-8"))

    # --- Clipboard Notes ---

    def _notes_path(self, scope_key):
        return f"_drop_meta/notes_{scope_key}.json"

    def list_notes(self, scope_key):
        with self._lock:
            return self._read_list(self._notes_path(scope_key))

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
            items = self._read_list(meta_path)
            items.insert(0, note)
            self._write_list(meta_path, items[:50])
        return note

    def delete_note(self, scope_key, note_id):
        meta_path = self._notes_path(scope_key)
        with self._lock:
            items = self._read_list(meta_path)
            new_items = [it for it in items if it.get("id") != note_id]
            if len(new_items) == len(items):
                return False
            self._write_list(meta_path, new_items)
        return True

    # --- Trash & Restore ---

    def _trash_meta_path(self, scope_key):
        return f"_drop_meta/trash_{scope_key}.json"

    def list_trash(self, scope_key):
        with self._lock:
            return self._read_list(self._trash_meta_path(scope_key))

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
            items = self._read_list(meta_path)
            items.insert(0, record)
            self._write_list(meta_path, items)
        return record

    def restore_item(self, scope_key, trash_id):
        meta_path = self._trash_meta_path(scope_key)
        with self._lock:
            items = self._read_list(meta_path)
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
            items = self._read_list(meta_path)
            self._write_list(meta_path, [it for it in items if it.get("id") != trash_id])
        return dest

    def delete_forever(self, scope_key, trash_id):
        meta_path = self._trash_meta_path(scope_key)
        with self._lock:
            items = self._read_list(meta_path)
            rec = next((it for it in items if it.get("id") == trash_id), None)
            if not rec:
                return False
        self.storage.delete_item(rec["trash_path"])
        with self._lock:
            items = self._read_list(meta_path)
            self._write_list(meta_path, [it for it in items if it.get("id") != trash_id])
        return True

    def empty_trash(self, scope_key, scope_prefix):
        trash_root = join_rel(scope_prefix, "_trash")
        self.storage.delete_item(trash_root)
        with self._lock:
            self._write_list(self._trash_meta_path(scope_key), [])
