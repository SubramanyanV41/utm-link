import { type FormEvent, useState } from "react";
import { addEmail, type Challenge, enterCode, resendCode } from "../services/auth";
import type { Account } from "../types/communication";
import { Field } from "./Field";

interface Props {
  challenge: Challenge;
  onChallenge(challenge: Challenge): void;
  onSignIn(account: Account): void;
  onCancel(): void;
}

/** The second step: the emailed code, and before it the address if there is none. */
export function CodeForm({ challenge, onChallenge, onSignIn, onCancel }: Props) {
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const needsEmail = challenge.step === "email";

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await action();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "That did not work.");
    }
    setBusy(false);
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void run(async () => {
      if (needsEmail) onChallenge(await addEmail(challenge.id, String(form.get("email")).trim()));
      else onSignIn(await enterCode(challenge.id, String(form.get("code"))));
    });
  }

  return (
    <form key={challenge.step} onSubmit={submit} className="panel flex flex-col gap-4 p-6">
      <h2 className="text-lg font-semibold">
        {needsEmail ? "Add your email address" : "Check your email"}
      </h2>
      <p className="break-words text-sm text-muted">
        {needsEmail
          ? "Signing in now needs a code sent by email, and your account has no address yet."
          : `We sent a 6-digit code to ${challenge.sentTo}. It is valid for 10 minutes. If it does not arrive, check the spam folder.`}
      </p>
      {needsEmail ? (
        <Field label="Email address" name="email" type="email" maxLength={254} autoComplete="email" autoFocus />
      ) : (
        <Field
          label="Code"
          name="code"
          inputMode="numeric"
          pattern="[0-9]{6}"
          maxLength={6}
          title="6 digits"
          autoComplete="one-time-code"
          autoFocus
        />
      )}
      {notice && (
        <p role="status" className="text-sm text-ok">
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-bad">
          {error}
        </p>
      )}
      <button type="submit" className="btn btn-primary" disabled={busy}>
        {needsEmail ? "Send code" : "Confirm"}
      </button>
      <div className="flex justify-between text-sm text-accent">
        <button type="button" className="hover:underline" onClick={onCancel}>
          Start again
        </button>
        {!needsEmail && (
          <button
            type="button"
            className="hover:underline"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                onChallenge(await resendCode(challenge.id));
                setNotice("A new code is on its way. The earlier one no longer works.");
              })
            }
          >
            Send a new code
          </button>
        )}
      </div>
    </form>
  );
}
