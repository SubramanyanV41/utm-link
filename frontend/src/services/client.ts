import type {
  Account,
  ChatMessage,
  CommunicationState,
  ContentKind,
  HistoryEntry,
  Identity,
  LogEvent,
  Notice,
  PeerMessage,
  Preferences,
  Sender,
  ServerMessage,
  SessionView,
} from "../types/communication";
import { isStillSignedIn } from "./auth";
import { SignalingService } from "./signaling";
import { VoiceCalls } from "./voice";
import { randomId, WebRTCSession } from "./webrtc";

const MAX_EVENTS = 300;
const MAX_HISTORY = 100;
const MAX_MESSAGES = 1000;
const PREFERENCES_KEY = "utm.preferences";

const REASONS: Record<string, string> = {
  terminated: "Ended by the other operator",
  finished: "Ended by the other operator",
  signed_out: "The other operator signed out",
  peer_restarted: "The other operator reloaded or restarted",
  peer_disconnected: "The other operator went offline",
  connection_failed: "The connection could not be established",
  request_timeout: "No answer",
  negotiation_timeout: "The connection was not set up in time",
  session_expired: "The session expired while signaling was down",
  not_authorized: "This connection is not permitted",
  cancelled: "Cancelled by the other operator",
  declined: "Declined",
};

const ERRORS: Record<string, string> = {
  recipient_unavailable: "That operator is not available.",
  session_exists: "There is already a request or session with that operator.",
  too_many_sessions: "The session limit has been reached.",
  rate_limited: "Too many actions at once. Try again in a moment.",
};

const describe = (reason: string): string => REASONS[reason] ?? reason.replaceAll("_", " ");

const identityOf = (sender: Sender): Identity => ({
  userId: sender.sender_id,
  name: sender.sender_name,
  role: sender.sender_role,
});

function load<T>(key: string, fallback: T): T {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null") ?? fallback;
  } catch {
    return fallback;
  }
}

/**
 * Connects signaling and WebRTC sessions, and holds the state the UI shows.
 *
 * It is a plain store: React subscribes to it through the hooks, and components
 * call its methods. Every update replaces the state object, never mutates it.
 */
export class CommunicationClient {
  state: CommunicationState;

  readonly voice: VoiceCalls;
  private readonly signaling: SignalingService;
  private readonly rtc = new Map<string, WebRTCSession>();
  private readonly listeners = new Set<() => void>();
  private readonly historyKey: string;
  private nextId = 1;
  private stopped = false;

  constructor(
    readonly account: Account,
    signalingUrl: string,
  ) {
    this.historyKey = `utm.history.${account.userId}`;
    this.state = {
      socket: "connecting",
      signedOutReason: null,
      operators: [],
      sessions: [],
      selectedSessionId: null,
      call: null,
      outgoing: [],
      incoming: [],
      events: [],
      history: load<HistoryEntry[]>(this.historyKey, []),
      notices: [],
      preferences: {
        sound: true,
        desktopNotifications: false,
        relayOnly: false,
        ...load<Partial<Preferences>>(PREFERENCES_KEY, {}),
      },
      iceServers: [],
    };
    this.voice = new VoiceCalls({
      session: (id) => this.rtc.get(id),
      onChange: (call) => this.update({ call }),
      announce: (id, text) => this.addSystemMessage(id, text),
      notify: (text, level) => this.notify(text, level),
      log: (text, level) => this.log(text, level),
      ring: (caller) => this.alertUser("Incoming voice call", caller),
    });
    this.signaling = new SignalingService(signalingUrl, account.token, {
      onMessage: (message) => this.onServerMessage(message),
      onStatus: (socket) => {
        if (socket === "reconnecting" && this.state.socket === "connected") {
          this.log("Signaling connection lost; reconnecting", "warning");
        }
        // "connected" is set by onJoined, once the server has confirmed the login.
        this.update({ socket });
        this.onSignalingDown();
        if (socket === "reconnecting") void this.checkSignIn();
      },
      onRefused: (reason) => this.onRefused(reason),
    });
  }

  // -- lifecycle and subscription ----------------------------------------------

  start(): void {
    // Tell peers at once when the page closes, or they would wait 30 seconds.
    window.addEventListener("pagehide", this.leave);
    this.signaling.start();
  }

  stop(): void {
    window.removeEventListener("pagehide", this.leave);
    this.leave();
    this.stopped = true;
    this.signaling.stop();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getState = (): CommunicationState => this.state;

  // -- actions -----------------------------------------------------------------

  connect(peer: Identity): void {
    const { outgoing, incoming } = this.state;
    const live = this.liveSessions().find((session) => session.peer.userId === peer.userId);
    if (live) {
      this.select(live.id);
      return;
    }
    const waiting = incoming.find((request) => request.peer.userId === peer.userId);
    if (waiting) {
      this.accept(waiting.sessionId); // they are already calling us
      return;
    }
    if (outgoing.some((request) => request.peer.userId === peer.userId)) return;

    const ref = randomId();
    if (!this.signaling.requestConnection(peer.userId, ref)) {
      this.notify("Not connected to the signaling server.", "error");
      return;
    }
    this.log(`Communication request sent to ${peer.name}`);
    this.update({ outgoing: [...outgoing, { ref, sessionId: null, peer }] });
  }

  cancelRequest(ref: string): void {
    const request = this.state.outgoing.find((item) => item.ref === ref);
    if (!request?.sessionId) return; // not acknowledged by the server yet
    this.signaling.terminate(request.sessionId, "cancelled");
    this.log(`Request to ${request.peer.name} cancelled`);
    this.update({ outgoing: this.state.outgoing.filter((item) => item.ref !== ref) });
  }

  accept(sessionId: string): void {
    const request = this.takeIncoming(sessionId);
    if (!request) return;
    // Create the session first, so that it exists when the offer arrives.
    this.openSession(sessionId, request.peer, false);
    if (this.signaling.accept(sessionId)) {
      this.log(`Request from ${request.peer.name} accepted`);
    } else {
      this.endSession(sessionId, "peer_disconnected");
    }
  }

  reject(sessionId: string): void {
    const request = this.takeIncoming(sessionId);
    if (!request) return;
    this.signaling.reject(sessionId);
    this.log(`Request from ${request.peer.name} rejected`);
  }

  terminate(sessionId: string): void {
    this.signaling.terminate(sessionId, "terminated");
    this.endSession(sessionId, "Ended by you");
  }

  sendMessage(sessionId: string, kind: ContentKind, text: string): boolean {
    const sent = this.rtc.get(sessionId)?.send(kind, text);
    if (!sent?.id) return false;
    this.addMessage(sessionId, {
      id: sent.id,
      direction: "out",
      kind,
      senderName: this.account.name,
      text,
      time: Date.parse(sent.timestamp),
      delivery: "sent",
    });
    return true;
  }

  select(sessionId: string | null): void {
    this.update({ selectedSessionId: sessionId });
    if (sessionId) this.patchSession(sessionId, { unread: 0 });
  }

  removeEndedSession(sessionId: string): void {
    if (this.rtc.has(sessionId)) return;
    const sessions = this.state.sessions.filter((session) => session.id !== sessionId);
    const selected = this.state.selectedSessionId;
    this.update({
      sessions,
      selectedSessionId: selected === sessionId ? (sessions[0]?.id ?? null) : selected,
    });
  }

  setPreferences(change: Partial<Preferences>): void {
    const preferences = { ...this.state.preferences, ...change };
    localStorage.setItem(PREFERENCES_KEY, JSON.stringify(preferences));
    this.update({ preferences });
  }

  clearHistory(): void {
    localStorage.removeItem(this.historyKey);
    this.update({ history: [] });
  }

  dismissNotice(id: number): void {
    this.update({ notices: this.state.notices.filter((notice) => notice.id !== id) });
  }

  // -- sign-in -----------------------------------------------------------------

  private onRefused(reason: string): void {
    this.log(reason, "error");
    for (const session of this.liveSessions()) this.endSession(session.id, "session_expired");
    this.update({ signedOutReason: reason });
  }

  /** A browser cannot see why a WebSocket was refused, so ask over HTTP. */
  private async checkSignIn(): Promise<void> {
    if (await isStillSignedIn(this.account.token)) return;
    this.onRefused("Your sign-in is no longer valid. Sign in again.");
  }

  // -- signaling ---------------------------------------------------------------

  private onServerMessage(message: ServerMessage): void {
    switch (message.type) {
      case "ack":
        if (message.client_ref === "join") this.onJoined(message);
        else if (message.session_id) this.onRequestAcknowledged(message);
        break;
      case "peer_join":
        this.setOperator(identityOf(message), true);
        this.log(`Peer discovered: ${message.sender_name}`);
        break;
      case "peer_disconnected":
        if (message.session_id) {
          this.addSystemMessage(
            message.session_id,
            `${message.sender_name} lost the signaling server. The direct link may keep working.`,
          );
        } else {
          this.setOperator(identityOf(message), false);
          this.log(`${message.sender_name} went offline`);
        }
        break;
      case "connection_request":
        this.log(`Communication request received from ${message.sender_name}`);
        this.update({
          incoming: [
            ...this.state.incoming,
            {
              sessionId: message.session_id,
              peer: identityOf(message),
              receivedAt: Date.now(),
            },
          ],
        });
        this.alertUser("Incoming communication request", message.sender_name);
        break;
      case "connection_accepted": {
        const request = this.takeOutgoing(message.session_id);
        if (!request) {
          this.signaling.terminate(message.session_id, "cancelled");
          break;
        }
        this.log(`Request accepted by ${request.peer.name}`);
        this.openSession(message.session_id, request.peer, true);
        break;
      }
      case "connection_rejected":
        this.onRequestFailed(message.session_id, message.reason ?? "declined");
        break;
      case "session_terminated": {
        const withdrawn = this.takeIncoming(message.session_id);
        if (withdrawn) {
          this.log(`Request from ${withdrawn.peer.name} ended: ${describe(message.reason)}`);
        } else if (!this.onRequestFailed(message.session_id, message.reason)) {
          this.endSession(message.session_id, message.reason);
        }
        break;
      }
      case "offer":
      case "answer":
      case "ice_candidate":
        this.rtc.get(message.session_id)?.handleSignal(message);
        break;
      case "system_alert":
        this.log(`System alert from ${message.sender_name}: ${message.content}`, "warning");
        this.notify(`${message.sender_name}: ${message.content}`, "warning");
        break;
      case "error":
        this.onServerError(message.code, message.client_ref);
        break;
    }
  }

  private onJoined(message: Extract<ServerMessage, { type: "ack" }>): void {
    const online = (message.peers ?? []).map((peer) => ({
      userId: peer.user_id,
      name: peer.username,
      role: peer.role,
      online: true,
    }));
    const ids = new Set(online.map((peer) => peer.userId));
    // Keep operators seen earlier in this sign-in, shown as offline.
    const offline = this.state.operators
      .filter((operator) => !ids.has(operator.userId))
      .map((operator) => ({ ...operator, online: false }));
    this.update({
      socket: "connected",
      operators: [...online, ...offline],
      iceServers: message.ice_servers ?? [],
    });
    this.log("Connected to signaling server", "success");
    for (const peer of online) this.log(`Peer discovered: ${peer.name}`);

    // After an interruption, make both sides agree on which sessions still exist.
    const known = new Set(message.sessions);
    for (const id of known) {
      if (!this.rtc.has(id)) this.signaling.terminate(id, "peer_restarted");
    }
    for (const session of this.liveSessions()) {
      if (!known.has(session.id)) this.endSession(session.id, "session_expired");
    }
  }

  private onRequestAcknowledged(message: Extract<ServerMessage, { type: "ack" }>): void {
    this.update({
      outgoing: this.state.outgoing.map((request) =>
        request.ref === message.client_ref
          ? { ...request, sessionId: message.session_id ?? null }
          : request,
      ),
    });
  }

  private onRequestFailed(sessionId: string, reason: string): boolean {
    const request = this.takeOutgoing(sessionId);
    if (!request) return false;
    const text = `Request to ${request.peer.name}: ${describe(reason).toLowerCase()}`;
    this.log(text, "warning");
    this.notify(text, "warning");
    return true;
  }

  private onServerError(code: string, ref?: string): void {
    const request = this.state.outgoing.find((item) => item.ref === ref);
    if (request) {
      this.update({ outgoing: this.state.outgoing.filter((item) => item !== request) });
      this.notify(`${request.peer.name}: ${ERRORS[code] ?? "The request was refused."}`, "error");
    } else if (code === "unknown_session" && ref) {
      this.endSession(ref, "session_expired");
    } else if (code === "peer_unavailable" || code === "stale_attempt") {
      return; // expected while the other side reconnects; WebRTCSession retries
    }
    this.log(`Signaling server: ${code.replaceAll("_", " ")}`, "warning");
  }

  private onSignalingDown(): void {
    // The server drops unanswered requests with the connection. Sessions live on.
    this.update({
      operators: this.state.operators.map((operator) => ({ ...operator, online: false })),
      outgoing: [],
      incoming: [],
    });
  }

  // -- sessions ----------------------------------------------------------------

  private openSession(id: string, peer: Identity, initiator: boolean): void {
    // Continue the earlier conversation with this operator, if there is one.
    const previous = this.state.sessions.find((session) => session.peer.userId === peer.userId);
    const name = peer.name;
    const rtc = new WebRTCSession({
      localUserId: this.account.userId,
      remote: peer,
      initiator,
      configuration: () => ({
        iceServers: this.state.iceServers,
        iceTransportPolicy: this.state.preferences.relayOnly ? "relay" : "all",
      }),
      handlers: {
        sendDescription: (description, attempt) =>
          this.signaling.sendDescription(id, description, attempt),
        sendCandidate: (candidate, attempt) => {
          this.signaling.sendCandidate(id, candidate, attempt);
          return true;
        },
        onChange: () => this.syncSession(id),
        onOpen: () => {
          this.addSystemMessage(id, `Secure connection with ${name} established`);
          this.voice.onOpen(id);
        },
        onMessage: (message) => this.onPeerMessage(id, peer, message),
        onGiveUp: (reason) => {
          this.log(`${name}: ${reason}`, "error");
          this.signaling.terminate(id, "connection_failed");
          this.endSession(id, "connection_failed");
        },
        log: (text, level) => this.log(`${name}: ${text}`, level),
      },
    });
    this.rtc.set(id, rtc);
    const view: SessionView = {
      id,
      peer,
      initiator,
      phase: rtc.phase,
      diagnostics: rtc.diagnostics,
      securityCode: null,
      messages: previous?.messages ?? [],
      unread: 0,
      startedAt: Date.now(),
      endedAt: null,
      endReason: null,
    };
    this.update({
      sessions: [view, ...this.state.sessions.filter((session) => session !== previous)],
      selectedSessionId: id,
    });
    rtc.start();
  }

  private endSession(id: string, reason: string): void {
    const rtc = this.rtc.get(id);
    const view = this.state.sessions.find((session) => session.id === id);
    if (!rtc || !view) return;
    const text = describe(reason);
    this.voice.onSessionEnded(id);
    rtc.close();
    this.rtc.delete(id);
    this.patchSession(id, {
      phase: rtc.phase,
      endedAt: Date.now(),
      endReason: text,
      messages: this.messagesOf(id).map((message) =>
        message.delivery === "sent" ? { ...message, delivery: "failed" as const } : message,
      ),
    });
    this.addSystemMessage(id, text);
    this.log(`Session with ${view.peer.name} ended: ${text}`, "warning");

    const entry: HistoryEntry = {
      id,
      peer: view.peer,
      initiator: view.initiator,
      startedAt: view.startedAt,
      endedAt: Date.now(),
      connected: view.diagnostics.setupMs !== null,
      path: rtc.lastPath,
      reason: text,
    };
    const history = [entry, ...this.state.history].slice(0, MAX_HISTORY);
    localStorage.setItem(this.historyKey, JSON.stringify(history));
    this.update({ history });
  }

  private onPeerMessage(id: string, peer: Identity, message: PeerMessage): void {
    if (message.type === "connection_status") return;
    if (message.type === "voice_call") {
      this.voice.onMessage(id, peer, message);
      return;
    }
    if (message.type === "receipt") {
      const session = this.state.sessions.find((item) => item.id === id);
      this.patchSession(id, {
        messages: session?.messages.map((item) =>
          item.id === message.id && item.direction === "out"
            ? { ...item, delivery: "delivered" as const }
            : item,
        ),
      });
      return;
    }
    this.addMessage(id, {
      id: randomId(),
      direction: "in",
      kind: message.type,
      senderName: peer.name,
      text: message.content.message,
      // Shown on arrival time: the other computer's clock may be wrong.
      time: Date.now(),
    });
  }

  private syncSession(id: string): void {
    const rtc = this.rtc.get(id);
    if (!rtc) return;
    this.patchSession(id, {
      phase: rtc.phase,
      diagnostics: rtc.diagnostics,
      securityCode: rtc.securityCode,
    });
    this.voice.onStatistics(id, rtc.diagnostics.voice?.packets ?? 0);
  }

  // -- state helpers -----------------------------------------------------------

  private leave = (): void => {
    for (const session of this.liveSessions()) {
      this.signaling.terminate(session.id, "signed_out");
      this.endSession(session.id, "Signed out");
    }
  };

  private liveSessions(): SessionView[] {
    return this.state.sessions.filter((session) => this.rtc.has(session.id));
  }

  private messagesOf(id: string): ChatMessage[] {
    return this.state.sessions.find((session) => session.id === id)?.messages ?? [];
  }

  private takeIncoming(sessionId: string) {
    const request = this.state.incoming.find((item) => item.sessionId === sessionId);
    if (request) {
      this.update({ incoming: this.state.incoming.filter((item) => item !== request) });
    }
    return request;
  }

  private takeOutgoing(sessionId: string) {
    const request = this.state.outgoing.find((item) => item.sessionId === sessionId);
    if (request) {
      this.update({ outgoing: this.state.outgoing.filter((item) => item !== request) });
    }
    return request;
  }

  private setOperator(identity: Identity, online: boolean): void {
    const others = this.state.operators.filter((item) => item.userId !== identity.userId);
    const operators = [...others, { ...identity, online }];
    operators.sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
    this.update({ operators });
  }

  private addMessage(sessionId: string, message: ChatMessage): void {
    const session = this.state.sessions.find((item) => item.id === sessionId);
    if (!session) return;
    this.patchSession(sessionId, {
      messages: [...session.messages, message].slice(-MAX_MESSAGES),
      unread: message.direction === "in" ? session.unread + 1 : session.unread,
    });
  }

  private addSystemMessage(sessionId: string, text: string): void {
    this.addMessage(sessionId, {
      id: randomId(),
      direction: "system",
      kind: "notification",
      senderName: "System",
      text,
      time: Date.now(),
    });
  }

  private patchSession(id: string, change: Partial<SessionView>): void {
    this.update({
      sessions: this.state.sessions.map((session) =>
        session.id === id ? { ...session, ...change } : session,
      ),
    });
  }

  private log(text: string, level: LogEvent["level"] = "info"): void {
    const event: LogEvent = { id: this.nextId++, time: Date.now(), level, text };
    this.update({ events: [...this.state.events, event].slice(-MAX_EVENTS) });
  }

  private notify(text: string, level: Notice["level"]): void {
    const notice: Notice = { id: this.nextId++, level, text };
    this.update({ notices: [...this.state.notices, notice].slice(-4) });
    window.setTimeout(() => this.dismissNotice(notice.id), 8000);
  }

  private alertUser(title: string, name: string): void {
    const { sound, desktopNotifications } = this.state.preferences;
    if (sound) playTone();
    if (
      desktopNotifications &&
      document.hidden &&
      "Notification" in window &&
      Notification.permission === "granted"
    ) {
      try {
        new Notification(title, { body: name, tag: title });
      } catch {
        // Some mobile browsers have the API but do not allow this use of it.
      }
    }
  }

  private update(change: Partial<CommunicationState>): void {
    if (this.stopped) return;
    this.state = { ...this.state, ...change };
    for (const listener of this.listeners) listener();
  }
}

function playTone(): void {
  try {
    const audio = new AudioContext();
    const gain = audio.createGain();
    gain.gain.setValueAtTime(0.12, audio.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.7);
    gain.connect(audio.destination);
    [660, 880].forEach((frequency, index) => {
      const oscillator = audio.createOscillator();
      oscillator.frequency.value = frequency;
      oscillator.connect(gain);
      oscillator.start(audio.currentTime + index * 0.2);
      oscillator.stop(audio.currentTime + index * 0.2 + 0.18);
    });
    window.setTimeout(() => void audio.close(), 1000);
  } catch {
    // Browsers may block sound until the user has interacted with the page.
  }
}
