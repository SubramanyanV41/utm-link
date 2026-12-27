export const clock = (time: number): string =>
  new Date(time).toLocaleTimeString([], { hour12: false });

export const shortClock = (time: number): string =>
  new Date(time).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });

export function duration(milliseconds: number): string {
  const seconds = Math.max(0, Math.round(milliseconds / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (hours) return `${hours} h ${minutes} min`;
  return minutes ? `${minutes} min ${seconds % 60} s` : `${seconds} s`;
}

const CANDIDATE_TYPES: Record<string, string> = {
  host: "host (local address)",
  srflx: "srflx (public address via STUN)",
  prflx: "prflx (discovered during checks)",
  relay: "relay (TURN)",
};

export const candidateType = (type: string | null): string | null =>
  type && (CANDIDATE_TYPES[type] ?? type);
