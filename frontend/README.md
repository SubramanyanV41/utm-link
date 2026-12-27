# UTM Link: web frontend

Operators see who is online, connect to each other, and chat and talk over an encrypted WebRTC
connection.
Built with React, TypeScript, Vite and Tailwind CSS on the browser's own WebRTC and WebSocket APIs.

```
Browser A <-- /ws/signal --> server.py <-- /ws/signal --> Browser B     requests, SDP, ICE
Browser A <=========== encrypted WebRTC connection =========> Browser B     chat and voice
```

## Run it on one computer

You need Node.js 22.12 or later, and the backend installed as described in the
[main README](../README.md). Run these from the project folder, the one with `server.py`.

1. Copy `.env.example` to `.env`. Set `UTM_JWT_SECRET` and the [mail server](../README.md#email). To
   try it without one, set `UTM_EMAIL_TO_CONSOLE=1` and read the codes in the backend's terminal.
2. Start the backend:

   ```powershell
   python server.py serve
   ```

3. In a second terminal, install and start the frontend:

   ```powershell
   cd frontend
   ```
   ```powershell
   npm install
   ```
   ```powershell
   npm run dev
   ```

4. Open http://localhost:5173 and choose **Create an account**. Use an ID such as `AD001`, then enter
   the code that arrives by email.
5. Only the first time: make that account an administrator. Run this in the folder with `server.py`,
   then sign in again.

   ```powershell
   python server.py make-admin AD001
   ```

6. In a second browser, for example Edge, create another account with another email address, such as
   `DO002`, Drone Operator.
7. Choose **Connect** in one and **Accept** in the other.

Every session needs a Traffic Manager or UTM Administrator on one side, so two drone operators do
not see each other. The backend enforces this.

## Voice calls

Connect to an operator, then choose **Call** in the conversation. The other side can **Answer** or
**Decline**. During a call, a bar at the top of every page shows the time, **Mute** and **Hang up**.

- The browser asks for the microphone when you call or answer, not before. It is released when the
  call ends.
- There is one call at a time. Anyone else who calls you is told that you are busy.
- An unanswered call stops after 45 seconds.
- Chat keeps working during a call, and the call resumes by itself if the connection breaks and
  recovers.
- Audio goes directly between the browsers, or through your TURN relay, always encrypted. The
  security code covers it too. Calls are not recorded.
- When two people on one computer test it, use headphones, or the speakers feed back into the
  microphone.

This is not a certified safety-critical voice system. Keep an independent channel, such as radio, for
emergencies.

## Test with two computers

### On the same network

1. On the first computer, start the backend as above. It can stay on 127.0.0.1, because Vite passes
   `/ws` and `/auth` on to it.
2. Start the frontend so that other computers can reach it, over HTTPS:

   ```powershell
   npm run dev:lan
   ```

3. If Windows Firewall asks, allow Node.js on private networks.
4. On both computers, open the **Network** address that Vite prints, such as
   `https://192.168.1.20:5173`. The certificate is self-signed, so the browser warns you once: choose
   **Advanced** and continue. Do this only for your own address.
5. Sign in as different users, connect, exchange messages, and call each other.

HTTPS is needed because browsers allow the microphone only on HTTPS or `localhost`. The plain
`npm run dev -- --host` works for chat, but not for calls, and it sends passwords unencrypted.

### On different networks

A test on one computer or one network **does not show that it works across the internet**. To
check that, put one computer on another connection, such as a phone hotspot:

1. Point an HTTPS tunnel at Vite. With [cloudflared](https://developers.cloudflare.com/cloudflare-one/)
   installed:

   ```powershell
   cloudflared tunnel --url http://localhost:5173
   ```

2. Copy `frontend/.env.example` to `frontend/.env.local`, set `ALLOWED_HOSTS` to the host name that
   it prints, and restart `npm run dev`.
3. Open the `https://` address on both computers.

The tunnel makes your sign-in page public, so close it afterwards. If it stays on **ICE Negotiation** and then fails, you need a [TURN server](#stun-and-turn).

### Confirm that messages go peer to peer

- **In the app:** the security panel shows **SECURE PEER-TO-PEER CONNECTION**, the DataChannel is
  `open`, and both security codes match.
- **In the browser:** in the developer tools, open **Network > Socket**, select `signal`, and send a
  message. No frame contains it.
- **The clearest test:** stop the backend during a chat. Messages still arrive. After you start it
  again, the session ends, because the restarted server no longer knows it; connect again.

## Backend integration

| Frontend | Backend |
|---|---|
| Sign-up, sign-in, accounts, password | [`/auth/...`](../README.md#accounts) |
| Presence, requests, SDP and ICE | `/ws/signal`, with the token as a WebSocket subprotocol |
| STUN and TURN servers | `ice_servers` in the reply to `peer_join` |

**The address is `/ws/signal`, not `/ws/connect`.** `/ws/connect` carries chat routed by the server
and rejects WebRTC signaling. If you set `VITE_WS_URL` to it, the sign-in page reports the mistake.

`frontend/.env.local` (all optional):

| Variable | Purpose |
|---|---|
| `VITE_WS_URL` | Backend address, only if it differs from the page's. Also add the page to the backend's `UTM_ALLOWED_ORIGINS` |
| `BACKEND_URL` | Where Vite finds the backend. Default `http://127.0.0.1:8000` |
| `ALLOWED_HOSTS` | Public host names allowed to reach Vite |

`VITE_` values are built into the page and visible to everyone, so TURN logins are never put there.

### Sign-in

Signing up confirms the email address, and every sign-in needs the password and a new emailed code.
Administrators assign the Traffic Manager and Administrator roles on the **Accounts** page.
The browser never decides who a user is: the server checks the password and puts the ID and role in a
signed token. Hiding the Accounts page from others is only for convenience; the server enforces it.

The token is kept in `sessionStorage`, so each tab can be a different user and closing the tab signs
out. Scripts on the page could read it, so do not add third-party scripts.

## Code structure

| Path | Content |
|---|---|
| `src/services/websocket.ts` | Socket that reconnects by itself |
| `src/services/signaling.ts` | The backend's signaling messages |
| `src/services/webrtc.ts` | One peer connection: negotiation, DataChannel, recovery, statistics |
| `src/services/voice.ts` | Voice calls: ringing, microphone, mute, speaker |
| `src/services/client.ts` | Combines them: operators, requests, sessions, event log |
| `src/services/auth.ts`, `config.ts` | Accounts and sign-in; addresses |
| `src/hooks/` | How components read that state |
| `src/components/`, `src/pages/` | User interface only |
| `src/index.css` | Tailwind configuration: version 4 uses `@theme` here instead of `tailwind.config.js` |

## Production

Build static files into `dist/`:

```powershell
npm run build
```

`npm run preview` serves them locally as a check; it is not a production server. Serve the page and
the backend from one HTTPS address, for example with [Caddy](https://caddyserver.com), which gets
certificates by itself:

```
utm.example.org {
    handle /ws/* {
        reverse_proxy 127.0.0.1:8000
    }
    handle /auth/* {
        reverse_proxy 127.0.0.1:8000
    }
    handle {
        root * /srv/utm/dist
        file_server
    }
}
```

- **HTTPS and WSS:** required, also for the microphone. An HTTPS page cannot use `ws://`, and an attacker who changed plain
  signaling could intercept the chat.
- **Origins:** set `UTM_ALLOWED_ORIGINS=https://utm.example.org`. With one address, no other CORS
  setup is needed.
- **Accounts:** back up `utm.db`, and rate-limit `/auth/` per address in the proxy.
- **Browsers:** current Chrome, Edge, Firefox and Safari have the APIs it uses. Only Chrome and Edge
  have been tested.

### STUN and TURN

STUN tells a browser its public address. It is not enough on many mobile, company and hotel networks;
those need a TURN server to relay the encrypted traffic. Plan on running one for operators in the
field. With [coturn](https://github.com/coturn/coturn), set these in `turnserver.conf`:

```
use-auth-secret
static-auth-secret=<long random value>
realm=turn.example.org
cert=/path/to/fullchain.pem
pkey=/path/to/privkey.pem
```

And these on the backend:

```
UTM_TURN_URLS=turn:turn.example.org:3478,turns:turn.example.org:5349?transport=tcp
UTM_TURN_SECRET=<the same value>
```

Each user then gets a login that expires with their token. To check the relay, turn on **Settings >
Connect through the TURN relay only** and connect. The security panel must show **TURN relay**.

## Troubleshooting

### Signing in and WebSocket

| Problem | Likely cause |
|---|---|
| No code arrives | Check the spam folder and the address, then **Send a new code**. If the backend log shows `email_failed`, check the `UTM_SMTP_` settings; `SMTPAuthenticationError` means a wrong username or app password |
| "This server cannot send email yet" | Set the `UTM_SMTP_` variables in `.env` and restart the backend |
| The mailbox is lost | Run `python server.py set-email <user_id> <new address>` on the server |
| "There is no account" from `make-admin` | Sign up first, and run it in the folder with the server's `.env` |
| Forgotten password | Run `python server.py set-password <user_id>` on the server |
| "Too many attempts" | 5 wrong passwords or codes. Wait a minute |
| Signaling stays on Reconnecting | The backend is not running, or `BACKEND_URL` is wrong. Open http://127.0.0.1:8000/health. If the backend log shows 401, sign in again: its secret has changed. If it shows 403, add the page to `UTM_ALLOWED_ORIGINS` |
| "Blocked request. This host is not allowed" | Add the host to `ALLOWED_HOSTS` and restart Vite |
| You were signed out | The sign-in expired after 8 hours, the same user signed in elsewhere, or the account or password was changed |
| The other operator is missing | Neither of you is a Traffic Manager or UTM Administrator, or they are offline |
| The other computer cannot open the page | Start Vite with `--host`, allow Node.js in the firewall, and turn off guest Wi-Fi isolation |

### WebRTC

| Stuck on | Likely cause |
|---|---|
| Signaling | The other browser closed or lost its signaling connection. Check both event logs |
| ICE Negotiation, then Failed | No network path. Across the internet, set up TURN. On one network, a VPN, firewall or Wi-Fi isolation may block UDP; Chrome also hides local addresses behind `.local` names that some networks do not resolve |
| Establishing Secure Connection | UDP is only partly getting through; try the TURN relay |
| Reconnecting | The network changed or dropped. It retries up to 5 times |

### Voice calls

| Problem | Likely cause |
|---|---|
| "Voice calls need a secure page" | The page was opened with `http://` and an IP address. Use `npm run dev:lan` or your HTTPS address |
| "The browser may not use the microphone" | Permission was refused. Allow it in the site settings next to the address, then call again |
| "No microphone was found", or another program is using it | Check the Windows sound settings and close other calling programs |
| "No audio is arriving" | The other side's microphone or network stopped. Ask in the chat |
| You see a call but hear nothing | Check the speaker volume, the output device, and whether the tab is muted |
| "Does not support voice calls" | The other side is a Python peer |

The diagnostics panel shows the voice codec, packet loss and jitter during a call.

### More detail

Open `chrome://webrtc-internals` or `edge://webrtc-internals` before connecting.
A candidate of type `srflx` means STUN works, and `relay` means TURN works.

**"Delivery not confirmed"** means that the session ended before the other browser confirmed the
message. It may or may not have arrived, so ask before acting on it. Messages are not stored
anywhere: reloading the page clears the chat.
