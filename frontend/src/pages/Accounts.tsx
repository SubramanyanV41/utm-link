import { useCallback, useEffect, useState } from "react";
import { useClient } from "../hooks/useCommunication";
import { listAccounts, setAccount } from "../services/auth";
import { type AccountRecord, ROLE_LABELS, type Role } from "../types/communication";

const ROLES = Object.keys(ROLE_LABELS) as Role[];
const REFRESH_MS = 15_000;

interface RowProps {
  account: AccountRecord;
  isOwn: boolean;
  onChange(change: { status: "active" | "disabled"; role?: Role }): Promise<void>;
}

function AccountRow({ account, isOwn, onChange }: RowProps) {
  const [role, setRole] = useState(account.role);
  const [busy, setBusy] = useState(false);
  const active = account.status === "active";
  const change = async (value: Parameters<typeof onChange>[0]) => {
    setBusy(true);
    await onChange(value);
    setBusy(false);
  };
  return (
    <li className="flex flex-wrap items-center justify-between gap-4 p-4">
      <div className="min-w-0">
        <p className="truncate font-semibold">
          {account.name}
          {!active && <span className="text-sm font-normal text-bad"> · Disabled</span>}
        </p>
        <p className="truncate text-sm text-muted">ID: {account.userId}</p>
        <p className="truncate text-sm text-muted">{account.email ?? "No email address yet"}</p>
      </div>
      {isOwn ? (
        <p className="text-sm">
          {ROLE_LABELS[account.role]} <span className="text-muted">· You</span>
        </p>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label={`Role of ${account.name}`}
            className="field h-10 w-auto text-sm"
            value={role}
            disabled={busy}
            onChange={(event) => setRole(event.target.value as Role)}
          >
            {ROLES.map((item) => (
              <option key={item} value={item}>
                {ROLE_LABELS[item]}
              </option>
            ))}
          </select>
          {role !== account.role && (
            <button
              type="button"
              aria-label={`Save the role of ${account.name}`}
              className="btn btn-primary"
              disabled={busy}
              onClick={() => void change({ status: account.status, role })}
            >
              Save role
            </button>
          )}
          <button
            type="button"
            aria-label={`${active ? "Disable" : "Enable"} ${account.name}`}
            className={`btn ${active ? "btn-danger" : "btn-secondary"}`}
            disabled={busy}
            onClick={() => void change({ status: active ? "disabled" : "active" })}
          >
            {active ? "Disable" : "Enable"}
          </button>
        </div>
      )}
    </li>
  );
}

export function Accounts() {
  const { account: own } = useClient();
  const [accounts, setAccounts] = useState<AccountRecord[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setAccounts(await listAccounts(own.token));
      setError(null);
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : "The accounts could not be loaded.");
    }
  }, [own.token]);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [refresh]);

  async function change(userId: string, value: Parameters<typeof setAccount>[2]) {
    setFailure(null);
    try {
      await setAccount(own.token, userId, value);
    } catch (problem) {
      setFailure(problem instanceof Error ? problem.message : "That did not work.");
    }
    await refresh();
  }

  const message = failure ?? error;
  return (
    <div className="flex max-w-4xl flex-col gap-5">
      {message && (
        <p role="alert" className="text-sm text-bad">
          {message}
        </p>
      )}
      <section className="panel" aria-labelledby="accounts-title">
        <h2 id="accounts-title" className="panel-title border-b border-line px-4 py-3">
          All accounts
        </h2>
        {accounts ? (
          <ul className="divide-y divide-line">
            {accounts.map((item) => (
              <AccountRow
                key={`${item.userId} ${item.role}`}
                account={item}
                isOwn={item.userId === own.userId}
                onChange={(value) => change(item.userId, value)}
              />
            ))}
          </ul>
        ) : (
          <p className="p-4 text-sm text-muted">Loading accounts.</p>
        )}
        <p className="border-t border-line px-4 py-3 text-xs text-muted">
          Changing a role or disabling an account signs that person out at once and ends their
          sessions.
        </p>
      </section>
    </div>
  );
}
