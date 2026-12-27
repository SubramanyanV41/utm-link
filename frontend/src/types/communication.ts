/** Types shared by the services and the UI. The wire formats mirror server.py. */

export type Role = "traffic_manager" | "drone_operator" | "utm_admin" | "authorized_personnel";

export const ROLE_LABELS: Record<Role, string> = {
  traffic_manager: "Traffic Manager",
  drone_operator: "Drone Operator",
  utm_admin: "UTM Administrator",
  authorized_personnel: "Authorized Personnel",
};

export interface Identity {
  userId: string;
  name: string;
  role: Role;
}

/** A signed-in user. Identity is read from the token, never typed in here. */
export interface Account extends Identity {
  token: string;
  expiresAt: number; // milliseconds
}

/** An account as administrators see it. */
export interface AccountRecord extends Identity {
  status: "active" | "disabled";
  email: string | null;
  createdAt: number;
}

export interface Operator extends Identity {
  online: boolean;
}

// -- Signaling: server to client ---------------------------------------------

export interface Sender {
  sender_id: string;
  sender_name: string;
  sender_role: Role;
}

export interface DescriptionMessage {
  type: "offer" | "answer";
  session_id: string;
  sdp: string;
  attempt: number;
}

export interface CandidateMessage {
  type: "ice_candidate";
  session_id: string;
  candidate: string; // empty means "no more candidates"
  sdp_mid?: string;
  sdp_mline_index?: number;
  attempt: number;
}

export type PeerSignal = DescriptionMessage | CandidateMessage;

export type ServerMessage =
  | { type: "connected"; user_id: string; username: string; role: Role }
  | {
      type: "ack";
      client_ref?: string;
      session_id?: string;
      peers?: { user_id: string; username: string; role: Role }[];
      sessions?: string[];
      ice_servers?: RTCIceServer[];
    }
  | ({ type: "peer_join" } & Sender)
  | ({ type: "peer_disconnected"; session_id?: string } & Sender)
  | ({ type: "connection_request"; session_id: string } & Sender)
  | ({ type: "connection_accepted"; session_id: string } & Sender)
  | ({ type: "connection_rejected"; session_id: string; reason?: string } & Sender)
  | { type: "session_terminated"; session_id: string; reason: string }
  | ({ type: "system_alert"; content: string } & Sender)
  | { type: "error"; code: string; detail: string; client_ref?: string }
  | { type: "pong" }
  | (PeerSignal & Sender);

// -- DataChannel: peer to peer -------------------------------------------------

export type ContentKind = "message" | "operational_update" | "notification";

export interface PeerMessage {
  type: ContentKind | "connection_status" | "receipt" | "voice_call";
  id?: string;
  call_id?: string;
  sender_id: string;
  timestamp: string;
  content: { message: string; status?: string };
}

// -- State shown by the UI -----------------------------------------------------

export type SocketStatus = "connecting" | "connected" | "reconnecting" | "closed";

export type Phase =
  | "disconnected"
  | "connecting"
  | "signaling"
  | "ice"
  | "securing"
  | "connected"
  | "reconnecting"
  | "failed";

export const PHASE_LABELS: Record<Phase, string> = {
  disconnected: "Disconnected",
  connecting: "Connecting",
  signaling: "Signaling",
  ice: "ICE Negotiation",
  securing: "Establishing Secure Connection",
  connected: "Connected",
  reconnecting: "Reconnecting",
  failed: "Failed",
};

/** Values read from the browser's WebRTC objects; null until one exists. */
export interface Diagnostics {
  connectionState: RTCPeerConnectionState | null;
  iceConnectionState: RTCIceConnectionState | null;
  iceGatheringState: RTCIceGatheringState | null;
  signalingState: RTCSignalingState | null;
  channelState: RTCDataChannelState | null;
  dtlsState: RTCDtlsTransportState | null;
  dtlsCipher: string | null;
  localCandidate: string | null;
  remoteCandidate: string | null;
  path: "direct" | "relayed" | null;
  roundTripMs: number | null;
  setupMs: number | null;
  attempt: number;
  /** Null until audio packets have arrived. Loss is over the last few seconds. */
  voice: {
    packets: number;
    lost: number;
    lossPercent: number;
    jitterMs: number;
    codec: string | null;
    cipher: string | null;
  } | null;
}

/** The current voice call. There is at most one, whatever the number of sessions. */
export interface VoiceCall {
  id: string;
  sessionId: string;
  peer: Identity;
  /** "answering" lasts while the browser asks for the microphone. */
  phase: "outgoing" | "incoming" | "answering" | "active";
  createdAt: number;
  connectedAt: number | null;
  muted: boolean;
  peerMuted: boolean;
  /** No audio packets have arrived for several seconds. */
  silent: boolean;
}

export interface ChatMessage {
  id: string;
  direction: "in" | "out" | "system";
  kind: ContentKind;
  senderName: string;
  text: string;
  time: number;
  /** Outgoing only. "sent" left this browser; "delivered" was confirmed by the peer. */
  delivery?: "sent" | "delivered" | "failed";
}

export interface SessionView {
  id: string;
  peer: Identity;
  initiator: boolean;
  phase: Phase;
  diagnostics: Diagnostics;
  securityCode: string | null;
  messages: ChatMessage[];
  unread: number;
  startedAt: number;
  endedAt: number | null;
  endReason: string | null;
}

export interface OutgoingRequest {
  ref: string;
  sessionId: string | null; // known once the server acknowledges the request
  peer: Identity;
}

export interface IncomingRequest {
  sessionId: string;
  peer: Identity;
  receivedAt: number;
}

export interface LogEvent {
  id: number;
  time: number;
  level: "info" | "success" | "warning" | "error";
  text: string;
}

export interface HistoryEntry {
  id: string;
  peer: Identity;
  initiator: boolean;
  startedAt: number;
  endedAt: number;
  connected: boolean;
  path: "direct" | "relayed" | null;
  reason: string;
}

export interface Notice {
  id: number;
  level: "info" | "warning" | "error";
  text: string;
}

export interface Preferences {
  sound: boolean;
  desktopNotifications: boolean;
  relayOnly: boolean;
}

export interface CommunicationState {
  socket: SocketStatus;
  /** Set when the server ended this login for good; the user must sign in again. */
  signedOutReason: string | null;
  operators: Operator[];
  sessions: SessionView[];
  selectedSessionId: string | null;
  call: VoiceCall | null;
  outgoing: OutgoingRequest[];
  incoming: IncomingRequest[];
  events: LogEvent[];
  history: HistoryEntry[];
  notices: Notice[];
  preferences: Preferences;
  iceServers: RTCIceServer[];
}
