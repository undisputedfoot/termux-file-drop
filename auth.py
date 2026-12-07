"""
Authentication, Workspace Isolation, and Share Link management.
Supports:
  - Owner access (optional ACCESS_PIN)
  - Isolated Guest Spaces (_guests/<slug>/) with personal passcodes
  - Shareable expiring links (read-only file/folder or isolated guest dropbox)
"""

import re
import json
import time
import hmac
import hashlib
import secrets
import threading

from storage import clean_rel_path, join_rel, RESERVED_TOP_DIRS

SHARES_META_PATH = "_drop_meta/shares.json"
GUESTS_META_PATH = "_drop_meta/guests.json"


def _slugify(name):
    """Sanitize a guest space name into a safe directory slug."""
    slug = re.sub(r"[^a-zA-Z0-9_-]+", "-", (name or "").strip().lower()).strip("-_")
    return slug[:32]


def _hash_secret(pin, salt=None):
    """Hash a passcode with a random salt using PBKDF2-HMAC-SHA256."""
    if salt is None:
        salt = secrets.token_hex(16)
    digest = hashlib.pbkdf2_hmac("sha256", pin.encode("utf-8"), salt.encode("utf-8"), 60000).hex()
    return f"{salt}${digest}"


def _verify_secret(pin, stored):
    """Verify a passcode against a stored PBKDF2 hash."""
    if not stored or "$" not in stored:
        return False
    salt, expected = stored.split("$", 1)
    actual = hashlib.pbkdf2_hmac("sha256", pin.encode("utf-8"), salt.encode("utf-8"), 60000).hex()
    return hmac.compare_digest(actual, expected)


class AccessManager:
    """Manages Owner auth, Share Links, and isolated Guest Spaces."""

    def __init__(self, storage, access_pin="", allow_guest_spaces=True, webauthn=None):
        self.storage = storage
        self.access_pin = access_pin.strip()
        self.allow_guest_spaces = allow_guest_spaces
        self.webauthn = webauthn
        self._lock = threading.Lock()

    def _read_json(self, meta_path):
        raw = self.storage.read_bytes(meta_path)
        if not raw:
            return {}
        try:
            data = json.loads(raw.decode("utf-8"))
            return data if isinstance(data, dict) else {}
        except Exception:
            return {}

    def _write_json(self, meta_path, data):
        self.storage.save_bytes(meta_path, json.dumps(data, indent=2).encode("utf-8"))

    # --- Share Links ---

    @staticmethod
    def sanitize_share(rec):
        if not rec:
            return None
        clean = dict(rec)
        clean["has_password"] = bool(clean.pop("password_hash", ""))
        return clean

    def create_share(
        self,
        target_path,
        share_type="file",
        ttl_hours=0,
        label="",
        alias="",
        password="",
        max_downloads=0,
        burn_file=False,
    ):
        """Create a persistent share token for a file, folder, or isolated guest space."""
        if share_type not in ("file", "folder", "guest"):
            raise ValueError("Invalid share type")

        if share_type == "guest":
            slug = _slugify(label or target_path) or f"friend-{secrets.token_hex(3)}"
            self.storage.create_folder(join_rel("_guests", slug))
            scoped_target = join_rel("_guests", slug)
        else:
            scoped_target = clean_rel_path(target_path, allow_empty=False)
            slug = ""

        clean_alias = (alias or "").strip()
        if clean_alias:
            if not re.fullmatch(r"[a-zA-Z0-9_-]{2,40}", clean_alias):
                raise ValueError("Alias must be 2-40 letters, numbers, '-' or '_'")
            token = clean_alias
        else:
            token = secrets.token_urlsafe(12)

        now = int(time.time())
        expires_at = (now + int(ttl_hours * 3600)) if ttl_hours and ttl_hours > 0 else 0
        max_dl = max(0, int(max_downloads or 0))
        pw = (password or "").strip()

        record = {
            "token": token,
            "type": share_type,
            "path": scoped_target,
            "label": label or (slug if share_type == "guest" else scoped_target.rsplit("/", 1)[-1]),
            "space": slug,
            "created_at": now,
            "expires_at": expires_at,
            "max_downloads": max_dl,
            "downloads": 0,
            "burn_file": bool(burn_file and share_type == "file" and max_dl > 0),
            "password_hash": _hash_secret(pw) if pw else "",
        }
        with self._lock:
            shares = self._read_json(SHARES_META_PATH)
            if clean_alias and token in shares:
                raise ValueError("Custom short link already exists")
            shares[token] = record
            self._write_json(SHARES_META_PATH, shares)
        return self.sanitize_share(record)

    def list_shares(self):
        """List active share records (auto-pruning expired ones)."""
        now = int(time.time())
        with self._lock:
            shares = self._read_json(SHARES_META_PATH)
            active = {
                tok: rec
                for tok, rec in shares.items()
                if (not rec.get("expires_at") or rec["expires_at"] > now)
                and (not rec.get("max_downloads") or rec.get("downloads", 0) < rec["max_downloads"])
            }
            if len(active) != len(shares):
                self._write_json(SHARES_META_PATH, active)
        items = [self.sanitize_share(r) for r in active.values()]
        items.sort(key=lambda r: r.get("created_at", 0), reverse=True)
        return items

    def revoke_share(self, token):
        """Delete a share token."""
        with self._lock:
            shares = self._read_json(SHARES_META_PATH)
            if token not in shares:
                return False
            del shares[token]
            self._write_json(SHARES_META_PATH, shares)
        return True

    def get_share(self, token):
        """Return a valid, non-expired share record or None."""
        if not token:
            return None
        with self._lock:
            shares = self._read_json(SHARES_META_PATH)
            rec = shares.get(token)
        if not rec:
            return None
        exp = rec.get("expires_at", 0)
        if exp and int(time.time()) > exp:
            self.revoke_share(token)
            return None
        max_dl = rec.get("max_downloads", 0)
        if max_dl and rec.get("downloads", 0) >= max_dl:
            self.revoke_share(token)
            return None
        return rec

    def record_share_download(self, token):
        """Increment share download counter; revoke if max_downloads reached. Returns (exhausted, burn_file_path)."""
        if not token:
            return False, None
        burn_path = None
        exhausted = False
        with self._lock:
            shares = self._read_json(SHARES_META_PATH)
            rec = shares.get(token)
            if not rec:
                return False, None
            rec["downloads"] = rec.get("downloads", 0) + 1
            max_dl = rec.get("max_downloads", 0)
            if max_dl and rec["downloads"] >= max_dl:
                exhausted = True
                if rec.get("burn_file") and rec.get("type") == "file":
                    burn_path = rec["path"]
                del shares[token]
            else:
                shares[token] = rec
            self._write_json(SHARES_META_PATH, shares)
        return exhausted, burn_path

    # --- Guest Spaces ---

    def open_or_create_guest_space(self, space_name, pin):
        """Open an existing guest space or create a new isolated one."""
        if not self.allow_guest_spaces:
            raise PermissionError("Guest spaces are disabled")
        slug = _slugify(space_name)
        if len(slug) < 2:
            raise ValueError("Space name must be at least 2 letters or numbers")
        pin = (pin or "").strip()
        if len(pin) < 3:
            raise ValueError("Passcode must be at least 3 characters")

        with self._lock:
            guests = self._read_json(GUESTS_META_PATH)
            existing = guests.get(slug)
            if existing:
                if not _verify_secret(pin, existing.get("pin_hash", "")):
                    raise PermissionError("Wrong passcode for this space (or name already taken)")
                created = False
            else:
                guests[slug] = {
                    "slug": slug,
                    "display_name": space_name.strip()[:40],
                    "pin_hash": _hash_secret(pin),
                    "created_at": int(time.time()),
                }
                self._write_json(GUESTS_META_PATH, guests)
                created = True

        self.storage.create_folder(join_rel("_guests", slug))
        return {"space": slug, "created": created}

    def list_guest_spaces(self):
        """Return all guest spaces visible to the Owner."""
        with self._lock:
            guests = self._read_json(GUESTS_META_PATH)
        folder_entries = self.storage.list_dir("_guests", include_reserved=True)
        known = {}
        for slug, info in guests.items():
            known[slug] = {
                "slug": slug,
                "display_name": info.get("display_name", slug),
                "created_at": info.get("created_at", 0),
                "has_passcode": True,
            }
        for item in folder_entries:
            if item["is_dir"] and item["name"] not in known:
                known[item["name"]] = {
                    "slug": item["name"],
                    "display_name": item["name"],
                    "created_at": item.get("mtime_ts", 0),
                    "has_passcode": False,
                }
        result = list(known.values())
        result.sort(key=lambda x: x["slug"])
        return result

    def delete_guest_space(self, slug):
        """Delete a guest space and its metadata (Owner only)."""
        clean_slug = _slugify(slug)
        if not clean_slug:
            return False
        self.storage.delete_item(join_rel("_guests", clean_slug))
        self.storage.delete_item(f"_drop_meta/notes_guest_{clean_slug}.json")
        self.storage.delete_item(f"_drop_meta/trash_guest_{clean_slug}.json")
        self.storage.delete_item(f"_drop_meta/meta_guest_{clean_slug}.json")
        self.storage.delete_item(f"_drop_meta/versions_guest_{clean_slug}.json")
        with self._lock:
            guests = self._read_json(GUESTS_META_PATH)
            if clean_slug in guests:
                del guests[clean_slug]
                self._write_json(GUESTS_META_PATH, guests)
        return True

    # --- Request Authorization ---

    def _extract_share_token(self, headers, query_params):
        return (
            headers.get("X-Share-Token")
            or query_params.get("share", [""])[0]
            or query_params.get("s", [""])[0]
        ).strip()

    def is_share_password_locked(self, headers, query_params):
        """Return True if request carries a valid share token whose password is missing/wrong."""
        tok = self._extract_share_token(headers, query_params)
        if not tok:
            return False
        rec = self.get_share(tok)
        if not rec or not rec.get("password_hash"):
            return False
        spw = (headers.get("X-Share-Password") or query_params.get("spw", [""])[0]).strip()
        return not _verify_secret(spw, rec["password_hash"])

    def resolve_context(self, headers, query_params):
        """Determine caller identity and workspace scope from request headers/query."""
        share_tok = self._extract_share_token(headers, query_params)
        if share_tok:
            rec = self.get_share(share_tok)
            if not rec:
                return None
            if rec.get("password_hash"):
                spw = (headers.get("X-Share-Password") or query_params.get("spw", [""])[0]).strip()
                if not _verify_secret(spw, rec["password_hash"]):
                    return None
            clean_rec = self.sanitize_share(rec)
            if rec["type"] == "guest":
                g_slug = rec.get("space") or rec["path"].split("/")[-1]
                return {
                    "role": "guest",
                    "read_only": False,
                    "scope_prefix": rec["path"],
                    "space_key": f"guest_{g_slug}",
                    "space_name": rec.get("label") or rec.get("space") or "Guest Space",
                    "share_info": clean_rec,
                }
            return {
                "role": "share",
                "read_only": True,
                "scope_prefix": rec["path"],
                "space_key": f"share_{share_tok}",
                "space_name": rec.get("label") or "Shared",
                "share_info": clean_rec,
            }

        guest_space = _slugify(
            headers.get("X-Guest-Space") or query_params.get("guest_space", [""])[0]
        )
        guest_pin = (
            headers.get("X-Guest-Pin") or query_params.get("guest_pin", [""])[0]
        ).strip()
        if guest_space and guest_pin:
            with self._lock:
                guests = self._read_json(GUESTS_META_PATH)
                rec = guests.get(guest_space)
            if not rec or not _verify_secret(guest_pin, rec.get("pin_hash", "")):
                return None
            return {
                "role": "guest",
                "read_only": False,
                "scope_prefix": join_rel("_guests", guest_space),
                "space_key": f"guest_{guest_space}",
                "space_name": rec.get("display_name") or guest_space,
                "share_info": None,
            }

        if self.access_pin:
            owner_sess = (headers.get("X-Owner-Session") or query_params.get("osess", [""])[0]).strip()
            if owner_sess and self.webauthn and self.webauthn.verify_owner_token(owner_sess):
                pass
            else:
                req_pin = (headers.get("X-Access-Pin") or query_params.get("pin", [""])[0]).strip()
                if not hmac.compare_digest(req_pin, self.access_pin):
                    return None

        return {
            "role": "owner",
            "read_only": False,
            "scope_prefix": "",
            "space_key": "owner",
            "space_name": "My Files",
            "share_info": None,
        }

    def scope_path(self, ctx, user_rel_path, allow_empty=True, allow_owner_guests=False):
        """Map a workspace-relative path to a full storage path within caller boundaries."""
        cleaned = clean_rel_path(user_rel_path, allow_empty=allow_empty)

        if ctx["role"] == "share":
            rec = ctx["share_info"]
            if rec["type"] == "file":
                if cleaned and cleaned != rec["path"].rsplit("/", 1)[-1]:
                    raise PermissionError("Access outside shared file")
                return rec["path"]
            return join_rel(ctx["scope_prefix"], cleaned) if cleaned else ctx["scope_prefix"]

        if ctx["role"] == "guest":
            return join_rel(ctx["scope_prefix"], cleaned) if cleaned else ctx["scope_prefix"]

        # Owner role: block direct access to _drop_meta; allow _guests only when requested
        top = cleaned.split("/", 1)[0] if cleaned else ""
        if top == "_drop_meta":
            raise PermissionError("Cannot access internal metadata")
        if top == "_guests" and not allow_owner_guests:
            raise PermissionError("Use Guest Spaces panel to manage guest folders")
        return cleaned
