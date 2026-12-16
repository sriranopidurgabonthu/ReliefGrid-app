"""Supabase Auth calls for ReliefGrid.

Sign-in and account creation use the Supabase Auth REST API. Only the server calls it,
so the browser never sees a Supabase key. Standard library only.
"""
from __future__ import annotations

import json
import logging
import re
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

from . import otp
from .config import SUPABASE_ANON_KEY, SUPABASE_ENABLED, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_URL

log = logging.getLogger("reliefgrid.auth.supabase")
EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
MIN_NEW_PASSWORD = 8


class AuthError(Exception):
    def __init__(self, status: int, detail: str) -> None:
        super().__init__(detail)
        self.status = status
        self.detail = detail


def _msg(body: Any) -> str:
    if isinstance(body, dict):
        return str(body.get("msg") or body.get("error_description") or body.get("message") or "Unknown error")
    return "Unknown error"


def _call(method: str, path: str, payload: Any = None, key: str | None = None,
          params: dict[str, Any] | None = None, timeout: int = 10) -> tuple[int, Any]:
    api_key = key or SUPABASE_SERVICE_ROLE_KEY
    url = f"{SUPABASE_URL}{path}"
    if params:
        url += "?" + urllib.parse.urlencode(params)
    headers = {"apikey": api_key, "Authorization": f"Bearer {api_key}"}
    data = None
    if payload is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(payload).encode("utf-8")
    request = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            text = response.read().decode("utf-8")
            return response.status, json.loads(text) if text else {}
    except urllib.error.HTTPError as exc:
        text = exc.read().decode("utf-8", "replace")
        try:
            body = json.loads(text)
        except ValueError:
            body = {"msg": text[:200]}
        return exc.code, body
    except Exception as exc:
        log.warning("Supabase Auth call failed: %s", exc)
        return 0, {"msg": "Supabase Auth is not reachable"}


def split_identifier(raw: str) -> tuple[str, str]:
    """Return ("email", lower email) or ("phone", +E.164 number)."""
    value = raw.strip()
    if "@" in value:
        email = value.lower()
        if len(email) > 254 or not EMAIL_RE.fullmatch(email):
            raise AuthError(422, "Enter a valid email address.")
        return "email", email
    digits = re.sub(r"[\s\-().]", "", value)
    if digits.startswith("+"):
        digits = digits[1:]
    if not digits.isdigit():
        raise AuthError(422, "Enter an email address or a phone number.")
    if len(digits) == 10:
        digits = "91" + digits
    if not 8 <= len(digits) <= 15:
        raise AuthError(422, "Use a phone number with country code, for example +919876543210.")
    return "phone", "+" + digits


def _already_exists(status: int, body: Any) -> bool:
    if status not in (400, 409, 422):
        return False
    code = str(body.get("error_code") or body.get("code") or "").lower() if isinstance(body, dict) else ""
    text = _msg(body).lower()
    return code in {"email_exists", "phone_exists", "user_already_exists"} or "already been registered" in text or "already exists" in text


def password_grant(kind: str, value: str, password: str) -> dict[str, Any] | None:
    """Sign in with a password. Return the session body, or None for bad credentials."""
    status, body = _call("POST", "/auth/v1/token", {kind: value, "password": password},
                         key=SUPABASE_ANON_KEY, params={"grant_type": "password"})
    if status == 200 and isinstance(body, dict) and body.get("user"):
        return body
    if status in (400, 401):
        return None
    log.warning("Supabase password sign-in failed (%s): %s", status, _msg(body))
    raise AuthError(503, "Sign-in service is not available. Try again.")


def admin_create_user(kind: str, value: str, password: str, name: str) -> dict[str, Any] | None:
    """Create a confirmed Supabase user. Return None when the account already exists."""
    payload: dict[str, Any] = {"password": password, "user_metadata": {"name": name}}
    if kind == "email":
        payload["email"] = value
        payload["email_confirm"] = True
    else:
        payload["phone"] = value
        payload["phone_confirm"] = True
    status, body = _call("POST", "/auth/v1/admin/users", payload)
    if status in (200, 201) and isinstance(body, dict) and body.get("id"):
        return body
    if _already_exists(status, body):
        return None
    log.warning("Supabase create user failed (%s): %s", status, _msg(body))
    if status == 0:
        raise AuthError(503, "Sign-in service is not available. Try again.")
    detail = _msg(body)[:150]
    raise AuthError(502, f"Could not create the account. {detail}")


def find_user(kind: str, value: str) -> dict[str, Any] | None:
    """Find a Supabase user by email or phone (admin list, first 1000 users)."""
    status, body = _call("GET", "/auth/v1/admin/users", params={"page": 1, "per_page": 1000})
    if status != 200 or not isinstance(body, dict):
        return None
    wanted_phone = value.lstrip("+")
    for user in body.get("users") or []:
        if kind == "email" and str(user.get("email") or "").lower() == value:
            return user
        if kind == "phone" and str(user.get("phone") or "").lstrip("+") == wanted_phone:
            return user
    return None


def signin(identifier: str, password: str) -> dict[str, Any]:
    """Sign in an existing user. Never creates an account."""
    kind, value = split_identifier(identifier)
    session = password_grant(kind, value, password)
    if session:
        return session["user"]
    if find_user(kind, value) is None:
        raise AuthError(401, "No account found for this email or phone. Create an account first.")
    raise AuthError(401, "Email/phone or password is not correct")


def create_account(name: str, email: str, phone: str, password: str) -> tuple[dict[str, Any], str]:
    """Create a new account. Returns (auth user, otp phone or empty string)."""
    name = name.strip()
    if len(name) < 2:
        raise AuthError(422, "Enter your full name.")
    email_kind, email_value = split_identifier(email)
    if email_kind != "email":
        raise AuthError(422, "Enter a valid email address.")
    if len(password) < MIN_NEW_PASSWORD:
        raise AuthError(422, "Password must be at least 8 characters.")
    phone_raw = phone.strip()
    if not phone_raw and otp.ENABLED:
        raise AuthError(422, "Enter a phone number with country code, for example +919876543210.")
    phone_value = ""
    if phone_raw:
        phone_kind, phone_value = split_identifier(phone_raw)
        if phone_kind != "phone":
            raise AuthError(422, "Enter a phone number with country code, for example +919876543210.")
    if find_user("email", email_value) is not None or (phone_value and find_user("phone", phone_value) is not None):
        raise AuthError(409, "An account with this email or phone already exists. Sign in instead.")
    payload: dict[str, Any] = {"password": password, "email": email_value, "email_confirm": True, "user_metadata": {"name": name}}
    if phone_value:
        payload["phone"] = phone_value
        payload["phone_confirm"] = True
    status, body = _call("POST", "/auth/v1/admin/users", payload)
    if status in (200, 201) and isinstance(body, dict) and body.get("id"):
        session = password_grant("email", email_value, password)
        if session:
            return session["user"], phone_value if otp.ENABLED else ""
        raise AuthError(502, "Account created, but sign-in failed. Try again.")
    if _already_exists(status, body):
        raise AuthError(409, "An account with this email or phone already exists. Sign in instead.")
    log.warning("Supabase create user failed (%s): %s", status, _msg(body))
    if status == 0:
        raise AuthError(503, "Sign-in service is not available. Try again.")
    raise AuthError(502, f"Could not create the account. {_msg(body)[:150]}")


def create_email_user(email: str, password: str, name: str) -> dict[str, Any]:
    """Admin action: create a confirmed email account. Raise 409 if it already exists."""
    kind, value = split_identifier(email)
    if kind != "email":
        raise AuthError(422, "Enter a valid email address.")
    user = admin_create_user(kind, value, password, name)
    if user is None:
        raise AuthError(409, "An account with this email already exists")
    return user


def sync_demo_users(users: list[dict[str, Any]], password: str) -> None:
    """Make sure the demo accounts exist in Supabase with the demo password."""
    if not SUPABASE_ENABLED:
        return
    status, body = _call("GET", "/auth/v1/admin/users", params={"page": 1, "per_page": 1000})
    if status != 200 or not isinstance(body, dict):
        log.warning("Could not list Supabase users: %s", _msg(body))
        return
    existing = {str(user.get("email") or "").lower(): user for user in body.get("users") or []}
    for item in users:
        email = item["email"].lower()
        try:
            row = existing.get(email)
            if row is None:
                admin_create_user("email", email, password, item["name"])
            elif password_grant("email", email, password) is None:
                user_id = row.get("id")
                if user_id:
                    _call("PUT", f"/auth/v1/admin/users/{user_id}", {"password": password, "email_confirm": True})
        except AuthError as exc:
            log.warning("Demo account sync failed for %s: %s", email, exc.detail)
