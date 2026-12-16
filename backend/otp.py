"""Phone OTP codes for new accounts, sent through Sent (SentDm).

The code and expiry live in SQLite. Only the code hash is stored.
Standard library only, same as the Supabase calls.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import logging
import secrets
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from typing import Any

from .config import SENT_DM_API_KEY
from .db import db

log = logging.getLogger("reliefgrid.auth.otp")
ENABLED = bool(SENT_DM_API_KEY)
SENT_DM_URL = "https://api.sent.dm/v3/messages"
TEMPLATE_SLUG = "verify_code_2"
OTP_MINUTES = 10
MAX_ATTEMPTS = 5
RESEND_SECONDS = 30


class OtpError(Exception):
    def __init__(self, status: int, detail: str) -> None:
        super().__init__(detail)
        self.status = status
        self.detail = detail


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _hash(identifier: str, code: str) -> str:
    return hashlib.sha256(f"{identifier}:{code}".encode("utf-8")).hexdigest()


def pending(identifier: str) -> dict[str, Any] | None:
    """Return the open OTP row for this login id, if any."""
    with db() as conn:
        row = conn.execute(
            "SELECT identifier, code_hash, phone, user_id, expires_at, attempts FROM pending_otps WHERE identifier = ?",
            (identifier,),
        ).fetchone()
    return dict(row) if row else None


def pending_by_user(user_id: str) -> dict[str, Any] | None:
    """Return the open OTP row for this local user id, if any."""
    with db() as conn:
        row = conn.execute(
            "SELECT identifier, phone, user_id, expires_at, attempts FROM pending_otps WHERE user_id = ?",
            (user_id,),
        ).fetchone()
    return dict(row) if row else None


def cooldown_remaining(identifier: str) -> int:
    """Seconds the user must wait before another code is sent to this login id."""
    with db() as conn:
        row = conn.execute("SELECT sent_at FROM pending_otps WHERE identifier = ?", (identifier,)).fetchone()
    if not row or not row["sent_at"]:
        return 0
    elapsed = (datetime.now(timezone.utc) - datetime.fromisoformat(row["sent_at"])).total_seconds()
    if elapsed >= RESEND_SECONDS:
        return 0
    return max(1, int(RESEND_SECONDS - elapsed) + 1)


def _send(phone: str, code: str) -> bool:
    payload = {
        "channel": ["sent"],
        "template": {"slug": TEMPLATE_SLUG, "parameters": {"var_1": code}},
        "to": [phone],
    }
    request = urllib.request.Request(
        SENT_DM_URL,
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "x-api-key": SENT_DM_API_KEY,
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": "ReliefGrid/1.0",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            return 200 <= response.status < 300
    except urllib.error.HTTPError as exc:
        log.warning("Sent OTP request failed with status %s: %s", exc.code, exc.read().decode("utf-8", "replace")[:120])
    except Exception as exc:
        log.warning("Sent OTP request failed: %s", exc)
    return False


def issue(identifier: str, user_id: str, phone: str) -> None:
    """Create a fresh 6-digit code for this login id and send it by SMS."""
    wait = cooldown_remaining(identifier)
    if wait:
        raise OtpError(429, f"A code was sent already. Wait {wait} seconds before you ask for a new one.")
    current = datetime.now(timezone.utc)
    code = f"{secrets.randbelow(1_000_000):06d}"
    expires = (current + timedelta(minutes=OTP_MINUTES)).isoformat(timespec="seconds")
    sent_at = current.isoformat(timespec="seconds")
    with db() as conn:
        conn.execute(
            "INSERT INTO pending_otps(identifier, code_hash, phone, user_id, expires_at, attempts, sent_at)"
            " VALUES(?,?,?,?,?,0,?) ON CONFLICT(identifier) DO UPDATE SET"
            " code_hash = excluded.code_hash, phone = excluded.phone, user_id = excluded.user_id,"
            " expires_at = excluded.expires_at, attempts = 0, sent_at = excluded.sent_at",
            (identifier, _hash(identifier, code), phone, user_id, expires, sent_at),
        )
    if not _send(phone, code):
        with db() as conn:
            conn.execute("UPDATE pending_otps SET sent_at = NULL WHERE identifier = ?", (identifier,))
        raise OtpError(503, "Could not send the verification code. Try again.")


def verify(identifier: str, code: str) -> str:
    """Check a code and return the local user id. Delete the code on success."""
    row = pending(identifier)
    if row is None:
        raise OtpError(401, "Sign in again to get a new verification code.")
    if row["expires_at"] <= _now():
        raise OtpError(401, "This code expired. Sign in again to get a new code.")
    if row["attempts"] >= MAX_ATTEMPTS:
        raise OtpError(429, "Too many wrong codes. Sign in again to get a new code.")
    if not hmac.compare_digest(row["code_hash"], _hash(identifier, code.strip())):
        with db() as conn:
            conn.execute("UPDATE pending_otps SET attempts = attempts + 1 WHERE identifier = ?", (identifier,))
        raise OtpError(401, "The code is not correct. Check the code and try again.")
    with db() as conn:
        conn.execute("DELETE FROM pending_otps WHERE identifier = ?", (identifier,))
    return row["user_id"]
