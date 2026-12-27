"""WebRTC peer used by peer_a.py and peer_b.py.

    PeerClient      the WebSocket to the signaling server: discovery, requests, reconnection
    WebRTCSession   one two-peer session: RTCPeerConnection, DataChannel, recovery

Application messages are sent only with ``WebRTCSession.send``, which writes to
the DataChannel. Nothing here can send them through the signaling server.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import random
import sys
import threading
from collections import Counter
from collections.abc import Callable, Coroutine
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Literal, Optional, Union
from urllib.parse import urlsplit
from uuid import uuid4

from aiortc import (
    RTCConfiguration,
    RTCDataChannel,
    RTCIceCandidate,
    RTCIceServer,
    RTCPeerConnection,
    RTCSessionDescription,
)
from aiortc.exceptions import InvalidStateError
from aiortc.sdp import candidate_from_sdp
from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, ValidationError
from websockets.asyncio.client import ClientConnection, connect
from websockets.exceptions import ConnectionClosed, InvalidHandshake, InvalidStatus

logger = logging.getLogger("utm.peer")

CHANNEL_LABEL = "utm-messages"
MAX_MESSAGE_BYTES = 16_384
MAX_BUFFERED_BYTES = 1_000_000


# ---------------------------------------------------------------------------
# DataChannel message format
# ---------------------------------------------------------------------------

MessageKind = Literal["message", "operational_update", "notification", "connection_status"]
MESSAGE_ID = r"^[A-Za-z0-9_\-]{1,64}$"


class MessageContent(BaseModel):
    model_config = ConfigDict(extra="forbid")

    message: str = Field(min_length=1, max_length=4000)
    status: Optional[str] = Field(default=None, max_length=64)


class PeerMessage(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Union[MessageKind, Literal["receipt"]]
    # A message with an ID is answered with a "receipt" carrying the same ID.
    id: Optional[str] = Field(default=None, pattern=MESSAGE_ID)
    sender_id: str
    timestamp: AwareDatetime = Field(default_factory=lambda: datetime.now(timezone.utc))
    content: MessageContent


# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------


def _split(value: str) -> list[str]:
    return [item.strip() for item in value.split(",") if item.strip()]


def ice_servers_from_env() -> list[RTCIceServer]:
    servers = []
    stun = _split(os.environ.get("WEBRTC_STUN_URLS", "stun:stun.l.google.com:19302"))
    if stun:
        servers.append(RTCIceServer(urls=stun))
    turn = _split(os.environ.get("WEBRTC_TURN_URLS", ""))
    if turn:
        username = os.environ.get("WEBRTC_TURN_USERNAME")
        credential = os.environ.get("WEBRTC_TURN_CREDENTIAL")
        if not username or not credential:
            raise ValueError(
                "WEBRTC_TURN_URLS needs WEBRTC_TURN_USERNAME and WEBRTC_TURN_CREDENTIAL"
            )
        servers.append(RTCIceServer(urls=turn, username=username, credential=credential))
    return servers


@dataclass(frozen=True)
class PeerConfig:
    url: str
    token: str = field(repr=False)
    ice_servers: list[RTCIceServer] = field(default_factory=list, repr=False)
    allow_insecure: bool = False
    connect_timeout: float = 20.0  # one attempt: offer sent to DataChannel open
    max_attempts: int = 5
    recovery_timeout: float = 90.0  # how long the answering side waits for a new offer

    def __post_init__(self) -> None:
        url = urlsplit(self.url)
        local = url.hostname in ("localhost", "127.0.0.1", "::1")
        # DTLS trusts the fingerprints that arrive over signaling. On a plain ws://
        # link anyone on the path could swap them and read the "encrypted" chat.
        if url.scheme != "wss" and not (url.scheme == "ws" and (local or self.allow_insecure)):
            raise ValueError("use wss:// for a signaling server on another machine")

    @classmethod
    def from_env(cls, token_variable: str) -> PeerConfig:
        token = os.environ.get(token_variable, "").strip()
        if not token:
            raise ValueError(f"{token_variable} is not set; create one with: server.py token")
        return cls(
            url=os.environ.get("UTM_SIGNALING_URL", "ws://127.0.0.1:8000/ws/signal"),
            token=token,
            ice_servers=ice_servers_from_env(),
            allow_insecure=os.environ.get("UTM_ALLOW_INSECURE_SIGNALING") == "1",
        )


@dataclass(frozen=True)
class Peer:
    """Another user, as authenticated by the signaling server."""

    user_id: str
    name: str
    role: str

    @classmethod
    def from_sender(cls, msg: dict[str, Any]) -> Peer:
        return cls(msg["sender_id"], msg["sender_name"], msg["sender_role"])


class SignalingUnavailable(ConnectionError):
    """The signaling connection is down at the moment."""


class SignalingRefused(Exception):
    """The server refused us for good, so reconnecting would not help."""


class RequestFailed(Exception):
    """The other peer was unavailable, declined, or did not answer."""


# ---------------------------------------------------------------------------
# SDP helpers
# ---------------------------------------------------------------------------


def split_candidates(sdp: str) -> tuple[str, list[str]]:
    """Separate the ICE candidates from an SDP.

    aiortc gathers everything first and embeds the result. Sending candidates as
    their own messages follows the usual WebRTC protocol, so other clients work.
    The end-of-candidates marker must go too: aiortc ignores any candidate that
    arrives after it.
    """
    lines = sdp.splitlines()
    kept = [x for x in lines if not x.startswith(("a=candidate:", "a=end-of-candidates"))]
    candidates = [x[len("a="):] for x in lines if x.startswith("a=candidate:")]
    # With audio, the same candidates are listed once per media section.
    return "\r\n".join(kept) + "\r\n", list(dict.fromkeys(candidates))


def check_remote_sdp(sdp: str) -> None:
    """The server checks this too, but a peer should not depend on that."""
    lines = sdp.splitlines()
    media = [line for line in lines if line.startswith("m=")]
    # Browsers also offer audio for voice calls. This peer has no microphone or
    # speaker: aiortc answers "receive only", which tells the browser so.
    kinds = sorted(line.split()[0] for line in media)
    if kinds not in (["m=application"], ["m=application", "m=audio"]):
        raise ValueError("expected one DataChannel and at most one audio stream")
    if not any(line.startswith("a=fingerprint:sha-") for line in lines):
        raise ValueError("missing DTLS fingerprint")


def parse_candidate(msg: dict[str, Any]) -> Optional[RTCIceCandidate]:
    text = msg.get("candidate") or ""
    if not text:
        return None  # end of candidates
    candidate = candidate_from_sdp(text[len("candidate:"):] if text.startswith("candidate:") else text)
    candidate.sdpMid = msg.get("sdp_mid")
    candidate.sdpMLineIndex = msg.get("sdp_mline_index")
    return candidate


# ---------------------------------------------------------------------------
# One peer-to-peer session
# ---------------------------------------------------------------------------


class WebRTCSession:
    """The initiator always makes the offers, including those that rebuild a broken
    connection, so the two sides can never offer at the same time.

    aiortc has no ICE restart. Recovery therefore creates a new RTCPeerConnection
    in the same session, numbered by ``attempt``.
    """

    def __init__(self, client: PeerClient, session_id: str, remote: Peer, initiator: bool) -> None:
        self.session_id = session_id
        self.remote = remote
        self.initiator = initiator
        self.opened = asyncio.Event()
        self.closed = asyncio.Event()
        self.close_reason = ""
        self.signals: asyncio.Queue[dict[str, Any]] = asyncio.Queue()

        self._client = client
        self._tag = session_id[:8]
        self._failed = asyncio.Event()
        self._pc: Optional[RTCPeerConnection] = None
        self._channel: Optional[RTCDataChannel] = None
        self._attempt = 0
        self._remote_set = False
        self._early_candidates: list[dict[str, Any]] = []
        self._announced = False
        self._adding: Optional[asyncio.Future[None]] = None
        self._tasks: list[asyncio.Task[None]] = []

    def start(self) -> None:
        self._tasks = [
            asyncio.create_task(self._process_signals()),
            asyncio.create_task(self._supervise()),
        ]

    # -- public API --------------------------------------------------------

    def send(self, kind: MessageKind, text: str, status: Optional[str] = None) -> None:
        """Send over the encrypted DataChannel.

        SCTP delivers reliably and in order while the connection lasts. A message
        in flight when it breaks can be lost, so confirm anything critical.
        """
        channel = self._channel
        if channel is None or channel.readyState != "open" or not self.opened.is_set():
            raise ConnectionError("the peer connection is not open")
        if channel.bufferedAmount > MAX_BUFFERED_BYTES:
            raise ConnectionError("the peer is not keeping up")
        message = PeerMessage(
            type=kind,
            sender_id=self._client.user_id,
            content=MessageContent(message=text, status=status),
        )
        channel.send(message.model_dump_json(exclude_none=True))

    def security_code(self) -> str:
        """A code both users can compare over another channel, such as radio.

        It is derived from both DTLS certificate fingerprints. Matching codes prove
        that nobody, including the signaling server, sits between the two peers.
        """
        if self._pc is None or not self._remote_set:
            raise ConnectionError("not negotiated yet")
        sides = []
        for description in (self._pc.localDescription, self._pc.remoteDescription):
            prefix = "a=fingerprint:"
            prints = {
                line[len(prefix):].lower()
                for line in description.sdp.splitlines()
                if line.startswith(prefix)
            }
            sides.append("\n".join(sorted(prints)))
        digest = hashlib.sha256("\n\n".join(sorted(sides)).encode()).digest()
        digits = f"{int.from_bytes(digest, 'big') % 10**30:030d}"
        return " ".join(digits[i:i + 5] for i in range(0, 30, 5))

    async def close(self, reason: str = "terminated", notify: bool = True) -> None:
        """End the session and release everything it holds. Safe to call twice."""
        if self.closed.is_set():
            return
        self.closed.set()
        self.close_reason = reason
        self._client.forget(self)
        if notify:
            await self._flush()
            try:
                await self._client.send(
                    type="session_terminated", session_id=self.session_id, reason=reason
                )
            except SignalingUnavailable:
                pass  # the server's grace period will end the session
        self.opened.clear()
        current = asyncio.current_task()
        others = [task for task in self._tasks if task is not current]
        for task in others:
            task.cancel()
        if self._adding is not None:
            others.append(self._adding)  # not cancelled: see _on_candidate
        if others:
            await asyncio.wait(others, timeout=5)
        if self._pc is not None:
            await self._pc.close()
        logger.info("[%s] session closed: %s", self._tag, reason)
        self._client.call_hook(self._client.on_closed, self)

    async def _flush(self) -> None:
        """Give messages already sent a moment to leave before closing."""
        for _ in range(40):
            if self._channel is None or self._channel.readyState != "open":
                return
            if self._channel.bufferedAmount == 0:
                await asyncio.sleep(0.05)
                return
            await asyncio.sleep(0.05)

    # -- establishing and recovering ---------------------------------------

    async def _supervise(self) -> None:
        while not self.closed.is_set():
            if not await self._establish():
                await self.close("connection_failed")
                return
            await self._failed.wait()
            if not self.closed.is_set():
                logger.warning("[%s] connection lost; trying to recover", self._tag)

    async def _establish(self) -> bool:
        if not self.initiator:
            return await self._wait_open(self._client.config.recovery_timeout, fail_fast=False)
        for number in range(self._client.config.max_attempts):
            if self._attempt:
                # Also lets a session_terminated that is on its way arrive first.
                await asyncio.sleep(min(2**number, 8) * random.uniform(0.8, 1.2))
            if self.closed.is_set():
                return False
            try:
                await self._offer()
            except SignalingUnavailable:
                logger.warning("[%s] signaling is down; will retry", self._tag)
                continue
            if await self._wait_open(self._client.config.connect_timeout, fail_fast=True):
                return True
            logger.warning("[%s] attempt %d did not connect", self._tag, self._attempt)
        return False

    async def _wait_open(self, timeout: float, fail_fast: bool) -> bool:
        waits = [asyncio.create_task(self.opened.wait())]
        if fail_fast:
            waits.append(asyncio.create_task(self._failed.wait()))
        try:
            await asyncio.wait(waits, timeout=timeout, return_when=asyncio.FIRST_COMPLETED)
        finally:
            for task in waits:
                task.cancel()
        return self.opened.is_set()

    async def _offer(self) -> None:
        self._attempt += 1
        pc = self._new_connection()
        self._bind_channel(pc, pc.createDataChannel(CHANNEL_LABEL, ordered=True))
        await pc.setLocalDescription(await pc.createOffer())
        await self._send_description(pc)

    async def _send_description(self, pc: RTCPeerConnection) -> None:
        attempt = self._attempt
        description = pc.localDescription
        sdp, candidates = split_candidates(description.sdp)
        kinds = Counter(c.split(" typ ")[1].split()[0] for c in candidates)
        logger.info("[%s] sending %s; ICE candidates %s", self._tag, description.type, dict(kinds))
        if self._client.config.ice_servers and not kinds["srflx"] and not kinds["relay"]:
            logger.warning("[%s] no STUN/TURN candidates: only a local network can work", self._tag)
        await self._client.send(
            type=description.type, sdp_type=description.type, sdp=sdp,
            session_id=self.session_id, attempt=attempt,
        )
        # All media share the transport of the first section.
        mid = next(x[len("a=mid:"):] for x in sdp.splitlines() if x.startswith("a=mid:"))
        for candidate in [*candidates, ""]:  # "" marks the end
            await self._client.send(
                type="ice_candidate", candidate=candidate, sdp_mid=mid,
                sdp_mline_index=0, session_id=self.session_id, attempt=attempt,
            )

    # -- incoming signaling ------------------------------------------------

    async def _process_signals(self) -> None:
        """One task per session: messages stay in order, and slow ICE gathering in
        one session does not hold up another."""
        while not self.closed.is_set():
            msg = await self.signals.get()
            try:
                if msg["type"] == "offer":
                    await self._on_offer(msg)
                elif msg["type"] == "answer":
                    await self._on_answer(msg)
                else:
                    await self._on_candidate(msg)
            except SignalingUnavailable:
                logger.warning("[%s] signaling dropped during negotiation", self._tag)
            except Exception as exc:
                if self.closed.is_set():
                    return
                # The SDP itself is not logged: it contains ICE credentials.
                logger.error("[%s] bad %s: %s", self._tag, msg["type"], type(exc).__name__)
                if msg["type"] != "ice_candidate":
                    await self.close("invalid_sdp")
                    return

    async def _on_offer(self, msg: dict[str, Any]) -> None:
        if self.initiator or msg["attempt"] <= self._attempt:
            return
        check_remote_sdp(msg["sdp"])
        self._attempt = msg["attempt"]
        pc = self._new_connection()
        await pc.setRemoteDescription(RTCSessionDescription(msg["sdp"], "offer"))
        self._remote_set = True
        await pc.setLocalDescription(await pc.createAnswer())
        await self._send_description(pc)
        await self._add_early_candidates()

    async def _on_answer(self, msg: dict[str, Any]) -> None:
        pc = self._pc
        if (
            not self.initiator
            or pc is None
            or msg["attempt"] != self._attempt
            or pc.signalingState != "have-local-offer"
        ):
            return
        check_remote_sdp(msg["sdp"])
        await pc.setRemoteDescription(RTCSessionDescription(msg["sdp"], "answer"))
        if pc is self._pc:
            self._remote_set = True
            await self._add_early_candidates()

    async def _on_candidate(self, msg: dict[str, Any]) -> None:
        if msg["attempt"] < self._attempt:
            return
        if msg["attempt"] > self._attempt or not self._remote_set:
            # A candidate cannot be used before the remote description is installed.
            if len(self._early_candidates) < 200:
                self._early_candidates.append(msg)
            return
        assert self._pc is not None
        # Never cancel this. Browsers send ".local" names, and if the connection
        # closes just as a lookup is cancelled, aioice 0.10 hangs forever, holding
        # a lock that every later session needs. A lookup takes at most a second.
        self._adding = asyncio.ensure_future(self._pc.addIceCandidate(parse_candidate(msg)))
        await asyncio.shield(self._adding)

    async def _add_early_candidates(self) -> None:
        early, self._early_candidates = self._early_candidates, []
        if early:
            logger.info("[%s] adding %d early ICE candidates", self._tag, len(early))
        for msg in early:
            await self._on_candidate(msg)

    # -- RTCPeerConnection and RTCDataChannel ------------------------------

    def _new_connection(self) -> RTCPeerConnection:
        old = self._pc
        pc = RTCPeerConnection(RTCConfiguration(iceServers=self._client.config.ice_servers))
        self._pc, self._channel, self._remote_set = pc, None, False
        self.opened.clear()
        self._failed.clear()
        if old is not None:
            self._client.spawn(old.close())

        # Handlers ignore events from a connection that has since been replaced.
        @pc.on("connectionstatechange")
        def on_connection_state() -> None:
            if pc is self._pc:
                logger.info("[%s] connection state: %s", self._tag, pc.connectionState)
                if pc.connectionState in ("failed", "closed"):
                    self._mark_failed(pc)

        @pc.on("iceconnectionstatechange")
        def on_ice_state() -> None:
            if pc is self._pc:
                logger.info("[%s] ICE state: %s", self._tag, pc.iceConnectionState)

        @pc.on("icegatheringstatechange")
        def on_gathering_state() -> None:
            if pc is self._pc:
                logger.info("[%s] ICE gathering: %s", self._tag, pc.iceGatheringState)

        @pc.on("datachannel")
        def on_datachannel(channel: RTCDataChannel) -> None:
            if pc is not self._pc or self._channel or channel.label != CHANNEL_LABEL:
                channel.close()
                return
            self._bind_channel(pc, channel)

        return pc

    def _bind_channel(self, pc: RTCPeerConnection, channel: RTCDataChannel) -> None:
        self._channel = channel

        @channel.on("message")
        def on_message(raw: Any) -> None:
            if pc is self._pc and not self.closed.is_set():
                self._receive(raw)

        @channel.on("close")
        def on_close() -> None:
            self._mark_failed(pc)

        @channel.on("open")
        def on_open() -> None:
            self._mark_open(pc)

        if channel.readyState == "open":  # already true on the answering side
            self._mark_open(pc)

    def _mark_open(self, pc: RTCPeerConnection) -> None:
        if pc is not self._pc or self.opened.is_set() or self.closed.is_set():
            return
        self.opened.set()
        logger.info("[%s] encrypted DataChannel open with %s", self._tag, self.remote.user_id)
        logger.info("[%s] security code: %s", self._tag, self.security_code())
        self.send("connection_status", "DataChannel open", status="connected")
        if not self._announced:
            self._announced = True
            self._client.call_hook(self._client.on_open, self)

    def _mark_failed(self, pc: RTCPeerConnection) -> None:
        if pc is self._pc and not self.closed.is_set():
            self.opened.clear()
            self._failed.set()

    def _receive(self, raw: Any) -> None:
        if not isinstance(raw, str) or len(raw) > MAX_MESSAGE_BYTES:
            logger.warning("[%s] dropped an unsupported or oversized message", self._tag)
            return
        try:
            message = PeerMessage.model_validate_json(raw)
        except ValidationError:
            logger.warning("[%s] dropped a malformed message", self._tag)
            return
        if message.sender_id != self.remote.user_id:
            # The channel already proves who is speaking; the field must agree.
            logger.warning("[%s] dropped a message with a false sender", self._tag)
            return
        if message.type == "receipt":
            return  # this client sends no IDs, so it is not waiting for any
        self._client.call_hook(self._client.on_message, self, message)
        if message.id is not None and self._channel is not None:
            receipt = PeerMessage(
                type="receipt",
                id=message.id,
                sender_id=self._client.user_id,
                content=MessageContent(message="received"),
            )
            try:
                self._channel.send(receipt.model_dump_json(exclude_none=True))
            except InvalidStateError:
                pass  # closing; the sender will show the message as undelivered


# ---------------------------------------------------------------------------
# Signaling connection
# ---------------------------------------------------------------------------


class PeerClient:
    """One authenticated signaling connection, carrying any number of sessions.

    Set the hooks before calling ``run``. They are plain functions and must not block.
    """

    def __init__(self, config: PeerConfig) -> None:
        self.config = config
        self.user_id = ""
        self.peers: dict[str, Peer] = {}
        self.sessions: dict[str, WebRTCSession] = {}

        self.on_request: Callable[[Peer], bool] = lambda peer: False
        self.on_open: Callable[[WebRTCSession], None] = lambda session: None
        self.on_message: Callable[[WebRTCSession, PeerMessage], None] = lambda session, msg: None
        self.on_closed: Callable[[WebRTCSession], None] = lambda session: None

        self._ws: Optional[ClientConnection] = None
        self._joined = asyncio.Event()
        self._peers_changed = asyncio.Event()
        # Requests waiting for the server's ack, then for the peer's reply.
        self._unacked: dict[str, tuple[Peer, asyncio.Future[WebRTCSession]]] = {}
        self._ringing: dict[str, tuple[Peer, asyncio.Future[WebRTCSession]]] = {}
        self._background: set[asyncio.Task[Any]] = set()

    # -- public API --------------------------------------------------------

    async def run(self) -> None:
        """Stay connected until cancelled, or until the server refuses us for good."""
        delay = 1.0
        try:
            while True:
                ws: Optional[ClientConnection] = None
                try:
                    async with connect(
                        self.config.url,
                        additional_headers={"Authorization": f"Bearer {self.config.token}"},
                        max_size=65_536,
                    ) as ws:
                        self._ws = ws
                        await self.send(type="peer_join", client_ref="join")
                        async for raw in ws:
                            await self._dispatch(json.loads(raw))
                            if self._joined.is_set():
                                delay = 1.0
                    self._raise_if_refused(ws)
                    logger.warning("signaling connection closed")
                except InvalidStatus as exc:
                    status = exc.response.status_code
                    if status in (401, 403):
                        raise SignalingRefused(f"HTTP {status}: check the token") from None
                    logger.warning("signaling refused: HTTP %d", status)
                except ConnectionClosed:
                    self._raise_if_refused(ws)
                except (OSError, InvalidHandshake, asyncio.TimeoutError) as exc:
                    self._raise_if_refused(ws)
                    logger.warning("signaling unreachable: %s", type(exc).__name__)
                finally:
                    self._on_disconnected()
                logger.info("reconnecting to signaling in about %.0f s", delay)
                await asyncio.sleep(delay * random.uniform(0.8, 1.2))
                delay = min(delay * 2, 30)
        finally:
            for session in list(self.sessions.values()):
                await session.close("client_stopped", notify=False)

    async def wait_for_peer(self, user_id: Optional[str] = None) -> Peer:
        """Wait until the given peer, or any peer, is available."""
        while True:
            self._peers_changed.clear()
            if user_id is None and self.peers:
                return next(iter(self.peers.values()))
            if user_id in self.peers:
                return self.peers[user_id]
            await self._peers_changed.wait()

    async def request(self, peer: Peer) -> WebRTCSession:
        """Ask a peer to connect. Returns once they accept; await ``opened`` next."""
        ref = uuid4().hex
        future: asyncio.Future[WebRTCSession] = asyncio.get_running_loop().create_future()
        self._unacked[ref] = (peer, future)
        try:
            await self.send(type="connection_request", recipient_id=peer.user_id, client_ref=ref)
            return await future
        finally:
            self._unacked.pop(ref, None)

    async def send(self, **message: Any) -> None:
        if self._ws is None:
            raise SignalingUnavailable("not connected to signaling")
        # The session ID doubles as the reference that errors are matched by.
        message.setdefault("client_ref", message.get("session_id"))
        try:
            await self._ws.send(json.dumps(message))
        except ConnectionClosed:
            raise SignalingUnavailable("signaling connection closed") from None

    # -- used by WebRTCSession ---------------------------------------------

    def forget(self, session: WebRTCSession) -> None:
        self.sessions.pop(session.session_id, None)

    def spawn(self, coro: Coroutine[Any, Any, Any]) -> None:
        """Run in the background, keeping the reference asyncio needs."""
        task = asyncio.create_task(coro)
        self._background.add(task)
        task.add_done_callback(self._background.discard)

    @staticmethod
    def call_hook(hook: Callable[..., Any], *args: Any) -> Any:
        try:
            return hook(*args)
        except Exception as exc:  # application code must not break the connection
            logger.error("a hook raised %s", type(exc).__name__)
            return None

    # -- internals ---------------------------------------------------------

    @staticmethod
    def _raise_if_refused(ws: Optional[ClientConnection]) -> None:
        reasons = {
            1008: "disconnected for repeated invalid messages",
            4001: "the token has expired; create a new one",
            4002: "this user connected from somewhere else",
            4003: "the account was changed or disabled",
        }
        if ws is not None and ws.close_code in reasons:
            raise SignalingRefused(reasons[ws.close_code])

    def _on_disconnected(self) -> None:
        self._ws = None
        self._joined.clear()
        self.peers.clear()
        for _, future in [*self._unacked.values(), *self._ringing.values()]:
            if not future.done():
                future.set_exception(RequestFailed("signaling connection lost"))
        self._unacked.clear()
        self._ringing.clear()

    def _open_session(self, session_id: str, peer: Peer, initiator: bool) -> WebRTCSession:
        session = WebRTCSession(self, session_id, peer, initiator)
        self.sessions[session_id] = session
        session.start()
        return session

    def _fail_request(self, session_id: str, reason: str) -> bool:
        _, future = self._ringing.pop(session_id, (None, None))
        if future is None:
            return False
        if not future.done():
            future.set_exception(RequestFailed(reason))
        return True

    async def _dispatch(self, msg: dict[str, Any]) -> None:
        kind = msg.get("type")
        session_id = msg.get("session_id", "")
        session = self.sessions.get(session_id)

        if kind == "connected":
            self.user_id = msg["user_id"]
            logger.info("signaling connected as %s (%s)", self.user_id, msg["role"])
        elif kind == "ack":
            await self._on_ack(msg)
        elif kind == "peer_join":
            peer = Peer.from_sender(msg)
            self.peers[peer.user_id] = peer
            self._peers_changed.set()
            logger.info("peer available: %s (%s)", peer.user_id, peer.role)
        elif kind == "peer_disconnected":
            if session:
                logger.info("[%s] the peer lost signaling; the direct link may still work",
                            session_id[:8])
            else:
                self.peers.pop(msg["sender_id"], None)
                logger.info("peer left: %s", msg["sender_id"])
        elif kind == "connection_request":
            await self._on_connection_request(Peer.from_sender(msg), session_id)
        elif kind == "connection_accepted":
            peer, future = self._ringing.pop(session_id, (None, None))
            if peer is None or future is None or future.done():
                await self.send(
                    type="session_terminated", session_id=session_id, reason="cancelled"
                )
                return
            logger.info("[%s] %s accepted", session_id[:8], peer.user_id)
            future.set_result(self._open_session(session_id, peer, initiator=True))
        elif kind == "connection_rejected":
            self._fail_request(session_id, msg.get("reason") or "rejected")
        elif kind == "session_terminated":
            if not self._fail_request(session_id, msg["reason"]) and session:
                self.spawn(session.close(msg["reason"], notify=False))
        elif kind in ("offer", "answer", "ice_candidate"):
            if session:
                session.signals.put_nowait(msg)
        elif kind == "system_alert":
            logger.warning("SYSTEM ALERT from %s: %s", msg["sender_id"], msg["content"])
        elif kind == "error":
            self._on_error(msg)

    async def _on_ack(self, msg: dict[str, Any]) -> None:
        if msg.get("client_ref") == "join":
            self.peers = {
                p["user_id"]: Peer(p["user_id"], p["username"], p["role"]) for p in msg["peers"]
            }
            self._joined.set()
            self._peers_changed.set()
            logger.info("available peers: %s", sorted(self.peers) or "none yet")
            # Make both sides agree on which sessions survived the interruption.
            for session_id in set(msg["sessions"]) - set(self.sessions):
                await self.send(
                    type="session_terminated", session_id=session_id, reason="peer_restarted"
                )
            for session_id in set(self.sessions) - set(msg["sessions"]):
                self.spawn(self.sessions[session_id].close("session_expired", notify=False))
        elif msg.get("client_ref") in self._unacked:
            self._ringing[msg["session_id"]] = self._unacked.pop(msg["client_ref"])

    def _on_error(self, msg: dict[str, Any]) -> None:
        ref = msg.get("client_ref", "")
        logger.warning("signaling error: %s", msg["code"])
        if ref in self._unacked:
            _, future = self._unacked.pop(ref)
            if not future.done():
                future.set_exception(RequestFailed(msg["code"]))
        elif msg["code"] == "unknown_session" and ref in self.sessions:
            self.spawn(self.sessions[ref].close("session_expired", notify=False))

    async def _on_connection_request(self, peer: Peer, session_id: str) -> None:
        accepted = bool(self.call_hook(self.on_request, peer))
        logger.info(
            "[%s] request from %s (%s): %s", session_id[:8], peer.user_id, peer.role,
            "accepted" if accepted else "rejected",
        )
        if not accepted:
            await self.send(type="connection_rejected", session_id=session_id, reason="declined")
            return
        self._open_session(session_id, peer, initiator=False)
        await self.send(type="connection_accepted", session_id=session_id)


# ---------------------------------------------------------------------------
# Shared by the command-line clients
# ---------------------------------------------------------------------------


def configure_logging(debug: bool) -> None:
    logging.basicConfig(level=logging.WARNING, format="%(asctime)s %(levelname)-7s %(message)s")
    logger.setLevel(logging.INFO)
    if debug:
        # Only these two: other loggers would print tokens or ICE credentials.
        for name in ("aiortc.rtcicetransport", "aiortc.rtcdtlstransport"):
            logging.getLogger(name).setLevel(logging.DEBUG)


def show(session: WebRTCSession, message: PeerMessage) -> None:
    status = f" [{message.content.status}]" if message.content.status else ""
    print(
        f"<< {message.timestamp:%H:%M:%S}Z {session.remote.name} ({message.type}){status}: "
        f"{message.content.message}",
        flush=True,
    )


def read_stdin_lines() -> asyncio.Queue[Optional[str]]:
    """Lines typed by the user, then None. A daemon thread never blocks exit."""
    loop = asyncio.get_running_loop()
    lines: asyncio.Queue[Optional[str]] = asyncio.Queue()

    def reader() -> None:
        try:
            for line in sys.stdin:
                loop.call_soon_threadsafe(lines.put_nowait, line.strip())
            loop.call_soon_threadsafe(lines.put_nowait, None)
        except RuntimeError:
            pass  # the event loop has already closed

    threading.Thread(target=reader, daemon=True).start()
    return lines


async def first_of(*coros: Coroutine[Any, Any, Any]) -> None:
    """Run until any one finishes, cancel the rest, and re-raise its error if it had one."""
    tasks = [asyncio.ensure_future(coro) for coro in coros]
    try:
        done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in done:
            task.result()
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
