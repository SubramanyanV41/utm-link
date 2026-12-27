"""Sends one-time codes by email, with the standard library's SMTP client."""

from __future__ import annotations

import logging
import smtplib
import ssl
from email.message import EmailMessage
from typing import Literal

logger = logging.getLogger("utm.comms")

Security = Literal["starttls", "ssl", "none"]


class EmailError(Exception):
    """``args[0]`` is a code for the client. Details never leave the log."""


class Mailer:
    def __init__(
        self, host: str, port: int, security: Security, username: str, password: str,
        sender: str, to_console: bool,
    ) -> None:
        self._host, self._port, self._security = host, port, security
        self._username, self._password = username, password
        self._sender = sender or username
        self._to_console = to_console

    def send_code(self, address: str, code: str, minutes: int) -> None:
        """Blocks until the mail server has accepted the message."""
        if self._to_console:
            logger.warning("email_code_on_console to=%s code=%s", address, code)
            return
        if not self._host:
            logger.error("email_not_configured: set UTM_SMTP_HOST and the settings next to it")
            raise EmailError("email_not_configured")
        # Nothing here comes from the person who asked, or strangers could use the
        # server to send their own text to any address.
        message = EmailMessage()
        message["Subject"] = "Your UTM Link code"
        message["From"] = self._sender
        message["To"] = address
        message.set_content(
            f"Your UTM Link code is {code}\n\n"
            f"It is valid for {minutes} minutes. Never give it to anyone.\n"
            "If you did not ask for it, ignore this email. If you have an account, "
            "someone may know your password: change it.\n"
        )
        try:
            self._deliver(message)
        except (OSError, smtplib.SMTPException) as exc:
            # The type and status only: the text can contain the address.
            status = getattr(exc, "smtp_code", "-")
            logger.error("email_failed error=%s smtp_status=%s", type(exc).__name__, status)
            raise EmailError("email_failed") from None

    def send_test(self, address: str) -> None:
        """Raises what the mail server or the network raised."""
        message = EmailMessage()
        message["Subject"] = "UTM Link can send email"
        message["From"] = self._sender
        message["To"] = address
        message.set_content("UTM Link will send its sign-up and sign-in codes from this address.\n")
        self._deliver(message)

    def _deliver(self, message: EmailMessage) -> None:
        tls = ssl.create_default_context()
        if self._security == "ssl":
            smtp: smtplib.SMTP = smtplib.SMTP_SSL(self._host, self._port, timeout=15, context=tls)
        else:
            smtp = smtplib.SMTP(self._host, self._port, timeout=15)
        with smtp:
            if self._security == "starttls":
                smtp.starttls(context=tls)
            if self._username:
                smtp.login(self._username, self._password)
            smtp.send_message(message)
