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

import base64
from storage import clean_rel_path, join_rel, RESERVED_TOP_DIRS

SHARES_META_PATH = "_drop_meta/shares.json"
GUESTS_META_PATH = "_drop_meta/guests.json"
RECOVERY_META_PATH = "_drop_meta/recovery.json"
PIN_OVERRIDE_META_PATH = "_drop_meta/owner_pin_override.json"
FOLDER_SIGNER_PATH = "_drop_meta/folder_signer.json"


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
        self.storage.delete_item(f"_drop_meta/folder_locks_guest_{clean_slug}.json")
        with self._lock:
            guests = self._read_json(GUESTS_META_PATH)
            if clean_slug in guests:
                del guests[clean_slug]
                self._write_json(GUESTS_META_PATH, guests)
        return True

    def reset_guest_pin(self, slug, new_pin):
        """Allow Owner to reset a misplaced Guest Space passcode."""
        clean_slug = _slugify(slug)
        if not clean_slug or len(new_pin.strip()) < 3:
            raise ValueError("Guest space name and new passcode (min 3 chars) required")
        with self._lock:
            guests = self._read_json(GUESTS_META_PATH)
            if clean_slug not in guests:
                raise ValueError("Guest space not found")
            guests[clean_slug]["pin_hash"] = _hash_secret(new_pin.strip())
            guests[clean_slug]["updated_at"] = time.time()
            self._write_json(GUESTS_META_PATH, guests)
        return True

    # --- Owner PIN Override & Emergency Recovery Key ---

    def is_owner_pin_protected(self):
        if self.access_pin:
            return True
        ov = self._read_json(PIN_OVERRIDE_META_PATH)
        return bool(ov.get("pin_hash"))

    def verify_owner_pin(self, req_pin):
        req_pin = (req_pin or "").strip()
        ov = self._read_json(PIN_OVERRIDE_META_PATH)
        if ov.get("pin_hash"):
            return bool(req_pin and _verify_secret(req_pin, ov["pin_hash"]))
        if not self.access_pin:
            return True
        return hmac.compare_digest(req_pin, self.access_pin)

    def has_recovery_code(self):
        rec = self._read_json(RECOVERY_META_PATH)
        return bool(rec.get("code_hash"))

    @staticmethod
    def _normalize_recovery_code(code):
        return re.sub(r"[^A-Z0-9]", "", (code or "").upper())

    def generate_recovery_code(self):
        """Generate a one-time Emergency Recovery Key (DROP-XXXX-XXXX-XXXX) and store its hash."""
        alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
        parts = ["".join(secrets.choice(alphabet) for _ in range(4)) for _ in range(3)]
        formatted = "DROP-" + "-".join(parts)
        norm = self._normalize_recovery_code(formatted)
        with self._lock:
            self._write_json(
                RECOVERY_META_PATH,
                {"code_hash": _hash_secret(norm), "created_at": time.time()},
            )
        return formatted

    def verify_recovery_code(self, code):
        norm = self._normalize_recovery_code(code)
        if len(norm) < 8:
            return False
        rec = self._read_json(RECOVERY_META_PATH)
        stored = rec.get("code_hash", "")
        return bool(stored and _verify_secret(norm, stored))

    def verify_and_reset_owner_pin(self, recovery_code, new_pin):
        """Verify Emergency Recovery Key and set a persistent Owner PIN override."""
        if not self.verify_recovery_code(recovery_code):
            raise PermissionError("Invalid recovery key")
        new_pin = (new_pin or "").strip()
        if len(new_pin) < 4:
            raise ValueError("New Owner PIN must be at least 4 characters")
        with self._lock:
            self._write_json(
                PIN_OVERRIDE_META_PATH,
                {"pin_hash": _hash_secret(new_pin), "updated_at": time.time()},
            )
        return True

    # --- Locked Folders & Unlock Recovery ---

    def _folder_locks_path(self, space_key):
        safe_key = re.sub(r"[^a-zA-Z0-9_-]", "_", space_key or "owner")
        return f"_drop_meta/folder_locks_{safe_key}.json"

    def _get_folder_signer(self):
        with self._lock:
            data = self._read_json(FOLDER_SIGNER_PATH)
            key_hex = data.get("key")
            if not key_hex:
                key_hex = secrets.token_hex(32)
                self._write_json(FOLDER_SIGNER_PATH, {"key": key_hex})
        return bytes.fromhex(key_hex)

    def _mint_folder_token(self, space_key, rel_dir, ttl_seconds=43200):
        clean_dir = clean_rel_path(rel_dir, allow_empty=False)
        exp = int(time.time()) + ttl_seconds
        payload = f"{space_key}|{clean_dir}|{exp}"
        sig = hmac.new(self._get_folder_signer(), payload.encode("utf-8"), hashlib.sha256).hexdigest()[:32]
        raw_tok = f"{payload}|{sig}".encode("utf-8")
        return base64.urlsafe_b64encode(raw_tok).decode("ascii").rstrip("=")

    def verify_folder_token(self, space_key, rel_dir, token):
        if not token:
            return False
        try:
            padded = token + "=" * (-len(token) % 4)
            decoded = base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8")
            t_space, t_dir, exp_s, sig = decoded.rsplit("|", 3)
            if t_space != space_key or t_dir != rel_dir:
                return False
            if int(exp_s) < int(time.time()):
                return False
            payload = f"{t_space}|{t_dir}|{exp_s}"
            expected = hmac.new(self._get_folder_signer(), payload.encode("utf-8"), hashlib.sha256).hexdigest()[:32]
            return hmac.compare_digest(sig, expected)
        except Exception:
            return False

    def extract_folder_tokens(self, headers, query_params):
        tokens = []
        hdr = (headers.get("X-Folder-Tokens") or "").strip()
        if hdr:
            tokens.extend([t.strip() for t in hdr.split(",") if t.strip()])
        qtok = (query_params.get("ftok", [""])[0] or "").strip()
        if qtok:
            tokens.extend([t.strip() for t in qtok.split(",") if t.strip()])
        return tokens

    def get_locked_folders(self, space_key):
        data = self._read_json(self._folder_locks_path(space_key))
        return {
            path: {"hint": rec.get("hint", ""), "created_at": rec.get("created_at", 0)}
            for path, rec in data.items()
            if isinstance(rec, dict) and rec.get("pin_hash")
        }

    def lock_folder(self, space_key, rel_dir, pin, hint=""):
        clean_dir = clean_rel_path(rel_dir, allow_empty=False)
        pin = (pin or "").strip()
        if len(pin) < 3:
            raise ValueError("Folder passcode must be at least 3 characters")
        meta_path = self._folder_locks_path(space_key)
        with self._lock:
            data = self._read_json(meta_path)
            data[clean_dir] = {
                "pin_hash": _hash_secret(pin),
                "hint": (hint or "").strip()[:80],
                "created_at": time.time(),
            }
            self._write_json(meta_path, data)
        return {"folder": clean_dir, "token": self._mint_folder_token(space_key, clean_dir)}

    def unlock_folder(self, space_key, rel_dir, pin):
        clean_dir = clean_rel_path(rel_dir, allow_empty=False)
        data = self._read_json(self._folder_locks_path(space_key))
        rec = data.get(clean_dir)
        if not rec:
            raise ValueError("Folder is not locked")
        if not _verify_secret((pin or "").strip(), rec.get("pin_hash", "")):
            raise PermissionError("Incorrect folder password or PIN")
        return self._mint_folder_token(space_key, clean_dir)

    def remove_folder_lock(self, space_key, rel_dir, pin):
        clean_dir = clean_rel_path(rel_dir, allow_empty=False)
        meta_path = self._folder_locks_path(space_key)
        with self._lock:
            data = self._read_json(meta_path)
            rec = data.get(clean_dir)
            if not rec:
                return False
            if not _verify_secret((pin or "").strip(), rec.get("pin_hash", "")):
                raise PermissionError("Incorrect folder password or PIN")
            del data[clean_dir]
            self._write_json(meta_path, data)
        return True

    def recover_folder_lock(self, ctx, rel_dir, owner_pin="", recovery_code="", remove_lock=False, new_pin=""):
        """Unlock/reset a locked folder when folder password was misplaced, using Owner authority/Recovery Key."""
        clean_dir = clean_rel_path(rel_dir, allow_empty=False)
        space_key = ctx["space_key"]
        meta_path = self._folder_locks_path(space_key)

        # Verify authority:
        # 1. Valid recovery_code always works for recovery
        # 2. Valid owner_pin works (if PIN is configured)
        # 3. Authenticated owner session with no Owner PIN configured works directly
        authorized = False
        if recovery_code and self.verify_recovery_code(recovery_code):
            authorized = True
        elif self.is_owner_pin_protected():
            if owner_pin and self.verify_owner_pin(owner_pin):
                authorized = True
        elif ctx["role"] == "owner":
            authorized = True

        if not authorized:
            raise PermissionError("Provide your Owner PIN or Emergency Recovery Key to unlock this folder")

        with self._lock:
            data = self._read_json(meta_path)
            if clean_dir not in data:
                raise ValueError("Folder is not locked")
            if remove_lock:
                del data[clean_dir]
                self._write_json(meta_path, data)
                return {"removed": True, "token": ""}
            if new_pin:
                if len(new_pin.strip()) < 3:
                    raise ValueError("New folder passcode must be at least 3 characters")
                data[clean_dir]["pin_hash"] = _hash_secret(new_pin.strip())
                data[clean_dir]["updated_at"] = time.time()
                self._write_json(meta_path, data)

        return {"removed": False, "token": self._mint_folder_token(space_key, clean_dir)}

    def required_locked_ancestor(self, ctx, user_rel_path, tokens_list):
        """Return (locked_rel_dir, hint) if accessing path requires a folder unlock token not present."""
        if ctx["role"] == "share":
            # Share links explicitly authorized by Owner stay accessible unless folder locked under owner
            return None, ""
        cleaned = clean_rel_path(user_rel_path, allow_empty=True)
        if not cleaned:
            return None, ""
        locks = self.get_locked_folders(ctx["space_key"])
        if not locks:
            return None, ""
        parts = cleaned.split("/")
        cur = ""
        for p in parts:
            cur = f"{cur}/{p}" if cur else p
            if cur in locks:
                if not any(self.verify_folder_token(ctx["space_key"], cur, t) for t in tokens_list):
                    return cur, locks[cur].get("hint", "")
        return None, ""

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

        if self.is_owner_pin_protected():
            owner_sess = (headers.get("X-Owner-Session") or query_params.get("osess", [""])[0]).strip()
            if owner_sess and self.webauthn and self.webauthn.verify_owner_token(owner_sess):
                pass
            else:
                req_pin = (headers.get("X-Access-Pin") or query_params.get("pin", [""])[0]).strip()
                if not self.verify_owner_pin(req_pin):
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
