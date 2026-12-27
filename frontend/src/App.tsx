import { useEffect, useRef, useState } from "react";
import { CallBar } from "./components/CallBar";
import { IncomingCallModal } from "./components/IncomingCallModal";
import { IncomingVoiceCall } from "./components/IncomingVoiceCall";
import { Notices } from "./components/Notices";
import { OperatorList } from "./components/OperatorList";
import { Sidebar, type View } from "./components/Sidebar";
import { ClientContext, useClientState } from "./hooks/useCommunication";
import { useWebRTC } from "./hooks/useWebRTC";
import { Accounts } from "./pages/Accounts";
import { Communication } from "./pages/Communication";
import { Dashboard } from "./pages/Dashboard";
import { History } from "./pages/History";
import { Login } from "./pages/Login";
import { Sessions } from "./pages/Sessions";
import { SettingsPage } from "./pages/SettingsPage";
import { clearToken, restoreAccount, saveToken } from "./services/auth";
import { CommunicationClient } from "./services/client";
import { loadConfig } from "./services/config";
import type { Account } from "./types/communication";

function createClient(account: Account): CommunicationClient {
  const client = new CommunicationClient(account, loadConfig().signalingUrl);
  client.start();
  return client;
}

// Outside React, so that a re-render or development double-mount can never open
// a second connection for the same user.
function restoreClient(): CommunicationClient | null {
  const account = restoreAccount();
  return account && !loadConfig().error ? createClient(account) : null;
}
const restored = restoreClient();

export function App() {
  const [client, setClient] = useState(restored);
  const [notice, setNotice] = useState<string | null>(null);

  function signOut(reason: string | null) {
    client?.stop();
    clearToken();
    setNotice(reason);
    setClient(null);
  }

  if (!client) {
    return (
      <Login
        notice={notice}
        onSignIn={(account) => {
          saveToken(account.token);
          setClient(createClient(account));
        }}
      />
    );
  }
  return (
    <ClientContext value={client}>
      <Workspace onSignOut={signOut} />
    </ClientContext>
  );
}

const TITLES: Record<Exclude<View, "communications">, string> = {
  dashboard: "Dashboard",
  operators: "Available Operators",
  sessions: "Active Sessions",
  history: "Connection History",
  accounts: "Accounts",
  settings: "Settings",
};

function Workspace({ onSignOut }: { onSignOut(reason: string | null): void }) {
  const [view, setView] = useState<View>("dashboard");
  const signedOutReason = useClientState((state) => state.signedOutReason);
  const socket = useClientState((state) => state.socket);
  const incoming = useClientState((state) => state.incoming.length);
  const ringing = useClientState((state) => state.call?.phase === "incoming");
  const { active } = useWebRTC();
  const openChat = () => setView("communications");

  useEffect(() => {
    if (signedOutReason) onSignOut(signedOutReason);
  });

  // Open the conversation as soon as a request of ours is accepted.
  const newest = active[0];
  const lastStart = useRef(0);
  useEffect(() => {
    if (newest && newest.startedAt > lastStart.current) {
      lastStart.current = newest.startedAt;
      setView("communications");
    }
  }, [newest]);

  useEffect(() => {
    document.title = ringing
      ? "Incoming call | UTM Link"
      : incoming
        ? `(${incoming}) Incoming request | UTM Link`
        : "UTM Link";
  }, [incoming, ringing]);

  return (
    <div className="flex h-dvh max-lg:flex-col">
      <Sidebar view={view} onNavigate={setView} onSignOut={() => onSignOut(null)} />
      <main className="flex min-h-0 min-w-0 flex-1 flex-col">
        {socket !== "connected" && (
          <p role="status" className="border-b border-warn/40 bg-warn/10 px-5 py-2 text-sm text-warn">
            {socket === "connecting"
              ? "Connecting to the signaling server."
              : "Trying to reach the signaling server. Open sessions keep working for now. If this continues, check that the server is running."}
          </p>
        )}
        <CallBar />
        <Notices />
        {view === "communications" ? (
          <Communication onFindOperators={() => setView("operators")} />
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto p-5">
            <h1 className="mb-5 text-xl font-semibold">{TITLES[view]}</h1>
            {view === "dashboard" && <Dashboard onOpenChat={openChat} />}
            {view === "operators" && <OperatorList searchable onOpenChat={openChat} />}
            {view === "sessions" && <Sessions onOpenChat={openChat} />}
            {view === "history" && <History />}
            {view === "accounts" && <Accounts />}
            {view === "settings" && (
              <SettingsPage
                onSignOut={() => onSignOut(null)}
                onPasswordChanged={() => onSignOut("Password changed. Sign in again.")}
              />
            )}
          </div>
        )}
      </main>
      <IncomingCallModal onAccepted={openChat} />
      <IncomingVoiceCall onAnswered={openChat} />
    </div>
  );
}
