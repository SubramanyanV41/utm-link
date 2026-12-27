# UTM communication server

Real-time text messaging between traffic managers, drone operators, administrators and other
authorized personnel, built on FastAPI WebSockets. It also introduces two users to each other for a
[direct, encrypted WebRTC connection](#peer-to-peer-webrtc).

| File | Purpose |
|---|---|
| `server.py` | The server |
| `accounts.py` | User accounts and password hashing |
| `mailer.py` | Sends sign-up and sign-in codes by email |
| `peer_a.py`, `peer_b.py` | WebRTC peers: A calls, B answers |
| `webrtc_peer.py` | The WebRTC and signaling client code that both peers use |
| `frontend/` | Web application: see [its README](frontend/README.md) |
| `.env.example` | Configuration template |
| `requirements.txt` | Dependencies of the server and the peers |
| `example_client.py` | Small interactive WebSocket test client |
| `test_server.py`, `test_webrtc.py`, `requirements-dev.txt` | End-to-end tests and their dependencies |

## Install and run

Requires Python 3.10 or later.

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements-dev.txt
```

Set a signing secret of at least 32 characters. The server will not start without one. Use the
same value in every terminal that runs the server or creates tokens.

```powershell
$env:UTM_JWT_SECRET = python -c "import secrets; print(secrets.token_urlsafe(48))"
```

Start the server:

```powershell
uvicorn server:app --host 127.0.0.1 --port 8000 --workers 1 --ws-max-size 65536 --ws-ping-interval 20 --ws-ping-timeout 20
```

`python server.py serve` does the same with those flags built in. **Keep `--workers 1`**: with
the in-memory bus, users on different workers could not reach each other. `GET /health` reports
whether the server is up.

In production, put it behind a TLS proxy so clients use `wss://`, and rate-limit failed
handshakes there.

## Authentication

Every connection needs an HS256-signed JWT with these claims:

| Claim | Value |
|---|---|
| `sub` | User ID: 1-64 letters, digits or `_ . @ : -` |
| `role` | `traffic_manager`, `drone_operator`, `utm_admin` or `authorized_personnel` |
| `name` | Display name (optional) |
| `iss`, `aud` | `utm-platform`, `utm-comms` (configurable) |
| `exp` | Expiry; the socket is closed when it passes |

Send it in either of these ways:

- `Authorization: Bearer <token>` header
- From a browser: `new WebSocket(url, ["bearer", token])`

Tokens in the query string are ignored, because URLs end up in logs.

### Accounts

1. **Sign up:** the server emails a 6-digit code. The account exists once the code is entered.
2. **Sign in:** the password first, then a new code by email. This is the second step of every sign-in.

New accounts can be Drone Operator or Authorized Personnel. Because nobody checks who signs up, only
an administrator can make someone a Traffic Manager or UTM Administrator, on the **Accounts** page.

**The first administrator:** sign up in the web application, then run this in the project folder with
your user ID, and sign in again. The server can keep running.

```powershell
python server.py make-admin AD001
```

#### Email

The server sends codes through your mail provider. This asks for the mailbox, sends a test email and
saves the settings in `.env`. Restart the server afterwards:

```powershell
python server.py setup-email
```

Or set them in `.env` yourself:

```
UTM_SMTP_HOST=smtp.gmail.com
UTM_SMTP_PORT=587
UTM_SMTP_USERNAME=you@gmail.com
UTM_SMTP_PASSWORD=<app password>
```

Gmail needs an [app password](https://support.google.com/accounts/answer/185833), not your normal one,
and 2-Step Verification on that Google account. Port 465 needs `UTM_SMTP_SECURITY=ssl`. If the sender
differs from the username, set `UTM_SMTP_FROM`.

To test on one computer without a mail provider, set `UTM_EMAIL_TO_CONSOLE=1`. Codes then appear in
the server's log instead. **Never use that where others can reach the server:** nobody's address is
really confirmed.

#### Lost access

| Problem | Run on the server |
|---|---|
| Forgotten password | `python server.py set-password <user_id>` |
| Lost mailbox | `python server.py set-email <user_id> <new address>` |

Connections that are already open stay open until their token expires. To end them now, disable the
account and enable it again.

#### Requests

| Request | Who | Purpose |
|---|---|---|
| `POST /auth/signup` | Anyone | `user_id`, `name`, `email`, `role`, `password`; emails a code |
| `POST /auth/login` | Anyone | `user_id`, `password`; emails a code |
| `POST /auth/verify` | Anyone | `challenge`, `code`; returns `{"token": "..."}` |
| `POST /auth/resend` | Anyone | `challenge`; emails a new code, and the earlier one stops working |
| `POST /auth/email` | Anyone | `challenge`, `email`; only for accounts that have no address yet |
| `GET /auth/me` | Signed in | Who the token belongs to; 401 if it is no longer valid |
| `POST /auth/password` | Signed in | `current_password`, `new_password`; signs the user out everywhere |
| `GET /auth/accounts` | `utm_admin` | All accounts, without password data |
| `PATCH /auth/accounts/{user_id}` | `utm_admin` | `status` (`active` or `disabled`) and optionally `role` |

`signup` and `login` return `{"challenge": "...", "step": "code"}`. `step` is `email` for accounts from
before emailed codes: they add an address first. Errors are `{"error": "<code>"}`.

- Accounts are in the SQLite file `utm.db`. Back it up and protect it like `.env`. Passwords are
  stored only as salted scrypt hashes. Passwords and codes are not logged, except codes with
  `UTM_EMAIL_TO_CONSOLE`.
- A code is valid for 10 minutes, once. After 5 wrong codes the sign-in must be started again.
- After 5 wrong passwords or codes for one user ID, only one attempt per minute is possible, including
  for the real owner. Restarting the server resets this, and ends sign-ins that wait for a code.
- One address gets at most 6 codes in 15 minutes.
- A token lasts 8 hours. Changing the password, role or status makes earlier ones invalid and closes
  that user's connections at once.
- Sign-up reveals whether a user ID is taken, but not whether an email address is.

### Tokens for programs

Programs such as `peer_b.py` have no account. `python server.py token <user_id> <role>` makes a token
for them with the signing secret. Such tokens cannot be withdrawn before they expire, except by
changing `UTM_JWT_SECRET`. Do not give a program the ID of a person.

## Endpoints

| Endpoint | Receives | Can send |
|---|---|---|
| `/ws/connect` | Direct messages, joined rooms, broadcasts, presence | Everything the role allows |
| `/ws/chat/{room_id}` | That room, plus platform-wide `system_alert`s | To that room |
| `/ws/direct/{recipient_id}` | Messages from that user, their presence, plus platform-wide `system_alert`s | To that user |
| `/ws/signal` | WebRTC signaling, plus platform-wide `system_alert`s | [Signaling messages](#signaling-messages) only |
| `/ws/notifications` | `notification`, `operational_update` and `system_alert` sent to the user or to everyone | `ping` only |

A client normally needs only `/ws/connect`. A client that opens several sockets can receive the
same message on more than one; use `message_id` to drop duplicates.

A refused handshake returns 400 (invalid recipient), 401 (bad token), 403 (restricted or unknown
room, or disallowed origin) or 429 (connection limit). Uvicorn also logs "ASGI callable returned
without completing handshake" for these. That line is harmless.

### Who may send what

| Role | Direct and rooms | Broadcast |
|---|---|---|
| `utm_admin` | All types | All types |
| `traffic_manager` | All except `system_alert` | All except `system_alert` |
| `drone_operator` | `message`, `operational_update` | None |
| `authorized_personnel` | `message` | None |

### Default rooms

| Room | Roles allowed |
|---|---|
| `general` | Everyone |
| `operations` | Traffic managers, admins, drone operators |
| `traffic-control` | Traffic managers, admins |
| `admin` | Admins |

To define your own, point `UTM_ROOMS_FILE` at a JSON file. It replaces the defaults:

```json
{"sector-7": {"roles": ["traffic_manager"], "users": ["drone_042"]}}
```

## Messages to send

On `/ws/connect`, set exactly one of `recipient_id`, `room_id` or `"broadcast": true`. On the chat
and direct endpoints, leave the target out. `client_ref` is optional and is returned in the reply.

```json
{"type": "message", "recipient_id": "user_002", "content": "Drone operation approval received.", "client_ref": "42"}
{"type": "notification", "broadcast": true, "content": "Shift handover at 18:00 UTC."}
{"type": "operational_update", "room_id": "operations", "content": "Corridor B reopened."}
{"type": "system_alert", "broadcast": true, "content": "Emergency airspace closure in sector 7."}
{"type": "user_status", "status": "busy"}
```

`status` can be `available`, `busy` or `away`. Commands:

```json
{"type": "join_room", "room_id": "operations"}
{"type": "leave_room", "room_id": "operations"}
{"type": "ping"}
```

`sender_id`, `sender_role` and `timestamp` are accepted but ignored; the server sets them. Any
other unknown field is rejected.

## Messages you receive

All five message types arrive in this shape. `room_id` or `recipient_id` is present when relevant,
and `status` only on `user_status`:

```json
{
  "type": "message",
  "message_id": "5a272be27e0445cf8e10e508330cdf03",
  "sender_id": "user_001",
  "sender_name": "Tower One",
  "sender_role": "traffic_manager",
  "recipient_id": "user_002",
  "content": "Drone operation approval received.",
  "timestamp": "2026-12-25T09:22:24.446+00:00"
}
```

The server also sends `connected` (always first), `room_joined`, `room_left`, `pong`, `ack` and
`error`:

```json
{"type": "ack", "client_ref": "42", "message_id": "5a27...", "queued_connections": 1, "timestamp": "..."}
{"type": "error", "code": "recipient_unavailable", "detail": "...", "client_ref": "42", "timestamp": "..."}
```

An `ack` means the message was queued for that many connections. It does not mean anyone read it.

| Error code | Meaning |
|---|---|
| `invalid_json`, `invalid_message`, `unsupported_frame`, `message_too_large` | The payload was rejected |
| `missing_target`, `invalid_target` | No target, or one that does not fit the endpoint |
| `forbidden`, `not_allowed`, `not_in_room`, `too_many_rooms` | Not permitted |
| `recipient_unavailable` | Offline or unknown; nothing was delivered or stored |
| `rate_limited`, `internal_error` | The message was not processed |

| Close code | Meaning |
|---|---|
| 1008 | 10 invalid messages in a row |
| 1009 | Frame over the 64 KB transport limit |
| 1013 | Client too slow to keep up |
| 4001 | Token expired; reconnect with a new one |
| 4002 | `/ws/signal` only: the same user joined from a newer connection |
| 4003 | The account was disabled or changed; sign in again |

## Testing

### Python client

Create a token, then connect and type JSON messages:

```powershell
$token = python server.py token tower1 traffic_manager --name "Tower One"
```

```powershell
python example_client.py /ws/connect $token
```

Repeat in a second terminal as `python server.py token drone1 drone_operator`, then send this from
the first:

```json
{"type": "message", "recipient_id": "drone1", "content": "Cleared for takeoff."}
```

### Postman

1. Choose **New > WebSocket** (the raw type, not Socket.IO).
2. Enter `ws://127.0.0.1:8000/ws/connect`.
3. Under **Headers**, add `Authorization` with the value `Bearer <token>`.
4. Connect, set the message format to JSON, and send any payload above.
5. Open a second tab with another user's token to see both sides.

### Automated tests

```powershell
pytest
```

## Architecture

```
endpoint -> run_session -> MessageRouter -> MessageBus -> ConnectionManager -> per-connection queue -> socket
            lifecycle      validation,      in-memory     registry and         writer task
                           permissions      or Redis      local delivery
```

**ConnectionManager** tracks the connections held by one process. It indexes them by connection,
user and room, so direct and room delivery does not scan everyone.

- **No locks.** Its methods contain no `await`, so each one is atomic on the event loop.
- **Delivery never blocks.** It places the message in each recipient's bounded queue. One writer
  task per connection does the network I/O, so a stalled client affects only itself. If its queue
  fills, it is disconnected, because silently skipping messages would be worse.
- **Presence follows users, not sockets.** A user is online from their first connection to their
  last.
- **Cleanup is in one place.** `run_session` unregisters the connection in a `finally` block
  however the session ends. Uvicorn's pings detect clients that vanish, within about 40 seconds.

### Moving to Redis

1. Implement `MessageBus` with Redis: publish `envelope.model_dump_json()`, and have each worker
   run a subscriber that calls `ConnectionManager.deliver`.
2. Move online users, availability, room participants and connection limits to shared storage with
   expiry, so a crashed worker's users do not stay online.
3. Rework `recipient_unavailable` and `queued_connections`, which rely on counting local
   recipients.
4. Move `SignalingService`'s peers and sessions to shared storage too, or route all `/ws/signal`
   connections to one worker.
5. Remove the `WEB_CONCURRENCY` check in `create_app`.

## Peer-to-peer WebRTC

```
Peer A  <-- /ws/signal -->  server.py  <-- /ws/signal -->  Peer B      SDP and ICE only
Peer A  <=============== DTLS-encrypted DataChannel ================>  Peer B      all messages
```

The server checks who may connect to whom and passes on the connection details. Messages between
peers never go through it, and signaling has no message type that could carry them.

### Try it

1. Copy `.env.example` to `.env` and set `UTM_JWT_SECRET`.
2. Start the server:

   ```powershell
   python server.py serve
   ```

3. In a second terminal, start peer B:

   ```powershell
   $env:PEER_B_TOKEN = python server.py token drone1 drone_operator --name "Drone One"
   ```
   ```powershell
   python peer_b.py
   ```

4. In a third terminal, start peer A:

   ```powershell
   $env:PEER_A_TOKEN = python server.py token tower1 traffic_manager --name "Tower One"
   ```
   ```powershell
   python peer_a.py --peer drone1
   ```

Peer A finds and calls B, sends three messages, checks that B answers each one, and disconnects.
It exits with 0 only if all of that worked. In the logs, look for `connection state: connected`,
`encrypted DataChannel open`, and the same security code on both sides.

Add `--interactive` to either peer to type messages yourself, or `--debug` for ICE and DTLS
details. Peer B accepts traffic managers and admins; use `--allow tower1` to accept only certain
users.

### Signaling messages

| Type | Sent by | Purpose |
|---|---|---|
| `peer_join` | Either peer, first | Become reachable. The `ack` lists available `peers`, resumed `sessions` and the `ice_servers` for browsers. Others are told with `peer_join` |
| `connection_request` | Caller, with `recipient_id` | Ask to connect. The `ack` carries the server's `session_id` |
| `connection_accepted`, `connection_rejected` | Called peer | Answer the request |
| `offer` | Caller | SDP offer; a later one rebuilds the connection |
| `answer` | Called peer | SDP answer |
| `ice_candidate` | Either peer | One ICE candidate; an empty `candidate` means no more |
| `session_terminated` | Either peer or the server | The session is over, with a `reason` |
| `peer_disconnected` | Server only | With `session_id`: the other peer lost signaling. Without: a peer left |

```json
{"type": "offer", "session_id": "...", "recipient_id": "drone1", "sdp_type": "offer", "sdp": "v=0...", "attempt": 1}
{"type": "ice_candidate", "session_id": "...", "candidate": "candidate:...", "sdp_mid": "0", "sdp_mline_index": 0, "attempt": 1}
```

`attempt` is optional and defaults to 1. It goes up with each new offer, so late messages from an
abandoned attempt are recognised. `sender_id` is always set by the server.

### DataChannel messages

`type` is `message`, `operational_update`, `notification` or `connection_status`:

```json
{"type": "operational_update", "sender_id": "tower1", "timestamp": "2026-12-25T10:30:00Z", "content": {"message": "Drone operation clearance approved.", "status": "cleared"}}
```

`status` is optional. A message with an `id` is answered with a `receipt` that carries the same `id`,
which confirms that it arrived, not that anyone read it. A message whose `sender_id` is not the connected peer is dropped.

Browsers also use `voice_call` messages, with a `call_id`, to ring, answer, mute and hang up. The
call's audio travels directly between the peers as an encrypted WebRTC stream. The server accepts at
most one audio stream per session, no video, and never sees either. It cannot tell when a call takes
place. `peer_a.py` and `peer_b.py` are text only.

### When things go wrong

| Event | What happens |
|---|---|
| The direct connection breaks | The caller rebuilds it in the same session, up to 5 attempts. A silent network failure takes about 30 seconds to notice |
| A peer loses signaling | The direct connection keeps working while it reconnects |
| A peer does not return within 30 seconds | The session ends on the other side |
| A token expires | Signaling closes, and the session ends after the same 30 seconds |
| One session fails | Other sessions are unaffected |

Messages in flight when a connection breaks can be lost. Have the receiver confirm anything
critical, as `peer_b.py` does.

### Security and trust

**What is protected.** WebRTC encrypts the DataChannel with DTLS, and each side checks the other's
certificate against the fingerprint in the SDP. A TURN relay only sees encrypted data. The server
sets every sender's identity, chooses session IDs, admits only the two members, and requires a
traffic manager or admin on one side of every session.

**What you still trust the signaling server for.** The fingerprints arrive through it. A
compromised server could replace them, sit in the middle and read everything, despite the
encryption. It also vouches for who each user is, and sees who talks to whom and their IP
addresses. This is true of WebRTC in general.

- **Always use `wss://` in production.** Otherwise anyone on the network path could do the same.
  The peers refuse plain `ws://` to other machines unless `UTM_ALLOW_INSECURE_SIGNALING=1`.
- **To rule out a compromised server,** both users compare the logged security code over a separate
  channel, such as voice radio. It is derived from both certificates, so any interception changes
  it. It changes with every new connection, including a recovery.
- **To automate that,** give each user a long-term signing key that is registered outside this
  server, and have peers sign their fingerprints. This is not implemented, because it needs a way
  to distribute and revoke those keys.

### STUN and TURN

STUN lets a peer learn its public address. That is enough for many home and office networks, but
**STUN alone cannot guarantee a connection**: symmetric NATs, mobile carriers and firewalls that
block UDP often defeat it. Those cases need a TURN server to relay the encrypted traffic. For drone
operators on mobile networks, plan on running one, such as coturn.

For browsers, set the `UTM_STUN_URLS` and `UTM_TURN_*` variables on the server. For the Python peers,
set `WEBRTC_TURN_URLS`, `WEBRTC_TURN_USERNAME` and `WEBRTC_TURN_CREDENTIAL`. `aiortc` uses only the
first STUN and the first TURN URL. `turns:` over TCP port 443 or 5349 gets through the most
firewalls. A log line of `ICE candidates {'host': 6, 'srflx': 1, 'relay': 1}` shows that STUN
(`srflx`) and TURN (`relay`) both worked.

### Keep the `cryptography` pin

`requirements.txt` holds `cryptography` below 51. Version 51 bundles OpenSSL 4.1, which `aiortc`
1.15 does not work with: peers find each other but stay in `connecting` forever. Check for a newer
`aiortc` periodically so that you can lift the pin and keep receiving security updates.

## Design decisions for gaps in the requirements

| Gap | Decision |
|---|---|
| No identity source named | Accounts with a confirmed email address; signed JWTs after password and emailed code |
| Tokens can expire mid-session | The socket closes at expiry |
| Unknown and offline users look the same without a user directory | One error covers both, which also prevents guessing user IDs |
| A missing recipient could become a broadcast | A target must be explicit; conflicting targets are refused |
| "Relevant users" for presence undefined | Managers and admins see everyone and are seen by everyone; others see people in shared rooms or direct chats |
| "Duplicate connections" undefined | Up to 5 per user (several devices); more are refused with 429 |

## Known limits

- **Messages are not stored.** Offline users miss them, there is no history or audit trail, and a
  restart drops anything in flight. Do not use this as the only channel for safety-critical
  instructions until there is durable storage and a read receipt.
- **Tokens for programs cannot be revoked early.** They work until `exp`, so keep them short-lived.
  Tokens from signing in end as soon as the account changes.
- **An email address is not an identity check.** Anyone with a mailbox can sign up as a Drone Operator,
  under any name. Emailed codes are also weaker than an authenticator app or a security key: whoever
  can read the mailbox gets them.
- **HS256 uses a shared secret.** Anyone who can verify tokens can also create them. If a separate
  identity provider issues them, switch `Authenticator` to RS256 or ES256.
- **Clients must escape `content` before showing it as HTML.** The server passes text through as is.

## Configuration

| Variable | Default |
|---|---|
| `UTM_JWT_SECRET` | Required |
| `UTM_JWT_ISSUER` / `UTM_JWT_AUDIENCE` | `utm-platform` / `utm-comms` |
| `UTM_ALLOWED_ORIGINS` | Empty (not checked); comma-separated browser origins |
| `UTM_ROOMS_FILE` | Built-in rooms |
| `UTM_MAX_CONNECTIONS` / `UTM_MAX_CONNECTIONS_PER_USER` | 1000 / 5 |
| `UTM_MAX_ROOMS_PER_CONNECTION` | 20 |
| `UTM_MAX_MESSAGE_BYTES` | 8192 |
| `UTM_SEND_QUEUE_SIZE` / `UTM_SEND_TIMEOUT_SECONDS` | 200 / 10 |
| `UTM_RATE_LIMIT_PER_SECOND` / `UTM_RATE_LIMIT_BURST` | 10 / 20 per connection |
| `UTM_MAX_CONSECUTIVE_VIOLATIONS` | 10 |
| `UTM_SIGNALING_RATE_LIMIT_PER_SECOND` / `UTM_SIGNALING_RATE_LIMIT_BURST` | 20 / 100 per connection |
| `UTM_SIGNALING_REQUEST_TIMEOUT_SECONDS` | 30, to accept a request |
| `UTM_SIGNALING_NEGOTIATION_TIMEOUT_SECONDS` | 60, from acceptance to the first answer |
| `UTM_SIGNALING_RESUME_GRACE_SECONDS` | 30, for a peer to reconnect to signaling |
| `UTM_MAX_SESSIONS_PER_USER` | 10 |
| `UTM_STUN_URLS` | Google's public STUN server; sent to browsers |
| `UTM_TURN_URLS` | Empty; sent to browsers |
| `UTM_TURN_SECRET`, or `UTM_TURN_USERNAME` and `UTM_TURN_CREDENTIAL` | Required with `UTM_TURN_URLS` |
| `UTM_DATABASE_PATH` | `utm.db` next to `server.py` |
| `UTM_LOGIN_TTL_SECONDS` | 28800 |
| `UTM_SMTP_HOST` / `UTM_SMTP_PORT` | Empty (nobody can sign in) / 587 |
| `UTM_SMTP_SECURITY` | `starttls`; or `ssl`, or `none` for a mail server on the same computer |
| `UTM_SMTP_USERNAME` / `UTM_SMTP_PASSWORD` | Empty |
| `UTM_SMTP_FROM` | The username |
| `UTM_EMAIL_TO_CONSOLE` | Off; for testing on one computer only |

The peers' settings are in [`.env.example`](.env.example).
