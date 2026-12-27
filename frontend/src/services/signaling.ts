import type { ServerMessage, SocketStatus } from "../types/communication";
import { ReconnectingWebSocket } from "./websocket";

export interface SignalingHandlers {
  onMessage(message: ServerMessage): void;
  onStatus(status: SocketStatus): void;
  onRefused(reason: string): void;
}

/**
 * The signaling protocol of server.py's /ws/signal endpoint.
 *
 * There is deliberately no method for sending chat: the server has no signaling
 * message that could carry it. Chat goes through WebRTCSession.
 */
export class SignalingService {
  private readonly socket: ReconnectingWebSocket;

  constructor(url: string, token: string, handlers: SignalingHandlers) {
    this.socket = new ReconnectingWebSocket(url, token, {
      onOpen: () => this.socket.send({ type: "peer_join", client_ref: "join" }),
      onMessage: (data) => handlers.onMessage(data as ServerMessage),
      onStatus: handlers.onStatus,
      onRefused: handlers.onRefused,
    });
  }

  start(): void {
    this.socket.start();
  }

  stop(): void {
    this.socket.stop();
  }

  /** `ref` comes back in the ack, or in the error if the request is refused. */
  requestConnection(recipientId: string, ref: string): boolean {
    return this.socket.send({
      type: "connection_request",
      recipient_id: recipientId,
      client_ref: ref,
    });
  }

  accept(sessionId: string): boolean {
    return this.sendInSession("connection_accepted", sessionId);
  }

  reject(sessionId: string): boolean {
    return this.sendInSession("connection_rejected", sessionId, { reason: "declined" });
  }

  terminate(sessionId: string, reason: string): boolean {
    return this.sendInSession("session_terminated", sessionId, { reason });
  }

  sendDescription(sessionId: string, description: RTCSessionDescription, attempt: number): boolean {
    return this.sendInSession(description.type, sessionId, {
      sdp_type: description.type,
      sdp: description.sdp,
      attempt,
    });
  }

  /** `null` tells the other peer that there are no more candidates. */
  sendCandidate(sessionId: string, candidate: RTCIceCandidate | null, attempt: number): boolean {
    return this.sendInSession("ice_candidate", sessionId, {
      candidate: candidate?.candidate ?? "",
      sdp_mid: candidate?.sdpMid ?? undefined,
      sdp_mline_index: candidate?.sdpMLineIndex ?? 0,
      attempt,
    });
  }

  private sendInSession(type: string, sessionId: string, fields: object = {}): boolean {
    // The session ID doubles as the reference by which errors are matched.
    return this.socket.send({ type, session_id: sessionId, client_ref: sessionId, ...fields });
  }
}
