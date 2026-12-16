"""Accounts, cookie sessions and role checks for ReliefGrid.

Only the Python standard library is used for hashing, so no new packages are needed.
"""
from __future__ import annotations

import hashlib
import hmac
import os
import secrets
from datetime import datetime, timedelta, timezone
from typing import Any, Callable

from fastapi import Depends, HTTPException, Request
from pydantic import BaseModel, Field

from . import supabase_auth
from .config import SUPABASE_ENABLED
from .db import db

SESSION_COOKIE = "rg_session"
SESSION_HOURS = 12
COOKIE_SECURE = os.getenv("COOKIE_SECURE", "0") == "1"
DEMO_PASSWORD = "relief123"
ROLES = ("admin", "coordinator", "camp_operator", "supplier", "driver")

# Demo accounts. The login screen lists these; the password is the same for all.
DEMO_USERS = [
    {"email": "coordinator@reliefgrid.local", "name": "A. Chandra", "role": "coordinator", "org_id": None},
    {"email": "admin@reliefgrid.local", "name": "R. Iyer", "role": "admin", "org_id": None},
    {"email": "camp@reliefgrid.local", "name": "Lakshmi Nagar Desk", "role": "camp_operator", "org_id": "CAMP-01"},
    {"email": "supplier@reliefgrid.local", "name": "Riverbank Depot", "role": "supplier", "org_id": "SUP-01"},
    {"email": "driver@reliefgrid.local", "name": "R. Kumar", "role": "driver", "org_id": "V-01"},
]


class LoginIn(BaseModel):
    identifier: str | None = Field(default=None, max_length=254)
    email: str | None = Field(default=None, max_length=254)
    phone: str | None = Field(default=None, max_length=32)
    password: str = Field(min_length=1, max_length=200)

    def login_id(self) -> str:
        return (self.identifier or self.email or self.phone or "").strip()


class SignupIn(BaseModel):
    name: str = Field(min_length=2, max_length=80)
    email: str = Field(min_length=3, max_length=254)
    phone: str = Field(default="", max_length=32)
    password: str = Field(min_length=1, max_length=200)


class RegisterIn(BaseModel):
    email: str = Field(min_length=3, max_length=254)
    name: str = Field(min_length=2, max_length=80)
    password: str = Field(min_length=8, max_length=200)
    role: str = "camp_operator"
    org_id: str | None = Field(default=None, max_length=40)


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def token_hash(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    digest = hashlib.scrypt(password.encode("utf-8"), salt=salt, n=2 ** 14, r=8, p=1, dklen=32)
    return f"scrypt${salt.hex()}${digest.hex()}"


def verify_password(password: str, stored: str) -> bool:
    try:
        scheme, salt_hex, digest_hex = stored.split("$")
    except ValueError:
        return False
    if scheme != "scrypt":
        return False
    digest = hashlib.scrypt(password.encode("utf-8"), salt=bytes.fromhex(salt_hex), n=2 ** 14, r=8, p=1, dklen=32)
    return hmac.compare_digest(digest, bytes.fromhex(digest_hex))


PHONE_EMAIL_SUFFIX = "@phone.reliefgrid.local"


def public_user(row: Any) -> dict[str, Any]:
    keys = row.keys()
    email = row["email"] or ""
    phone = row["phone"] if "phone" in keys else None
    if phone:
        phone = "+" + phone.lstrip("+")
    if email.endswith(PHONE_EMAIL_SUFFIX):
        email = ""
    return {"id": row["id"], "email": email, "phone": phone, "name": row["name"], "role": row["role"], "org_id": row["org_id"]}


def create_session(user_id: str) -> str:
    token = secrets.token_urlsafe(32)
    created = datetime.now(timezone.utc)
    expires = created + timedelta(hours=SESSION_HOURS)
    with db() as conn:
        conn.execute("DELETE FROM sessions WHERE expires_at <= ?", (now(),))
        conn.execute(
            "INSERT INTO sessions(token_hash, user_id, created_at, expires_at) VALUES(?,?,?,?)",
            (token_hash(token), user_id, created.isoformat(timespec="seconds"), expires.isoformat(timespec="seconds")),
        )
    return token


def delete_session(token: str) -> None:
    with db() as conn:
        conn.execute("DELETE FROM sessions WHERE token_hash = ?", (token_hash(token),))


def current_user(request: Request) -> dict[str, Any]:
    token = request.cookies.get(SESSION_COOKIE)
    if not token:
        raise HTTPException(401, "Sign in to continue")
    with db() as conn:
        row = conn.execute(
            "SELECT u.id, u.email, u.phone, u.name, u.role, u.org_id FROM sessions s"
            " JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?",
            (token_hash(token), now()),
        ).fetchone()
    if row is None:
        raise HTTPException(401, "Session expired. Sign in again.")
    return public_user(row)


def require_roles(*roles: str) -> Callable[..., dict[str, Any]]:
    def dependency(user: dict[str, Any] = Depends(current_user)) -> dict[str, Any]:
        if user["role"] not in roles:
            raise HTTPException(403, f"This action needs one of these roles: {', '.join(roles)}")
        return user
    return dependency


def link_supabase_user(auth_user: dict[str, Any]) -> dict[str, Any]:
    """Match a Supabase user to a local account, or create one with the lowest role."""
    auth_id = str(auth_user.get("id") or "").strip()
    email = str(auth_user.get("email") or "").strip().lower() or None
    phone = str(auth_user.get("phone") or "").strip() or None
    meta = auth_user.get("user_metadata") or {}
    fallback_name = email.split("@")[0] if email else phone or "ReliefGrid user"
    name = str(meta.get("name") or fallback_name).strip()[:80] or fallback_name
    with db() as conn:
        row = None
        if auth_id:
            row = conn.execute("SELECT * FROM users WHERE auth_id = ?", (auth_id,)).fetchone()
        if row is None and email:
            row = conn.execute("SELECT * FROM users WHERE lower(email) = ?", (email,)).fetchone()
            if row is not None and auth_id and not row["auth_id"]:
                conn.execute("UPDATE users SET auth_id = ? WHERE id = ?", (auth_id, row["id"]))
        if row is None and phone:
            row = conn.execute("SELECT * FROM users WHERE phone = ?", (phone,)).fetchone()
            if row is not None and auth_id and not row["auth_id"]:
                conn.execute("UPDATE users SET auth_id = ? WHERE id = ?", (auth_id, row["id"]))
        if row is not None:
            return public_user(row)
        user_id = f"USR-{secrets.token_hex(4).upper()}"
        stored_email = email or (f"{phone.lstrip('+')}{PHONE_EMAIL_SUFFIX}" if phone else "")
        conn.execute(
            "INSERT INTO users(id, email, name, role, org_id, password_hash, created_at, phone, auth_id) VALUES(?,?,?,?,?,?,?,?,?)",
            (user_id, stored_email, name, "driver", None, "", now(), phone, auth_id or None),
        )
        inserted = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
        return public_user(inserted)


def login_user(identifier: str, password: str) -> dict[str, Any]:
    """Sign in an existing account. Never creates an account."""
    if SUPABASE_ENABLED:
        try:
            auth_user = supabase_auth.signin(identifier, password)
        except supabase_auth.AuthError as exc:
            raise HTTPException(exc.status, exc.detail)
        return link_supabase_user(auth_user)
    try:
        kind, value = supabase_auth.split_identifier(identifier)
    except supabase_auth.AuthError:
        raise HTTPException(401, "No account found for this email or phone. Create an account first.")
    with db() as conn:
        if kind == "email":
            row = conn.execute("SELECT * FROM users WHERE lower(email) = ?", (value,)).fetchone()
        else:
            row = conn.execute("SELECT * FROM users WHERE phone = ?", (value.lstrip("+"),)).fetchone()
    if row is None:
        raise HTTPException(401, "No account found for this email or phone. Create an account first.")
    if not verify_password(password, row["password_hash"]):
        raise HTTPException(401, "Email/phone or password is not correct")
    return public_user(row)


def signup_user(name: str, email: str, phone: str, password: str) -> tuple[dict[str, Any], str]:
    """Create a new account. Returns (user, otp phone or empty string)."""
    if SUPABASE_ENABLED:
        try:
            auth_user, otp_phone = supabase_auth.create_account(name, email, phone, password)
        except supabase_auth.AuthError as exc:
            raise HTTPException(exc.status, exc.detail)
        return link_supabase_user(auth_user), otp_phone
    name = name.strip()
    if len(name) < 2:
        raise HTTPException(422, "Enter your full name.")
    try:
        email_kind, email_value = supabase_auth.split_identifier(email)
    except supabase_auth.AuthError as exc:
        raise HTTPException(exc.status, exc.detail)
    if email_kind != "email":
        raise HTTPException(422, "Enter a valid email address.")
    if len(password) < 8:
        raise HTTPException(422, "Password must be at least 8 characters.")
    phone_value = None
    if phone.strip():
        try:
            phone_kind, phone_raw = supabase_auth.split_identifier(phone)
        except supabase_auth.AuthError as exc:
            raise HTTPException(exc.status, exc.detail)
        if phone_kind != "phone":
            raise HTTPException(422, "Enter a phone number with country code, for example +919876543210.")
        phone_value = phone_raw.lstrip("+")
    with db() as conn:
        if conn.execute("SELECT 1 FROM users WHERE lower(email) = ?", (email_value,)).fetchone():
            raise HTTPException(409, "An account with this email already exists. Sign in instead.")
        if phone_value and conn.execute("SELECT 1 FROM users WHERE phone = ?", (phone_value,)).fetchone():
            raise HTTPException(409, "An account with this phone already exists. Sign in instead.")
        user_id = f"USR-{secrets.token_hex(4).upper()}"
        conn.execute(
            "INSERT INTO users(id, email, name, role, org_id, password_hash, created_at, phone, auth_id) VALUES(?,?,?,?,?,?,?,?,?)",
            (user_id, email_value, name, "driver", None, hash_password(password), now(), phone_value, None),
        )
        row = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
    return public_user(row), ""


def user_by_id(user_id: str) -> dict[str, Any] | None:
    with db() as conn:
        row = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
    return public_user(row) if row else None


def seed_users() -> None:
    """Create the demo accounts once. Safe to call on every start."""
    with db() as conn:
        for user in DEMO_USERS:
            if conn.execute("SELECT 1 FROM users WHERE email = ?", (user["email"],)).fetchone():
                continue
            conn.execute(
                "INSERT INTO users(id, email, name, role, org_id, password_hash, created_at) VALUES(?,?,?,?,?,?,?)",
                (f"USR-{secrets.token_hex(4).upper()}", user["email"], user["name"], user["role"],
                 user["org_id"], hash_password(DEMO_PASSWORD), now()),
            )
