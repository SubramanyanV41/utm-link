"""Peer B: waits for connection requests and replies over the encrypted DataChannel.

    python peer_b.py                     accept traffic managers and admins
    python peer_b.py --allow tower1      accept only these user IDs
    python peer_b.py --interactive       type replies yourself instead of auto-replying

Reads its token from PEER_B_TOKEN. Handles any number of sessions at once.
"""

import argparse
import asyncio
import sys

from dotenv import load_dotenv

from webrtc_peer import (
    Peer,
    PeerClient,
    PeerConfig,
    PeerMessage,
    SignalingRefused,
    WebRTCSession,
    configure_logging,
    first_of,
    read_stdin_lines,
    show,
)

TRUSTED_ROLES = {"traffic_manager", "utm_admin"}


async def interactive(client: PeerClient) -> None:
    lines = read_stdin_lines()
    while (line := await lines.get()) is not None:
        for session in list(client.sessions.values()) if line else []:
            try:
                session.send("message", line)
            except (ConnectionError, ValueError) as exc:
                print(f"Not sent to {session.remote.user_id}: {exc}", flush=True)
    await asyncio.Event().wait()  # input ended, but keep receiving


async def main(args: argparse.Namespace) -> None:
    client = PeerClient(PeerConfig.from_env("PEER_B_TOKEN"))
    allowed = {user_id.strip() for user_id in args.allow.split(",") if user_id.strip()}
    finished = asyncio.Event()

    def on_request(peer: Peer) -> bool:
        # The server has authenticated this identity. Whether to talk is our choice.
        return peer.user_id in allowed if allowed else peer.role in TRUSTED_ROLES

    def on_message(session: WebRTCSession, message: PeerMessage) -> None:
        show(session, message)
        if not args.interactive and message.type != "connection_status":
            session.send("message", f"Acknowledged: {message.content.message}")

    def on_closed(session: WebRTCSession) -> None:
        print(f"Session with {session.remote.user_id} ended: {session.close_reason}", flush=True)
        if args.once:
            finished.set()

    client.on_request, client.on_message, client.on_closed = on_request, on_message, on_closed
    activities = [client.run(), finished.wait()]
    if args.interactive:
        activities.append(interactive(client))
    await first_of(*activities)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="WebRTC peer B (responder)")
    parser.add_argument("--allow", default="", help="comma-separated user IDs to accept")
    parser.add_argument("--once", action="store_true", help="exit after the first session")
    parser.add_argument("--interactive", action="store_true")
    parser.add_argument("--debug", action="store_true", help="log ICE and DTLS details")
    arguments = parser.parse_args()
    load_dotenv()
    configure_logging(arguments.debug)
    try:
        asyncio.run(main(arguments))
    except KeyboardInterrupt:
        pass
    except (SignalingRefused, ValueError) as error:
        sys.exit(f"Failed: {error}")
