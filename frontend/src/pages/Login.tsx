import { RadioTower } from "lucide-react";
import { type FormEvent, useState } from "react";
import { CodeForm } from "../components/CodeForm";
import { Field, MIN_PASSWORD_LENGTH } from "../components/Field";
import { type Challenge, signIn, signUp } from "../services/auth";
import { loadConfig } from "../services/config";
import { type Account, ROLE_LABELS, type Role } from "../types/communication";

// The server refuses the others here: administrators assign them later.
const ROLES: Role[] = ["drone_operator", "authorized_personnel"];

interface Props {
  notice: string | null;
  onSignIn(account: Account): void;
}

export function Login({ notice, onSignIn }: Props) {
  const [config] = useState(loadConfig);
  const [mode, setMode] = useState<"signin" | "signup">("signin");
  const [message, setMessage] = useState(notice);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [userId, setUserId] = useState("");
  const [challenge, setChallenge] = useState<Challenge | null>(null);
  const signingUp = mode === "signup";

  function switchTo(next: typeof mode) {
    setMode(next);
    setError(null);
    setMessage(null);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const password = String(form.get("password"));
    const id = userId.trim();
    if (signingUp && password !== form.get("repeat")) {
      setError("The two passwords differ.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      setChallenge(
        signingUp
          ? await signUp({
              userId: id,
              name: String(form.get("name")).trim(),
              email: String(form.get("email")).trim(),
              role: form.get("role") as Role,
              password,
            })
          : await signIn(id, password),
      );
      setMessage(null);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "That did not work.");
    }
    setBusy(false);
  }

  return (
    <main className="flex min-h-full items-center justify-center p-4">
      <div className="w-full max-w-md">
        <div className="mb-6 flex items-center gap-3">
          <RadioTower className="size-9 text-accent" aria-hidden />
          <div>
            <h1 className="text-xl font-bold">UTM Link</h1>
            <p className="text-sm text-muted">Operations communication</p>
          </div>
        </div>

        {challenge ? (
          <CodeForm
            challenge={challenge}
            onChallenge={setChallenge}
            onSignIn={onSignIn}
            onCancel={() => setChallenge(null)}
          />
        ) : (
          /* Keyed, so that passwords are not carried over between the two forms. */
          <form key={mode} onSubmit={submit} className="panel flex flex-col gap-4 p-6">
            <h2 className="text-lg font-semibold">{signingUp ? "Create an account" : "Sign in"}</h2>
            {message && (
              <p role="status" className="break-words rounded-md border border-warn/50 px-3 py-2 text-sm">
                {message}
              </p>
            )}
            {config.error && (
              <p role="alert" className="rounded-md border border-bad/50 px-3 py-2 text-sm text-bad">
                {config.error}
              </p>
            )}
            {!window.isSecureContext && (
              <p className="rounded-md border border-warn/50 px-3 py-2 text-sm text-warn">
                This page is not encrypted, so others on the network could read your password. Use an
                https:// address.
              </p>
            )}

            {signingUp && (
              <Field label="Full name" name="name" maxLength={100} autoComplete="name" autoFocus />
            )}
            <Field
              label="User ID"
              hint={signingUp ? "For example TM001. Letters, digits and _ . @ : - only" : undefined}
              name="userId"
              maxLength={64}
              pattern="[A-Za-z0-9_.@:\-]+"
              title="Letters, digits and _ . @ : - only"
              autoComplete="username"
              autoFocus={!signingUp}
              value={userId}
              onChange={(event) => setUserId(event.target.value)}
            />
            {signingUp && (
              <Field label="Email address" name="email" type="email" maxLength={254} autoComplete="email" />
            )}
            {signingUp && (
              <label className="text-sm">
                <span className="mb-1 block text-muted">Role</span>
                <select name="role" defaultValue="drone_operator" className="field">
                  {ROLES.map((role) => (
                    <option key={role} value={role}>
                      {ROLE_LABELS[role]}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <Field
              label="Password"
              hint={signingUp ? `At least ${MIN_PASSWORD_LENGTH} characters` : undefined}
              name="password"
              type="password"
              minLength={signingUp ? MIN_PASSWORD_LENGTH : undefined}
              maxLength={200}
              autoComplete={signingUp ? "new-password" : "current-password"}
            />
            {signingUp && (
              <>
                <Field
                  label="Repeat the password"
                  name="repeat"
                  type="password"
                  autoComplete="new-password"
                />
                <p className="text-xs text-muted">
                  We email you a code to confirm your address. Traffic Manager and Administrator roles are
                  assigned by an administrator afterwards.
                </p>
              </>
            )}

            {error && (
              <p role="alert" className="text-sm text-bad">
                {error}
              </p>
            )}
            <button
              type="submit"
              className="btn btn-primary"
              disabled={busy || config.error !== null}
            >
              {signingUp ? "Create account" : "Sign in"}
            </button>
            <button
              type="button"
              className="text-sm text-accent hover:underline"
              onClick={() => switchTo(signingUp ? "signin" : "signup")}
            >
              {signingUp ? "I already have an account" : "Create an account"}
            </button>
          </form>
        )}
      </div>
    </main>
  );
}
