import type { SocketStatus } from "../types/communication";

const PING_INTERVAL_MS = 20_000;
const MAX_DELAY_MS = 15_000;

/** Close codes after which reconnecting with the same login cannot work. */
const FINAL_CLOSE_CODES: Record<number, string> = {
  1008: "The server ended this connection because of repeated invalid messages.",
  4001: "Your sign-in has expired.",
  4002: "You signed in somewhere else with the same user ID.",
  4003: "Your account or password was changed. Sign in again.",
};

interface Handlers {
  onOpen(): void;
  onMessage(data: unknown): void;
  onStatus(status: SocketStatus): void;
  onRefused(reason: string): void;
}

/** A WebSocket that authenticates, reconnects, and notices dead links. */
export class ReconnectingWebSocket {
  private socket: WebSocket | null = null;
  private failures = 0;
  private retryTimer: number | undefined;
  private pingTimer: number | undefined;
  private awaitingPong = false;
  private stopped = false;

  constructor(
    private readonly url: string,
    private readonly token: string,
    private readonly handlers: Handlers,
  ) {}

  start(): void {
    window.addEventListener("online", this.retryNow);
    this.open("connecting");
  }

  stop(): void {
    this.stopped = true;
    window.removeEventListener("online", this.retryNow);
    window.clearTimeout(this.retryTimer);
    this.discard();
    this.handlers.onStatus("closed");
  }

  /** Returns false if the connection is down, so that callers can react. */
  send(message: object): boolean {
    if (this.socket?.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify(message));
    return true;
  }

  private open(status: SocketStatus): void {
    this.handlers.onStatus(status);
    // Browsers cannot set an Authorization header here. The server accepts the
    // token as a subprotocol instead, which keeps it out of URLs and access logs.
    const socket = new WebSocket(this.url, ["bearer", this.token]);
    this.socket = socket;

    socket.onopen = () => {
      this.failures = 0;
      this.awaitingPong = false;
      this.pingTimer = window.setInterval(this.checkLink, PING_INTERVAL_MS);
      this.handlers.onOpen();
    };
    socket.onmessage = (event) => {
      this.awaitingPong = false;
      try {
        this.handlers.onMessage(JSON.parse(event.data));
      } catch (error) {
        console.error("Failed to handle a signaling message", error);
      }
    };
    socket.onclose = (event) => {
      this.discard();
      const refused = FINAL_CLOSE_CODES[event.code];
      if (refused) {
        this.stop();
        this.handlers.onRefused(refused);
      } else {
        this.scheduleRetry();
      }
    };
  }

  /** Without this, a link that died silently would look connected for minutes. */
  private checkLink = (): void => {
    if (this.awaitingPong) {
      this.discard();
      this.scheduleRetry();
      return;
    }
    this.awaitingPong = this.send({ type: "ping" });
  };

  private scheduleRetry(): void {
    if (this.stopped) return;
    this.handlers.onStatus("reconnecting");
    const delay = Math.min(1000 * 2 ** this.failures++, MAX_DELAY_MS);
    // Random spread, so that clients do not all return at once after an outage.
    this.retryTimer = window.setTimeout(
      () => this.open("reconnecting"),
      delay * (0.8 + Math.random() * 0.4),
    );
  }

  private retryNow = (): void => {
    if (this.socket || this.stopped) return;
    window.clearTimeout(this.retryTimer);
    this.failures = 0;
    this.open("reconnecting");
  };

  private discard(): void {
    window.clearInterval(this.pingTimer);
    const socket = this.socket;
    this.socket = null;
    if (!socket) return;
    socket.onopen = socket.onmessage = socket.onclose = null;
    socket.close();
  }
}
