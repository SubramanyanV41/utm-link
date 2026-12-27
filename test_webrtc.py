"""Signaling and WebRTC tests against a real server. No internet access needed."""

import asyncio
import base64
import contextlib
import hmac
import json
import logging
import os
import re
import subprocess
import sys
import time
from pathlib import Path

import pytest
from aiortc import RTCPeerConnection
from aiortc.rtcicetransport import connection_kwargs
from websockets.exceptions import ConnectionClosed

import webrtc_peer
from server import ConnectionKind
from test_server import ADMIN, DRONE, OTHER, TM, Server, drain, recv, run, send, until
from webrtc_peer import PeerClient, PeerConfig, RequestFailed, SignalingRefused, ice_servers_from_env

FP = "a=fingerprint:sha-256 " + ":".join(["AB"] * 32)
SDP = "\r\n".join([
    "v=0", "o=- 1 1 IN IP4 0.0.0.0", "s=-", "t=0 0",
    "m=application 9 UDP/DTLS/SCTP webrtc-datachannel", "c=IN IP4 0.0.0.0", "a=mid:0",
    "a=ice-ufrag:abcd", "a=ice-pwd:abcdefghijklmnopqrstuv", FP, "a=setup:actpass", "",
])
AUDIO = "m=audio 9 UDP/TLS/RTP/SAVPF 111 0\r\n"
ANSWER = SDP.replace("actpass", "active")
CANDIDATE = "candidate:1 1 udp 2130706431 192.0.2.7 50000 typ host"


@pytest.fixture(scope="module")
def shared():
    with Server() as s:
        yield s


@pytest.fixture
def srv(shared):
    yield shared
    # Sessions outlive their sockets for a grace period; do not let them leak
    # into the next test.
    signaling = shared.app.state.services.signaling
    deadline = time.time() + 5
    while signaling._peers and time.time() < deadline:
        time.sleep(0.01)
    assert not signaling._peers
    for session in list(signaling._sessions.values()):
        shared.uv.servers[0].get_loop().call_soon_threadsafe(signaling._end, session, "test_over")
    while signaling._sessions and time.time() < deadline:
        time.sleep(0.01)
    assert not signaling._sessions


@contextlib.asynccontextmanager
async def joined(srv, user, role):
    async with srv.join(user, role, "/ws/signal") as ws:
        await send(ws, type="peer_join")
        ws.ack = await until(ws, "ack")
        yield ws


async def ring(a, b, b_id):
    await send(a, type="connection_request", recipient_id=b_id, client_ref="r")
    sid = (await until(a, "ack", client_ref="r"))["session_id"]
    request = await until(b, "connection_request", session_id=sid)
    return sid, request


async def accepted(a, b, b_id):
    sid, _ = await ring(a, b, b_id)
    await send(b, type="connection_accepted", session_id=sid)
    await until(a, "connection_accepted", session_id=sid)
    return sid


async def error(ws, **frame):
    await send(ws, **frame)
    return (await until(ws, "error"))["code"]


def offer(sid, sdp=SDP, **kw):
    return {"type": "offer", "sdp_type": "offer", "session_id": sid, "sdp": sdp, **kw}


def answer(sid, **kw):
    return {"type": "answer", "sdp_type": "answer", "session_id": sid, "sdp": ANSWER, **kw}


def ice(sid, candidate=CANDIDATE, **kw):
    return {"type": "ice_candidate", "session_id": sid, "candidate": candidate,
            "sdp_mid": "0", "sdp_mline_index": 0, **kw}


# -- signaling protocol ----------------------------------------------------


def test_signaling_flow_reaches_only_the_other_peer(srv):
    async def go():
        async with joined(srv, "tm", TM) as a, joined(srv, "d1", DRONE) as b, \
                joined(srv, "adm", ADMIN) as c:
            assert [p["user_id"] for p in b.ack["peers"]] == ["tm"]
            await until(a, "peer_join", sender_id="d1")
            sid, request = await ring(a, b, "d1")
            assert (request["sender_id"], request["sender_role"]) == ("tm", "traffic_manager")
            await send(b, type="connection_accepted", session_id=sid)
            await until(a, "connection_accepted", sender_id="d1")
            await send(a, **offer(sid, sender_id="forged", recipient_id="d1"))
            got = await until(b, "offer")
            assert got["sender_id"] == "tm" and got["sdp"] == SDP and got["recipient_id"] == "d1"
            await send(a, **ice(sid))
            assert (await until(b, "ice_candidate"))["candidate"] == CANDIDATE
            await send(b, **answer(sid))
            assert (await until(a, "answer"))["sdp"] == ANSWER
            await send(b, **ice(sid, ""))
            assert (await until(a, "ice_candidate"))["candidate"] == ""
            assert await error(a, **ice(sid, recipient_id="adm")) == "invalid_target"
            await send(b, type="session_terminated", session_id=sid, reason="done")
            assert (await until(a, "session_terminated"))["reason"] == "done"
            assert await error(a, **ice(sid)) == "unknown_session"
            assert {f["type"] for f in await drain(c)} <= {"peer_join"}

    run(go())


def test_who_may_connect(srv):
    async def go():
        async with joined(srv, "tm", TM) as tm, joined(srv, "d1", DRONE) as d1, \
                joined(srv, "d2", DRONE) as d2, joined(srv, "o", OTHER) as o:
            assert [p["user_id"] for p in d2.ack["peers"]] == ["tm"]
            for ws, target in ((d1, "d2"), (o, "d1"), (d1, "nobody"), (tm, "tm")):
                code = await error(ws, type="connection_request", recipient_id=target)
                assert code == "recipient_unavailable"
            await ring(o, tm, "tm")
            async with srv.join("tm2", TM, "/ws/signal") as idle:
                code = await error(idle, type="connection_request", recipient_id="d1")
                assert code == "not_joined"

    run(go())


def test_outsiders_cannot_touch_a_session(srv):
    async def go():
        async with joined(srv, "tm", TM) as a, joined(srv, "d1", DRONE) as b, \
                joined(srv, "adm", ADMIN) as x:
            sid = await accepted(a, b, "d1")
            await send(a, **offer(sid))
            await until(b, "offer")
            for frame in (
                offer(sid), answer(sid), ice(sid),
                {"type": "session_terminated", "session_id": sid},
                {"type": "connection_accepted", "session_id": sid},
            ):
                assert await error(x, **frame) == "unknown_session"
            assert await drain(a) == [] and await drain(b) == []
            await send(b, **answer(sid))
            await until(a, "answer")

    run(go())


def test_messages_out_of_order_are_refused(srv):
    async def go():
        async with joined(srv, "tm", TM) as a, joined(srv, "d1", DRONE) as b:
            sid, _ = await ring(a, b, "d1")
            assert await error(a, type="connection_accepted", session_id=sid) == "invalid_state"
            assert await error(a, **offer(sid)) == "invalid_state"
            assert await error(b, type="connection_request", recipient_id="tm") == "session_exists"
            await send(b, type="connection_accepted", session_id=sid)
            await until(a, "connection_accepted")
            assert await error(a, **ice(sid)) == "invalid_state"
            assert await error(b, **offer(sid)) == "invalid_state"
            assert await error(b, **answer(sid)) == "invalid_state"
            await send(a, **offer(sid, attempt=1))
            await send(a, **offer(sid, attempt=2))
            await until(b, "offer", attempt=2)
            assert await error(b, **answer(sid, attempt=1)) == "stale_attempt"
            await send(b, **answer(sid, attempt=2))
            await until(a, "answer", attempt=2)
            assert await error(b, **answer(sid, attempt=2)) == "invalid_state"

    run(go())


def test_rejection(srv):
    async def go():
        async with joined(srv, "tm", TM) as a, joined(srv, "d1", DRONE) as b:
            sid, _ = await ring(a, b, "d1")
            await send(b, type="connection_rejected", session_id=sid, reason="busy")
            assert (await until(a, "connection_rejected"))["reason"] == "busy"
            assert await error(a, **offer(sid)) == "unknown_session"

    run(go())


def test_invalid_payloads_never_reach_the_peer(srv):
    bad_sdp = [
        "", "hello", SDP.replace("v=0", "v=1"), SDP.replace(FP, "a=x"),
        SDP.replace(FP, "a=fingerprint:sha-1 AB:CD"), SDP.replace("a=ice-pwd", "a=x"),
        SDP.replace("a=setup:actpass", "a=setup:evil"), SDP.replace("s=-", "s=\x01"),
        SDP + AUDIO + AUDIO, SDP + AUDIO.replace("UDP/TLS/RTP/SAVPF", "RTP/AVP"),
        SDP + AUDIO.replace("audio", "video"), SDP[:SDP.index("m=")] + AUDIO + FP,
        SDP.replace("m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
                    "m=video 9 UDP/TLS/RTP/SAVPF 96"),
        SDP.replace("UDP/DTLS/SCTP", "UDP/SCTP"), SDP + "a=" + "x" * 9000,
    ]

    async def go():
        async with joined(srv, "tm", TM) as a, joined(srv, "d1", DRONE) as b:
            sid = await accepted(a, b, "d1")
            frames = [offer(sid, s) for s in bad_sdp] + [
                offer(sid, sdp_type="answer"), offer(sid, attempt=0),
                offer(sid, content="chat smuggled through signaling"),
                {"type": "message", "session_id": sid, "content": "hi"},
                {"type": "peer_disconnected", "session_id": sid},
                ice(sid, "nonsense"), ice(sid, CANDIDATE + "\r\na=x"), ice(sid, "x" * 600),
                {"type": "ice_candidate", "session_id": sid, "candidate": CANDIDATE},
            ]
            for frame in frames:
                assert await error(a, **frame) in ("invalid_message", "message_too_large"), frame
                await send(a, type="ping")  # keeps the violation counter at zero
                await until(a, "pong")
            answer_as_offerer = answer(sid)
            answer_as_offerer["sdp"] = SDP  # an answer must pick a DTLS role
            assert await error(b, **answer_as_offerer) == "invalid_message"
            assert await drain(b) == []

    run(go())


def test_audio_for_voice_calls_is_allowed(srv):
    async def go():
        async with joined(srv, "tm", TM) as a, joined(srv, "d1", DRONE) as b:
            sid = await accepted(a, b, "d1")
            await send(a, **offer(sid, SDP + AUDIO))
            assert (await until(b, "offer"))["sdp"] == SDP + AUDIO

    run(go())


def test_newer_connection_takes_over_and_keeps_sessions(srv):
    async def go():
        async with joined(srv, "tm", TM) as a, joined(srv, "d1", DRONE) as b:
            sid = await accepted(a, b, "d1")
            async with joined(srv, "d1", DRONE) as b2:
                assert b2.ack["sessions"] == [sid]
                with pytest.raises(ConnectionClosed) as e:
                    await until(b, "never")
                assert e.value.rcvd.code == 4002
                await send(a, **offer(sid))
                await until(b2, "offer")

    run(go())


def test_time_limits():
    with Server(signaling_request_timeout_seconds=0.6, signaling_negotiation_timeout_seconds=0.6,
                signaling_resume_grace_seconds=0.6, max_sessions_per_user=2) as srv:
        async def go():
            async with joined(srv, "tm", TM) as a, joined(srv, "d1", DRONE) as b:
                await ring(a, b, "d1")
                for ws in (a, b):
                    assert (await until(ws, "session_terminated"))["reason"] == "request_timeout"
                await accepted(a, b, "d1")
                for ws in (a, b):
                    end = await until(ws, "session_terminated")
                    assert end["reason"] == "negotiation_timeout"

                async with joined(srv, "d2", DRONE) as c, joined(srv, "d3", DRONE) as d:
                    sid = await accepted(a, c, "d2")
                    await send(a, **offer(sid))
                    await send(c, **answer(sid))
                    await until(a, "answer")
                    await ring(a, d, "d3")
                    code = await error(a, type="connection_request", recipient_id="d1")
                    assert code == "too_many_sessions"
                await until(a, "peer_disconnected", session_id=sid)
                async with joined(srv, "d2", DRONE) as c:  # back within the grace period
                    assert c.ack["sessions"] == [sid]
                    await asyncio.sleep(0.9)
                    await send(a, **offer(sid, attempt=2))
                    await until(c, "offer")
                end = await until(a, "session_terminated", session_id=sid)
                assert end["reason"] == "peer_disconnected"

        run(go())
        assert not srv.app.state.services.signaling._sessions


# -- WebRTC ----------------------------------------------------------------


@contextlib.asynccontextmanager
async def peer(srv, user, role, accept=lambda p: True, **config):
    client = PeerClient(PeerConfig(
        f"ws://127.0.0.1:{srv.port}/ws/signal", srv.token(user, role), **config))
    client.on_request = accept
    client.inbox = asyncio.Queue()
    client.on_message = lambda s, m: client.inbox.put_nowait(m) if m.type != "connection_status" \
        else None
    task = asyncio.create_task(client.run())
    client.task = task
    try:
        yield client
    finally:
        task.cancel()
        await asyncio.gather(task, *client._background, return_exceptions=True)


async def dial(a, b_id):
    session = await a.request(await asyncio.wait_for(a.wait_for_peer(b_id), 5))
    await asyncio.wait_for(session.opened.wait(), 15)
    return session


async def eventually(condition, seconds=15):
    for _ in range(int(seconds / 0.05)):
        if condition():
            return
        await asyncio.sleep(0.05)
    raise AssertionError("condition not met in time")


async def exchange(a, b, sa, sb, text):
    sa.send("operational_update", text + "?")
    got = await asyncio.wait_for(b.inbox.get(), 5)
    assert (got.sender_id, got.content.message) == (a.user_id, text + "?")
    sb.send("message", text + "!")
    assert (await asyncio.wait_for(a.inbox.get(), 5)).content.message == text + "!"


def other_side(client, session):
    return client.sessions[session.session_id]


def test_messages_flow_directly_and_nothing_sensitive_is_logged(srv, caplog):
    seen = []  # everything the server receives or sends
    signaling = srv.app.state.services.signaling
    original = signaling.handle

    async def spy(conn, raw):
        seen.append(raw)
        await original(conn, raw)

    signaling.handle = spy
    comms = logging.getLogger("utm.comms")
    comms.addHandler(caplog.handler)
    caplog.set_level(logging.INFO, "utm.peer")

    async def go():
        baseline = len(asyncio.all_tasks())
        async with peer(srv, "tm", TM) as a, peer(srv, "d1", DRONE) as b:
            sa = await dial(a, "d1")
            await eventually(lambda: other_side(b, sa).opened.is_set())
            sb = other_side(b, sa)
            assert sa.security_code() == sb.security_code()
            before = len(seen)
            await exchange(a, b, sa, sb, "TOP-SECRET")
            assert len(seen) == before  # not one signaling frame for the messages
            await sa.close("finished")
            await asyncio.wait_for(sb.closed.wait(), 5)
            assert sb.close_reason == "finished" and not a.sessions and not b.sessions
            assert not signaling._sessions
            await eventually(lambda: sb._pc.connectionState == "closed")
            with pytest.raises(ConnectionError):
                sa.send("message", "too late")
        await eventually(lambda: len(asyncio.all_tasks()) <= baseline, 5)

    try:
        run(go())
    finally:
        del signaling.handle
        comms.removeHandler(caplog.handler)
    assert "TOP-SECRET" not in "".join(seen)
    assert "peer_offer_forwarded" in caplog.text and "DataChannel open" in caplog.text
    for secret in ("TOP-SECRET", "eyJ", "ice-pwd", "typ host", "fingerprint:"):
        assert secret not in caplog.text


def test_candidates_arriving_before_the_answer_are_kept(srv, caplog):
    caplog.set_level(logging.INFO, "utm.peer")

    async def go():
        async with peer(srv, "tm", TM) as a, peer(srv, "d1", DRONE) as b:
            dispatch, held = a._dispatch, []

            async def reorder(msg):  # deliver the answer after all the candidates
                if msg["type"] == "answer":
                    held.append(msg)
                    return
                await dispatch(msg)
                if msg["type"] == "ice_candidate" and not msg["candidate"]:
                    await asyncio.sleep(0.2)
                    await dispatch(held.pop())

            a._dispatch = reorder
            sa = await dial(a, "d1")
            await eventually(lambda: other_side(b, sa).opened.is_set())
            await exchange(a, b, sa, other_side(b, sa), "hi")

    run(go())
    assert re.search(r"adding \d+ early ICE candidates", caplog.text)


def test_sessions_are_independent(srv):
    async def go():
        async with peer(srv, "tm", TM) as a, peer(srv, "d1", DRONE) as b, \
                peer(srv, "d2", DRONE) as c:
            s1, s2 = await asyncio.gather(dial(a, "d1"), dial(a, "d2"))
            await eventually(lambda: other_side(c, s2).opened.is_set())
            b.task.cancel()  # peer B stops abruptly
            await asyncio.gather(b.task, return_exceptions=True)
            assert s2.opened.is_set()
            await exchange(a, c, s2, other_side(c, s2), "still here")
            assert list(c.sessions) == [s2.session_id]

    run(go())


@pytest.mark.parametrize("broken_side", ["initiator", "responder"])
def test_recovers_from_a_broken_connection(srv, broken_side):
    async def go():
        async with peer(srv, "tm", TM) as a, peer(srv, "d1", DRONE) as b:
            sa = await dial(a, "d1")
            await eventually(lambda: other_side(b, sa).opened.is_set())
            sb = other_side(b, sa)
            old = sa._pc, sb._pc
            await (sa if broken_side == "initiator" else sb)._pc.close()
            await eventually(lambda: sa._attempt == 2 == sb._attempt
                             and sa.opened.is_set() and sb.opened.is_set())
            await exchange(a, b, sa, sb, "recovered")
            await eventually(lambda: all(pc.connectionState == "closed" for pc in old))

    run(go())


def test_direct_link_survives_a_signaling_outage(srv):
    async def go():
        async with peer(srv, "tm", TM) as a, peer(srv, "d1", DRONE) as b:
            sa = await dial(a, "d1")
            await eventually(lambda: other_side(b, sa).opened.is_set())
            sb = other_side(b, sa)
            conn = srv.app.state.services.signaling._peers["d1"]
            assert conn.kind is ConnectionKind.SIGNALING
            srv.uv.servers[0].get_loop().call_soon_threadsafe(conn.request_close, 1012, "restart")
            await eventually(lambda: not b._joined.is_set())
            await exchange(a, b, sa, sb, "no server needed")
            await eventually(b._joined.is_set)
            assert not sb.closed.is_set() and sa._attempt == 1
            await exchange(a, b, sa, sb, "resumed")

    run(go())


def test_ending_during_a_local_name_lookup_does_not_block_later_sessions(srv):
    """Browsers send ``.local`` candidates. Closing in the middle of looking one up
    used to hang in aioice, which holds a lock that every other session needs."""

    async def go():
        async with peer(srv, "d1", DRONE) as b, joined(srv, "tm", TM) as a:
            closed = asyncio.Queue()
            b.on_closed = closed.put_nowait
            caller = RTCPeerConnection()
            caller.createDataChannel(webrtc_peer.CHANNEL_LABEL)
            await caller.setLocalDescription(await caller.createOffer())
            sdp, _ = webrtc_peer.split_candidates(caller.localDescription.sdp)
            for number in range(5):
                await send(a, type="connection_request", recipient_id="d1", client_ref="r")
                sid = (await until(a, "ack", client_ref="r"))["session_id"]
                await until(a, "connection_accepted", session_id=sid)
                await send(a, **offer(sid, sdp))
                await until(a, "answer", session_id=sid)
                name = f"candidate:1 1 udp 1 {number}-unknown.local 50000 typ host"
                await send(a, **ice(sid, name))
                await asyncio.sleep(0.1)
                await send(a, type="session_terminated", session_id=sid, reason="done")
                session = await asyncio.wait_for(closed.get(), 5)
                assert session.session_id == sid
            await caller.close()

    run(go())


def test_restarted_peer_can_be_called_again(srv):
    async def go():
        async with peer(srv, "tm", TM) as a:
            async with peer(srv, "d1", DRONE):
                first = await dial(a, "d1")
            async with peer(srv, "d1", DRONE) as b:  # a new process: remembers nothing
                await asyncio.wait_for(first.closed.wait(), 5)
                assert first.close_reason == "peer_restarted"
                second = await dial(a, "d1")
                await eventually(lambda: other_side(b, second).opened.is_set())
                await exchange(a, b, second, other_side(b, second), "again")

    run(go())


def test_swapped_fingerprint_is_detected(srv):
    async def go():
        async with peer(srv, "tm", TM, max_attempts=1, connect_timeout=4) as a, \
                peer(srv, "d1", DRONE) as b:
            dispatch = b._dispatch

            async def tamper(msg):
                if msg["type"] == "offer":
                    msg["sdp"] = re.sub(r"a=fingerprint:sha-256 .*?\r\n", FP + "\r\n", msg["sdp"])
                await dispatch(msg)

            b._dispatch = tamper
            opened = []
            b.on_open = opened.append
            session = await a.request(await a.wait_for_peer("d1"))
            await asyncio.wait_for(session.closed.wait(), 15)
            assert session.close_reason == "connection_failed" and not opened

    run(go())


def test_bad_datachannel_messages_are_dropped(srv):
    async def go():
        async with peer(srv, "tm", TM) as a, peer(srv, "d1", DRONE) as b:
            sa = await dial(a, "d1")
            await eventually(lambda: other_side(b, sa).opened.is_set())
            good = {"type": "message", "sender_id": "tm", "timestamp": "2026-12-25T10:30:00Z",
                    "content": {"message": "ok"}}
            for raw in (
                "nope", b"\x00", "x" * 20_000, json.dumps({**good, "sender_id": "adm"}),
                json.dumps({**good, "type": "launch"}), json.dumps({**good, "content": "text"}),
                json.dumps({**good, "timestamp": "2026-12-25T10:30:00"}),
            ):
                sa._channel.send(raw)
            sa._channel.send(json.dumps(good))
            assert (await asyncio.wait_for(b.inbox.get(), 5)).content.message == "ok"
            assert b.inbox.empty() and sa.opened.is_set()
            for text in ("", "x" * 4001):
                with pytest.raises(ValueError):
                    sa.send("message", text)

    run(go())


def test_declined_and_refused(srv):
    async def go():
        async with peer(srv, "tm", TM) as a, peer(srv, "d1", DRONE, lambda p: False) as b:
            with pytest.raises(RequestFailed, match="declined"):
                await a.request(await a.wait_for_peer("d1"))
            assert not a.sessions and not b.sessions
        client = PeerClient(PeerConfig(f"ws://127.0.0.1:{srv.port}/ws/signal", "bad"))
        with pytest.raises(SignalingRefused):
            await asyncio.wait_for(client.run(), 5)

    run(go())


# -- command-line clients --------------------------------------------------


def script(srv, name, *args):
    env = {**os.environ, "UTM_SIGNALING_URL": f"ws://127.0.0.1:{srv.port}/ws/signal",
           "WEBRTC_STUN_URLS": "", "PEER_A_TOKEN": srv.token("tm", TM),
           "PEER_B_TOKEN": srv.token("d1", DRONE), "PYTHONUNBUFFERED": "1"}
    return subprocess.Popen(
        [sys.executable, Path(__file__).with_name(name), *args], env=env, text=True,
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)


def test_peer_scripts_end_to_end(srv):
    b = script(srv, "peer_b.py", "--once")
    a = script(srv, "peer_a.py", "--peer", "d1", "--timeout", "15")
    try:
        out_a, out_b = a.communicate(timeout=30)[0], b.communicate(timeout=10)[0]
    finally:
        a.kill(), b.kill()
    assert a.returncode == 0 and b.returncode == 0, out_a + out_b
    assert "answered all 3 messages" in out_a and "clearance approved" in out_b
    assert "ended: finished" in out_b and "eyJ" not in out_a + out_b


def test_killed_peer_ends_the_session():
    with Server(signaling_resume_grace_seconds=1) as srv:
        b = script(srv, "peer_b.py")

        async def go():
            async with peer(srv, "tm", TM) as a:
                session = await dial(a, "d1")
                b.kill()
                await asyncio.wait_for(session.closed.wait(), 10)
                assert session.close_reason == "peer_disconnected"

        try:
            run(go())
        finally:
            b.kill()


# -- configuration ---------------------------------------------------------


def test_ice_configuration(monkeypatch):
    for name in ("STUN_URLS", "TURN_URLS", "TURN_USERNAME", "TURN_CREDENTIAL"):
        monkeypatch.delenv(f"WEBRTC_{name}", raising=False)
    assert connection_kwargs(ice_servers_from_env()) == {
        "stun_server": ("stun.l.google.com", 19302)}
    monkeypatch.setenv("WEBRTC_TURN_URLS", "turns:turn.example.org:5349?transport=tcp")
    with pytest.raises(ValueError):
        ice_servers_from_env()
    monkeypatch.setenv("WEBRTC_TURN_USERNAME", "u")
    monkeypatch.setenv("WEBRTC_TURN_CREDENTIAL", "hunter2")
    kwargs = connection_kwargs(ice_servers_from_env())
    assert kwargs["turn_server"] == ("turn.example.org", 5349) and kwargs["turn_ssl"]
    config = PeerConfig("wss://x.example/ws/signal", "tok-secret", ice_servers_from_env())
    assert "hunter2" not in repr(config) and "tok-secret" not in repr(config)


def test_plain_ws_is_only_for_this_machine():
    PeerConfig("ws://127.0.0.1:8000/ws/signal", "t")
    PeerConfig("wss://utm.example/ws/signal", "t")
    PeerConfig("ws://192.0.2.1/ws/signal", "t", allow_insecure=True)
    for url in ("ws://192.0.2.1/ws/signal", "http://localhost/ws/signal"):
        with pytest.raises(ValueError):
            PeerConfig(url, "t")


def test_security_code_depends_on_both_certificates():
    async def go():
        async def code(a, b):
            session = webrtc_peer.WebRTCSession(None, "s", None, True)
            session._pc, session._remote_set = type(
                "PC", (), {"localDescription": a, "remoteDescription": b}), True
            return session.security_code()

        descriptions = []
        for _ in range(3):
            pc = RTCPeerConnection()
            pc.createDataChannel("x")
            descriptions.append(await pc.createOffer())
            await pc.close()
        # createOffer already contains the certificate fingerprints
        x, y, z = descriptions
        assert "a=fingerprint:" in x.sdp
        assert await code(x, y) == await code(y, x)
        assert len({await code(x, y), await code(x, z), await code(y, z)}) == 3

    run(go())


def test_server_hands_out_ice_servers_with_expiring_turn_logins():
    with Server(stun_urls="stun:s.example", turn_urls="turn:t.example, turns:t.example",
                turn_secret="turn-secret") as srv:
        async def go():
            async with joined(srv, "tm", TM) as ws:
                stun, turn = ws.ack["ice_servers"]
                assert stun == {"urls": ["stun:s.example"]}
                assert turn["urls"] == ["turn:t.example", "turns:t.example"]
                expires, user = turn["username"].split(":")
                assert user == "tm" and 3500 < int(expires) - time.time() <= 3600
                mac = hmac.new(b"turn-secret", turn["username"].encode(), "sha1").digest()
                assert turn["credential"] == base64.b64encode(mac).decode()

        run(go())


def test_messages_with_an_id_get_a_receipt(srv):
    async def go():
        async with peer(srv, "tm", TM) as a, peer(srv, "d1", DRONE) as b:
            sa = await dial(a, "d1")
            await eventually(lambda: other_side(b, sa).opened.is_set())
            frames = []
            sa._channel.on("message", frames.append)
            message = {"type": "message", "id": "m-1", "sender_id": "tm",
                       "timestamp": "2026-12-25T10:30:00Z", "content": {"message": "ok"}}
            sa._channel.send(json.dumps(message))
            await eventually(lambda: any('"receipt"' in f for f in frames), 5)
            receipt = json.loads(frames[-1])
            assert receipt["id"] == "m-1" and receipt["sender_id"] == "d1"
            assert b.inbox.qsize() == 1 and a.inbox.empty()

    run(go())
