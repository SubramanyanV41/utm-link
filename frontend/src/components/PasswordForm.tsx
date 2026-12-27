import { type FormEvent, useState } from "react";
import { useClient } from "../hooks/useCommunication";
import { changePassword } from "../services/auth";
import { Field, MIN_PASSWORD_LENGTH } from "./Field";

export function PasswordForm({ onChanged }: { onChanged(): void }) {
  const { account } = useClient();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    if (form.get("new") !== form.get("repeat")) {
      setError("The two new passwords differ.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await changePassword(account.token, String(form.get("current")), String(form.get("new")));
      onChanged();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "The password was not changed.");
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="flex max-w-sm flex-col gap-4">
      {/* Lets password managers know which login this belongs to. */}
      <input type="text" autoComplete="username" value={account.userId} readOnly hidden />
      <Field label="Current password" name="current" type="password" autoComplete="current-password" />
      <Field
        label="New password"
        hint={`At least ${MIN_PASSWORD_LENGTH} characters`}
        name="new"
        type="password"
        autoComplete="new-password"
        minLength={MIN_PASSWORD_LENGTH}
      />
      <Field label="Repeat the new password" name="repeat" type="password" autoComplete="new-password" />
      {error && (
        <p role="alert" className="text-sm text-bad">
          {error}
        </p>
      )}
      <button type="submit" className="btn btn-secondary self-start" disabled={busy}>
        Change password
      </button>
      <p className="text-xs text-muted">This signs you out everywhere, also here.</p>
    </form>
  );
}
