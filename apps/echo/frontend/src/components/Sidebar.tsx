import { AudioLines, Cpu, Fingerprint, Library, LogOut, ShieldCheck, type LucideIcon } from "lucide-react";
import type { RouteName, SystemInfo } from "../types";
import { cls } from "../lib/format";
import { LogoMark } from "./Brand";

interface SidebarProps {
  route: RouteName;
  onNavigate: (route: RouteName) => void;
  system: SystemInfo | null;
  voiceCount: number;
  recordingCount: number;
  userEmail?: string | null;
  authMethod?: string | null;
  onLogout?: () => void;
}

const NAV_ITEMS: { id: RouteName; label: string; icon: LucideIcon }[] = [
  { id: "studio", label: "Studio", icon: AudioLines },
  { id: "voices", label: "Voices", icon: Fingerprint },
  { id: "library", label: "Library", icon: Library },
  { id: "system", label: "System", icon: Cpu },
];

export function Sidebar({
  route,
  onNavigate,
  system,
  voiceCount,
  recordingCount,
  userEmail,
  authMethod,
  onLogout,
}: SidebarProps) {
  const installed = system?.installed ?? false;
  const loaded = system?.loaded_engine ?? null;
  const preparing = system?.preparing_engine ?? null;
  const loadedShort = system?.engines.find((engine) => engine.id === loaded)?.short;
  const preparingShort = system?.engines.find((engine) => engine.id === preparing)?.short;

  let statusLabel = "Engine ready";
  let statusTone: "ok" | "busy" | "warn" | "idle" = "ok";
  if (!system) {
    statusLabel = "Checking engine…";
    statusTone = "idle";
  } else if (!installed) {
    statusLabel = "Engine setup needed";
    statusTone = "warn";
  } else if (preparing) {
    statusLabel = `Preparing ${preparingShort ?? "engine"}…`;
    statusTone = "busy";
  } else if (loaded) {
    statusLabel = `${loadedShort ?? "Engine"} loaded`;
    statusTone = "ok";
  } else {
    statusLabel = "Engine installed";
    statusTone = "idle";
  }

  return (
    <aside className="sidebar">
      <button type="button" className="brand" onClick={() => onNavigate("studio")} aria-label="Echo home">
        <LogoMark size={38} />
        <span className="brand__text">
          <span className="brand__name">Echo</span>
          <span className="brand__sub">Voice cloning studio</span>
        </span>
      </button>

      <nav className="sidebar__nav" aria-label="Main navigation">
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const active = route === item.id;
          const badge =
            item.id === "voices" ? voiceCount : item.id === "library" ? recordingCount : undefined;
          return (
            <button
              key={item.id}
              type="button"
              className={cls("nav-item", active && "is-active")}
              onClick={() => onNavigate(item.id)}
              aria-current={active ? "page" : undefined}
              title={item.label}
            >
              <Icon size={19} strokeWidth={1.9} aria-hidden="true" />
              <span className="nav-item__label">{item.label}</span>
              {badge !== undefined && badge > 0 && <span className="nav-item__badge">{badge}</span>}
            </button>
          );
        })}
      </nav>

      <div className="sidebar__spacer" />

      <div className="sidebar__foot">
        {userEmail && (
          <div className="account-card">
            <div>
              <strong>{userEmail}</strong>
              <span>{authMethod === "api_key" ? "API key session" : "Signed in"}</span>
            </div>
            {authMethod === "session" && onLogout && (
              <button type="button" className="btn btn--tiny btn--ghost" onClick={onLogout} title="Sign out">
                <LogOut size={13} aria-hidden="true" />
                Sign out
              </button>
            )}
          </div>
        )}
        <div className="privacy-card">
          <span className="privacy-card__icon" aria-hidden="true">
            <ShieldCheck size={17} />
          </span>
          <div>
            <strong>Private by design</strong>
            <p>Your audio and scripts stay on this computer.</p>
          </div>
        </div>
        <div className={cls("engine-chip", `engine-chip--${statusTone}`)}>
          <span className="engine-chip__dot" aria-hidden="true" />
          <span>{statusLabel}</span>
        </div>
      </div>
    </aside>
  );
}
