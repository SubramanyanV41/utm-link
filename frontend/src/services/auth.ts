import type { Account, AccountRecord, Role } from "../types/communication";
import { loadConfig } from "./config";

const STORAGE_KEY = "utm.token";
const ROLES: readonly string[] = [
  "traffic_manager",
  "drone_operator",
  "utm_admin",
  "authorized_personnel",
];

const ERRORS: Record<string, string> = {
  wrong_credentials: "The user ID or password is not correct.",
  account_disabled: "This account has been disabled. Contact an administrator.",
  too_many_attempts: "Too many attempts. Wait a minute and try again.",
  user_id_taken: "That user ID is already taken.",
  invalid_user_id: "The user ID needs at least one letter or digit.",
  invalid_name: "The name contains characters that are not allowed.",
  password_length: "The password must have at least 10 characters.",
  password_too_simple: "That password is too easy to guess.",
  wrong_password: "The current password is not correct.",
  own_account: "You cannot change your own account here.",
  unknown_account: "That account no longer exists.",
  wrong_code: "That code is not correct.",
  challenge_expired: "That code is no longer valid. Start again.",
  too_many_emails: "Too many codes were sent to that address. Try again in 15 minutes.",
  email_taken: "Another account already uses that email address.",
  email_failed: "The email could not be sent. Try again, or contact an administrator.",
  email_not_configured: "This server cannot send email yet. Contact an administrator.",
  invalid_request: "Check what you entered and try again.",
  unauthorized: "Your sign-in is no longer valid. Sign in again.",
  forbidden: "Only administrators can do this.",
};

/**
 * Read the identity from a token so the UI can show it. This does not verify the
 * token: only the server can do that, and it does so on every connection.
 */
export function readToken(token: string): Account {
  let claims: Record<string, unknown>;
  try {
    const payload = (token.split(".")[1] ?? "").replace(/-/g, "+").replace(/_/g, "/");
    const bytes = Uint8Array.from(atob(payload), (char) => char.charCodeAt(0));
    claims = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error("That is not a valid token.");
  }
  const { sub, name, role, exp } = claims;
  if (typeof sub !== "string" || typeof role !== "string" || !ROLES.includes(role)) {
    throw new Error("That token was not issued for this platform.");
  }
  if (typeof exp !== "number" || exp * 1000 <= Date.now()) {
    throw new Error("That token has expired.");
  }
  return {
    userId: sub,
    name: typeof name === "string" ? name : sub,
    role: role as Role,
    token,
    expiresAt: exp * 1000,
  };
}

async function request(
  method: string,
  path: string,
  options: { body?: object; token?: string } = {},
): Promise<{ status: number; body: Record<string, unknown> | null }> {
  const headers: Record<string, string> = {};
  if (options.body) headers["Content-Type"] = "application/json";
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  let response: Response;
  try {
    response = await fetch(`${loadConfig().authUrl}/${path}`, {
      method,
      headers,
      body: options.body && JSON.stringify(options.body),
    });
  } catch {
    throw new Error("The server cannot be reached. Check that it is running.");
  }
  const body = await response.json().catch(() => null);
  if (response.ok) return { status: response.status, body };
  throw new Error(
    ERRORS[body?.error] ??
      (response.status >= 500
        ? "The server cannot be reached. Check that it is running."
        : `The server refused this (HTTP ${response.status}).`),
  );
}

/** What the server needs next before it signs someone in. */
export interface Challenge {
  id: string;
  step: "code" | "email";
  /** Where the code went, partly hidden. */
  sentTo: string;
}

function readChallenge(id: string, body: Record<string, unknown> | null): Challenge {
  return {
    id,
    step: body?.step === "email" ? "email" : "code",
    sentTo: String(body?.email ?? ""),
  };
}

export async function signIn(userId: string, password: string): Promise<Challenge> {
  const { body } = await request("POST", "login", { body: { user_id: userId, password } });
  return readChallenge(String(body?.challenge), body);
}

export interface SignUpInput {
  userId: string;
  name: string;
  email: string;
  role: Role;
  password: string;
}

export async function signUp(input: SignUpInput): Promise<Challenge> {
  const { body } = await request("POST", "signup", {
    body: {
      user_id: input.userId,
      name: input.name,
      email: input.email,
      role: input.role,
      password: input.password,
    },
  });
  return readChallenge(String(body?.challenge), body);
}

/** For an account that has no email address yet. */
export async function addEmail(id: string, email: string): Promise<Challenge> {
  const { body } = await request("POST", "email", { body: { challenge: id, email } });
  return readChallenge(id, body);
}

export async function resendCode(id: string): Promise<Challenge> {
  const { body } = await request("POST", "resend", { body: { challenge: id } });
  return readChallenge(id, body);
}

export async function enterCode(id: string, code: string): Promise<Account> {
  const { body } = await request("POST", "verify", { body: { challenge: id, code } });
  return readToken(String(body?.token));
}

/** Afterwards every sign-in of this account has ended, including this one. */
export async function changePassword(
  token: string,
  current: string,
  replacement: string,
): Promise<void> {
  const body = { current_password: current, new_password: replacement };
  await request("POST", "password", { token, body });
}

/** False only if the server says that the token is no longer valid. */
export async function isStillSignedIn(token: string): Promise<boolean> {
  try {
    const response = await fetch(`${loadConfig().authUrl}/me`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    return response.status !== 401;
  } catch {
    return true; // unreachable, which says nothing about the token
  }
}

export async function listAccounts(token: string): Promise<AccountRecord[]> {
  const { body } = await request("GET", "accounts", { token });
  const rows = (body?.accounts ?? []) as Record<string, string | undefined>[];
  return rows.map((row) => ({
    userId: row.user_id!,
    name: row.name!,
    email: row.email ?? null,
    role: row.role as Role,
    status: row.status as AccountRecord["status"],
    createdAt: Date.parse(row.created_at!),
  }));
}

export async function setAccount(
  token: string,
  userId: string,
  change: { status: "active" | "disabled"; role?: Role },
): Promise<void> {
  await request("PATCH", `accounts/${encodeURIComponent(userId)}`, { token, body: change });
}

// Session storage belongs to one tab: it survives a reload, is gone when the tab
// closes, and lets two tabs hold two different users.
export function saveToken(token: string): void {
  sessionStorage.setItem(STORAGE_KEY, token);
}

export function clearToken(): void {
  sessionStorage.removeItem(STORAGE_KEY);
}

export function restoreAccount(): Account | null {
  const token = sessionStorage.getItem(STORAGE_KEY);
  if (!token) return null;
  try {
    return readToken(token);
  } catch {
    clearToken();
    return null;
  }
}
