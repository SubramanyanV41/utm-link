import {
  History,
  LayoutDashboard,
  LogOut,
  type LucideIcon,
  MessagesSquare,
  Radio,
  RadioTower,
  Settings,
  UserCog,
  Users,
} from "lucide-react";
import { useClient } from "../hooks/useCommunication";
import { useWebRTC } from "../hooks/useWebRTC";
import { useWebSocket } from "../hooks/useWebSocket";
import { ROLE_LABELS } from "../types/communication";
import { StatusDot } from "./ConnectionStatus";

export type View =
  | "dashboard"
  | "communications"
  | "operators"
  | "sessions"
  | "history"
  | "accounts"
  | "settings";

const ITEMS: { view: View; label: string; short: string; icon: LucideIcon }[] = [
  { view: "dashboard", label: "Dashboard", short: "Home", icon: LayoutDashboard },
  { view: "communications", label: "Communications", short: "Chat", icon: MessagesSquare },
  { view: "operators", label: "Available Operators", short: "People", icon: Users },
  { view: "sessions", label: "Active Sessions", short: "Sessions", icon: Radio },
  { view: "history", label: "Connection History", short: "History", icon: History },
  { view: "accounts", label: "Accounts", short: "Accounts", icon: UserCog },
  { view: "settings", label: "Settings", short: "Settings", icon: Settings },
];

interface Props {
  view: View;
  onNavigate(view: View): void;
  onSignOut(): void;
}

export function Sidebar({ view, onNavigate, onSignOut }: Props) {
  const { account } = useClient();
  const { isConnected } = useWebSocket();
  const { sessions, active } = useWebRTC();
  const unread = sessions.reduce((total, session) => total + session.unread, 0);
  const badges: Partial<Record<View, number>> = {
    communications: unread,
    sessions: active.length,
  };

  const items = ITEMS.filter((item) => item.view !== "accounts" || account.role === "utm_admin");

  return (
    <aside className="flex shrink-0 flex-col border-line bg-panel max-lg:order-last max-lg:border-t lg:w-60 lg:border-r">
      <div className="flex items-center gap-3 px-5 py-5 max-lg:hidden">
        <RadioTower className="size-7 text-accent" aria-hidden />
        <div>
          <p className="font-bold leading-tight">UTM Link</p>
          <p className="text-xs text-muted">Operations communication</p>
        </div>
      </div>

      <nav aria-label="Main" className="flex lg:flex-1 lg:flex-col lg:gap-1 lg:px-3">
        {items.map(({ view: target, label, short, icon: Icon }) => {
          const current = target === view;
          const badge = badges[target] ?? 0;
          return (
            <button
              key={target}
              type="button"
              aria-label={badge ? `${label}, ${badge}` : label}
              aria-current={current ? "page" : undefined}
              onClick={() => onNavigate(target)}
              className={`relative flex min-h-11 items-center gap-3 rounded-md text-sm transition-colors max-lg:min-w-0 max-lg:flex-1 max-lg:flex-col max-lg:justify-center max-lg:gap-1 max-lg:py-2 max-lg:text-[11px] lg:px-3 ${
                current ? "bg-raised font-semibold text-ink" : "text-muted hover:text-ink"
              }`}
            >
              <Icon className={`size-5 shrink-0 ${current ? "text-accent" : ""}`} aria-hidden />
              <span className="max-lg:hidden">{label}</span>
              <span className="lg:hidden">{short}</span>
              {badge > 0 && (
                <span className="rounded-full bg-accent-strong px-2 text-xs font-semibold text-white max-lg:absolute max-lg:right-1 max-lg:top-1 max-lg:px-1.5 lg:ml-auto">
                  {badge}
                </span>
              )}
            </button>
          );
        })}
      </nav>

      <div className="border-t border-line p-4 max-lg:hidden">
        <p className="truncate font-semibold" title={account.name}>
          {account.name}
        </p>
        <p className="truncate text-xs text-muted">{ROLE_LABELS[account.role]}</p>
        <p className="mb-2 truncate text-xs text-muted">ID: {account.userId}</p>
        <div className="flex items-center justify-between">
          <StatusDot
            tone={isConnected ? "ok" : "idle"}
            label={isConnected ? "Online" : "Offline"}
          />
          <button
            type="button"
            onClick={onSignOut}
            className="inline-flex items-center gap-1.5 rounded p-1 text-sm text-muted hover:text-ink"
          >
            <LogOut className="size-4" aria-hidden /> Sign out
          </button>
        </div>
      </div>
    </aside>
  );
}
