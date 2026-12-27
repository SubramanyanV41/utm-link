import { DashboardStats } from "../components/DashboardStats";
import { DiagnosticsPanel } from "../components/DiagnosticsPanel";
import { EventLog } from "../components/EventLog";
import { OperatorList } from "../components/OperatorList";
import { useWebRTC } from "../hooks/useWebRTC";

export function Dashboard({ onOpenChat }: { onOpenChat(): void }) {
  const { active, selected } = useWebRTC();
  const current = active.find((session) => session.id === selected?.id) ?? active[0] ?? null;
  return (
    <div className="flex flex-col gap-5">
      <DashboardStats />
      <div className="grid items-start gap-5 xl:grid-cols-[1fr_22rem]">
        <OperatorList onOpenChat={onOpenChat} />
        <div className="panel divide-y divide-line">
          <DiagnosticsPanel session={current} />
          <EventLog className="h-72" />
        </div>
      </div>
    </div>
  );
}
