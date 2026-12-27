import type { ReactNode } from "react";
import { SocketStatusLabel } from "../components/ConnectionStatus";
import { shortClock } from "../components/format";
import { PasswordForm } from "../components/PasswordForm";
import { useClient, useClientState } from "../hooks/useCommunication";
import { loadConfig } from "../services/config";
import { ROLE_LABELS } from "../types/communication";

interface ToggleProps {
  label: string;
  hint: string;
  checked: boolean;
  disabled?: boolean;
  onChange(checked: boolean): void;
}

function Toggle({ label, hint, checked, disabled, onChange }: ToggleProps) {
  return (
    <label className="flex items-start gap-3 py-3">
      <input
        type="checkbox"
        className="mt-1 size-4 accent-sky-500"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span>
        <span className="block text-sm font-semibold">{label}</span>
        <span className="block text-sm text-muted">{hint}</span>
      </span>
    </label>
  );
}

function Item({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="py-2 sm:flex sm:gap-4">
      <dt className="w-44 shrink-0 text-muted">{label}</dt>
      <dd className="min-w-0 break-all">{children}</dd>
    </div>
  );
}

interface Props {
  onSignOut(): void;
  onPasswordChanged(): void;
}

export function SettingsPage({ onSignOut, onPasswordChanged }: Props) {
  const client = useClient();
  const { account } = client;
  const socket = useClientState((state) => state.socket);
  const preferences = useClientState((state) => state.preferences);
  const iceServers = useClientState((state) => state.iceServers);
  const urls = iceServers.flatMap((server) => server.urls);
  const hasTurn = urls.some((url) => url.startsWith("turn"));
  // Browsers offer notifications only to pages on HTTPS or localhost.
  const canNotify = window.isSecureContext && "Notification" in window;

  async function setDesktopNotifications(wanted: boolean) {
    const allowed = wanted && (await Notification.requestPermission()) === "granted";
    client.setPreferences({ desktopNotifications: allowed });
  }

  return (
    <div className="flex max-w-3xl flex-col gap-5">
      <section className="panel p-5">
        <h2 className="panel-title">Incoming requests and calls</h2>
        <Toggle
          label="Play a sound"
          hint="When another operator asks to connect or calls"
          checked={preferences.sound}
          onChange={(sound) => client.setPreferences({ sound })}
        />
        <Toggle
          label="Show a desktop notification"
          hint={
            canNotify
              ? "While this page is in the background"
              : "Not available: open this page over HTTPS"
          }
          checked={preferences.desktopNotifications && canNotify}
          disabled={!canNotify}
          onChange={(wanted) => void setDesktopNotifications(wanted)}
        />
      </section>

      <section className="panel p-5">
        <h2 className="panel-title">Network</h2>
        <Toggle
          label="Connect through the TURN relay only"
          hint={
            hasTurn
              ? "Hides your address from the other operator, and tests that the relay works. Applies to new sessions."
              : "Not available: no TURN server is configured on the server"
          }
          checked={preferences.relayOnly && hasTurn}
          disabled={!hasTurn}
          onChange={(relayOnly) => client.setPreferences({ relayOnly })}
        />
        <dl className="mt-2 divide-y divide-line border-t border-line text-sm">
          <Item label="Signaling server">
            <SocketStatusLabel status={socket} />
          </Item>
          <Item label="Address">{loadConfig().signalingUrl}</Item>
          <Item label="STUN and TURN">{urls.join(", ") || "None"}</Item>
        </dl>
      </section>

      <section className="panel p-5">
        <h2 className="panel-title mb-2">Account</h2>
        <dl className="divide-y divide-line text-sm">
          <Item label="Name">{account.name}</Item>
          <Item label="User ID">{account.userId}</Item>
          <Item label="Role">{ROLE_LABELS[account.role]}</Item>
          <Item label="Signed in until">{shortClock(account.expiresAt)}</Item>
        </dl>
        <button type="button" className="btn btn-secondary mt-4" onClick={onSignOut}>
          Sign out
        </button>
      </section>

      <section className="panel p-5">
        <h2 className="panel-title mb-4">Password</h2>
        <PasswordForm onChanged={onPasswordChanged} />
      </section>
    </div>
  );
}
