import { useMemo, useRef, useState } from "react";
import { AudioLines, Calendar, Clock, Download, Fingerprint, Loader2, Lock, Pencil, Plus, Search, ShieldCheck, Trash2, Upload } from "lucide-react";
import { AudioPlayer } from "../components/AudioPlayer";
import { Waveform } from "../components/Waveform";
import { cls, formatDate, formatSeconds, initials, qualityTone } from "../lib/format";
import type { SystemInfo, Voice } from "../types";

interface VoicesProps {
  system: SystemInfo;
  voices: Voice[];
  onAdd: () => void;
  onUse: (voiceId: string) => void;
  onEditRequest: (voice: Voice) => void;
  onReplaceRequest: (voice: Voice) => void;
  onExportRequest: (voice: Voice) => void;
  onDeleteRequest: (voice: Voice) => void;
  onExportLibrary: () => void;
  onImportLibrary: (file: File) => void;
  bulkBusy?: boolean;
}

function consentLabel(type: string): string {
  if (type === "permission") return "Permission noted";
  if (type === "synthetic") return "Synthetic voice";
  return "Own voice";
}

export function Voices({
  system,
  voices,
  onAdd,
  onUse,
  onEditRequest,
  onReplaceRequest,
  onExportRequest,
  onDeleteRequest,
  onExportLibrary,
  onImportLibrary,
  bulkBusy = false,
}: VoicesProps) {
  const importInputRef = useRef<HTMLInputElement | null>(null);
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const visibleVoices = useMemo(() => {
    if (!needle) return voices;
    return voices.filter((voice) =>
      [voice.name, voice.description, voice.consent_note].some((part) =>
        part.toLowerCase().includes(needle),
      ),
    );
  }, [voices, needle]);

  return (
    <div className="voices-page">
      <header className="page-head page-head--split">
        <div className="page-head__copy">
          <span className="eyebrow">Voice library</span>
          <h1>
            Voices you can <em>stand behind.</em>
          </h1>
          <p className="page-lede">
            Each profile holds one cleaned reference clip and a permission note. Preview a voice here, then take
            it into the Studio to read your script.
          </p>
        </div>
        <div className="page-head__actions">
          <button type="button" className="btn btn--outline" onClick={onExportLibrary} disabled={bulkBusy}>
            {bulkBusy ? (
              <Loader2 size={15} className="spin" aria-hidden="true" />
            ) : (
              <Download size={15} aria-hidden="true" />
            )}
            Export all
          </button>
          <button
            type="button"
            className="btn btn--outline"
            onClick={() => importInputRef.current?.click()}
            disabled={bulkBusy}
          >
            <Upload size={15} aria-hidden="true" />
            Import
          </button>
          <input
            ref={importInputRef}
            type="file"
            accept=".json,application/json"
            className="visually-hidden"
            tabIndex={-1}
            aria-hidden="true"
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) onImportLibrary(file);
              event.target.value = "";
            }}
          />
          <button type="button" className="btn btn--accent" onClick={onAdd}>
            <Plus size={17} aria-hidden="true" /> Add a voice
          </button>
        </div>
      </header>

      {voices.length === 0 ? (
        <section className="card empty-library">
          <div className="empty-library__art" aria-hidden="true">
            <Fingerprint size={28} className="empty-library__badge" />
            <Waveform peaks={undefined} bars={58} height={84} variant="muted" />
          </div>
          <span className="eyebrow eyebrow--accent">No voices yet</span>
          <h2>Start with a voice you can use.</h2>
          <p>
            Upload a clip or record 8–12 seconds in a quiet room. Echo checks the duration, noise, loudness
            and clipping before it saves anything.
          </p>
          <button type="button" className="btn btn--accent" onClick={onAdd}>
            <Plus size={17} aria-hidden="true" /> Add your first voice
          </button>
          <span className="empty-library__note">
            <Lock size={13} aria-hidden="true" /> Stored only on this computer. You confirm permission before saving.
          </span>
        </section>
      ) : (
        <>
          <div className="library-summary">
            <span>
              {voices.length} voice {voices.length === 1 ? "profile" : "profiles"}
            </span>
            <span className="library-summary__dot" aria-hidden="true" />
            <span>Cleaned at 24 kHz mono for Chatterbox</span>
            <span className="library-summary__dot" aria-hidden="true" />
            <span>Runs on {system.device_label}</span>
          </div>

          {voices.length > 2 && (
            <div className="voices-toolbar">
              <label className="search-field">
                <Search size={15} aria-hidden="true" />
                <input
                  type="search"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="Search voices by name or notes"
                  aria-label="Search voices"
                />
              </label>
              {needle && (
                <span className="voices-toolbar__count">
                  {visibleVoices.length} of {voices.length} shown
                </span>
              )}
            </div>
          )}

          {visibleVoices.length === 0 ? (
            <div className="card empty-filter">
              <strong>No voices match your search.</strong>
              <p>Try another word, or clear the search to see every voice.</p>
              <button type="button" className="btn btn--outline btn--small" onClick={() => setQuery("")}>
                Clear search
              </button>
            </div>
          ) : (
          <div className="voice-grid">
            {visibleVoices.map((voice, index) => (
              <article
                key={voice.id}
                className="card voice-card"
                style={{ animationDelay: `${Math.min(index, 8) * 55}ms` }}
              >
                <div className="voice-card__top">
                  <span className={`quality-badge quality-badge--${qualityTone(voice.quality_score)}`}>
                    {voice.quality_label} · {voice.quality_score}
                  </span>
                  <div className="voice-card__tools">
                    <button
                      type="button"
                      className="icon-btn icon-btn--soft icon-btn--tool"
                      onClick={() => onEditRequest(voice)}
                      aria-label={`Edit ${voice.name}`}
                      title="Edit voice profile"
                    >
                      <Pencil size={15} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="icon-btn icon-btn--soft icon-btn--tool"
                      onClick={() => onReplaceRequest(voice)}
                      aria-label={`Replace reference clip for ${voice.name}`}
                      title="Replace reference clip"
                    >
                      <Upload size={15} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="icon-btn icon-btn--soft icon-btn--tool"
                      onClick={() => onExportRequest(voice)}
                      aria-label={`Export ${voice.name} for Telno`}
                      title="Export voice for Telno"
                    >
                      <Download size={15} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="icon-btn icon-btn--soft"
                      onClick={() => onDeleteRequest(voice)}
                      aria-label={`Delete ${voice.name}`}
                      title="Delete voice profile"
                    >
                      <Trash2 size={16} aria-hidden="true" />
                    </button>
                  </div>
                </div>

                <div className="voice-card__title">
                  <span className="avatar avatar--lg" aria-hidden="true">
                    {initials(voice.name)}
                  </span>
                  <div>
                    <h2>{voice.name}</h2>
                    <p className={cls(!voice.description && "is-muted")}>
                      {voice.description || "No description added."}
                    </p>
                  </div>
                </div>

                <div className="voice-card__player">
                  <AudioPlayer
                    src={voice.preview_url}
                    peaks={voice.waveform}
                    duration={voice.duration_s}
                    compact
                    tone="accent"
                  />
                  <span className="player-caption">Reference clip · {formatSeconds(voice.duration_s)}</span>
                </div>

                <div className="voice-card__facts">
                  <span title="Cleaned reference duration">
                    <Clock size={13} aria-hidden="true" /> {formatSeconds(voice.duration_s)}
                  </span>
                  <span title={voice.consent_note || "Consent recorded when the profile was saved"}>
                    <ShieldCheck size={13} aria-hidden="true" /> {consentLabel(voice.consent_type)}
                  </span>
                  {voice.has_consent_audio && (
                    <span title="Recorded consent saved beside the reference clip">
                      <AudioLines size={13} aria-hidden="true" /> Consent recording
                    </span>
                  )}
                  <span title={`Added ${voice.created_at}`}>
                    <Calendar size={13} aria-hidden="true" /> {formatDate(voice.created_at)}
                  </span>
                </div>

                <div className="voice-card__actions">
                  <button type="button" className="btn btn--dark btn--small" onClick={() => onUse(voice.id)}>
                    <AudioLines size={15} aria-hidden="true" /> Use in Studio
                  </button>
                  <span className="voice-card__score">
                    Reference score <strong>{voice.quality_score}</strong>/100
                  </span>
                </div>
              </article>
            ))}

            <button type="button" className="card add-voice-card" onClick={onAdd}>
              <span className="add-voice-card__icon" aria-hidden="true">
                <Plus size={22} />
              </span>
              <strong>Add another voice</strong>
              <span>8–12 seconds of clear speech is all it takes.</span>
            </button>
          </div>
          )}

          <p className="page-footnote">
            <ShieldCheck size={14} aria-hidden="true" />
            Edit a profile or replace its reference clip at any time. Deleting a profile removes its reference
            audio from disk. Recordings already made stay in your Library.
          </p>
        </>
      )}
    </div>
  );
}
