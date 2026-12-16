import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  Cpu,
  Download,
  FileAudio,
  Globe2,
  HardDrive,
  Info,
  Loader2,
  Lock,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Zap,
  type LucideIcon,
} from "lucide-react";
import { api, errorMessage } from "../api";
import { cls } from "../lib/format";
import type { AuthState, EngineId, SystemInfo, ToastTone } from "../types";
import { AccessSettings } from "../components/AccessSettings";

interface SystemProps {
  system: SystemInfo;
  auth: AuthState | null;
  onRefresh: () => Promise<SystemInfo | null>;
  onSystemChange: (system: SystemInfo) => void;
  notify: (message: string, tone?: ToastTone) => void;
}

const ENGINE_ICONS: Record<EngineId, LucideIcon> = {
  nano: Zap,
  turbo: Sparkles,
  multilingual: Globe2,
};

export function SystemPage({ system, auth, onRefresh, onSystemChange, notify }: SystemProps) {
  const [refreshing, setRefreshing] = useState(false);
  const [requesting, setRequesting] = useState<EngineId | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const languages = useMemo(
    () => [...system.languages].sort((a, b) => a.name.localeCompare(b.name)),
    [system.languages],
  );
  const recommended = system.engines.find((engine) => engine.id === system.hardware.recommended_engine);
  const memory = system.hardware.memory;
  const usedPercent = memory && memory.total_gb > 0 ? Math.round(((memory.total_gb - memory.available_gb) / memory.total_gb) * 100) : null;

  useEffect(() => {
    if (!system.preparing_engine) return undefined;
    const timer = window.setInterval(() => {
      void onRefresh();
    }, 1500);
    return () => window.clearInterval(timer);
  }, [system.preparing_engine, onRefresh]);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await onRefresh();
    } finally {
      setRefreshing(false);
    }
  };

  const handlePrepare = async (engineId: EngineId) => {
    setRequesting(engineId);
    setActionError(null);
    try {
      const updated = await api.prepareEngine(engineId);
      onSystemChange(updated);
      const label = system.engines.find((engine) => engine.id === engineId)?.label ?? "the model";
      notify(`Preparing ${label}. The model downloads on first use.`, "info");
    } catch (error) {
      setActionError(errorMessage(error));
    } finally {
      setRequesting(null);
    }
  };

  const copyPath = async () => {
    try {
      await navigator.clipboard.writeText(system.data_dir);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      notify("Could not copy automatically. Select the path and copy it.", "info");
    }
  };

  return (
    <div className="system-page">
      <header className="page-head page-head--split">
        <div className="page-head__copy">
          <span className="eyebrow">System</span>
          <h1>
            Under the <em>hood.</em>
          </h1>
          <p className="page-lede">
            Echo runs Chatterbox on your own hardware. See what is installed, preload a model, and check
            where your voices and recordings live.
          </p>
        </div>
        <div className="page-head__actions">
          <button
            type="button"
            className="btn btn--outline"
            onClick={() => void handleRefresh()}
            disabled={refreshing}
          >
            <RefreshCw size={15} className={cls(refreshing && "spin")} aria-hidden="true" />
            Refresh
          </button>
        </div>
      </header>

      {!system.installed && (
        <div className="system-alert" role="alert">
          <span className="system-alert__icon" aria-hidden="true">
            <AlertTriangle size={21} />
          </span>
          <div>
            <strong>The Chatterbox engine is not installed yet.</strong>
            <p>Run this command in the project folder, then restart the app:</p>
            <pre className="command-block">
              <code>bun run setup</code>
            </pre>
            <p className="system-alert__soft">
              The interface still opens, but it cannot render audio until setup finishes.
            </p>
          </div>
        </div>
      )}

      {system.last_error && (
        <div className="system-alert system-alert--error" role="alert">
          <span className="system-alert__icon" aria-hidden="true">
            <AlertTriangle size={21} />
          </span>
          <div>
            <strong>The last engine load did not finish.</strong>
            <p>{system.last_error}</p>
            {system.load_hint && <p className="system-alert__soft">{system.load_hint}</p>}
          </div>
        </div>
      )}

      {actionError && (
        <div className="system-alert system-alert--error" role="alert">
          <span className="system-alert__icon" aria-hidden="true">
            <AlertTriangle size={21} />
          </span>
          <div>
            <strong>Could not start that model.</strong>
            <p>{actionError}</p>
          </div>
        </div>
      )}

      <section className="card engines-card" aria-labelledby="engines-title">
        <div className="card-head">
          <div>
            <span className="card-kicker">Engines</span>
            <h2 id="engines-title">Choose how it speaks</h2>
          </div>
          <span className="rail-note">One model in memory at a time</span>
        </div>

        <div className="engine-table">
          {system.engines.map((engine) => {
            const Icon = ENGINE_ICONS[engine.id];
            const busy = engine.preparing || requesting === engine.id;
            const stateLabel = engine.loaded
              ? "Loaded in memory"
              : engine.preparing
                ? "Preparing…"
                : engine.cached
                  ? "Downloaded"
                  : "Not downloaded yet";
            const disabled = !system.installed || busy || requesting !== null;
            return (
              <div key={engine.id} className={cls("engine-row", engine.loaded && "is-loaded")}>
                <span className="engine-row__icon" aria-hidden="true">
                  <Icon size={21} />
                </span>
                <div className="engine-row__main">
                  <h3>
                    {engine.label}
                    {engine.recommended && <span className="mini-tag">Best fit on this PC</span>}
                  </h3>
                  <p>{engine.description}</p>
                  <div className="engine-row__facts">
                    <span>
                      <strong>Languages</strong> {engine.language_label}
                    </span>
                    <span>
                      <strong>Sound tags</strong> {engine.tags ? "Yes" : "No"}
                    </span>
                    <span>
                      <strong>CPU friendly</strong> {engine.cpu_friendly ? "Yes" : "Best with a GPU"}
                    </span>
                    <span>
                      <strong>Model</strong> {stateLabel}
                    </span>
                  </div>
                </div>
                <div className="engine-row__action">
                  {engine.loaded ? (
                    <span className="state-pill state-pill--ok">
                      <CheckCircle2 size={14} aria-hidden="true" /> Loaded
                    </span>
                  ) : busy ? (
                    <span className="state-pill state-pill--busy">
                      <Loader2 size={14} className="spin" aria-hidden="true" /> Preparing…
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="btn btn--outline btn--small"
                      onClick={() => void handlePrepare(engine.id)}
                      disabled={disabled}
                      title={!system.installed ? "Run `bun run setup` first" : undefined}
                    >
                      <Download size={14} aria-hidden="true" />
                      {engine.cached ? "Load model" : "Download & load"}
                    </button>
                  )}
                  {busy && <span className="engine-row__hint">First use downloads the model weights.</span>}
                </div>
              </div>
            );
          })}
        </div>

        <p className="engines-foot">
          <Info size={14} aria-hidden="true" />
          Models come from Hugging Face the first time you use them. After that, generation runs from the local
          copy and can work offline.
        </p>
      </section>

      <div className="system-lower">
        <div className="system-stack">
          <section className="card system-card" aria-labelledby="hardware-title">
            <div className="rail-head">
              <h2 id="hardware-title" className="card-kicker">
                This computer
              </h2>
              <span className="rail-note">Echo v{system.version}</span>
            </div>
            <div className="hardware-hero">
              <span className="hardware-hero__icon" aria-hidden="true">
                <Cpu size={24} />
              </span>
              <div>
                <strong>{system.device_label}</strong>
                <span>
                  Chatterbox runs on {system.device === "cpu" ? "the CPU" : "the GPU"} here. One model loads at a
                  time to keep memory use steady.
                </span>
              </div>
            </div>

            <dl className="fact-list">
              <div>
                <dt>Acceleration</dt>
                <dd>{system.device_label}</dd>
              </div>
              <div>
                <dt>CPU threads</dt>
                <dd>{system.hardware.cores || "Not reported"}</dd>
              </div>
              <div>
                <dt>Memory</dt>
                <dd>
                  {memory
                    ? `${memory.available_gb.toFixed(1)} GB free of ${memory.total_gb.toFixed(1)} GB`
                    : "Not reported"}
                </dd>
              </div>
              <div>
                <dt>Recommended engine</dt>
                <dd>{recommended?.label ?? "Nano"}</dd>
              </div>
            </dl>

            {memory && usedPercent !== null && (
              <div className="memory-meter" aria-label={`${usedPercent}% of memory in use`}>
                <div className="memory-meter__track">
                  <span style={{ width: `${Math.max(3, Math.min(100, usedPercent))}%` }} />
                </div>
                <em>{usedPercent}% in use right now</em>
              </div>
            )}

            <p className="system-note">
              {system.device === "cpu"
                ? "No NVIDIA or Apple GPU was detected. Nano is the right default here. Turbo and Multilingual V3 still work, but they need more memory and time."
                : "A compatible GPU was detected. Turbo is the default for expressive English, and Multilingual V3 handles 23 languages with one voice."}
            </p>
          </section>

          <section className="card system-card" aria-labelledby="languages-title">
            <div className="rail-head">
              <h2 id="languages-title" className="card-kicker">
                Languages
              </h2>
              <span className="rail-note">Multilingual V3 · {languages.length} total</span>
            </div>
            <div className="language-chips">
              {languages.map((language) => (
                <span key={language.code} className="language-chip">
                  {language.name}
                </span>
              ))}
            </div>
            <p className="system-note">
              Nano and Turbo speak English only. Multilingual V3 can carry one voice across languages; matching
              the reference clip's language gives the best accent.
            </p>
          </section>
        </div>

        <div className="system-stack">
          <section className="card system-card" aria-labelledby="data-title">
            <div className="rail-head">
              <h2 id="data-title" className="card-kicker">
                Data &amp; permission
              </h2>
              <span className="rail-note">Local-first</span>
            </div>

            <ul className="info-list">
              <li>
                <span className="info-list__icon" aria-hidden="true">
                  <Lock size={17} />
                </span>
                <div>
                  <strong>Never uploaded</strong>
                  <p>
                    Reference clips, scripts and recordings stay in this folder. The local server accepts
                    connections from 127.0.0.1 only.
                  </p>
                </div>
              </li>
              <li>
                <span className="info-list__icon" aria-hidden="true">
                  <ShieldCheck size={17} />
                </span>
                <div>
                  <strong>Consent before cloning</strong>
                  <p>
                    Every profile needs a permission confirmation. Someone else's voice also needs a short
                    permission note before it can be saved.
                  </p>
                </div>
              </li>
              <li>
                <span className="info-list__icon" aria-hidden="true">
                  <FileAudio size={17} />
                </span>
                <div>
                  <strong>Watermark on every take</strong>
                  <p>{system.watermark}</p>
                </div>
              </li>
            </ul>

            <div className="path-box">
              <div>
                <span>Data folder</span>
                <code>{system.data_dir}</code>
              </div>
              <button type="button" className="btn btn--tiny btn--outline" onClick={() => void copyPath()}>
                {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                {copied ? "Copied" : "Copy"}
              </button>
            </div>
          </section>

          <section className="card system-card" aria-labelledby="notes-title">
            <div className="rail-head">
              <h2 id="notes-title" className="card-kicker">
                Good to know
              </h2>
              <span className="rail-note">Chatterbox · MIT</span>
            </div>

            <dl className="notes-list">
              <div>
                <dt>
                  <HardDrive size={14} aria-hidden="true" /> Reference clips
                </dt>
                <dd>
                  Use 8–12 seconds of clear speech. At least {system.limits.min_ref_seconds.toFixed(0)} seconds is
                  required, and only the first {system.limits.max_ref_seconds.toFixed(0)} seconds reach the engine.
                </dd>
              </div>
              <div>
                <dt>
                  <Globe2 size={14} aria-hidden="true" /> Long scripts
                </dt>
                <dd>
                  Text is split at sentence breaks into parts of up to 200 characters, then stitched with short
                  pauses into one WAV. Each part can be retried once on a hiccup.
                </dd>
              </div>
              <div>
                <dt>
                  <Download size={14} aria-hidden="true" /> First run
                </dt>
                <dd>
                  The engine downloads model weights on first use. Plan for a few minutes on a slow connection.
                </dd>
              </div>
              <div>
                <dt>
                  <Info size={14} aria-hidden="true" /> Project status
                </dt>
                <dd>
                  Resemble AI retired Chatterbox in August 2026. Echo runs the archived public source as a
                  local engine; no vendor support or updates come with it.
                </dd>
              </div>
            </dl>
          </section>
        </div>
      </div>

      <AccessSettings
        canManage={auth?.auth_method === "session"}
        canManageUsers={Boolean(auth?.can_manage_users ?? auth?.user?.role === "owner")}
        canChangePassword={Boolean(auth?.can_change_password ?? auth?.user?.has_password)}
        authMethod={auth?.auth_method ?? null}
        currentUserId={auth?.user?.id ?? null}
      />
    </div>
  );
}
