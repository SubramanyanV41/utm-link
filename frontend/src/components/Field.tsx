import type { InputHTMLAttributes } from "react";

export const MIN_PASSWORD_LENGTH = 10; // the server enforces the same

interface Props extends InputHTMLAttributes<HTMLInputElement> {
  label: string;
  hint?: string;
}

/** A required text input with its label. */
export function Field({ label, hint, ...input }: Props) {
  return (
    <label className="block text-sm">
      <span className="mb-1 block text-muted">{label}</span>
      <input required className="field" {...input} />
      {hint && <span className="mt-1 block text-xs text-muted">{hint}</span>}
    </label>
  );
}
