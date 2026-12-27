"""End-to-end tests against a real Uvicorn server and real sockets."""

import asyncio
import base64
import contextlib
import json
import logging
import os
import re
import smtplib
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

import jwt
import pytest
import uvicorn
from dotenv import dotenv_values
from websockets.asyncio.client import connect
from websockets.exceptions import ConnectionClosed, InvalidStatus

from accounts import hash_password
from mailer import Mailer
from server import AccountService, Role, Settings, create_app, issue_token
from setup_email import read_password, set_up_email

SECRET = "test-only-secret-" + "x" * 32
ADMIN, TM, DRONE, OTHER = (
    Role.UTM_ADMIN, Role.TRAFFIC_MANAGER, Role.DRONE_OPERATOR, Role.AUTHORIZED_PERSONNEL,
)


class Server:
    def __init__(self, ping=20.0, **overrides):
        if "database_path" not in overrides:
            self._folder = tempfile.TemporaryDirectory()
            overrides["database_path"] = Path(self._folder.name) / "utm.db"
        self.settings = Settings(jwt_secret=SECRET, **overrides)
        self.app = create_app(self.settings)
        self.uv = uvicorn.Server(uvicorn.Config(
            self.app, port=0, log_level="warning", ws_max_size=65536,
            ws_ping_interval=ping, ws_ping_timeout=ping, timeout_graceful_shutdown=2,
        ))
        self.thread = threading.Thread(target=self.uv.run, daemon=True)

    def __enter__(self):
        self.thread.start()
        deadline = time.time() + 10
        while not self.uv.started:
            assert time.time() < deadline and self.thread.is_alive(), "server did not start"
            time.sleep(0.01)
        self.port = self.uv.servers[0].sockets[0].getsockname()[1]
        return self

    def __exit__(self, *_):
        self.uv.should_exit = True
        self.thread.join(10)

    @property
    def manager(self):
        return self.app.state.services.manager

    def token(self, user, role, ttl=3600):
        return issue_token(self.settings, user, role, user.title(), ttl)

    def raw(self, path, token=None, **kw):
        if token:
            kw["additional_headers"] = {"Authorization": f"Bearer {token}"}
        return connect(f"ws://127.0.0.1:{self.port}{path}", **kw)

    @contextlib.asynccontextmanager
    async def join(self, user, role, path="/ws/connect", ttl=3600):
        async with self.raw(path, self.token(user, role, ttl)) as ws:
            ws.hello = await recv(ws)
            assert ws.hello["type"] == "connected"
            yield ws


@pytest.fixture(scope="module")
def shared():
    with Server() as s:
        yield s


@pytest.fixture
def srv(shared):
    # Wait for the previous test's sockets to be cleaned up.
    deadline = time.time() + 5
    while shared.manager._connections and time.time() < deadline:
        time.sleep(0.01)
    assert not shared.manager._connections
    assert not shared.manager._by_user and not shared.manager._by_room
    assert not shared.manager._availability
    return shared


async def recv(ws):
    return json.loads(await asyncio.wait_for(ws.recv(), 5))


async def until(ws, type_, **match):
    while True:
        f = await recv(ws)
        if f["type"] == type_ and all(f.get(k) == v for k, v in match.items()):
            return f


async def send(ws, **frame):
    await ws.send(json.dumps(frame))


async def drain(ws):
    """Everything queued before a ping's reply, which bounds 'nothing arrived'."""
    await send(ws, type="ping", client_ref="drain")
    frames = []
    while (f := await recv(ws))["type"] != "pong":
        frames.append(f)
    return frames


async def refused(cm):
    with pytest.raises(InvalidStatus) as e:
        async with cm:
            pass
    return e.value.response.status_code


def run(coro):
    asyncio.run(asyncio.wait_for(coro, 40))


# -- authentication --------------------------------------------------------


def test_bad_credentials_are_refused_before_accept(srv):
    def forged(secret=SECRET, alg="HS256", **over):
        claims = dict(sub="u", role="utm_admin", iss="utm-platform", aud="utm-comms",
                      exp=int(time.time()) + 60)
        claims.update(over)
        claims = {k: v for k, v in claims.items() if v is not None}
        return jwt.encode(claims, secret, algorithm=alg)

    async def go():
        async with srv.raw("/ws/connect", forged()):
            pass  # the helper itself makes valid tokens
        bad = [
            None, "garbage", forged(secret="y" * 40), forged(secret="", alg="none"),
            forged(exp=int(time.time()) - 5), forged(exp=None), forged(aud="other"),
            forged(iss="other"), forged(role="root"), forged(role=None),
            forged(sub="a b"), forged(name="x\ny"), forged(role=["utm_admin"]),
        ]
        for path in ("/ws/connect", "/ws/chat/general", "/ws/direct/x", "/ws/notifications"):
            for token in bad:
                assert await refused(srv.raw(path, token)) == 401
        assert await refused(srv.raw("/ws/connect?token=" + forged())) == 401

    run(go())


def test_browser_subprotocol_auth(srv):
    async def go():
        t = srv.token("web", DRONE)
        async with srv.raw("/ws/connect", subprotocols=["bearer", t]) as ws:
            assert ws.subprotocol == "bearer"
            assert (await recv(ws))["user_id"] == "web"

    run(go())


def test_session_ends_when_token_expires(srv):
    async def go():
        async with srv.join("a", DRONE, ttl=2) as ws:
            with pytest.raises(ConnectionClosed) as e:
                await recv(ws)
            assert e.value.rcvd.code == 4001

    run(go())


# -- messaging -------------------------------------------------------------


def test_direct_message_reaches_only_its_recipient(srv):
    async def go():
        async with srv.join("a", TM) as a, srv.join("b", DRONE) as b, srv.join("c", ADMIN) as c:
            await send(a, type="message", recipient_id="b", content="hi", client_ref="1",
                       sender_id="forged", sender_role="utm_admin", timestamp="1970")
            got = await until(b, "message")
            assert (got["sender_id"], got["sender_role"]) == ("a", "traffic_manager")
            assert got["recipient_id"] == "b" and got["content"] == "hi"
            assert got["timestamp"].startswith("20")
            ack = await until(a, "ack", client_ref="1")
            assert ack["message_id"] == got["message_id"] and ack["queued_connections"] == 1
            assert not [f for f in await drain(c) if f["type"] == "message"]

    run(go())


def test_direct_endpoint_only_carries_that_conversation(srv):
    async def go():
        async with srv.join("a", TM, "/ws/direct/b") as a, \
                srv.join("b", DRONE, "/ws/direct/a") as b, srv.join("c", TM) as c:
            assert b.hello["recipient_status"] == "available"
            await send(a, type="message", content="one")
            assert (await until(b, "message"))["content"] == "one"
            await send(c, type="message", recipient_id="b", content="not here")
            assert (await until(c, "error"))["code"] == "recipient_unavailable"
            for extra in ({"recipient_id": "c"}, {"room_id": "general"}, {"broadcast": True}):
                await send(a, type="message", content="x", **extra)
                assert (await until(a, "error"))["code"] == "invalid_target"
            assert not [f for f in await drain(b) if f["type"] == "message"]
            assert await refused(srv.raw("/ws/direct/a", srv.token("a", TM))) == 400

    run(go())


def test_rooms(srv):
    async def go():
        async with srv.join("a", TM, "/ws/chat/operations") as a, \
                srv.join("b", DRONE) as b, srv.join("c", DRONE) as c:
            await send(b, type="message", room_id="operations", content="early")
            assert (await until(b, "error"))["code"] == "forbidden"
            await send(b, type="join_room", room_id="operations")
            people = (await until(b, "room_joined"))["participants"]
            assert [p["user_id"] for p in people] == ["a", "b"]
            await until(a, "user_status", sender_id="b", status="joined")
            await send(a, type="message", content="room msg")
            assert (await until(b, "message"))["room_id"] == "operations"
            await send(a, type="message", content="x", recipient_id="c")
            assert (await until(a, "error"))["code"] == "invalid_target"
            assert not [f for f in await drain(c) if f["type"] == "message"]
            await send(b, type="leave_room", room_id="operations")
            await until(b, "room_left")
            await until(a, "user_status", sender_id="b", status="left")
            await send(a, type="message", content="after")
            await until(a, "ack")
            assert not [f for f in await drain(b) if f["type"] == "message"]

    run(go())


def test_restricted_and_unknown_rooms_look_the_same(srv):
    async def go():
        t = srv.token("d", DRONE)
        assert await refused(srv.raw("/ws/chat/admin", t)) == 403
        assert await refused(srv.raw("/ws/chat/nope", t)) == 403
        async with srv.join("d", DRONE) as d:
            seen = []
            for room in ("admin", "nope"):
                await send(d, type="join_room", room_id=room)
                e = await until(d, "error")
                seen.append((e["code"], e["detail"]))
            assert seen[0] == seen[1]

    run(go())


def test_role_permissions(srv):
    async def go():
        async with srv.join("adm", ADMIN) as adm, srv.join("tm", TM) as tm, \
                srv.join("d", DRONE) as d, srv.join("o", OTHER) as o:
            denied = [
                (tm, "system_alert", {"broadcast": True}), (d, "message", {"broadcast": True}),
                (d, "notification", {"recipient_id": "tm"}),
                (o, "operational_update", {"recipient_id": "tm"}),
            ]
            for ws, type_, target in denied:
                await send(ws, type=type_, content="x", **target)
                assert (await until(ws, "error"))["code"] == "forbidden"
            allowed = [
                (adm, "system_alert", {"broadcast": True}), (tm, "message", {"broadcast": True}),
                (d, "operational_update", {"recipient_id": "tm"}),
                (o, "message", {"recipient_id": "tm"}),
            ]
            for ws, type_, target in allowed:
                await send(ws, type=type_, content="x", **target)
                await until(ws, "ack")

    run(go())


def test_notifications_and_alert_reach(srv):
    async def go():
        async with srv.join("adm", ADMIN) as adm, \
                srv.join("n", DRONE, "/ws/notifications") as n, \
                srv.join("r", DRONE, "/ws/chat/general") as r:
            for type_ in ("message", "notification", "operational_update", "system_alert"):
                await send(adm, type=type_, broadcast=True, content=type_)
                await until(adm, "ack")
            assert [f["type"] for f in await drain(n)] == [
                "notification", "operational_update", "system_alert"]
            assert "system_alert" in [f["type"] for f in await drain(r)]
            await send(n, type="message", recipient_id="adm", content="x")
            assert (await until(n, "error"))["code"] == "not_allowed"

    run(go())


# -- presence --------------------------------------------------------------


def test_presence_counts_users_not_connections(srv):
    async def go():
        async with srv.join("tm", TM) as tm:
            async with srv.join("d", DRONE) as d1:
                assert [u["user_id"] for u in d1.hello["online_users"]] == ["tm"]
                await until(tm, "user_status", sender_id="d", status="available")
                async with srv.join("d", DRONE) as d2:
                    await send(tm, type="message", recipient_id="d", content="both")
                    await until(d1, "message")
                    await until(d2, "message")
                    await send(d2, type="user_status", status="busy")
                    await until(tm, "user_status", sender_id="d", status="busy")
                await asyncio.sleep(0.2)
                assert not [f for f in await drain(tm) if f["type"] == "user_status"]
            await until(tm, "user_status", sender_id="d", status="offline")
            await send(tm, type="message", recipient_id="d", content="x")
            assert (await until(tm, "error"))["code"] == "recipient_unavailable"

    run(go())


def test_operators_do_not_see_unrelated_operators(srv):
    async def go():
        async with srv.join("d1", DRONE) as d1:
            async with srv.join("d2", DRONE) as d2:
                assert d2.hello["online_users"] == []
            await asyncio.sleep(0.2)
            assert await drain(d1) == []

    run(go())


# -- robustness ------------------------------------------------------------


def test_malformed_input_gets_an_error_and_the_session_survives(srv):
    async def go():
        async with srv.join("a", TM) as a:
            cases = [
                ("{nope", "invalid_json"), ("[]", "invalid_message"), ("{}", "invalid_message"),
                ("[" * 5000, "invalid_json"), (b"\x00\x01", "unsupported_frame"),
                ('{"type":"message","recipient_id":"b"}', "invalid_message"),
                ('{"type":"message","recipient_id":"b","content":"  "}', "invalid_message"),
                ('{"type":"message","recipent_id":"b","content":"SECRET"}', "invalid_message"),
                ('{"type":"message","content":"x"}', "missing_target"),
                ('{"type":"message","content":"x","recipient_id":"b","broadcast":true}',
                 "invalid_message"),
                ('{"type":"video","content":"x"}', "invalid_message"),
                (json.dumps({"type": "ping", "client_ref": "é" * 5000}, ensure_ascii=False),
                 "message_too_large"),
            ]
            for raw, code in cases:
                await a.send(raw)
                error = await until(a, "error")
                assert error["code"] == code, raw[:60]
                assert "SECRET" not in json.dumps(error)
                await send(a, type="ping")  # resets the violation counter
                await until(a, "pong")
                await asyncio.sleep(0.1)  # stay under the rate limit

    run(go())


def test_oversized_frame_closes_only_that_socket(srv):
    async def go():
        async with srv.join("a", TM) as a, srv.join("b", TM) as b:
            await a.send("x" * 100_000)
            with pytest.raises(ConnectionClosed) as e:
                while True:
                    await recv(a)
            assert e.value.rcvd is None or e.value.rcvd.code == 1009
            await until(b, "user_status", sender_id="a", status="offline")
            await drain(b)

    run(go())


def test_rate_limit_rejects_then_recovers(srv):
    async def go():
        async with srv.join("a", TM) as a:
            for _ in range(25):  # burst is 20, disconnection needs 10 violations
                await send(a, type="ping")
            assert (await until(a, "error"))["code"] == "rate_limited"
            await asyncio.sleep(0.5)
            await send(a, type="ping", client_ref="later")
            await until(a, "pong", client_ref="later")

    run(go())


def test_sustained_flood_is_disconnected_promptly(srv):
    async def go():
        async with srv.join("a", TM) as a:
            start = time.perf_counter()
            with pytest.raises(ConnectionClosed) as e:
                for _ in range(60):
                    await send(a, type="ping")
                while True:
                    await recv(a)
            assert e.value.rcvd.code == 1008
            assert time.perf_counter() - start < 2

    run(go())


def test_per_user_limit_under_concurrent_handshakes(srv):
    async def go():
        async def attempt():
            try:
                return await srv.raw("/ws/connect", srv.token("a", TM))
            except InvalidStatus as e:
                return e.response.status_code

        results = await asyncio.gather(*(attempt() for _ in range(12)))
        opened = [r for r in results if not isinstance(r, int)]
        assert len(opened) == 5 and results.count(429) == 7
        await asyncio.gather(*(ws.close() for ws in opened))

    run(go())


def test_internal_error_is_hidden_and_contained(srv, monkeypatch, caplog):
    router = srv.app.state.services.router
    original = router._route_content

    async def explode(conn, msg):
        if msg.content == "BOOM-SECRET":
            raise RuntimeError(msg.content)
        await original(conn, msg)

    monkeypatch.setattr(router, "_route_content", explode)
    logger = logging.getLogger("utm.comms")
    logger.addHandler(caplog.handler)

    async def go():
        async with srv.join("a", TM) as a, srv.join("b", TM) as b:
            await send(a, type="message", recipient_id="b", content="BOOM-SECRET")
            err = await until(a, "error")
            assert err["code"] == "internal_error" and "BOOM" not in json.dumps(err)
            await send(a, type="message", recipient_id="b", content="QUIET-SECRET")
            await until(b, "message")

    try:
        run(go())
    finally:
        logger.removeHandler(caplog.handler)
    assert "message_routed" in caplog.text and "RuntimeError" in caplog.text
    assert "SECRET" not in caplog.text and "eyJ" not in caplog.text


def raw_handshake(srv, token):
    """A socket that never reads or answers pings, like a vanished client."""
    s = socket.create_connection(("127.0.0.1", srv.port))
    key = base64.b64encode(os.urandom(16)).decode()
    s.sendall((f"GET /ws/connect HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\n"
               f"Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n"
               f"Authorization: Bearer {token}\r\n\r\n").encode())
    return s


async def wait_offline(srv, user, seconds):
    deadline = time.time() + seconds
    while user in srv.manager._by_user:
        assert time.time() < deadline, "stale connection was not removed"
        await asyncio.sleep(0.05)


def test_stale_peer_is_removed_by_heartbeat():
    with Server(ping=0.5) as srv:
        async def go():
            s = raw_handshake(srv, srv.token("ghost", DRONE))
            async with srv.join("tm", TM) as tm:
                while "ghost" not in srv.manager._by_user:
                    await asyncio.sleep(0.01)
                await wait_offline(srv, "ghost", 10)
                await drain(tm)
            s.close()

        run(go())


def test_slow_consumer_is_dropped_without_delaying_others():
    with Server(send_queue_size=50, send_timeout_seconds=1, rate_limit_per_second=1e6,
                rate_limit_burst=10**6) as srv:
        async def go():
            s = raw_handshake(srv, srv.token("slow", DRONE))
            async with srv.join("tm", TM) as tm, srv.join("ok", DRONE) as ok:
                worst = 0.0
                for i in range(4000):
                    start = time.perf_counter()
                    await send(tm, type="message", broadcast=True, content="x" * 4000)
                    await until(ok, "message")
                    await until(tm, "ack")
                    worst = max(worst, time.perf_counter() - start)
                    if i > 20 and "slow" not in srv.manager._by_user:
                        break
                assert "slow" not in srv.manager._by_user
                assert worst < 0.5
            s.close()

        run(go())


# -- startup ---------------------------------------------------------------


def test_weak_or_missing_secret_is_rejected_without_leaking(monkeypatch):
    monkeypatch.delenv("UTM_JWT_SECRET", raising=False)
    with pytest.raises(RuntimeError):
        Settings.from_env()
    monkeypatch.setenv("UTM_JWT_SECRET", "hunter2")
    with pytest.raises(ValueError) as e:
        Settings.from_env()
    assert "hunter2" not in str(e.value)


def test_custom_rooms_and_origin_allowlist(tmp_path):
    rooms = tmp_path / "rooms.json"
    rooms.write_text('{"sector-7": {"roles": ["traffic_manager"], "users": ["drone_042"]}}')
    with Server(rooms_file=rooms, allowed_origins="https://utm.example, https://b.example") as srv:
        async def go():
            for user, role, room, status in [
                ("tm", TM, "sector-7", None), ("drone_042", DRONE, "sector-7", None),
                ("drone_1", DRONE, "sector-7", 403), ("tm", TM, "general", 403),
            ]:
                cm = srv.raw(f"/ws/chat/{room}", srv.token(user, role))
                if status:
                    assert await refused(cm) == status
                else:
                    async with cm as ws:
                        assert (await recv(ws))["room_id"] == room
            token = srv.token("tm", TM)
            assert await refused(srv.raw("/ws/connect", token, origin="https://evil.example")) == 403
            async with srv.raw("/ws/connect", token, origin="https://b.example") as ws:
                await recv(ws)

        run(go())


def http(srv, method, path, body=None, token=None, origin=None):
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if origin:
        headers["Origin"] = origin
    data = json.dumps(body).encode() if body is not None else None
    request = urllib.request.Request(
        f"http://127.0.0.1:{srv.port}/auth/{path}", method=method, data=data, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=10) as r:
            return r.status, json.loads(r.read() or b"{}"), r.headers
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read()), e.headers


PASSWORD = "correct horse 7"


class MailServer(threading.Thread):
    """Just enough SMTP to receive messages on this computer."""

    def __init__(self):
        super().__init__(daemon=True)
        self.listener = socket.create_server(("127.0.0.1", 0))
        self.port = self.listener.getsockname()[1]
        self.messages, self.refuse = [], False
        self.start()

    def run(self):
        while True:
            try:
                peer, _ = self.listener.accept()
            except OSError:
                return
            with peer, peer.makefile("rwb") as stream:
                def reply(text):
                    stream.write(text + b"\r\n")
                    stream.flush()

                reply(b"220 test")
                recipient = None
                while line := stream.readline().strip():
                    command = line.upper()
                    if command.startswith(b"RCPT TO:"):
                        recipient = line[8:].strip(b"<> ").decode()
                        reply(b"550 no such mailbox" if self.refuse else b"250 ok")
                    elif command == b"DATA":
                        reply(b"354 go on")
                        body = b""
                        while (part := stream.readline()) != b".\r\n":
                            body += part
                        self.messages.append((recipient, body.decode()))
                        reply(b"250 ok")
                    elif command == b"QUIT":
                        reply(b"221 bye")
                        break
                    else:
                        reply(b"250 ok")

    def code(self, address):
        recipient, text = self.messages[-1]
        assert recipient == address
        return re.search(r"code is (\d{6})", text)[1]


@pytest.fixture
def mail():
    server = MailServer()
    yield server
    server.listener.close()


def mail_settings(mail):
    return dict(smtp_host="127.0.0.1", smtp_port=mail.port, smtp_security="none",
                smtp_from="utm@example.org")


def post(srv, path, **body):
    return http(srv, "POST", path, body)[:2]


def address_of(user_id):
    return f"{user_id.lower()}@example.org"


def sign_up(srv, user_id, role="drone_operator", password=PASSWORD, **more):
    return post(srv, "signup", **{"user_id": user_id, "name": "Blake", "role": role,
                                  "email": address_of(user_id), "password": password, **more})


def sign_in(srv, user_id, password=PASSWORD):
    return post(srv, "login", user_id=user_id, password=password)


def finish(srv, mail, reply, address):
    assert reply[0] == 200, reply
    status, body = post(srv, "verify", challenge=reply[1]["challenge"], code=mail.code(address))
    assert status == 200, body
    return body["token"]


def other_code(code):
    return f"{(int(code) + 1) % 10**6:06}"


def test_account_from_signup_to_withdrawal(caplog, mail):
    with Server(**mail_settings(mail)) as srv:
        logging.getLogger("utm.comms").addHandler(caplog.handler)
        admin = srv.token("boss", ADMIN)
        reply = sign_up(srv, "DO1")
        assert reply[1]["step"] == "code" and reply[1]["email"] == "d***@example.org"
        assert sign_in(srv, "DO1") == (401, {"error": "wrong_credentials"})  # not confirmed yet
        token = finish(srv, mail, reply, "do1@example.org")
        assert http(srv, "GET", "me", token=token)[1] == {
            "user_id": "DO1", "username": "Blake", "role": "drone_operator"}
        assert sign_up(srv, "do1") == (409, {"error": "user_id_taken"})  # case does not matter

        # The password alone does not sign anyone in.
        reply = sign_in(srv, "do1")
        assert "token" not in reply[1]
        first = mail.code("do1@example.org")
        token = finish(srv, mail, reply, "do1@example.org")
        used = post(srv, "verify", challenge=reply[1]["challenge"], code=first)
        assert used == (410, {"error": "challenge_expired"})

        async def go():
            async with srv.raw("/ws/signal", token) as ws:
                assert (await recv(ws))["role"] == "drone_operator"
                change = {"status": "disabled"}
                await asyncio.to_thread(http, srv, "PATCH", "accounts/DO1", change, admin)
                with pytest.raises(ConnectionClosed) as closed:
                    await recv(ws)
                assert closed.value.rcvd.code == 4003
            with pytest.raises(InvalidStatus) as refused:
                async with srv.raw("/ws/signal", token):
                    pass
            assert refused.value.response.status_code == 401

        run(go())
        assert sign_in(srv, "DO1") == (403, {"error": "account_disabled"})
        assert sign_in(srv, PASSWORD.replace(" ", "-"))[0] == 401  # typed in the wrong field
        for secret in (PASSWORD, PASSWORD.replace(" ", "-"), "scrypt", token, first, "@example"):
            assert secret not in caplog.text


def test_wrong_replaced_and_outdated_codes(mail):
    with Server(**mail_settings(mail)) as srv:
        admin, address = srv.token("boss", ADMIN), "do1@example.org"
        finish(srv, mail, sign_up(srv, "DO1"), address)

        key = sign_in(srv, "DO1")[1]["challenge"]
        first = mail.code(address)
        assert post(srv, "resend", challenge=key)[0] == 200
        second = mail.code(address)
        if first != second:
            assert post(srv, "verify", challenge=key, code=first) == (403, {"error": "wrong_code"})
        assert post(srv, "verify", challenge=key, code=second)[0] == 200

        # A change by an administrator overtakes a sign-in that has begun.
        key = sign_in(srv, "DO1")[1]["challenge"]
        change = {"status": "active", "role": "traffic_manager"}
        assert http(srv, "PATCH", "accounts/DO1", change, admin)[0] == 204
        assert post(srv, "verify", challenge=key, code=mail.code(address))[0] == 410

        # Guessing ends the attempt, and starting again does not give fresh guesses.
        key = sign_in(srv, "DO1")[1]["challenge"]
        wrong = other_code(mail.code(address))
        tries = [post(srv, "verify", challenge=key, code=wrong)[0] for _ in range(5)]
        assert tries[:3] == [403] * 3 and set(tries[3:]) <= {403, 410, 429}
        assert post(srv, "verify", challenge=key, code=mail.code(address))[0] in (410, 429)
        key = sign_in(srv, "DO1")[1]["challenge"]
        assert post(srv, "verify", challenge=key, code=mail.code(address))[0] == 429
        assert post(srv, "verify", challenge="unknown", code="123456")[0] == 410


def test_codes_expire(mail, monkeypatch):
    monkeypatch.setattr(AccountService, "CODE_MINUTES", 0.01)
    with Server(**mail_settings(mail)) as srv:
        key = sign_up(srv, "DO1")[1]["challenge"]
        time.sleep(0.8)
        assert post(srv, "verify", challenge=key, code=mail.code("do1@example.org"))[0] == 410


def test_email_addresses(mail):
    with Server(**mail_settings(mail)) as srv:
        finish(srv, mail, sign_up(srv, "D1", email="same@example.org"), "same@example.org")
        reply = sign_up(srv, "D2", email="SAME@example.org")  # says nothing about D1 yet
        assert reply[0] == 200
        code = mail.code("SAME@example.org")
        assert post(srv, "verify", challenge=reply[1]["challenge"], code=code) == (
            409, {"error": "email_taken"})
        for bad in ("x", "a@b", "a b@example.org", "a@example.org\nBcc: c@example.org", "a@x.org,b@x.org"):
            assert sign_up(srv, "D3", email=bad)[0] == 422, bad

        # Strangers cannot flood a mailbox, nor lock its owner out by trying to.
        sent = [sign_up(srv, "D3", email="same@example.org")[0] for _ in range(7)]
        assert sent.count(429) >= 1 and sent[0] == 200
        finish(srv, mail, sign_in(srv, "D1"), "same@example.org")

        mail.refuse = True
        assert sign_up(srv, "D4") == (503, {"error": "email_failed"})
    with Server() as srv:
        assert sign_up(srv, "D1") == (503, {"error": "email_not_configured"})


def test_older_database_and_adding_an_address(mail, tmp_path):
    path = tmp_path / "old.db"
    db = sqlite3.connect(path)
    db.execute("""CREATE TABLE accounts (user_id TEXT PRIMARY KEY COLLATE NOCASE, name TEXT NOT NULL,
        role TEXT NOT NULL, status TEXT NOT NULL, password_hash TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL)""")
    for user in ("A1", "A2"):
        db.execute("INSERT INTO accounts VALUES (?, 'Ada', 'utm_admin', 'active', ?, 2, '2026-01-01')",
                   (user, hash_password(PASSWORD)))
    db.commit()
    db.close()
    with Server(database_path=path, **mail_settings(mail)) as srv:
        reply = sign_in(srv, "A1")
        assert reply[1]["step"] == "email" and not mail.messages
        key = reply[1]["challenge"]
        assert post(srv, "verify", challenge=key, code="123456")[0] == 409
        assert post(srv, "email", challenge=key, email="ada@example.org")[0] == 200
        token = finish(srv, mail, reply, "ada@example.org")
        listed = http(srv, "GET", "accounts", token=token)[1]["accounts"]
        assert {a["user_id"]: a["email"] for a in listed} == {"A1": "ada@example.org", "A2": None}
        reply = sign_in(srv, "A1")
        assert reply[1]["step"] == "code"
        # An address that exists cannot be replaced this way.
        change = post(srv, "email", challenge=reply[1]["challenge"], email="thief@example.org")
        assert change[0] == 409


def test_only_administrators_manage_accounts(mail):
    with Server(**mail_settings(mail)) as srv:
        admin = srv.token("Boss", ADMIN)
        for user in ("DO1", "Boss"):
            finish(srv, mail, sign_up(srv, user), address_of(user))
        for role in ("utm_admin", "traffic_manager"):  # nobody can give these to themselves
            assert sign_up(srv, "XX1", role)[0] == 422
        for token, status in ((None, 401), ("junk", 401), (srv.token("tm", TM), 403)):
            for method, path, body in (("GET", "accounts", None),
                                       ("PATCH", "accounts/DO1", {"status": "active"})):
                assert http(srv, method, path, body, token)[0] == status
        listed = http(srv, "GET", "accounts", token=admin)[1]["accounts"]
        assert {a["user_id"] for a in listed} == {"DO1", "Boss"}
        assert all(set(a) == {"user_id", "name", "role", "status", "email", "created_at"}
                   for a in listed)
        assert http(srv, "PATCH", "accounts/boss", {"status": "disabled"}, admin)[0] == 409
        assert http(srv, "PATCH", "accounts/none", {"status": "active"}, admin)[0] == 404


def test_signup_rules_and_cross_origin(mail):
    page = "https://utm.example"
    with Server(allowed_origins=page, **mail_settings(mail)) as srv:
        for bad in ("short", "aaaaaaaaaaaa", "Operator-0001"):
            assert sign_up(srv, "operator-0001", password=bad)[0] == 400
        assert sign_up(srv, "..") == (400, {"error": "invalid_user_id"})
        status, body = sign_up(srv, "D1", password="x" * 201)
        assert (status, body) == (422, {"error": "invalid_request"})  # the input is not repeated
        for bad in (dict(user_id="a b"), dict(user_id="D1", role="root"),
                    dict(user_id="D1", status="active")):
            assert sign_up(srv, **bad)[0] == 422
        assert not mail.messages
        assert http(srv, "POST", "login", dict(user_id="x", password="y"), origin=page)[2][
            "Access-Control-Allow-Origin"] == page
        for method, path in (("OPTIONS", "login"), ("GET", "me")):
            allowed = http(srv, method, path, origin="https://evil.example")[2]
            assert allowed["Access-Control-Allow-Origin"] is None
        assert "PATCH" in http(srv, "OPTIONS", "accounts/x", origin=page)[2][
            "Access-Control-Allow-Methods"]


def test_password_change_and_guessing(mail):
    with Server(**mail_settings(mail)) as srv:
        token = finish(srv, mail, sign_up(srv, "DO1"), "do1@example.org")
        change = dict(current_password="not this one", new_password="another phrase 8")
        assert http(srv, "POST", "password", change, token)[0] == 403
        change["current_password"] = PASSWORD
        assert http(srv, "POST", "password", change, token)[0] == 204
        assert http(srv, "GET", "me", token=token)[0] == 401
        assert sign_in(srv, "DO1")[0] == 401
        assert sign_in(srv, "DO1", "another phrase 8")[0] == 200
        for user in ("DO1", "nobody"):
            assert [sign_in(srv, user, "guess")[0] for _ in range(6)] == [401] * 5 + [429]
        assert sign_in(srv, "do1", "another phrase 8")[0] == 429  # even the right one waits


def test_account_commands(mail, tmp_path):
    env = {**os.environ, "UTM_JWT_SECRET": SECRET, "UTM_DATABASE_PATH": str(tmp_path / "a.db")}

    def command(*args):
        return subprocess.run([sys.executable, "server.py", *args],
                              env=env, capture_output=True, text=True, timeout=30).returncode

    assert command("make-admin", "AD1") == 1
    with Server(database_path=tmp_path / "a.db", **mail_settings(mail)) as srv:
        old = finish(srv, mail, sign_up(srv, "AD1"), "ad1@example.org")
        assert command("make-admin", "AD1") == 0  # while the server is running
        assert command("set-email", "AD1", "nonsense") == 1
        assert command("set-email", "AD1", "new@example.org") == 0
        assert http(srv, "GET", "me", token=old)[0] == 401
        token = finish(srv, mail, sign_in(srv, "AD1"), "new@example.org")
        assert http(srv, "GET", "accounts", token=token)[0] == 200


@pytest.mark.skipif(sys.platform != "win32", reason="Windows console")
def test_email_password_prompt(monkeypatch, capsys):
    keys = iter("\bab\xe0Hx\b c\x16\r")  # backspaces, an arrow key and Ctrl+V among them
    monkeypatch.setattr("msvcrt.getwch", lambda: next(keys))
    monkeypatch.setattr("sys.stdin", type("Console", (), {"isatty": lambda self: True})())
    assert read_password("Password: ") == "ab c"
    shown = capsys.readouterr().out
    assert shown.count("*") == 5 and "a" not in shown.removeprefix("Password: ")


def test_email_setup(mail, tmp_path, monkeypatch):
    env_file = tmp_path / ".env"
    before = "UTM_JWT_SECRET=keep\nUTM_SMTP_PORT=587"
    env_file.write_text(before)

    def run(*answers, password=""):
        lines = iter(answers)
        monkeypatch.setattr("builtins.input", lambda _: next(lines))
        monkeypatch.setattr("setup_email.read_password", lambda _: password)
        return set_up_email(env_file)

    local = ("utm@example.org", "127.0.0.1", str(mail.port))
    assert "not an email address" in run("nonsense")
    assert "port" in run("utm@example.org", "127.0.0.1", "x")
    assert "empty" in run("utm@gmail.com")
    mail.refuse = True
    assert "could not be sent" in run(*local)
    mail.refuse = False

    def refuse_login(self, message):
        assert (self._host, self._security) == ("smtp.gmail.com", "starttls")
        assert self._password == "abcdefgh"
        raise smtplib.SMTPAuthenticationError(535, b"no")

    with monkeypatch.context() as patch:
        patch.setattr(Mailer, "_deliver", refuse_login)
        assert "refused" in run("utm@gmail.com", password="abcd efgh")
    assert env_file.read_text() == before  # failures save nothing

    assert run(*local) is None
    assert mail.messages[-1][0] == "utm@example.org"
    saved = dotenv_values(env_file)
    assert saved["UTM_JWT_SECRET"] == "keep"
    assert saved["UTM_SMTP_PORT"] == str(mail.port)

    with monkeypatch.context() as patch:
        patch.setattr(Mailer, "_deliver", lambda self, message: None)
        assert run("utm@example.org", "mail.example.org", "465", password="a'b\\c#d $x") is None
    for name, value in dotenv_values(env_file).items():
        monkeypatch.setenv(name, value)
    monkeypatch.setenv("UTM_JWT_SECRET", SECRET)
    settings = Settings.from_env()
    assert settings.smtp_password.get_secret_value() == "a'b\\c#d $x"
    assert (settings.smtp_security, settings.smtp_port) == ("ssl", 465)


def test_optional_settings_are_validated():
    for bad in ({"smtp_host": "mail.example.org"},
                {"smtp_host": "mail.example.org", "smtp_from": "a@b.c", "smtp_security": "none"},
                {"turn_urls": "turn:x"},
                {"turn_urls": "turn:x", "turn_username": "u"}):
        with pytest.raises(ValueError):
            Settings(jwt_secret=SECRET, **bad)
