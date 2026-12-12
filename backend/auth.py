import base64
import binascii
import hmac
import json
import secrets
import time
from hashlib import sha256
from typing import Literal

from pydantic import AliasChoices, Field

from .models import Input, ShortText
from .store import Store, StoreError


Role = Literal["viewer", "reviewer", "admin", "guest_demo"]


class Login(Input):
    role: Role | None = Field(default=None, validation_alias=AliasChoices("role", "mode"))
    username: ShortText | None = None
    password: str | None = Field(default=None, max_length=500)


class Account(Input):
    role: Literal["viewer", "reviewer", "admin"]
    password: str = Field(min_length=1, max_length=500, repr=False)


class Actor(Input):
    username: ShortText
    role: Role


class LoginResult(Input):
    access_token: str
    token_type: Literal["bearer"] = "bearer"
    expires_in: int
    user: Actor


def encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode("ascii").rstrip("=")


def decode(data: str) -> bytes:
    return base64.b64decode(data + "=" * (-len(data) % 4), altchars=b"-_", validate=True)


class Auth:
    def __init__(
        self, store: Store, secret: str | None, accounts: dict[str, Account], *,
        allow_guest_demo: bool = True, demo_open_readonly: bool = False,
        demo_full_experience: bool = False,
    ):
        if secret and len(secret.encode()) < 32:
            raise ValueError("PANDA_AUTH_SECRET must contain at least 32 bytes")
        self.secret = (secret or secrets.token_urlsafe(48)).encode()
        self.store = store
        self.accounts = accounts
        self.allow_guest_demo = allow_guest_demo
        self.demo_open_readonly = demo_open_readonly
        self.demo_full_experience = demo_full_experience and allow_guest_demo
        self.ttl = 8 * 3600
        self.invalid_password = secrets.token_urlsafe(32).encode()
        self._failed_logins: dict[str, list[float]] = {}
        self._max_failures = 10
        self._window_seconds = 60.0
        with store.connect(write=True) as db:
            db.execute("CREATE TABLE IF NOT EXISTS revoked_tokens (id TEXT PRIMARY KEY, expires INTEGER NOT NULL)")

    def login(self, data: Login) -> LoginResult:
        if data.role == "guest_demo" and not self.allow_guest_demo:
            raise StoreError(403, "guest_demo_disabled")
        if data.role == "guest_demo" and data.username is None and data.password is None:
            user = Actor(username="guest_demo", role="guest_demo")
        else:
            key = data.username or "__anon__"
            now_ts = time.monotonic()
            attempts = [ts for ts in self._failed_logins.get(key, []) if now_ts - ts < self._window_seconds]
            if len(attempts) >= self._max_failures:
                self._failed_logins[key] = attempts
                raise StoreError(429, "too_many_login_attempts")
            account = self.accounts.get(data.username or "")
            supplied = sha256((data.password or "").encode()).digest()
            expected = sha256(account.password.encode() if account else self.invalid_password).digest()
            matched = hmac.compare_digest(supplied, expected)
            if not account or not matched or (data.role and data.role != account.role):
                attempts.append(now_ts)
                self._failed_logins[key] = attempts
                raise StoreError(401, "invalid_credentials")
            self._failed_logins.pop(key, None)
            user = Actor(username=data.username, role=account.role)
        payload = encode(json.dumps({
            **user.model_dump(), "exp": int(time.time()) + self.ttl, "jti": secrets.token_hex(20),
        }, separators=(",", ":")).encode())
        signature = encode(hmac.digest(self.secret, payload.encode(), "sha256"))
        return LoginResult(access_token=f"{payload}.{signature}", expires_in=self.ttl, user=user)

    def identify(self, header: str | None) -> tuple[Actor, dict]:
        if not header:
            if self.demo_full_experience:
                return Actor(username="demo_judge", role="admin"), {}
            if self.demo_open_readonly:
                return Actor(username="demo", role="viewer"), {}
            raise StoreError(401, "bearer_token_required")
        if len(header) > 4096:
            raise StoreError(401, "bearer_token_required")
        scheme, _, token = header.partition(" ")
        if scheme.lower() != "bearer":
            raise StoreError(401, "bearer_token_required")
        try:
            payload, signature = token.split(".")
            if not hmac.compare_digest(decode(signature), hmac.digest(self.secret, payload.encode("ascii"), "sha256")):
                raise ValueError
            data = json.loads(decode(payload))
            if data["exp"] <= time.time():
                raise ValueError
            actor = Actor(username=data["username"], role=data["role"])
        except (TypeError, ValueError, KeyError, binascii.Error):
            raise StoreError(401, "invalid_or_expired_token") from None
        if actor.role == "guest_demo" and not self.allow_guest_demo:
            raise StoreError(403, "guest_demo_disabled")
        if actor.role != "guest_demo":
            account = self.accounts.get(actor.username)
            if not account or account.role != actor.role:
                raise StoreError(401, "invalid_or_expired_token")
        with self.store.connect() as db:
            if db.execute("SELECT 1 FROM revoked_tokens WHERE id = ?", (data["jti"],)).fetchone():
                raise StoreError(401, "token_revoked")
        return actor, data

    def logout(self, data: dict):
        if data:
            with self.store.connect(write=True) as db:
                db.execute("DELETE FROM revoked_tokens WHERE expires <= ?", (int(time.time()),))
                db.execute("INSERT OR IGNORE INTO revoked_tokens VALUES (?, ?)", (data["jti"], data["exp"]))


def guest_can_read(store: Store, path: str) -> bool:
    parts = path.removeprefix("/api/v1/").strip("/").split("/")
    if parts in (["batches"], ["sources"], ["sources", "reliability"], ["experiences"]):
        return True
    if parts[0] == "experiences" and (len(parts) == 2 or len(parts) == 3 and parts[2] == "evidence"):
        return True
    if len(parts) < 2:
        return False
    resource, identity = parts[:2]
    lookup = {
        "batches": "SELECT batch_id FROM batch_domains WHERE batch_id = ? AND dataset_scope = 'public_demo'",
        "entries": "SELECT d.batch_id FROM entries e JOIN batch_domains d ON d.batch_id = e.batch_id "
                   "WHERE e.id = ? AND d.dataset_scope = 'public_demo'",
        "jobs": "SELECT d.batch_id FROM jobs j JOIN batch_domains d ON d.batch_id = j.batch_id "
                "WHERE j.id = ? AND d.dataset_scope = 'public_demo'",
        "runs": "SELECT d.batch_id FROM runs r JOIN entries e ON e.id = r.entry_id "
                "JOIN batch_domains d ON d.batch_id = e.batch_id WHERE r.id = ? AND d.dataset_scope = 'public_demo'",
    }.get(resource)
    if not lookup:
        return False
    with store.connect() as db:
        return db.execute(lookup, (identity,)).fetchone() is not None
