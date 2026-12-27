"""Peer A: finds a peer, asks to connect, and talks over an encrypted DataChannel.

    python peer_a.py --peer drone1                 scripted check, then disconnect
    python peer_a.py --peer drone1 --interactive   type messages yourself

Reads its token from PEER_A_TOKEN. Exits with 0 only if the check succeeded.
"""

import argparse
import asyncio
import sys

from dotenv import load_dotenv

from webrtc_peer import (
    PeerClient,
    PeerConfig,
    PeerMessage,
    RequestFailed,
    SignalingRefused,
    SignalingUnavailable,
    WebRTCSession,
    configure_logging,
    first_of,
    read_stdin_lines,
    show,
)

SCRIPT = [
    ("message", "Drone operator, please confirm you are ready.", None),
    ("operational_update", "Drone operation clearance approved.", "cleared"),
    ("notification", "Wind advisory in sector 7 from 16:00 UTC.", None),
]


async def connect(client: PeerClient, peer_id: str | None, timeout: float) -> WebRTCSession:
    peer = await asyncio.wait_for(client.wait_for_peer(peer_id), timeout)
    session = await client.request(peer)
    waits = [asyncio.create_task(e.wait()) for e in (session.opened, session.closed)]
    await asyncio.wait(waits, return_when=asyncio.FIRST_COMPLETED)
    for task in waits:
        task.cancel()
    if session.closed.is_set():
        raise RequestFailed(session.close_reason)
    return session


async def scripted(session: WebRTCSession, replies: asyncio.Queue, timeout: float) -> None:
    for kind, text, status in SCRIPT:
        session.send(kind, text, status)
        print(f">> ({kind}): {text}", flush=True)
        await asyncio.wait_for(replies.get(), timeout)
    print(f"Peer {session.remote.user_id} answered all {len(SCRIPT)} messages.", flush=True)


async def interactive(session: WebRTCSession) -> None:
    print("Type a message and press Enter. Press Ctrl+C to disconnect.", flush=True)
    lines = read_stdin_lines()
    while (line := await lines.get()) is not None:
        if line:
            try:
                session.send("message", line)
            except (ConnectionError, ValueError) as exc:
                print(f"Not sent: {exc}", flush=True)


async def main(args: argparse.Namespace) -> None:
    client = PeerClient(PeerConfig.from_env("PEER_A_TOKEN"))
    replies: asyncio.Queue[PeerMessage] = asyncio.Queue()

    def on_message(session: WebRTCSession, message: PeerMessage) -> None:
        show(session, message)
        if message.type != "connection_status":
            replies.put_nowait(message)

    client.on_message = on_message

    async def talk() -> None:
        session = await connect(client, args.peer, args.timeout)
        try:
            if args.interactive:
                await first_of(interactive(session), session.closed.wait())
            else:
                await scripted(session, replies, args.timeout)
        finally:
            await session.close("finished")

    await first_of(client.run(), talk())


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="WebRTC peer A (initiator)")
    parser.add_argument("--peer", help="user ID to call; default: the first one available")
    parser.add_argument("--interactive", action="store_true")
    parser.add_argument("--timeout", type=float, default=60, help="seconds to wait for each step")
    parser.add_argument("--debug", action="store_true", help="log ICE and DTLS details")
    arguments = parser.parse_args()
    load_dotenv()
    configure_logging(arguments.debug)
    try:
        asyncio.run(main(arguments))
    except KeyboardInterrupt:
        pass
    except asyncio.TimeoutError:
        sys.exit("Failed: timed out")
    except (RequestFailed, SignalingRefused, SignalingUnavailable, ValueError) as error:
        sys.exit(f"Failed: {error}")
