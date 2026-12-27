"""Asks for a mailbox, proves that it can send, and saves it in .env."""

from __future__ import annotations

import getpass
import re
import smtplib
import sys
from pathlib import Path
from typing import Optional

from dotenv import set_key

from mailer import Mailer, Security

PROVIDERS = {
    "gmail.com": "smtp.gmail.com",
    "googlemail.com": "smtp.gmail.com",
    "yahoo.com": "smtp.mail.yahoo.com",
    "icloud.com": "smtp.mail.me.com",
    "me.com": "smtp.mail.me.com",
}


def read_password(prompt: str) -> str:
    """Shows a * for each character, where the console allows it."""
    if sys.platform != "win32" or not sys.stdin.isatty():
        return getpass.getpass(prompt)
    import msvcrt

    print(prompt, end="", flush=True)
    typed = ""
    while (key := msvcrt.getwch()) not in "\r\n":
        if key == "\x03":
            print()
            raise KeyboardInterrupt
        if key in "\x00\xe0":  # an arrow or function key: its code follows
            msvcrt.getwch()
        elif key == "\b":
            if typed:
                typed = typed[:-1]
                print("\b \b", end="", flush=True)
        elif key.isprintable():
            typed += key
            print("*", end="", flush=True)
    print()
    return typed


def set_up_email(env_file: Path) -> Optional[str]:
    """Returns an error message, or None. Saves nothing unless a test email was accepted."""
    address = input("Email address that sends the codes: ").strip()
    if not re.fullmatch(r"[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+", address):
        return "Nothing saved: that is not an email address"

    host, port = PROVIDERS.get(address.rpartition("@")[2].lower(), ""), 587
    if host:
        print(f"Using {host}. It needs an app password, not your normal password.")
        if host == "smtp.gmail.com":
            print("Create one at https://myaccount.google.com/apppasswords")
    else:
        host = input("Mail server (SMTP host): ").strip()
        try:
            port = int(input("Port [587]: ").strip() or 587)
        except ValueError:
            port = 0
        if not host or not 0 < port < 65536:
            return "Nothing saved: a mail server and a port from 1 to 65535 are needed"
    local = host in ("localhost", "127.0.0.1", "::1")
    security: Security = "ssl" if port == 465 else "none" if local else "starttls"

    password = read_password("App password (each character shows as *): ").strip()
    if host == "smtp.gmail.com":
        password = "".join(password.split())  # Google displays it in groups of four
    if not password and not local:
        return "Nothing saved: the password was empty"
    username = address if password else ""

    print(f"Sending a test email to {address} ...")
    try:
        Mailer(host, port, security, username, password, address, False).send_test(address)
    except smtplib.SMTPAuthenticationError:
        return "Nothing saved: the mail server refused the address or the app password"
    except (OSError, smtplib.SMTPException, UnicodeError) as exc:
        return f"Nothing saved: the test email could not be sent ({type(exc).__name__})"

    for name, value in {
        "UTM_SMTP_HOST": host,
        "UTM_SMTP_PORT": str(port),
        "UTM_SMTP_SECURITY": security,
        "UTM_SMTP_USERNAME": username,
        "UTM_SMTP_PASSWORD": password,
        "UTM_SMTP_FROM": address,
    }.items():
        set_key(env_file, name, value)
    print("The test email was accepted and the settings are saved in .env.")
    print("Check that it arrived, then restart the server.")
    return None
