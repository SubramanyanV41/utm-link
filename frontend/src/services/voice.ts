import type { Identity, LogEvent, Notice, PeerMessage, VoiceCall } from "../types/communication";
import { randomId, type WebRTCSession } from "./webrtc";

const RING_TIMEOUT_MS = 45_000;
const SILENCE_MS = 5_000;
const NO_CALL = "none";

export const VOICE_NEEDS_HTTPS =
  "Voice calls need a secure page: open this app over HTTPS, or as localhost on this computer.";

/** What this module needs from its owner. */
export interface VoiceHost {
  session(sessionId: string): WebRTCSession | undefined;
  onChange(call: VoiceCall | null): void;
  /** A line in the conversation, such as "Voice call ended". */
  announce(sessionId: string, text: string): void;
  notify(text: string, level: Notice["level"]): void;
  log(text: string, level?: LogEvent["level"]): void;
  ring(caller: string): void;
}

const ENDINGS: Record<string, string> = {
  declined: "Voice call declined",
  busy: "The other operator is on another call",
  no_microphone: "The other operator cannot use a microphone",
};

function microphoneError(error: unknown): string {
  const name = error instanceof DOMException ? error.name : "";
  if (name === "NotAllowedError") {
    return "The browser may not use the microphone. Allow it in the site settings next to the address.";
  }
  if (name === "NotFoundError") return "No microphone was found.";
  if (name === "NotReadableError") return "Another program is using the microphone.";
  return "The microphone could not be started.";
}

/**
 * Voice calls, one at a time, inside an existing peer-to-peer session.
 *
 * Ringing, answering and muting are messages on the DataChannel. The audio uses
 * the stream that WebRTCSession negotiated in advance, so a call starts at once
 * and the server learns nothing about it. The microphone is connected only after
 * both sides have agreed, and the other side is audible only during a call.
 */
export class VoiceCalls {
  private readonly host: VoiceHost;
  private call: VoiceCall | null = null;
  private microphone: MediaStreamTrack | null = null;
  private readonly speaker = new Audio();
  private timer: number | undefined;
  private packets = 0;
  private lastPacketAt = 0;
  /** When each session's DataChannel last opened. */
  private readonly openedAt = new Map<string, number>();

  constructor(host: VoiceHost) {
    this.host = host;
  }

  // -- actions -----------------------------------------------------------------

  async start(sessionId: string, peer: Identity): Promise<void> {
    const session = this.host.session(sessionId);
    if (this.call || !session?.isOpen) return;
    if (!navigator.mediaDevices) {
      this.host.notify(VOICE_NEEDS_HTTPS, "error");
      return;
    }
    if (!session.supportsVoice) {
      this.host.notify(`${peer.name}'s program does not support voice calls.`, "error");
      return;
    }
    const call = this.open(randomId(), sessionId, peer, "outgoing");
    const ready = await this.openMicrophone(call.id);
    // While the browser asked for permission, the call may have been hung up, or
    // the other operator may have called us, which `onInvite` has then joined.
    if (!this.isCurrent(call.id)) return;
    if (!ready) {
      this.finish("Voice call not started");
      return;
    }
    if (!this.send("invite")) {
      this.finish("Voice call not started: the connection is not ready");
      return;
    }
    this.host.log(`Calling ${peer.name}`);
    this.timer = window.setTimeout(() => {
      this.send("hangup", "no_answer");
      this.finish("Voice call: no answer");
    }, RING_TIMEOUT_MS);
  }

  async answer(): Promise<void> {
    const call = this.call;
    if (call?.phase !== "incoming") return;
    this.patch({ phase: "answering" });
    const ready = await this.openMicrophone(call.id);
    if (!this.isCurrent(call.id)) return;
    if (!ready) {
      this.send("hangup", "no_microphone");
      this.finish("Voice call not answered");
      return;
    }
    this.send("accept");
    this.activate();
  }

  hangUp(): void {
    const call = this.call;
    if (!call) return;
    const declined = call.phase === "incoming";
    // If this cannot be sent now, `onOpen` settles it after the reconnection.
    this.send("hangup", declined ? "declined" : "ended");
    this.finish(declined ? "Voice call declined" : null);
  }

  async setMuted(muted: boolean): Promise<void> {
    const call = this.call;
    if (call?.phase !== "active") return;
    if (!muted && this.microphone?.readyState !== "live") {
      if (!(await this.openMicrophone(call.id)) || !this.isCurrent(call.id)) return;
      void this.host.session(call.sessionId)?.setMicrophone(this.microphone);
    }
    if (this.microphone) this.microphone.enabled = !muted;
    this.patch({ muted });
    this.send(muted ? "mute" : "unmute");
  }

  // -- events from the session -------------------------------------------------

  onMessage(sessionId: string, peer: Identity, message: PeerMessage): void {
    const id = message.call_id;
    if (!id) return;
    const mine = this.call?.sessionId === sessionId && this.call.id === id ? this.call : null;
    const reason = message.content.status ?? "";
    switch (message.content.message) {
      case "invite":
        this.onInvite(sessionId, peer, id);
        break;
      case "accept":
        if (mine?.phase === "outgoing") this.activate();
        else if (!mine) this.sendTo(sessionId, "hangup", id, "ended");
        break;
      case "hangup":
        if (!mine) break;
        if (mine.phase === "incoming") this.finish("Missed voice call");
        else this.finish(ENDINGS[reason] ?? null);
        break;
      case "mute":
      case "unmute":
        if (mine) this.patch({ peerMuted: message.content.message === "mute" });
        break;
      case "sync":
        this.onSync(sessionId, id, reason);
        break;
    }
  }

  /**
   * The DataChannel opened, perhaps after a break in which a message was lost.
   * Both sides then say which call they are in, and settle any difference.
   */
  onOpen(sessionId: string): void {
    this.openedAt.set(sessionId, Date.now());
    const call = this.call?.sessionId === sessionId ? this.call : null;
    if (!this.host.session(sessionId)?.supportsVoice) {
      if (call) this.finish(null);
      return;
    }
    this.sendTo(sessionId, "sync", call?.id ?? NO_CALL, call?.phase);
    if (call?.phase !== "active") return;
    this.play(sessionId);
    if (call.muted) this.send("mute");
  }

  onSessionEnded(sessionId: string): void {
    this.openedAt.delete(sessionId);
    if (this.call?.sessionId === sessionId) this.finish(null);
  }

  /** `packets` counts the audio packets received so far on the connection. */
  onStatistics(sessionId: string, packets: number): void {
    if (this.call?.sessionId !== sessionId || this.call.phase !== "active") return;
    if (packets !== this.packets) this.lastPacketAt = Date.now();
    this.packets = packets;
    const silent = Date.now() - this.lastPacketAt > SILENCE_MS;
    if (silent !== this.call.silent) {
      this.patch({ silent });
      if (silent) this.host.log(`No audio is arriving from ${this.call.peer.name}`, "warning");
    }
  }

  // -- internals ---------------------------------------------------------------

  private onInvite(sessionId: string, peer: Identity, id: string): void {
    const call = this.call;
    if (call?.sessionId === sessionId && call.phase === "outgoing") {
      // Both called at the same moment, so both want to talk. Each side ends up
      // with the same, lower id.
      const invited = this.timer !== undefined;
      if (!invited || id < call.id) this.patch({ id });
      if (invited) this.activate();
      else {
        this.patch({ phase: "incoming" }); // the microphone prompt is still open
        void this.answer();
      }
      return;
    }
    if (call) {
      this.sendTo(sessionId, "hangup", id, "busy");
      this.host.announce(sessionId, "Missed voice call while you were on another call");
      return;
    }
    if (!navigator.mediaDevices) {
      this.sendTo(sessionId, "hangup", id, "no_microphone");
      this.host.notify(`${peer.name} tried to call you. ${VOICE_NEEDS_HTTPS}`, "warning");
      return;
    }
    this.open(id, sessionId, peer, "incoming");
    this.host.log(`Incoming voice call from ${peer.name}`);
    this.host.ring(peer.name);
    this.timer = window.setInterval(() => this.host.ring(peer.name), 3000);
  }

  private onSync(sessionId: string, id: string, phase: string): void {
    const call = this.call;
    if (call?.sessionId !== sessionId) {
      if (id !== NO_CALL) this.sendTo(sessionId, "hangup", id, "ended");
    } else if (call.createdAt > (this.openedAt.get(sessionId) ?? 0)) {
      return; // sent before the other side heard of this new call
    } else if (call.id !== id) {
      this.finish("Voice call interrupted");
    } else if (call.phase === "outgoing" && phase === "active") {
      this.activate();
    } else if (call.phase === "active" && phase === "outgoing") {
      this.send("accept");
    }
  }

  private isCurrent(callId: string): boolean {
    return this.call?.id === callId;
  }

  private open(
    id: string,
    sessionId: string,
    peer: Identity,
    phase: "outgoing" | "incoming",
  ): VoiceCall {
    const call: VoiceCall = {
      id,
      sessionId,
      peer,
      phase,
      createdAt: Date.now(),
      connectedAt: null,
      muted: false,
      peerMuted: false,
      silent: false,
    };
    this.call = call;
    this.host.onChange(call);
    return call;
  }

  private activate(): void {
    const call = this.call;
    if (!call) return;
    this.stopTimer();
    this.lastPacketAt = Date.now();
    this.patch({ phase: "active", connectedAt: Date.now() });
    void this.host.session(call.sessionId)?.setMicrophone(this.microphone);
    this.play(call.sessionId);
    this.host.announce(call.sessionId, "Voice call started");
    this.host.log(`Voice call with ${call.peer.name} started`, "success");
  }

  private play(sessionId: string): void {
    const track = this.host.session(sessionId)?.remoteAudio;
    if (!track) return;
    this.speaker.srcObject = new MediaStream([track]);
    this.speaker.play().catch((error: unknown) => {
      if (error instanceof DOMException && error.name === "AbortError") return; // replaced
      this.host.notify("The browser blocked the sound. Allow sound for this page.", "error");
    });
  }

  /** Release the microphone and speaker. `text` null means an ordinary ending. */
  private finish(text: string | null): void {
    const call = this.call;
    if (!call) return;
    this.call = null;
    this.stopTimer();
    this.speaker.pause();
    this.speaker.srcObject = null;
    void this.host.session(call.sessionId)?.setMicrophone(null);
    this.closeMicrophone();
    this.host.onChange(null);
    const length = call.connectedAt === null ? null : Date.now() - call.connectedAt;
    const summary = length === null ? "Voice call cancelled" : `Voice call ended after ${time(length)}`;
    this.host.announce(call.sessionId, text ?? summary);
    this.host.log(`${call.peer.name}: ${text ?? summary}`);
  }

  private async openMicrophone(callId: string): Promise<boolean> {
    let track: MediaStreamTrack | undefined;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      track = stream.getAudioTracks()[0];
    } catch (error) {
      if (this.isCurrent(callId)) this.host.notify(microphoneError(error), "error");
      return false;
    }
    if (!track) return false;
    if (!this.isCurrent(callId)) {
      track.stop(); // hung up while the browser was asking
      return true;
    }
    this.closeMicrophone();
    this.microphone = track;
    track.onended = () => {
      if (this.microphone !== track) return;
      this.host.notify("The microphone was disconnected. Unmute to try again.", "warning");
      void this.setMuted(true);
    };
    return true;
  }

  private closeMicrophone(): void {
    this.microphone?.stop();
    this.microphone = null;
  }

  private stopTimer(): void {
    window.clearTimeout(this.timer); // also clears intervals
    this.timer = undefined;
  }

  private patch(change: Partial<VoiceCall>): void {
    if (!this.call) return;
    this.call = { ...this.call, ...change };
    this.host.onChange(this.call);
  }

  private send(action: string, status?: string): boolean {
    return this.call !== null && this.sendTo(this.call.sessionId, action, this.call.id, status);
  }

  private sendTo(sessionId: string, action: string, callId: string, status?: string): boolean {
    return this.host.session(sessionId)?.sendVoiceControl(action, callId, status) ?? false;
  }
}

export function time(milliseconds: number): string {
  const seconds = Math.floor(milliseconds / 1000);
  const parts = [Math.floor(seconds / 60) % 60, seconds % 60];
  if (seconds >= 3600) parts.unshift(Math.floor(seconds / 3600));
  return parts.map((part) => String(part).padStart(2, "0")).join(":");
}
