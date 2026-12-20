import { useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  Archive,
  AudioLines,
  CheckCircle2,
  ChevronDown,
  Download,
  Loader2,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Square,
  Trash2,
} from "lucide-react";
import { api, errorMessage } from "../api";
import { AudioPlayer } from "../components/AudioPlayer";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { engineLabel, languageName } from "../lib/constants";
import { cls, formatDate, formatSeconds, initials, truncate } from "../lib/format";
import type { Generation, RouteName, SystemInfo, ToastTone } from "../types";

interface LibraryProps {
  system: SystemInfo;
  generations: Generation[];
  onRefresh: () => Promise<unknown> | void;
  onReuse: (generation: Generation) => void;
  notify: (message: string, tone?: ToastTone) => void;
  navigate: (route: RouteName) => void;
}

type Filter = "all" | "done" | "active" | "problem";

const PAGE_SIZE = 60;

const FILTERS: { id: Filter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "done", label: "Ready" },
  { id: "active", label: "In progress" },
  { id: "problem", label: "Needs attention" },
];

function isActive(generation: Generation): boolean {
  return generation.status === "queued" || generation.status === "running";
}

function formatElapsed(seconds: number | null): string | null {
  if (seconds === null || !Number.isFinite(seconds)) return null;
  if (seconds < 60) return `${Math.max(1, Math.round(seconds))}s`;
  return `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
}

export function Library({ system, generations, onRefresh, onReuse, notify, navigate }: LibraryProps) {
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [voiceFilter, setVoiceFilter] = useState("all");
  const [shown, setShown] = useState(PAGE_SIZE);
  const [refreshing, setRefreshing] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<Generation | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [cancellingId, setCancellingId] = useState<string | null>(null);

  const counts = useMemo(() => {
    return {
      all: generations.length,
      done: generations.filter((item) => item.status === "done").length,
      active: generations.filter(isActive).length,
      problem: generations.filter((item) => item.status === "failed" || item.status === "cancelled").length,
    };
  }, [generations]);

  const voiceOptions = useMemo(() => {
    const names = new Set(generations.map((item) => item.voice_name));
    return [...names].sort((a, b) => a.localeCompare(b));
  }, [generations]);

  const needle = query.trim().toLowerCase();
  const hasNarrowing = Boolean(needle) || voiceFilter !== "all";

  const visible = useMemo(() => {
    const byStatus =
      filter === "all"
        ? generations
        : filter === "done"
          ? generations.filter((item) => item.status === "done")
          : filter === "active"
            ? generations.filter(isActive)
            : generations.filter((item) => item.status === "failed" || item.status === "cancelled");
    return byStatus.filter((item) => {
      if (voiceFilter !== "all" && item.voice_name !== voiceFilter) return false;
      if (!needle) return true;
      return (
        item.text.toLowerCase().includes(needle) || item.voice_name.toLowerCase().includes(needle)
      );
    });
  }, [filter, generations, needle, voiceFilter]);

  // Start each new view from the newest 60 takes.
  useEffect(() => {
    setShown(PAGE_SIZE);
  }, [filter, needle, voiceFilter]);

  const displayed = visible.slice(0, shown);
  const hiddenCount = visible.length - displayed.length;

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await onRefresh();
    } finally {
      setRefreshing(false);
    }
  };

  const handleCancel = async (generation: Generation) => {
    setCancellingId(generation.id);
    try {
      const job = await api.cancelGeneration(generation.id);
      await onRefresh();
      if (job.status === "done") notify("That take finished before the cancel arrived.", "info");
      else notify("Recording cancelled.", "info");
    } catch (error) {
      notify(errorMessage(error), "error");
    } finally {
      setCancellingId(null);
    }
  };

  const handleDelete = async () => {
    if (!pendingDelete) return;
    setDeleting(true);
    try {
      await api.deleteGeneration(pendingDelete.id);
      await onRefresh();
      notify("Recording deleted.", "success");
      setPendingDelete(null);
    } catch (error) {
      notify(errorMessage(error), "error");
      setPendingDelete(null);
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="library-page">
      <header className="page-head page-head--split">
        <div className="page-head__copy">
          <span className="eyebrow">Recording library</span>
          <h1>
            Every take, <em>kept close.</em>
          </h1>
          <p className="page-lede">
            Finished WAVs stay here until you delete them. Reuse a script and its settings, download the audio,
            or clear out takes you no longer need.
          </p>
        </div>
        <div className="page-head__actions">
          {counts.done > 0 && (
            <a className="btn btn--outline" href="/api/generations/export" download>
              <Archive size={15} aria-hidden="true" />
              Download all (ZIP)
            </a>
          )}
          <button
            type="button"
            className="btn btn--outline"
            onClick={() => void handleRefresh()}
            disabled={refreshing}
          >
            <RefreshCw size={15} className={cls(refreshing && "spin")} aria-hidden="true" />
            Refresh
          </button>
          <button type="button" className="btn btn--accent" onClick={() => navigate("studio")}>
            <AudioLines size={17} aria-hidden="true" /> New recording
          </button>
        </div>
      </header>

      {generations.length === 0 ? (
        <section className="card empty-library">
          <div className="empty-library__art" aria-hidden="true">
            <AudioLines size={28} className="empty-library__badge" />
            <div className="empty-library__tape">
              <span />
              <span />
              <span />
            </div>
          </div>
          <span className="eyebrow eyebrow--accent">Nothing recorded yet</span>
          <h2>Your first take is one button away.</h2>
          <p>
            Open the Studio, choose a voice, write a few lines and press Generate. When a take finishes it is
            saved here with its script and settings.
          </p>
          <button type="button" className="btn btn--accent" onClick={() => navigate("studio")}>
            <AudioLines size={17} aria-hidden="true" /> Open Studio
          </button>
          <span className="empty-library__note">
            <ShieldCheck size={13} aria-hidden="true" /> WAV files include Chatterbox's Perth watermark.
          </span>
        </section>
      ) : (
        <>
          <div className="library-toolbar">
            <div className="filter-bar" role="tablist" aria-label="Filter recordings">
              {FILTERS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={filter === item.id}
                  className={cls("filter-tab", filter === item.id && "is-active")}
                  onClick={() => setFilter(item.id)}
                >
                  {item.label}
                  <span className="filter-tab__count">{counts[item.id]}</span>
                </button>
              ))}
            </div>
            <div className="library-tools">
              <label className="search-field">
                <Search size={15} aria-hidden="true" />
                <input
                  type="search"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="Search scripts and voices"
                  aria-label="Search recordings"
                />
              </label>
              {voiceOptions.length > 1 && (
                <div className="select-wrap library-voice-filter">
                  <select
                    value={voiceFilter}
                    onChange={(event) => setVoiceFilter(event.target.value)}
                    aria-label="Filter by voice"
                  >
                    <option value="all">All voices</option>
                    {voiceOptions.map((name) => (
                      <option key={name} value={name}>
                        {name}
                      </option>
                    ))}
                  </select>
                  <ChevronDown size={15} aria-hidden="true" />
                </div>
              )}
            </div>
          </div>

          {visible.length === 0 ? (
            <div className="card empty-filter">
              <strong>{hasNarrowing ? "No recordings match your search." : "Nothing in this view."}</strong>
              <p>
                {hasNarrowing
                  ? "Try another word or voice, or clear the search to see every take."
                  : "Try another filter to see your other recordings."}
              </p>
              <button
                type="button"
                className="btn btn--outline btn--small"
                onClick={() => {
                  if (hasNarrowing) {
                    setQuery("");
                    setVoiceFilter("all");
                  }
                  setFilter("all");
                }}
              >
                {hasNarrowing ? "Clear search" : "Show all"}
              </button>
            </div>
          ) : (
            <div className="recording-list">
              {displayed.map((generation, index) => {
                const active = isActive(generation);
                const elapsed = formatElapsed(generation.elapsed_s);
                return (
                  <article
                    key={generation.id}
                    className={cls("card recording-card", active && "is-active")}
                    style={{ animationDelay: `${Math.min(index, 8) * 45}ms` }}
                  >
                    <div className="recording-card__main">
                      <div className="recording-card__head">
                        <span className="avatar avatar--sm" aria-hidden="true">
                          {initials(generation.voice_name)}
                        </span>
                        <div className="recording-card__title">
                          <h2 title={generation.text}>{truncate(generation.text, 150)}</h2>
                          <p>
                            {generation.voice_name}
                            <span>·</span>
                            {engineLabel(system, generation.engine)}
                            {generation.language !== "en" && (
                              <>
                                <span>·</span>
                                {languageName(system, generation.language)}
                              </>
                            )}
                            <span>·</span>
                            {formatDate(generation.created_at)}
                          </p>
                        </div>
                      </div>

                      {generation.status === "done" && generation.audio_url ? (
                        <div className="recording-card__audio">
                          <AudioPlayer
                            src={generation.audio_url}
                            peaks={generation.waveform}
                            duration={generation.duration_s}
                            compact
                            tone="accent"
                          />
                        </div>
                      ) : active ? (
                        <div className="recording-progress" role="status" aria-live="polite">
                          <div className="recording-progress__top">
                            <span>
                              <Loader2 size={14} className="spin" aria-hidden="true" />
                              {generation.stage}
                            </span>
                            <strong>{Math.round(generation.progress)}%</strong>
                          </div>
                          <div className="progress-track" aria-hidden="true">
                            <span style={{ width: `${Math.max(2, generation.progress)}%` }} />
                          </div>
                        </div>
                      ) : (
                        <div
                          className={cls(
                            "recording-problem",
                            generation.status === "failed" && "is-error",
                          )}
                          role={generation.status === "failed" ? "alert" : undefined}
                        >
                          {generation.status === "failed" ? (
                            <AlertCircle size={16} aria-hidden="true" />
                          ) : (
                            <AlertTriangle size={16} aria-hidden="true" />
                          )}
                          <span>
                            {generation.status === "failed"
                              ? generation.error ?? "Generation failed."
                              : "Cancelled before the audio was finished."}
                          </span>
                        </div>
                      )}
                    </div>

                    <div className="recording-card__side">
                      <div className="recording-meta">
                        {generation.status === "done" && (
                          <>
                            <span className="meta-chip">{formatSeconds(generation.duration_s)}</span>
                            <span className="meta-chip">
                              {generation.total_chunks > 1 ? `${generation.total_chunks} parts` : "1 part"}
                            </span>
                            {elapsed && <span className="meta-chip">rendered in {elapsed}</span>}
                          </>
                        )}
                        {active && (
                          <span className="state-pill state-pill--busy">
                            <Loader2 size={13} className="spin" aria-hidden="true" /> Rendering
                          </span>
                        )}
                        {generation.status === "failed" && (
                          <span className="state-pill state-pill--error">Failed</span>
                        )}
                        {generation.status === "cancelled" && (
                          <span className="state-pill">Cancelled</span>
                        )}
                      </div>

                      <div className="recording-actions">
                        {generation.status === "done" && generation.audio_url && (
                          <a
                            className="btn btn--dark btn--small"
                            href={`${generation.audio_url}?download=1`}
                            download
                          >
                            <Download size={14} aria-hidden="true" /> WAV
                          </a>
                        )}
                        {generation.status === "done" && (
                          <button
                            type="button"
                            className="btn btn--outline btn--small"
                            onClick={() => onReuse(generation)}
                          >
                            <RotateCcw size={14} aria-hidden="true" /> Reuse
                          </button>
                        )}
                        {!active && generation.status !== "done" && (
                          <button
                            type="button"
                            className="btn btn--dark btn--small"
                            onClick={() => onReuse(generation)}
                          >
                            <RotateCcw size={14} aria-hidden="true" /> Open in Studio
                          </button>
                        )}
                        {active && (
                          <button
                            type="button"
                            className="btn btn--ghost btn--small"
                            onClick={() => void handleCancel(generation)}
                            disabled={cancellingId === generation.id}
                          >
                            {cancellingId === generation.id ? (
                              <Loader2 size={13} className="spin" aria-hidden="true" />
                            ) : (
                              <Square size={11} fill="currentColor" aria-hidden="true" />
                            )}
                            Cancel
                          </button>
                        )}
                        {!active && (
                          <button
                            type="button"
                            className="icon-btn icon-btn--soft"
                            onClick={() => setPendingDelete(generation)}
                            aria-label={`Delete recording: ${truncate(generation.text, 36)}`}
                            title="Delete recording"
                          >
                            <Trash2 size={16} aria-hidden="true" />
                          </button>
                        )}
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          )}

          {hiddenCount > 0 && (
            <div className="library-more">
              <span>
                Showing {displayed.length.toLocaleString()} of {visible.length.toLocaleString()}
                {hasNarrowing ? " matching " : " "}takes
              </span>
              <button
                type="button"
                className="btn btn--outline"
                onClick={() => setShown((current) => current + PAGE_SIZE)}
              >
                Load {Math.min(PAGE_SIZE, hiddenCount)} more
              </button>
            </div>
          )}

          <p className="page-footnote">
            <CheckCircle2 size={14} aria-hidden="true" />
            Audio is stored locally in your data folder. Deleting a take here removes its WAV from disk.
          </p>
        </>
      )}

      <ConfirmDialog
        open={Boolean(pendingDelete)}
        title="Delete this recording?"
        message="The WAV file will be removed from this computer. This cannot be undone."
        confirmLabel="Delete recording"
        busy={deleting}
        onConfirm={() => void handleDelete()}
        onCancel={() => {
          if (!deleting) setPendingDelete(null);
        }}
      />
    </div>
  );
}
