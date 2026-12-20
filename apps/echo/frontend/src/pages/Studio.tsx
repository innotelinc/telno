import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  AudioLines,
  Check,
  CheckCircle2,
  ChevronDown,
  FileAudio,
  Fingerprint,
  Globe2,
  Info,
  Loader2,
  Lock,
  Plus,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Square,
  Zap,
  type LucideIcon,
} from "lucide-react";
import { api, errorMessage } from "../api";
import { AudioPlayer } from "../components/AudioPlayer";
import { RangeControl } from "../components/RangeControl";
import { Waveform } from "../components/Waveform";
import {
  DEFAULT_SETTINGS,
  EVENT_TAGS,
  SAMPLE_SCRIPTS,
  STUDIO_STORAGE_KEY,
  engineLabel,
  findVoice,
  isEngineId,
  languageName,
  normalizeSettings,
  recommendedEngine,
  wordCount,
} from "../lib/constants";
import { charCountLabel, cls, formatDate, formatSeconds, initials, qualityTone, truncate } from "../lib/format";
import type {
  EngineId,
  Generation,
  GenerationSettings,
  RouteName,
  StudioPrefill,
  SystemInfo,
  ToastTone,
  Voice,
} from "../types";

interface StudioProps {
  system: SystemInfo;
  voices: Voice[];
  voiceId: string | null;
  onVoiceChange: (voiceId: string) => void;
  onAddVoice: () => void;
  onGenerationsChanged: () => Promise<unknown> | void;
  notify: (message: string, tone?: ToastTone) => void;
  prefill: StudioPrefill | null;
  navigate: (route: RouteName) => void;
}

interface InitialDraft {
  text: string;
  engine: EngineId;
  language: string;
  settings: GenerationSettings;
  lastJobId: string | null;
}

const ENGINE_ICONS: Record<EngineId, LucideIcon> = {
  nano: Zap,
  turbo: Sparkles,
  multilingual: Globe2,
};

function readInitialDraft(system: SystemInfo): InitialDraft {
  let text = "";
  let engine: EngineId = recommendedEngine(system);
  let language = "en";
  let settings: GenerationSettings = { ...DEFAULT_SETTINGS };
  let lastJobId: string | null = null;

  try {
    const raw = window.localStorage.getItem(STUDIO_STORAGE_KEY);
    if (raw) {
      const saved = JSON.parse(raw) as Record<string, unknown>;
      if (typeof saved.text === "string") text = saved.text.slice(0, 5_000);
      if (isEngineId(saved.engine) && system.engines.some((item) => item.id === saved.engine)) {
        engine = saved.engine;
      }
      if (typeof saved.language === "string" && system.languages.some((item) => item.code === saved.language)) {
        language = saved.language;
      }
      settings = normalizeSettings(saved.settings);
      if (typeof saved.lastJobId === "string") lastJobId = saved.lastJobId;
    }
  } catch {
    // A damaged local draft should never block the studio.
  }

  if (engine !== "multilingual") language = "en";
  return { text, engine, language, settings, lastJobId };
}

function formatElapsed(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) return "";
  if (seconds < 60) return `${Math.max(1, Math.round(seconds))}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  return `${minutes}m ${rest}s`;
}

export function Studio({
  system,
  voices,
  voiceId,
  onVoiceChange,
  onAddVoice,
  onGenerationsChanged,
  notify,
  prefill,
  navigate,
}: StudioProps) {
  const initialRef = useRef<InitialDraft | null>(null);
  if (initialRef.current === null) initialRef.current = readInitialDraft(system);
  const initial = initialRef.current;

  const maxChars = system.limits.max_text_chars;
  const [text, setText] = useState(initial.text);
  const [engine, setEngine] = useState<EngineId>(initial.engine);
  const [language, setLanguage] = useState(initial.language);
  const [settings, setSettings] = useState<GenerationSettings>(initial.settings);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [activeJob, setActiveJob] = useState<Generation | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const outputRef = useRef<HTMLElement | null>(null);
  const lastPrefillRef = useRef<number | null>(null);
  const skipLastJobRef = useRef(Boolean(prefill));

  const voice = findVoice(voices, voiceId);
  const currentEngine = system.engines.find((item) => item.id === engine) ?? null;
  const isBusy = activeJob?.status === "queued" || activeJob?.status === "running";
  const isDone = activeJob?.status === "done";
  const isFailed = activeJob?.status === "failed";
  const isCancelled = activeJob?.status === "cancelled";
  const supportsTags = engine !== "multilingual";
  const languageOptions = useMemo(
    () => [...system.languages].sort((a, b) => a.name.localeCompare(b.name)),
    [system.languages],
  );

  // Restore the last job so a refresh or page change never loses a render.
  useEffect(() => {
    if (skipLastJobRef.current) return undefined;
    const id = initialRef.current?.lastJobId;
    if (!id) return undefined;
    let alive = true;
    api
      .generation(id)
      .then((job) => {
        if (alive) setActiveJob(job);
      })
      .catch(() => {
        if (alive) setActiveJob(null);
      });
    return () => {
      alive = false;
    };
  }, []);

  // Apply a "reuse settings" handoff from the Library.
  useEffect(() => {
    if (!prefill || lastPrefillRef.current === prefill.nonce) return;
    lastPrefillRef.current = prefill.nonce;
    setText(prefill.text);
    setEngine(prefill.engine);
    setLanguage(prefill.engine === "multilingual" ? prefill.language : "en");
    setSettings(normalizeSettings({ ...DEFAULT_SETTINGS, ...prefill.settings }));
    setAdvancedOpen(false);
    setActiveJob(null);
    if (prefill.voiceId) onVoiceChange(prefill.voiceId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefill]);

  // Keep the working draft across navigation and reloads.
  useEffect(() => {
    const payload = {
      text,
      engine,
      language,
      settings,
      lastJobId: activeJob?.id ?? null,
    };
    try {
      window.localStorage.setItem(STUDIO_STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // Storage can be full or disabled; the studio still works.
    }
  }, [text, engine, language, settings, activeJob?.id]);

  // Poll the active job until it finishes.
  useEffect(() => {
    const job = activeJob;
    if (!job || (job.status !== "queued" && job.status !== "running")) return undefined;
    let alive = true;
    let inFlight = false;
    const jobId = job.id;

    const tick = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const fresh = await api.generation(jobId);
        if (!alive) return;
        setActiveJob(fresh);
        if (fresh.status === "done") {
          void onGenerationsChanged();
          notify("Your recording is ready.", "success");
        } else if (fresh.status === "failed") {
          void onGenerationsChanged();
          notify(fresh.error ?? "The recording failed.", "error");
        }
      } catch {
        // A single missed poll is harmless; the next tick tries again.
      } finally {
        inFlight = false;
      }
    };

    // Browsers slow down timers in hidden tabs. Catch up as soon as the tab returns.
    const handleVisibility = () => {
      if (!document.hidden) void tick();
    };
    document.addEventListener("visibilitychange", handleVisibility);

    const timer = window.setInterval(() => void tick(), 900);
    return () => {
      alive = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [activeJob?.id, activeJob?.status, notify, onGenerationsChanged]);

  const chooseEngine = (next: EngineId) => {
    if (next === engine) return;
    setEngine(next);
    if (next !== "multilingual") setLanguage("en");
  };

  const insertTag = (tag: string) => {
    const area = textareaRef.current;
    const start = area?.selectionStart ?? text.length;
    const end = area?.selectionEnd ?? text.length;
    const needsBefore = start > 0 && !/\s/.test(text[start - 1]);
    const needsAfter = end < text.length && !/\s/.test(text[end]);
    const insertion = `${needsBefore ? " " : ""}${tag}${needsAfter ? " " : ""}`;
    const nextText = text.slice(0, start) + insertion + text.slice(end);
    if (nextText.length > maxChars) {
      notify("There is no room for that tag. Shorten the script first.", "info");
      return;
    }
    setText(nextText);
    window.requestAnimationFrame(() => {
      const active = textareaRef.current;
      if (!active) return;
      const cursor = start + insertion.length;
      active.focus();
      active.setSelectionRange(cursor, cursor);
    });
  };

  const applySample = (sample: string) => {
    setText(sample.slice(0, maxChars));
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const handleGenerate = async () => {
    const trimmed = text.trim();
    if (!voice) {
      onAddVoice();
      return;
    }
    if (!trimmed) {
      notify("Write a few words to speak first.", "info");
      textareaRef.current?.focus();
      return;
    }
    if (trimmed.length > maxChars) {
      notify(`Shorten the script to ${maxChars.toLocaleString()} characters or less.`, "error");
      return;
    }

    setSubmitting(true);
    try {
      const job = await api.createGeneration({
        voice_id: voice.id,
        engine,
        text: trimmed,
        language: engine === "multilingual" ? language : "en",
        settings: { ...settings, seed: settings.seed && settings.seed > 0 ? settings.seed : null },
      });
      setActiveJob(job);
      void onGenerationsChanged();
      window.setTimeout(() => {
        outputRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }, 80);
    } catch (error) {
      notify(errorMessage(error), "error");
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancel = async () => {
    if (!activeJob) return;
    try {
      const job = await api.cancelGeneration(activeJob.id);
      setActiveJob(job);
      void onGenerationsChanged();
      if (job.status === "done") {
        notify("This take finished before the cancel arrived.", "info");
      } else {
        notify("Recording cancelled.", "info");
      }
    } catch (error) {
      notify(errorMessage(error), "error");
    }
  };

  let engineNote = "";
  if (currentEngine && !currentEngine.recommended && system.device === "cpu") {
    engineNote = "This model is slow on CPU and needs extra memory. Nano is the best fit on this computer.";
  } else if (currentEngine && !currentEngine.cached && !currentEngine.loaded && !currentEngine.preparing) {
    engineNote =
      engine === "multilingual"
        ? "First use downloads the Multilingual V3 model. Rendering can take several minutes per part on CPU."
        : "First use downloads the model to this computer. Keep this page open while it loads.";
  }

  const seedValue = settings.seed ?? "";
  const count = text.length;

  return (
    <div className="studio-page">
      <header className="page-head studio-head">
        <div className="page-head__copy">
          <span className="eyebrow">Voice cloning studio</span>
          <h1>
            Give your words <em>a voice.</em>
          </h1>
          <p className="page-lede">
            Clone a voice you own or have permission to use. Write a script, pick a reference, and render a
            watermarked WAV without sending your audio anywhere.
          </p>
          <div className="head-notes" aria-label="Studio facts">
            <span>
              <Lock size={14} aria-hidden="true" /> Runs on this computer
            </span>
            <span>
              <ShieldCheck size={14} aria-hidden="true" /> Consent checked
            </span>
            <span>
              <FileAudio size={14} aria-hidden="true" /> Watermarked WAV
            </span>
          </div>
        </div>
        <div className="head-wave" aria-hidden="true">
          <Waveform peaks={undefined} bars={58} height={92} variant="accent" className="head-wave__shape" />
          <span className="head-wave__label">24 kHz · mono · WAV</span>
        </div>
      </header>

      <div className="studio-grid">
        <div className="studio-main">
          <section className="card script-card" aria-labelledby="script-title">
            <div className="card-head">
              <div>
                <span className="card-kicker">Script</span>
                <h2 id="script-title">What should it say?</h2>
              </div>
              {supportsTags && (
                <div className="sample-row" aria-label="Sample scripts">
                  <span className="sample-row__label">Try</span>
                  {SAMPLE_SCRIPTS.map((sample) => (
                    <button
                      key={sample.title}
                      type="button"
                      className="chip chip--ghost"
                      onClick={() => applySample(sample.text)}
                      disabled={isBusy}
                    >
                      {sample.title}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <textarea
              ref={textareaRef}
              className="script-input"
              value={text}
              onChange={(event) => setText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                  event.preventDefault();
                  if (!isBusy && !submitting) void handleGenerate();
                }
              }}
              maxLength={maxChars}
              rows={7}
              spellCheck
              aria-labelledby="script-title"
              aria-describedby="script-help"
              placeholder="Type or paste your script here. Write like you speak — short sentences and clear punctuation give a steadier read."
              disabled={false}
            />

            <div className="script-meta">
              <span id="script-help" className="script-meta__help">
                {wordCount(text).toLocaleString()} words · Long scripts split at sentence breaks and stitch back
                into one file · Ctrl/⌘ + Enter generates.
              </span>
              <span className={cls("script-count", count > maxChars * 0.92 && "is-near")}>
                {charCountLabel(count, maxChars)}
              </span>
            </div>

            {supportsTags ? (
              <div className="tag-row">
                <span className="tag-row__label">
                  <Sparkles size={14} aria-hidden="true" />
                  Sound tags
                </span>
                <div className="tag-row__chips">
                  {EVENT_TAGS.map((tag) => (
                    <button
                      key={tag}
                      type="button"
                      className="tag-chip"
                      onClick={() => insertTag(tag)}
                      title={`Insert ${tag} at the cursor`}
                    >
                      {tag}
                    </button>
                  ))}
                </div>
                <span className="tag-row__hint">Click to insert at the cursor</span>
              </div>
            ) : (
              <div className="tag-row tag-row--note">
                <Info size={14} aria-hidden="true" />
                <span>Sound tags are only for Nano and Turbo. Multilingual V3 reads the words as written.</span>
              </div>
            )}
          </section>

          <section className="card output-card" aria-labelledby="output-title" ref={outputRef}>
            <div className="card-head card-head--output">
              <div>
                <span className="card-kicker">Output</span>
                <h2 id="output-title">
                  {isBusy ? "Rendering your take" : isDone ? "Latest take" : isFailed ? "Take failed" : "Your recording"}
                </h2>
              </div>
              {activeJob && (
                <span className="output-time">
                  {activeJob.created_at ? `Started ${formatDate(activeJob.created_at)}` : ""}
                </span>
              )}
            </div>

            {!activeJob && (
              <div className="output-empty">
                <div className="output-empty__wave">
                  <Waveform peaks={undefined} bars={84} height={78} variant="muted" />
                </div>
                <h3>Your next recording lands here.</h3>
                <p>
                  Pick a voice, write a script and press Generate. Long text becomes one stitched WAV, saved to
                  your Library automatically.
                </p>
                <div className="feature-chips">
                  <span>
                    <CheckCircle2 size={14} aria-hidden="true" /> Consent checked
                  </span>
                  <span>
                    <CheckCircle2 size={14} aria-hidden="true" /> Stays local
                  </span>
                  <span>
                    <CheckCircle2 size={14} aria-hidden="true" /> Watermark included
                  </span>
                </div>
              </div>
            )}

            {isBusy && activeJob && (
              <div className="output-progress" role="status" aria-live="polite">
                <div className="output-progress__head">
                  <div>
                    <span className="status-line">
                      <Loader2 size={14} className="spin" aria-hidden="true" />
                      {activeJob.status === "queued" ? "Waiting for the engine" : "Rendering your voice"}
                    </span>
                    <h3>{truncate(activeJob.text, 66)}</h3>
                  </div>
                  <span className="progress-number">{Math.round(activeJob.progress)}%</span>
                </div>

                <div className="progress-wave">
                  <Waveform
                    peaks={undefined}
                    progress={activeJob.progress / 100}
                    bars={96}
                    height={74}
                    variant="accent"
                    animated
                    ariaLabel="Rendering progress"
                  />
                </div>

                <div className="progress-track" aria-hidden="true">
                  <span style={{ width: `${Math.max(2, activeJob.progress)}%` }} />
                </div>

                <div className="output-progress__foot">
                  <div>
                    <strong>{activeJob.stage}</strong>
                    <span>
                      {activeJob.total_chunks > 0
                        ? `${activeJob.completed_chunks} of ${activeJob.total_chunks} parts done. Rendering continues if you leave this page.`
                        : "The first run downloads the model and can take a few minutes. Rendering continues if you leave this page."}
                    </span>
                  </div>
                  <button type="button" className="btn btn--ghost btn--small" onClick={() => void handleCancel()}>
                    <Square size={12} fill="currentColor" aria-hidden="true" />
                    Cancel
                  </button>
                </div>
              </div>
            )}

            {isDone && activeJob && activeJob.audio_url && (
              <div className="output-ready">
                <div className="output-ready__head">
                  <div>
                    <span className="status-line status-line--good">
                      <CheckCircle2 size={15} aria-hidden="true" />
                      Recording ready
                    </span>
                    <h3>{truncate(activeJob.text, 72)}</h3>
                  </div>
                  <a
                    className="btn btn--dark btn--small"
                    href={`${activeJob.audio_url}?download=1`}
                    download
                  >
                    <FileAudio size={15} aria-hidden="true" />
                    Download WAV
                  </a>
                </div>

                <AudioPlayer
                  src={activeJob.audio_url}
                  peaks={activeJob.waveform}
                  duration={activeJob.duration_s}
                  tone="accent"
                  className="output-player"
                />

                <div className="output-meta">
                  <span className="meta-chip meta-chip--strong">{engineLabel(system, activeJob.engine)}</span>
                  <span className="meta-chip">{activeJob.voice_name}</span>
                  {activeJob.language !== "en" && (
                    <span className="meta-chip">{languageName(system, activeJob.language)}</span>
                  )}
                  <span className="meta-chip">{formatSeconds(activeJob.duration_s)}</span>
                  <span className="meta-chip">
                    {activeJob.total_chunks > 1 ? `${activeJob.total_chunks} parts` : "1 part"}
                  </span>
                  <span className="meta-chip">seed {activeJob.seed}</span>
                  {activeJob.elapsed_s !== null && (
                    <span className="meta-chip">rendered in {formatElapsed(activeJob.elapsed_s)}</span>
                  )}
                </div>

                <div className="output-foot">
                  <p>
                    <ShieldCheck size={14} aria-hidden="true" />
                    Includes Chatterbox's Perth watermark. Saved to Library automatically.
                  </p>
                  <button type="button" className="text-btn" onClick={() => navigate("library")}>
                    Open Library <ArrowUpRight size={14} aria-hidden="true" />
                  </button>
                </div>
              </div>
            )}

            {isFailed && activeJob && (
              <div className="output-state output-state--error" role="alert">
                <span className="output-state__icon" aria-hidden="true">
                  <AlertTriangle size={24} />
                </span>
                <div>
                  <span className="status-line status-line--error">Take not finished</span>
                  <h3>We could not render this recording.</h3>
                  <p>{activeJob.error ?? "The engine stopped before the audio was ready."}</p>
                  <div className="output-state__actions">
                    <button
                      type="button"
                      className="btn btn--dark btn--small"
                      onClick={() => void handleGenerate()}
                      disabled={!voice || isBusy || submitting}
                    >
                      Try again
                    </button>
                    <button type="button" className="btn btn--ghost btn--small" onClick={() => navigate("system")}>
                      Check System
                    </button>
                  </div>
                </div>
              </div>
            )}

            {isCancelled && activeJob && (
              <div className="output-state output-state--quiet">
                <span className="output-state__icon" aria-hidden="true">
                  <Square size={20} />
                </span>
                <div>
                  <span className="status-line">Recording cancelled</span>
                  <h3>Stopped before the audio was finished.</h3>
                  <p>Your script and settings are still here. Press Generate voice to start a new take.</p>
                </div>
              </div>
            )}
          </section>
        </div>

        <aside className="studio-rail" aria-label="Voice and engine settings">
          <section className="card rail-card" aria-labelledby="voice-card-title">
            <div className="rail-head">
              <h2 id="voice-card-title" className="card-kicker">
                Voice
              </h2>
              {voices.length > 0 && (
                <button type="button" className="text-btn text-btn--small" onClick={onAddVoice}>
                  <Plus size={13} aria-hidden="true" /> Add another
                </button>
              )}
            </div>

            {voice ? (
              <div className="voice-current">
                <div className="voice-current__top">
                  <span className="avatar" aria-hidden="true">
                    {initials(voice.name)}
                  </span>
                  <div className="voice-current__name">
                    <strong>{voice.name}</strong>
                    <span>{voice.description || `${formatSeconds(voice.duration_s)} reference clip`}</span>
                  </div>
                  <span className={`quality-pill quality-pill--${qualityTone(voice.quality_score)}`}>
                    {voice.quality_score}
                  </span>
                </div>

                <AudioPlayer
                  src={voice.preview_url}
                  peaks={voice.waveform}
                  duration={voice.duration_s}
                  compact
                  tone="accent"
                />
                <span className="player-caption">Reference clip · cleaned &amp; converted</span>

                {voices.length > 1 && (
                  <div className="select-wrap voice-select-wrap">
                    <select
                      className="voice-select"
                      value={voice.id}
                      onChange={(event) => onVoiceChange(event.target.value)}
                      aria-label="Switch voice profile"
                    >
                      {voices.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.name} · {item.quality_score}
                        </option>
                      ))}
                    </select>
                    <ChevronDown size={15} aria-hidden="true" />
                  </div>
                )}

                <div className="voice-current__meta">
                  <span>
                    <CheckCircle2 size={13} aria-hidden="true" /> {voice.quality_label} reference
                  </span>
                  <span>{formatSeconds(voice.duration_s)}</span>
                  <span>First 15s used</span>
                </div>
              </div>
            ) : (
              <div className="empty-voice">
                <span className="empty-voice__icon" aria-hidden="true">
                  <Fingerprint size={22} />
                </span>
                <strong>No voice profile yet</strong>
                <p>Add 8–12 seconds of clear speech. We check the quality before saving it.</p>
                <button type="button" className="btn btn--accent btn--small" onClick={onAddVoice}>
                  <Plus size={15} aria-hidden="true" /> Add a voice
                </button>
              </div>
            )}
          </section>

          <section className="card rail-card" aria-labelledby="engine-card-title">
            <div className="rail-head">
              <h2 id="engine-card-title" className="card-kicker">
                Engine
              </h2>
              <span className="rail-note">
                {system.device_label}
                {system.hardware.cores > 0 ? ` · ${system.hardware.cores} cores` : ""}
              </span>
            </div>

            <div className="engine-list" role="radiogroup" aria-label="Voice engine">
              {system.engines.map((item) => {
                const Icon = ENGINE_ICONS[item.id];
                const selected = engine === item.id;
                const status = item.loaded
                  ? "Loaded"
                  : item.preparing
                    ? "Preparing…"
                    : item.cached
                      ? "Downloaded"
                      : "First use downloads";
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    className={cls("engine-option", selected && "is-active")}
                    onClick={() => chooseEngine(item.id)}
                  >
                    <span className="engine-option__icon" aria-hidden="true">
                      <Icon size={18} />
                    </span>
                    <span className="engine-option__body">
                      <span className="engine-option__title">
                        {item.label}
                        {item.recommended && <span className="mini-tag">Best fit</span>}
                      </span>
                      <span className="engine-option__desc">
                        {item.tagline} · {item.language_label} · {status}
                      </span>
                    </span>
                    <span className="engine-radio" aria-hidden="true" />
                  </button>
                );
              })}
            </div>

            {currentEngine && <p className="engine-description">{currentEngine.description}</p>}

            {engine === "multilingual" && (
              <label className="field field--compact language-field">
                <span className="field__label">Spoken language</span>
                <div className="select-wrap">
                  <select
                    value={language}
                    onChange={(event) => setLanguage(event.target.value)}
                    aria-label="Spoken language"
                  >
                    {languageOptions.map((item) => (
                      <option key={item.code} value={item.code}>
                        {item.name}
                      </option>
                    ))}
                  </select>
                  <ChevronDown size={15} aria-hidden="true" />
                </div>
              </label>
            )}

            {engineNote && (
              <div className="engine-note">
                <Info size={14} aria-hidden="true" />
                <span>{engineNote}</span>
              </div>
            )}

            {system.preparing_engine && (
              <div className="engine-note engine-note--busy">
                <Loader2 size={14} className="spin" aria-hidden="true" />
                <span>
                  Preparing {system.engines.find((item) => item.id === system.preparing_engine)?.short ?? "model"} in
                  the background. You can keep editing.
                </span>
              </div>
            )}
          </section>

          <section className="card rail-card delivery-card" aria-labelledby="delivery-card-title">
            <div className="rail-head">
              <h2 id="delivery-card-title" className="card-kicker">
                Delivery
              </h2>
              <span className="rail-note">Fine-tune the read</span>
            </div>

            <div className="delivery-controls">
              {engine === "multilingual" ? (
                <>
                  <RangeControl
                    label="Expression (exaggeration)"
                    value={settings.exaggeration}
                    min={0.25}
                    max={1.5}
                    step={0.05}
                    format={(value) => value.toFixed(2)}
                    onChange={(value) => setSettings((prev) => ({ ...prev, exaggeration: value }))}
                    hint="0.5 is neutral. High values can sound unstable."
                  />
                  <RangeControl
                    label="Pace / guidance (CFG)"
                    value={settings.cfg_weight}
                    min={0}
                    max={1}
                    step={0.05}
                    format={(value) => value.toFixed(2)}
                    onChange={(value) => setSettings((prev) => ({ ...prev, cfg_weight: value }))}
                    hint="Lower is calmer. Set 0 for cross-language cloning."
                  />
                </>
              ) : (
                <RangeControl
                  label="Variation (temperature)"
                  value={settings.temperature}
                  min={0.3}
                  max={1.3}
                  step={0.05}
                  format={(value) => value.toFixed(2)}
                  onChange={(value) => setSettings((prev) => ({ ...prev, temperature: value }))}
                  hint="Higher adds vocal variety. 0.8 is balanced."
                />
              )}
            </div>

            <button
              type="button"
              className="advanced-toggle"
              aria-expanded={advancedOpen}
              onClick={() => setAdvancedOpen((value) => !value)}
            >
              <span>
                <SlidersHorizontal size={15} aria-hidden="true" /> Fine tuning
              </span>
              <ChevronDown size={15} className={cls("chevron", advancedOpen && "is-open")} aria-hidden="true" />
            </button>

            {advancedOpen && (
              <div className="advanced-panel">
                {engine === "multilingual" && (
                  <RangeControl
                    label="Variation (temperature)"
                    value={settings.temperature}
                    min={0.3}
                    max={1.3}
                    step={0.05}
                    format={(value) => value.toFixed(2)}
                    onChange={(value) => setSettings((prev) => ({ ...prev, temperature: value }))}
                    hint="Higher adds vocal variety. 0.8 is balanced."
                  />
                )}
                <RangeControl
                  label="Top P"
                  value={settings.top_p}
                  min={0.5}
                  max={1}
                  step={0.01}
                  format={(value) => value.toFixed(2)}
                  onChange={(value) => setSettings((prev) => ({ ...prev, top_p: value }))}
                  hint="Controls how wide the voice can vary. 0.95 is a safe default."
                />
                {engine === "multilingual" ? (
                  <RangeControl
                    label="Min P"
                    value={settings.min_p}
                    min={0}
                    max={0.3}
                    step={0.01}
                    format={(value) => value.toFixed(2)}
                    onChange={(value) => setSettings((prev) => ({ ...prev, min_p: value }))}
                    hint="Filters unlikely sounds. 0.05 is a gentle default."
                  />
                ) : (
                  <RangeControl
                    label="Top K"
                    value={settings.top_k}
                    min={0}
                    max={2000}
                    step={10}
                    format={(value) => String(Math.round(value))}
                    onChange={(value) => setSettings((prev) => ({ ...prev, top_k: Math.round(value) }))}
                    hint="Lower keeps the read tighter. 1000 is the default."
                  />
                )}
                <RangeControl
                  label="Repetition penalty"
                  value={settings.repetition_penalty}
                  min={1}
                  max={2}
                  step={0.05}
                  format={(value) => value.toFixed(2)}
                  onChange={(value) => setSettings((prev) => ({ ...prev, repetition_penalty: value }))}
                  hint="Higher helps avoid repeated sounds and loops."
                />

                <div className="seed-row">
                  <label className="field field--compact">
                    <span className="field__label">
                      Seed <em>Optional</em>
                    </span>
                    <input
                      type="number"
                      inputMode="numeric"
                      min={1}
                      max={2147483646}
                      step={1}
                      placeholder="Random each time"
                      value={seedValue}
                      onChange={(event) => {
                        const raw = event.target.value;
                        const parsed = Number.parseInt(raw, 10);
                        setSettings((prev) => ({
                          ...prev,
                          seed: raw === "" || !Number.isFinite(parsed) || parsed <= 0 ? null : Math.min(2147483646, parsed),
                        }));
                      }}
                    />
                  </label>
                  {settings.seed !== null && (
                    <button
                      type="button"
                      className="text-btn text-btn--small"
                      onClick={() => setSettings((prev) => ({ ...prev, seed: null }))}
                    >
                      Make random
                    </button>
                  )}
                </div>

                {engine !== "multilingual" && (
                  <label className="check-row">
                    <input
                      type="checkbox"
                      checked={settings.norm_loudness}
                      onChange={(event) =>
                        setSettings((prev) => ({ ...prev, norm_loudness: event.target.checked }))
                      }
                    />
                    <span className="check-box" aria-hidden="true">
                      <Check size={12} strokeWidth={3} />
                    </span>
                    <span>
                      <strong>Normalize reference loudness</strong>
                      <em>Matches the reference to −27 LUFS before cloning.</em>
                    </span>
                  </label>
                )}
              </div>
            )}

            <div className="generate-block">
              <button
                type="button"
                className="btn btn--generate btn--wide"
                onClick={() => {
                  if (!voice) {
                    onAddVoice();
                    return;
                  }
                  void handleGenerate();
                }}
                disabled={isBusy || submitting || (Boolean(voice) && text.trim().length === 0)}
              >
                {isBusy || submitting ? (
                  <Loader2 size={18} className="spin" aria-hidden="true" />
                ) : (
                  <AudioLines size={18} aria-hidden="true" />
                )}
                <span>
                  {isBusy
                    ? activeJob?.status === "queued"
                      ? "Queued…"
                      : "Rendering…"
                    : submitting
                      ? "Starting…"
                      : voice
                        ? "Generate voice"
                        : "Add a voice to start"}
                </span>
                {!isBusy && !submitting && voice && text.trim().length > 0 && (
                  <ArrowRight size={18} className="btn__arrow" aria-hidden="true" />
                )}
              </button>
              <p className="generate-hint">
                {voice
                  ? isBusy
                    ? activeJob?.stage ?? "Working…"
                    : `Runs locally on ${system.device_label.toLowerCase()}. ${
                        engine !== "nano" && system.device === "cpu"
                          ? "This engine may be slow here."
                          : `Using ${voice.name}.`
                      }`
                  : "You need a voice profile before generating."}
              </p>
            </div>
          </section>
        </aside>
      </div>
    </div>
  );
}
