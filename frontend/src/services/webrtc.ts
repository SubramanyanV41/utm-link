import type {
  CandidateMessage,
  ContentKind,
  DescriptionMessage,
  Diagnostics,
  Identity,
  LogEvent,
  PeerMessage,
  PeerSignal,
  Phase,
} from "../types/communication";

const CHANNEL_LABEL = "utm-messages"; // the Python peers use the same label
const MAX_MESSAGE_LENGTH = 16_384;
const MAX_BUFFERED_BYTES = 1_000_000;
const MAX_ATTEMPTS = 5;
const ATTEMPT_TIMEOUT_MS = 20_000;
const RESPONDER_TIMEOUT_MS = 90_000;
const DISCONNECT_PATIENCE_MS = 5_000;
const STATS_INTERVAL_MS = 2_000;

const NO_DIAGNOSTICS: Diagnostics = {
  connectionState: null,
  iceConnectionState: null,
  iceGatheringState: null,
  signalingState: null,
  channelState: null,
  dtlsState: null,
  dtlsCipher: null,
  localCandidate: null,
  remoteCandidate: null,
  path: null,
  roundTripMs: null,
  setupMs: null,
  attempt: 0,
  voice: null,
};

export interface SessionHandlers {
  sendDescription(description: RTCSessionDescription, attempt: number): boolean;
  sendCandidate(candidate: RTCIceCandidate | null, attempt: number): boolean;
  /** Some state changed: read `phase`, `diagnostics` and `securityCode` again. */
  onChange(): void;
  onOpen(): void;
  onMessage(message: PeerMessage): void;
  /** Every attempt to connect failed. The owner must call `close`. */
  onGiveUp(reason: string): void;
  log(text: string, level?: LogEvent["level"]): void;
}

export interface SessionOptions {
  localUserId: string;
  remote: Identity;
  initiator: boolean;
  /** Read for each attempt, because TURN logins expire. */
  configuration(): RTCConfiguration;
  handlers: SessionHandlers;
}

/** crypto.randomUUID needs HTTPS; this also works on a plain http:// test network. */
export function randomId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/**
 * One two-peer session: the RTCPeerConnection, its DataChannel, and recovery.
 *
 * The initiator makes every offer, so the two sides can never offer at the same
 * time. A broken connection is rebuilt with a new RTCPeerConnection, numbered by
 * `attempt`, which is the scheme server.py and the Python peers follow.
 *
 * Every connection also carries an audio stream in both directions, which stays
 * empty until `setMicrophone`. Voice calls therefore need no new negotiation.
 */
export class WebRTCSession {
  diagnostics: Diagnostics = NO_DIAGNOSTICS;
  securityCode: string | null = null;
  /** How the peers were last connected. Unlike `diagnostics`, kept after closing. */
  lastPath: Diagnostics["path"] = null;

  private readonly options: SessionOptions;
  private readonly handlers: SessionHandlers;
  private pc: RTCPeerConnection | null = null;
  private channel: RTCDataChannel | null = null;
  private audio: RTCRtpTransceiver | null = null;
  private microphone: MediaStreamTrack | null = null;
  private remoteSdp = "";
  private attempt = 0;
  private failures = 0;
  private lost = false; // an attempt failed, or the connection broke
  private closed = false;
  private gaveUp = false;
  private announced = false;
  private startedAt = 0;
  private work: Promise<void> = Promise.resolve();
  private earlyCandidates: CandidateMessage[] = [];
  private deadline: number | undefined;
  private patience: number | undefined;
  private statsTimer: number | undefined;

  constructor(options: SessionOptions) {
    this.options = options;
    this.handlers = options.handlers;
  }

  start(): void {
    this.startedAt = performance.now();
    if (this.options.initiator) void this.offer();
    else this.waitForOffer();
  }

  get isOpen(): boolean {
    return this.channel?.readyState === "open" && this.pc?.connectionState === "connected";
  }

  /** Derived from the browser's own state on every read, never set by hand. */
  get phase(): Phase {
    if (this.gaveUp) return "failed";
    if (this.closed) return "disconnected";
    if (this.isOpen) return "connected";
    if (this.lost || this.pc?.connectionState === "disconnected") return "reconnecting";
    if (!this.pc || this.pc.signalingState !== "stable" || !this.pc.remoteDescription) {
      return "signaling";
    }
    const ice = this.pc.iceConnectionState;
    return ice === "connected" || ice === "completed" ? "securing" : "ice";
  }

  /** Sends over the DataChannel. Returns the message, or null if it is not open. */
  send(kind: ContentKind, text: string): PeerMessage | null {
    if (!this.isOpen || (this.channel?.bufferedAmount ?? 0) > MAX_BUFFERED_BYTES) return null;
    return this.write({ type: kind, id: randomId(), content: { message: text } });
  }

  sendVoiceControl(action: string, callId: string, status?: string): boolean {
    if (!this.isOpen) return false;
    const content = status ? { message: action, status } : { message: action };
    return this.write({ type: "voice_call", call_id: callId, content }) !== null;
  }

  /** Whether the other side agreed to audio in both directions. */
  get supportsVoice(): boolean {
    return this.audio?.currentDirection === "sendrecv";
  }

  get remoteAudio(): MediaStreamTrack | null {
    return this.audio?.receiver.track ?? null;
  }

  /** Start or, with null, stop sending audio. Kept when the connection is rebuilt. */
  async setMicrophone(track: MediaStreamTrack | null): Promise<void> {
    this.microphone = track;
    try {
      await this.audio?.sender.replaceTrack(track);
    } catch (error) {
      if (!this.closed) this.handlers.log(`Microphone not connected: ${String(error)}`, "error");
    }
  }

  /** Handle an SDP or ICE message from the other peer, strictly in order. */
  handleSignal(signal: PeerSignal): void {
    this.work = this.work.then(async () => {
      if (this.closed) return;
      try {
        if (signal.type === "ice_candidate") await this.onCandidate(signal);
        else if (signal.type === "offer") await this.onOffer(signal);
        else await this.onAnswer(signal);
      } catch (error) {
        if (this.closed) return;
        this.handlers.log(`Could not process the peer's ${signal.type}: ${String(error)}`, "error");
        if (signal.type !== "ice_candidate" && this.options.initiator) this.retry();
      }
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearTimers();
    this.release();
    this.refresh();
  }

  // -- negotiation -------------------------------------------------------------

  private async offer(): Promise<void> {
    this.attempt += 1;
    // Work queued for the previous connection may never settle once it is closed.
    this.work = Promise.resolve();
    const pc = this.createConnection();
    this.bindChannel(pc, pc.createDataChannel(CHANNEL_LABEL, { ordered: true }));
    this.audio = pc.addTransceiver("audio", { direction: "sendrecv" });
    void this.setMicrophone(this.microphone);
    this.deadline = window.setTimeout(() => {
      this.handlers.log(`Attempt ${this.attempt} timed out`, "warning");
      this.retry();
    }, ATTEMPT_TIMEOUT_MS);
    try {
      await pc.setLocalDescription(await pc.createOffer());
    } catch (error) {
      if (pc === this.pc) {
        this.handlers.log(`Could not create an offer: ${String(error)}`, "error");
        this.retry();
      }
      return;
    }
    this.sendLocalDescription(pc);
  }

  private async onOffer(signal: DescriptionMessage): Promise<void> {
    if (this.options.initiator || signal.attempt <= this.attempt) return;
    this.handlers.log("SDP offer received");
    this.attempt = signal.attempt;
    const pc = this.createConnection();
    this.lost = this.announced; // a later offer means the connection is being rebuilt
    this.waitForOffer();
    this.remoteSdp = signal.sdp;
    await pc.setRemoteDescription({ type: "offer", sdp: signal.sdp });
    // Absent when the caller is a Python peer, which offers no audio.
    this.audio = pc.getTransceivers().find(({ receiver }) => receiver.track.kind === "audio") ?? null;
    if (this.audio) {
      this.audio.direction = "sendrecv";
      await this.setMicrophone(this.microphone);
    }
    await pc.setLocalDescription(await pc.createAnswer());
    this.sendLocalDescription(pc);
    await this.addEarlyCandidates();
  }

  private async onAnswer(signal: DescriptionMessage): Promise<void> {
    const pc = this.pc;
    if (!pc || signal.attempt !== this.attempt || pc.signalingState !== "have-local-offer") return;
    this.handlers.log("SDP answer received");
    this.remoteSdp = signal.sdp;
    await pc.setRemoteDescription({ type: "answer", sdp: signal.sdp });
    await this.addEarlyCandidates();
  }

  private async onCandidate(signal: CandidateMessage): Promise<void> {
    if (signal.attempt < this.attempt) return;
    if (signal.attempt > this.attempt || !this.pc?.remoteDescription) {
      // Not usable until the remote description is installed.
      if (this.earlyCandidates.length < 200) this.earlyCandidates.push(signal);
      return;
    }
    if (!signal.candidate) return; // browsers do not need the end marker
    await this.pc.addIceCandidate({
      // aiortc and browsers differ on whether the prefix is included.
      candidate: signal.candidate.replace(/^(?!candidate:)/, "candidate:"),
      sdpMid: signal.sdp_mid ?? null,
      sdpMLineIndex: signal.sdp_mline_index ?? null,
    });
  }

  private async addEarlyCandidates(): Promise<void> {
    const early = this.earlyCandidates;
    this.earlyCandidates = [];
    for (const candidate of early) await this.onCandidate(candidate);
  }

  private sendLocalDescription(pc: RTCPeerConnection): void {
    if (pc !== this.pc || !pc.localDescription) return;
    if (this.handlers.sendDescription(pc.localDescription, this.attempt)) {
      this.handlers.log(`SDP ${pc.localDescription.type} sent`);
    } else {
      this.handlers.log(`SDP ${pc.localDescription.type} not sent: signaling is down`, "warning");
    }
  }

  // -- connection --------------------------------------------------------------

  private createConnection(): RTCPeerConnection {
    window.clearTimeout(this.deadline);
    window.clearTimeout(this.patience);
    this.release();
    const pc = new RTCPeerConnection(this.options.configuration());
    const attempt = this.attempt;
    this.pc = pc;
    this.securityCode = null;

    pc.onicecandidate = ({ candidate }) => {
      // Some browsers also report the end as an empty candidate; send it once.
      if (candidate?.candidate !== "") this.handlers.sendCandidate(candidate, attempt);
    };
    pc.onicegatheringstatechange = () => {
      if (pc.iceGatheringState === "complete") this.handlers.log("ICE candidates gathered");
      this.refresh();
    };
    pc.onsignalingstatechange = () => this.refresh();
    pc.oniceconnectionstatechange = () => {
      const state = pc.iceConnectionState;
      if (state === "checking") this.handlers.log("ICE negotiation started");
      if (state === "connected") this.handlers.log("ICE connected");
      this.refresh();
    };
    pc.onconnectionstatechange = () => this.onConnectionState(pc);
    pc.ondatachannel = ({ channel }) => {
      if (this.channel || channel.label !== CHANNEL_LABEL) channel.close();
      else this.bindChannel(pc, channel);
    };
    this.refresh();
    return pc;
  }

  private onConnectionState(pc: RTCPeerConnection): void {
    window.clearTimeout(this.patience);
    if (pc.connectionState === "connected") {
      this.handlers.log("DTLS handshake complete");
      this.onMaybeOpen();
    } else if (pc.connectionState === "disconnected") {
      // Often a brief network gap that heals by itself, so wait before rebuilding.
      this.handlers.log("Connection interrupted", "warning");
      this.patience = window.setTimeout(() => this.retry(), DISCONNECT_PATIENCE_MS);
    } else if (pc.connectionState === "failed") {
      this.handlers.log("WebRTC connection failed", "error");
      this.retry();
    }
    this.refresh();
  }

  private bindChannel(pc: RTCPeerConnection, channel: RTCDataChannel): void {
    this.channel = channel;
    channel.onopen = () => this.onMaybeOpen();
    channel.onclose = () => {
      if (pc !== this.pc || this.closed) return;
      this.handlers.log("DataChannel closed by the other side", "warning");
      this.retry();
    };
    channel.onmessage = ({ data }) => this.receive(data);
    if (channel.readyState === "open") this.onMaybeOpen();
  }

  /** The channel and the connection can report "open" in either order. */
  private onMaybeOpen(): void {
    if (!this.isOpen || this.statsTimer !== undefined) {
      this.refresh();
      return;
    }
    window.clearTimeout(this.deadline);
    const setupMs = Math.round(performance.now() - this.startedAt);
    this.diagnostics = { ...this.diagnostics, setupMs };
    this.failures = 0;
    this.lost = false;
    this.statsTimer = window.setInterval(() => void this.readStats(), STATS_INTERVAL_MS);
    this.handlers.log("DataChannel established", "success");
    this.write({
      type: "connection_status",
      content: { message: "DataChannel open", status: "connected" },
    });
    void this.readStats();
    void this.computeSecurityCode();
    this.refresh();
    this.announced = true;
    this.handlers.onOpen();
  }

  // -- recovery ----------------------------------------------------------------

  private waitForOffer(): void {
    window.clearTimeout(this.deadline);
    this.deadline = window.setTimeout(
      () => this.giveUp("The other peer did not complete the connection"),
      RESPONDER_TIMEOUT_MS,
    );
  }

  private retry(): void {
    if (this.closed || this.gaveUp) return;
    this.clearTimers();
    this.lost = true;
    this.release();
    this.refresh();
    if (!this.options.initiator) {
      this.waitForOffer();
      return;
    }
    this.failures += 1;
    if (this.failures >= MAX_ATTEMPTS) {
      this.giveUp(`No connection after ${MAX_ATTEMPTS} attempts`);
      return;
    }
    // The delay also lets a "session terminated" that is on its way arrive first.
    const delay = Math.min(1000 * 2 ** (this.failures - 1), 8000);
    this.handlers.log(`Rebuilding the connection in ${delay / 1000} s`, "warning");
    this.deadline = window.setTimeout(() => {
      this.startedAt = performance.now();
      void this.offer();
    }, delay);
  }

  private giveUp(reason: string): void {
    this.gaveUp = true;
    this.clearTimers();
    this.release();
    this.refresh();
    this.handlers.onGiveUp(reason);
  }

  private clearTimers(): void {
    window.clearTimeout(this.deadline);
    window.clearTimeout(this.patience);
  }

  /** Detach first, so that closing does not look like a failure. */
  private release(): void {
    window.clearInterval(this.statsTimer);
    this.statsTimer = undefined;
    if (this.channel) {
      this.channel.onopen = this.channel.onclose = this.channel.onmessage = null;
      this.channel.close();
    }
    if (this.pc) {
      this.pc.onicecandidate = this.pc.onicegatheringstatechange = null;
      this.pc.onsignalingstatechange = this.pc.oniceconnectionstatechange = null;
      this.pc.onconnectionstatechange = this.pc.ondatachannel = null;
      this.pc.close();
    }
    this.channel = null;
    this.audio = null;
    // The closed connection stays readable until replaced, so the UI shows "closed".
  }

  // -- messages ----------------------------------------------------------------

  private write(fields: Pick<PeerMessage, "type" | "id" | "call_id" | "content">): PeerMessage | null {
    if (this.channel?.readyState !== "open") return null;
    const message: PeerMessage = {
      ...fields,
      sender_id: this.options.localUserId,
      timestamp: new Date().toISOString(),
    };
    try {
      this.channel.send(JSON.stringify(message));
      return message;
    } catch {
      return null;
    }
  }

  private receive(data: unknown): void {
    const message = parsePeerMessage(data);
    if (!message) {
      this.handlers.log("Dropped a malformed message from the peer", "warning");
      return;
    }
    if (message.sender_id !== this.options.remote.userId) {
      this.handlers.log("Dropped a message with a false sender", "warning");
      return;
    }
    this.handlers.onMessage(message);
    if (message.id && message.type !== "receipt") {
      this.write({ type: "receipt", id: message.id, content: { message: "received" } });
    }
  }

  // -- monitoring --------------------------------------------------------------

  private refresh(): void {
    const { pc, channel } = this;
    this.diagnostics = {
      ...this.diagnostics,
      connectionState: pc?.connectionState ?? null,
      iceConnectionState: pc?.iceConnectionState ?? null,
      iceGatheringState: pc?.iceGatheringState ?? null,
      signalingState: pc?.signalingState ?? null,
      channelState: channel?.readyState ?? (pc ? "closed" : null),
      dtlsState: pc?.sctp?.transport?.state ?? null,
      attempt: this.attempt,
      ...(this.isOpen
        ? {}
        : {
            dtlsCipher: null,
            localCandidate: null,
            remoteCandidate: null,
            path: null,
            roundTripMs: null,
            voice: null,
          }),
    };
    this.handlers.onChange();
  }

  private async readStats(): Promise<void> {
    const pc = this.pc;
    if (!pc) return;
    const report = await pc.getStats().catch(() => null);
    if (!report || pc !== this.pc || !this.isOpen) return;

    const stats = new Map<string, Record<string, unknown>>();
    report.forEach((entry) => stats.set(entry.id, entry));
    const all = [...stats.values()];
    const transport = all.find((entry) => entry.type === "transport");
    const pair =
      stats.get(String(transport?.selectedCandidatePairId)) ??
      // Firefox has no selectedCandidatePairId; it marks the pair itself.
      all.find((entry) => entry.type === "candidate-pair" && entry.selected);
    const local = stats.get(String(pair?.localCandidateId))?.candidateType;
    const remote = stats.get(String(pair?.remoteCandidateId))?.candidateType;
    const known = typeof local === "string" && typeof remote === "string";

    const inbound = all.find((entry) => entry.type === "inbound-rtp" && entry.kind === "audio");
    const packets = Number(inbound?.packetsReceived ?? 0);
    const lost = Number(inbound?.packetsLost ?? 0);
    const before = this.diagnostics.voice;
    const newLost = Math.max(0, lost - (before?.lost ?? 0));
    const expected = packets - (before?.packets ?? 0) + newLost;
    const mimeType = stats.get(String(inbound?.codecId))?.mimeType;

    this.diagnostics = {
      ...this.diagnostics,
      voice: packets
        ? {
            packets,
            lost,
            lossPercent: expected > 0 ? Math.round((1000 * newLost) / expected) / 10 : 0,
            jitterMs: Math.round(Number(inbound?.jitter ?? 0) * 1000),
            codec: typeof mimeType === "string" ? mimeType.replace("audio/", "") : null,
            cipher: typeof transport?.srtpCipher === "string" ? transport.srtpCipher : null,
          }
        : null,
      localCandidate: typeof local === "string" ? local : null,
      remoteCandidate: typeof remote === "string" ? remote : null,
      path: !known ? null : local === "relay" || remote === "relay" ? "relayed" : "direct",
      dtlsCipher: typeof transport?.dtlsCipher === "string" ? transport.dtlsCipher : null,
      roundTripMs:
        typeof pair?.currentRoundTripTime === "number"
          ? Math.round(pair.currentRoundTripTime * 1000)
          : null,
    };
    this.lastPath = this.diagnostics.path ?? this.lastPath;
    this.refresh();
  }

  /**
   * The same code as webrtc_peer.py: a digest of both DTLS certificates. If it
   * matches on both screens, nobody sits between the peers, not even the server.
   */
  private async computeSecurityCode(): Promise<void> {
    const pc = this.pc;
    // Browsers offer hashing only to pages on HTTPS or localhost.
    if (!pc?.localDescription || !crypto.subtle) return;
    // The remote SDP as received: reading it back from the browser can drop
    // fingerprints, and the codes would then differ without any attack.
    const sides = [pc.localDescription.sdp, this.remoteSdp].map((sdp) => {
      const prefix = "a=fingerprint:";
      const lines = sdp.split(/\r?\n/).filter((line) => line.startsWith(prefix));
      return [...new Set(lines.map((line) => line.slice(prefix.length).trim().toLowerCase()))]
        .sort()
        .join("\n");
    });
    const bytes = new TextEncoder().encode(sides.sort().join("\n\n"));
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    let value = 0n;
    for (const byte of digest) value = (value << 8n) | BigInt(byte);
    if (pc !== this.pc) return;
    const digits = (value % 10n ** 30n).toString().padStart(30, "0");
    this.securityCode = digits.match(/.{5}/g)!.join(" ");
    this.handlers.onChange();
  }
}

const MESSAGE_TYPES: readonly string[] = [
  "message",
  "operational_update",
  "notification",
  "connection_status",
  "receipt",
  "voice_call",
];

/** The peer is authenticated but not trusted to send well-formed data. */
export function parsePeerMessage(data: unknown): PeerMessage | null {
  if (typeof data !== "string" || data.length > MAX_MESSAGE_LENGTH) return null;
  try {
    const message = JSON.parse(data);
    const text = message?.content?.message;
    const valid =
      MESSAGE_TYPES.includes(message?.type) &&
      typeof message.sender_id === "string" &&
      (message.id === undefined || typeof message.id === "string") &&
      (message.call_id === undefined || /^[\w-]{1,64}$/.test(message.call_id)) &&
      !Number.isNaN(Date.parse(message.timestamp)) &&
      typeof text === "string" &&
      text.length > 0 &&
      text.length <= 4000;
    return valid ? (message as PeerMessage) : null;
  } catch {
    return null;
  }
}
