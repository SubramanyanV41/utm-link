"""Minimal interactive client: type JSON, see every frame the server sends.

    python example_client.py /ws/connect "<token>"
"""

import asyncio
import sys

from websockets.asyncio.client import connect
from websockets.exceptions import ConnectionClosed, InvalidStatus

BASE_URL = "ws://127.0.0.1:8000"


async def receive(ws) -> None:
    async for frame in ws:
        print("<", frame, flush=True)


async def send(ws) -> None:
    while line := await asyncio.to_thread(sys.stdin.readline):
        if line.strip():
            await ws.send(line.strip())
    await asyncio.sleep(0.5)  # let the last replies arrive


async def main(path: str, token: str) -> None:
    headers = {"Authorization": f"Bearer {token}"}
    try:
        async with connect(BASE_URL + path, additional_headers=headers) as ws:
            tasks = [asyncio.create_task(receive(ws)), asyncio.create_task(send(ws))]
            await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            for task in tasks:
                task.cancel()
    except InvalidStatus as exc:
        print("refused:", exc.response.status_code, exc.response.body.decode())
    except ConnectionClosed as exc:
        print("closed:", exc)


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    asyncio.run(main(sys.argv[1], sys.argv[2]))
