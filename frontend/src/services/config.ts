/** The only place that knows server addresses. */

export interface ServerConfig {
  signalingUrl: string;
  authUrl: string;
  error: string | null;
}

export function loadConfig(): ServerConfig {
  const configured = import.meta.env.VITE_WS_URL?.trim();
  let url: URL;
  try {
    // Without a setting, use the address this page was loaded from.
    url = configured ? new URL(configured) : new URL("/ws/signal", window.location.href);
  } catch {
    return { signalingUrl: "", authUrl: "", error: "VITE_WS_URL is not a valid address." };
  }
  if (url.protocol === "http:") url.protocol = "ws:";
  if (url.protocol === "https:") url.protocol = "wss:";

  let error: string | null = null;
  if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    error = "VITE_WS_URL must start with ws:// or wss://.";
  } else if (!url.pathname.endsWith("/ws/signal")) {
    error =
      `VITE_WS_URL ends in ${url.pathname}, but WebRTC signaling is at /ws/signal. ` +
      "The server's other endpoints carry server-routed chat.";
  } else if (window.location.protocol === "https:" && url.protocol === "ws:") {
    error = "This page uses HTTPS, so VITE_WS_URL must start with wss://.";
  }
  const auth = new URL(url.pathname.replace(/\/ws\/signal$/, "/auth"), url);
  return {
    signalingUrl: url.href,
    authUrl: auth.href.replace(/^ws/, "http"),
    error,
  };
}
