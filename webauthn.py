"""
Zero-dependency WebAuthn (Passkeys / Fingerprint / FaceID) implementation
using pure Python standard library (CBOR subset + ECDSA P-256 / ES256).
"""

import os
import json
import time
import hmac
import struct
import base64
import hashlib
import secrets
import threading

# NIST P-256 (secp256r1) curve constants
_P = 0xFFFFFFFF00000001000000000000000000000000FFFFFFFFFFFFFFFFFFFFFFFF
_A = 0xFFFFFFFF00000001000000000000000000000000FFFFFFFFFFFFFFFFFFFFFFFC
_B = 0x5AC635D8AA3A93E7B3EBBD55769886BC651D06B0CC53B0F63BCE3C3E27D2604B
_N = 0xFFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551
_G = (
    0x6B17D1F2E12C4247F8BCE6E563A440F277037D812DEB33A0F4A13945D898C296,
    0x4FE342E2FE1A7F9B8EE7EB4A7C0F9E162BCE33576B315ECECBB6406837BF51F5,
)

PASSKEYS_META_PATH = "_drop_meta/passkeys.json"
SESSION_SECRET_PATH = "_drop_meta/session_secret.txt"


def b64u_encode(raw):
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def b64u_decode(text):
    pad = "=" * ((4 - len(text) % 4) % 4)
    return base64.urlsafe_b64decode(text + pad)


def _ec_add(p1, p2):
    if p1 is None:
        return p2
    if p2 is None:
        return p1
    x1, y1 = p1
    x2, y2 = p2
    if x1 == x2:
        if (y1 + y2) % _P == 0:
            return None
        lam = ((3 * x1 * x1 + _A) * pow(2 * y1, -1, _P)) % _P
    else:
        lam = ((y2 - y1) * pow(x2 - x1, -1, _P)) % _P
    x3 = (lam * lam - x1 - x2) % _P
    y3 = (lam * (x1 - x3) - y1) % _P
    return (x3, y3)


def _ec_mul(k, pt):
    res = None
    cur = pt
    while k:
        if k & 1:
            res = _ec_add(res, cur)
        cur = _ec_add(cur, cur)
        k >>= 1
    return res


def verify_es256(x_bytes, y_bytes, digest_bytes, der_sig):
    """Verify an ASN.1 DER ECDSA P-256 signature against raw 32-byte (x, y) coords."""
    if len(x_bytes) != 32 or len(y_bytes) != 32 or len(der_sig) < 8 or der_sig[0] != 0x30:
        return False
    idx = 2
    if der_sig[1] & 0x80:
        idx += der_sig[1] & 0x7F
    if idx + 2 >= len(der_sig) or der_sig[idx] != 0x02:
        return False
    r_len = der_sig[idx + 1]
    r = int.from_bytes(der_sig[idx + 2:idx + 2 + r_len], "big")
    idx += 2 + r_len
    if idx + 2 >= len(der_sig) or der_sig[idx] != 0x02:
        return False
    s_len = der_sig[idx + 1]
    s = int.from_bytes(der_sig[idx + 2:idx + 2 + s_len], "big")
    if not (1 <= r < _N and 1 <= s < _N):
        return False

    pub = (int.from_bytes(x_bytes, "big"), int.from_bytes(y_bytes, "big"))
    z = int.from_bytes(digest_bytes, "big")
    w = pow(s, -1, _N)
    pt = _ec_add(_ec_mul((z * w) % _N, _G), _ec_mul((r * w) % _N, pub))
    return pt is not None and (pt[0] % _N) == r


def _cbor_read_uint(buf, pos, add_info):
    if add_info < 24:
        return add_info, pos
    if add_info == 24:
        return buf[pos], pos + 1
    if add_info == 25:
        return struct.unpack_from(">H", buf, pos)[0], pos + 2
    if add_info == 26:
        return struct.unpack_from(">I", buf, pos)[0], pos + 4
    if add_info == 27:
        return struct.unpack_from(">Q", buf, pos)[0], pos + 8
    raise ValueError("Unsupported CBOR integer length")


def decode_cbor(buf, pos=0):
    """Minimal RFC 8949 CBOR decoder for WebAuthn attestation & COSE keys."""
    initial = buf[pos]
    pos += 1
    major = initial >> 5
    add_info = initial & 0x1F

    if major == 0:
        return _cbor_read_uint(buf, pos, add_info)
    if major == 1:
        val, pos = _cbor_read_uint(buf, pos, add_info)
        return -1 - val, pos
    if major == 2:
        ln, pos = _cbor_read_uint(buf, pos, add_info)
        return bytes(buf[pos:pos + ln]), pos + ln
    if major == 3:
        ln, pos = _cbor_read_uint(buf, pos, add_info)
        return bytes(buf[pos:pos + ln]).decode("utf-8"), pos + ln
    if major == 4:
        ln, pos = _cbor_read_uint(buf, pos, add_info)
        arr = []
        for _ in range(ln):
            item, pos = decode_cbor(buf, pos)
            arr.append(item)
        return arr, pos
    if major == 5:
        ln, pos = _cbor_read_uint(buf, pos, add_info)
        mp = {}
        for _ in range(ln):
            k, pos = decode_cbor(buf, pos)
            v, pos = decode_cbor(buf, pos)
            mp[k] = v
        return mp, pos
    if major == 7:
        if add_info == 20:
            return False, pos
        if add_info == 21:
            return True, pos
        if add_info == 22:
            return None, pos
    raise ValueError(f"Unsupported CBOR type: {major}/{add_info}")


class WebAuthnManager:
    """Manages Owner WebAuthn Passkey registration, verification, and session tokens."""

    def __init__(self, storage):
        self.storage = storage
        self._lock = threading.Lock()
        self._challenges = {}  # challenge_b64 -> {"kind": "reg"|"auth", "exp": ts}
        self._secret_cache = None

    def _get_session_secret(self):
        if self._secret_cache:
            return self._secret_cache
        raw = self.storage.read_bytes(SESSION_SECRET_PATH)
        if raw:
            self._secret_cache = raw.decode("utf-8").strip()
            return self._secret_cache
        sec = secrets.token_hex(32)
        self.storage.save_bytes(SESSION_SECRET_PATH, sec.encode("utf-8"))
        self._secret_cache = sec
        return sec

    def issue_owner_token(self, ttl_days=30):
        exp = int(time.time()) + ttl_days * 86400
        payload = f"owner:{exp}".encode("utf-8")
        sig = hmac.new(self._get_session_secret().encode("utf-8"), payload, hashlib.sha256).hexdigest()
        return f"{exp}.{sig}"

    def verify_owner_token(self, token):
        if not token or "." not in token:
            return False
        exp_str, sig = token.split(".", 1)
        try:
            exp = int(exp_str)
        except ValueError:
            return False
        if int(time.time()) > exp:
            return False
        payload = f"owner:{exp}".encode("utf-8")
        expected = hmac.new(self._get_session_secret().encode("utf-8"), payload, hashlib.sha256).hexdigest()
        return hmac.compare_digest(sig, expected)

    def _read_passkeys(self):
        raw = self.storage.read_bytes(PASSKEYS_META_PATH)
        if not raw:
            return {}
        try:
            data = json.loads(raw.decode("utf-8"))
            return data if isinstance(data, dict) else {}
        except Exception:
            return {}

    def _write_passkeys(self, data):
        self.storage.save_bytes(PASSKEYS_META_PATH, json.dumps(data, indent=2).encode("utf-8"))

    def has_passkeys(self):
        with self._lock:
            return bool(self._read_passkeys())

    def list_passkeys(self):
        with self._lock:
            keys = self._read_passkeys()
        return [
            {"id": k, "label": v.get("label", "Passkey"), "created_at": v.get("created_at", 0)}
            for k, v in keys.items()
        ]

    def delete_passkey(self, cred_id):
        with self._lock:
            keys = self._read_passkeys()
            if cred_id not in keys:
                return False
            del keys[cred_id]
            self._write_passkeys(keys)
        return True

    def _new_challenge(self, kind):
        now = int(time.time())
        ch = b64u_encode(secrets.token_bytes(32))
        with self._lock:
            expired = [k for k, v in self._challenges.items() if now > v["exp"]]
            for k in expired:
                del self._challenges[k]
            self._challenges[ch] = {"kind": kind, "exp": now + 180}
        return ch

    def _consume_challenge(self, ch, expected_kind):
        with self._lock:
            rec = self._challenges.pop(ch, None)
        return bool(rec and rec["kind"] == expected_kind and int(time.time()) <= rec["exp"])

    def _verify_client_data(self, client_data_b64, expected_type, expected_origin, expected_kind):
        client_bytes = b64u_decode(client_data_b64)
        cd = json.loads(client_bytes.decode("utf-8"))
        if cd.get("type") != expected_type:
            raise ValueError("Invalid WebAuthn type")
        if expected_origin and cd.get("origin") != expected_origin:
            raise ValueError("WebAuthn origin mismatch")
        if not self._consume_challenge(cd.get("challenge", ""), expected_kind):
            raise ValueError("Challenge expired or invalid")
        return client_bytes

    def begin_register(self, rp_id, rp_name="Termux Drop"):
        ch = self._new_challenge("reg")
        with self._lock:
            existing = list(self._read_passkeys().keys())
        return {
            "challenge": ch,
            "rp": {"name": rp_name, "id": rp_id},
            "user": {"id": b64u_encode(b"termux-drop-owner"), "name": "owner", "displayName": "Vault Owner"},
            "pubKeyCredParams": [{"type": "public-key", "alg": -7}],
            "timeout": 60000,
            "attestation": "none",
            "authenticatorSelection": {"userVerification": "preferred"},
            "excludeCredentials": [{"type": "public-key", "id": cid} for cid in existing],
        }

    def finish_register(self, rp_id, origin, payload):
        self._verify_client_data(payload["clientDataJSON"], "webauthn.create", origin, "reg")
        att_bytes = b64u_decode(payload["attestationObject"])
        att, _ = decode_cbor(att_bytes)
        auth_data = att["authData"]

        if auth_data[:32] != hashlib.sha256(rp_id.encode("utf-8")).digest():
            raise ValueError("RP ID hash mismatch")
        flags = auth_data[32]
        if not (flags & 0x01) or not (flags & 0x40):
            raise ValueError("Missing attested credential data")

        # Parse attestedCredentialData: 16B AAGUID + 2B credIdLen + credId + COSE key
        pos = 37 + 16
        cred_len = struct.unpack_from(">H", auth_data, pos)[0]
        pos += 2
        cred_id = auth_data[pos:pos + cred_len]
        pos += cred_len
        cose_key, _ = decode_cbor(auth_data, pos)
        if cose_key.get(1) != 2 or cose_key.get(3) != -7 or cose_key.get(-1) != 1:
            raise ValueError("Passkey must use ECDSA P-256 (ES256)")
        x_bytes = cose_key[-2]
        y_bytes = cose_key[-3]
        if len(x_bytes) != 32 or len(y_bytes) != 32:
            raise ValueError("Invalid P-256 key coordinates")

        cred_b64 = b64u_encode(cred_id)
        label = (payload.get("label") or "My Device Passkey").strip()[:40]
        with self._lock:
            keys = self._read_passkeys()
            keys[cred_b64] = {
                "id": cred_b64,
                "label": label,
                "x_hex": x_bytes.hex(),
                "y_hex": y_bytes.hex(),
                "created_at": int(time.time()),
            }
            self._write_passkeys(keys)
        return {"id": cred_b64, "label": label}

    def begin_login(self, rp_id):
        ch = self._new_challenge("auth")
        with self._lock:
            existing = list(self._read_passkeys().keys())
        return {
            "challenge": ch,
            "rpId": rp_id,
            "timeout": 60000,
            "userVerification": "preferred",
            "allowCredentials": [{"type": "public-key", "id": cid} for cid in existing],
        }

    def finish_login(self, rp_id, origin, payload):
        client_bytes = self._verify_client_data(payload["clientDataJSON"], "webauthn.get", origin, "auth")
        auth_data = b64u_decode(payload["authenticatorData"])
        sig = b64u_decode(payload["signature"])
        cred_b64 = payload["id"]

        if auth_data[:32] != hashlib.sha256(rp_id.encode("utf-8")).digest():
            raise ValueError("RP ID hash mismatch")
        if not (auth_data[32] & 0x01):
            raise ValueError("User presence flag missing")

        with self._lock:
            rec = self._read_passkeys().get(cred_b64)
        if not rec:
            raise PermissionError("Unknown passkey")

        signed_data = auth_data + hashlib.sha256(client_bytes).digest()
        digest = hashlib.sha256(signed_data).digest()
        if not verify_es256(bytes.fromhex(rec["x_hex"]), bytes.fromhex(rec["y_hex"]), digest, sig):
            raise PermissionError("Invalid passkey signature")

        return self.issue_owner_token()
