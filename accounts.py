"""User accounts: a SQLite table, and password hashing with scrypt.

Only the standard library is used. The functions here block, so server.py calls
the password functions in a worker thread.
"""

from __future__ import annotations

import base64
import contextlib
import hashlib
import hmac
import secrets
import sqlite3
import time
import unicodedata
from collections import OrderedDict
from collections.abc import Iterator
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Literal, Optional

Status = Literal["active", "disabled"]

# scrypt cost: about 32 MB and a fraction of a second for each guess. These are
# stored with every hash, so raising them later does not break old passwords.
_N, _R, _P = 2**15, 8, 3
MIN_PASSWORD_LENGTH = 10
MAX_PASSWORD_LENGTH = 200


def _scrypt(password: str, salt: bytes, n: int, r: int, p: int) -> bytes:
    # The same visible password can be typed as different code points.
    data = unicodedata.normalize("NFC", password).encode()
    return hashlib.scrypt(data, salt=salt, n=n, r=r, p=p, maxmem=256 * n * r, dklen=32)


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    digest = _scrypt(password, salt, _N, _R, _P)
    encoded = [base64.b64encode(part).decode() for part in (salt, digest)]
    return "$".join(["scrypt", str(_N), str(_R), str(_P), *encoded])


def check_password(password: str, stored: str) -> bool:
    _, n, r, p, salt, digest = stored.split("$")
    actual = _scrypt(password, base64.b64decode(salt), int(n), int(r), int(p))
    return hmac.compare_digest(actual, base64.b64decode(digest))


# Checked when the user ID is unknown, so that the reply takes equally long and
# does not reveal which IDs exist.
_UNKNOWN_USER = hash_password(secrets.token_hex(16))


def password_problem(password: str, user_id: str) -> Optional[str]:
    if not MIN_PASSWORD_LENGTH <= len(password) <= MAX_PASSWORD_LENGTH:
        return "password_length"
    if password.lower() == user_id.lower() or len(set(password)) < 4:
        return "password_too_simple"
    return None


@dataclass(frozen=True)
class Account:
    user_id: str
    name: str
    role: str
    status: Status
    password_hash: str
    # Part of every token. Raising it makes all earlier tokens invalid.
    version: int
    created_at: str
    email: Optional[str]  # confirmed; None for accounts older than this feature


class AccountExists(Exception):
    """``args[0]`` says what is taken: "user_id_taken" or "email_taken"."""


class AccountStore:
    """User IDs are unique regardless of case, so "tm001" cannot pose as "TM001"."""

    def __init__(self, path: Path) -> None:
        self._path = path
        with self._open() as db:
            db.execute(
                """CREATE TABLE IF NOT EXISTS accounts (
                    user_id TEXT PRIMARY KEY COLLATE NOCASE,
                    name TEXT NOT NULL,
                    role TEXT NOT NULL,
                    status TEXT NOT NULL,
                    password_hash TEXT NOT NULL,
                    version INTEGER NOT NULL DEFAULT 1,
                    created_at TEXT NOT NULL,
                    email TEXT COLLATE NOCASE
                )"""
            )
            columns = [row[1] for row in db.execute("PRAGMA table_info(accounts)")]
            if "email" not in columns:  # a database from before emailed codes
                db.execute("ALTER TABLE accounts ADD COLUMN email TEXT COLLATE NOCASE")
            db.execute("CREATE UNIQUE INDEX IF NOT EXISTS accounts_email ON accounts (email)")

    @contextlib.contextmanager
    def _open(self) -> Iterator[sqlite3.Connection]:
        """One connection per operation, which is safe from any thread."""
        db = sqlite3.connect(self._path, timeout=5)
        try:
            with db:  # commits, or rolls back on an exception
                yield db
        finally:
            db.close()

    _COLUMNS = "user_id, name, role, status, password_hash, version, created_at, email"

    def get(self, user_id: str) -> Optional[Account]:
        with self._open() as db:
            row = db.execute(
                f"SELECT {self._COLUMNS} FROM accounts WHERE user_id = ?", (user_id,)
            ).fetchone()
        return Account(*row) if row else None

    def all(self) -> list[Account]:
        with self._open() as db:
            rows = db.execute(f"SELECT {self._COLUMNS} FROM accounts ORDER BY created_at DESC")
            return [Account(*row) for row in rows]

    def add(self, user_id: str, name: str, role: str, password_hash: str, email: str) -> None:
        now = datetime.now(timezone.utc).isoformat(timespec="seconds")
        try:
            with self._open() as db:
                db.execute(
                    f"INSERT INTO accounts ({self._COLUMNS}) VALUES (?, ?, ?, 'active', ?, 1, ?, ?)",
                    (user_id, name, role, password_hash, now, email),
                )
        except sqlite3.IntegrityError:
            raise AccountExists("user_id_taken" if self.get(user_id) else "email_taken") from None

    def set_email(self, user_id: str, email: str) -> None:
        try:
            with self._open() as db:
                db.execute("UPDATE accounts SET email = ? WHERE user_id = ?", (email, user_id))
        except sqlite3.IntegrityError:
            raise AccountExists("email_taken") from None

    def update(
        self,
        user_id: str,
        *,
        role: Optional[str] = None,
        status: Optional[Status] = None,
        password_hash: Optional[str] = None,
    ) -> bool:
        """Change an account and make its existing tokens invalid."""
        with self._open() as db:
            changed = db.execute(
                """UPDATE accounts SET role = COALESCE(?, role), status = COALESCE(?, status),
                   password_hash = COALESCE(?, password_hash), version = version + 1
                   WHERE user_id = ?""",
                (role, status, password_hash, user_id),
            )
            return changed.rowcount == 1

    def verify(self, user_id: str, password: str) -> Optional[Account]:
        """The account if the password is right, whatever its status."""
        account = self.get(user_id)
        stored = account.password_hash if account else _UNKNOWN_USER
        return account if check_password(password, stored) and account else None


class LoginGuard:
    """After several wrong tries for one user ID, allow one per minute.

    Unknown IDs are treated the same way, so this does not reveal which exist.
    """

    ATTEMPTS = 5
    PAUSE_SECONDS = 60
    MAX_TRACKED = 10_000

    def __init__(self) -> None:
        self._failures: OrderedDict[str, tuple[int, float]] = OrderedDict()

    def attempt(self, user_id: str) -> bool:
        """Count the attempt in advance, so that parallel guesses do not slip by."""
        key, now = user_id.lower(), time.monotonic()
        count, last = self._failures.get(key, (0, 0.0))
        if count >= self.ATTEMPTS and now - last < self.PAUSE_SECONDS:
            return False
        self._failures[key] = (count + 1, now)
        self._failures.move_to_end(key)
        if len(self._failures) > self.MAX_TRACKED:
            self._failures.popitem(last=False)
        return True

    def succeeded(self, user_id: str) -> None:
        self._failures.pop(user_id.lower(), None)
