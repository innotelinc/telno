import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
} from "react";
import {
  AlertCircle,
  AlertTriangle,
  AudioLines,
  Check,
  CheckCircle2,
  FileAudio,
  Info,
  Loader2,
  Lock,
  Mic,
  Plus,
  RefreshCw,
  ShieldCheck,
  Square,
  Upload,
  X,
} from "lucide-react";
import { api, errorMessage } from "../api";
import { blobToMonoWav, isLikelyAudio } from "../lib/audio";
import { cls, formatTime, qualityTone, scoreColor, titleCase } from "../lib/format";
import type { DraftResult, Voice } from "../types";
import { AudioPlayer } from "./AudioPlayer";
import { Modal } from "./Modal";

type ConsentType = "self" | "permission" | "synthetic";
type SourceKind = "file" | "microphone" | null;

interface AddVoiceModalProps {
  open: boolean;
  onClose: () => void;
  onCreated: (voice: Voice) => void;
  replaceVoice?: Voice | null;
  onReferenceReplaced?: (voice: Voice) => void;
}

const MAX_RECORDING_SECONDS = 30;

const CONSENT_OPTIONS: { id: ConsentType; label: string }[] = [
  { id: "self", label: "My own voice" },
  { id: "permission", label: "Someone else's voice" },
  { id: "synthetic", label: "Synthetic voice" },
];

function deriveName(filename: string): string {
  const base = filename
    .replace(/\.[^.]+$/, "")
    .replace(/[._-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!base) return "New voice";
  return titleCase(base).slice(0, 60);
}

function qualityHeadline(score: number): string {
  if (score >= 85) return "A clean reference.";
  if (score >= 70) return "Solid, with small notes.";
  if (score >= 50) return "Usable, but not ideal.";
  return "This clip may clone poorly.";
}

function consentCopy(type: ConsentType): { label: string; placeholder: string; statement: string } {
  if (type === "permission") {
    return {
      label: "Permission note",
      placeholder: "For example: signed release from Maya, 16 Dec 2026",
      statement: "I have clear permission from this person to clone their voice and generate speech with it.",
    };
  }
  if (type === "synthetic") {
    return {
      label: "Source note",
      placeholder: "For example: synthetic voice from a TTS model",
      statement: "This is a synthetic voice, not a real person's voice, and I have the right to use it.",
    };
  }
  return {
    label: "Consent note",
    placeholder: "For example: my own voice, recorded 16 Dec 2026",
    statement: "This is my own voice, and I agree to its use in this app.",
  };
}

export function AddVoiceModal({
  open,
  onClose,
  onCreated,
  replaceVoice = null,
  onReferenceReplaced,
}: AddVoiceModalProps) {
  const replacing = replaceVoice;
  const isReplace = Boolean(replacing);
  const [sourceLabel, setSourceLabel] = useState("");
  const [sourceKind, setSourceKind] = useState<SourceKind>(null);
  const [wavBlob, setWavBlob] = useState<Blob | null>(null);
  const [sourceDuration, setSourceDuration] = useState<number | null>(null);
  const [converting, setConverting] = useState(false);
  const [recording, setRecording] = useState(false);
  const [recordSeconds, setRecordSeconds] = useState(0);
  const [draft, setDraft] = useState<DraftResult | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [analyzeError, setAnalyzeError] = useState<string | null>(null);
  const [analyzeNonce, setAnalyzeNonce] = useState(0);
  const [sourceError, setSourceError] = useState<string | null>(null);
  const [trimSilence, setTrimSilence] = useState(true);
  const [normalize, setNormalize] = useState(true);
  const [dragging, setDragging] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [consentType, setConsentType] = useState<ConsentType>("self");
  const [consentNote, setConsentNote] = useState("");
  const [consentChecked, setConsentChecked] = useState(false);
  const [consentDraftId, setConsentDraftId] = useState<string | null>(null);
  const [consentAudioName, setConsentAudioName] = useState("");
  const [consentUploading, setConsentUploading] = useState(false);
  const [consentError, setConsentError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const consentInputRef = useRef<HTMLInputElement | null>(null);
  const draftIdRef = useRef<string | null>(null);
  const nameTouchedRef = useRef(false);
  const analyzeSeqRef = useRef(0);
  const convertSeqRef = useRef(0);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const recordChunksRef = useRef<Blob[]>([]);
  const recordTimerRef = useRef<number | null>(null);
  const recordStartRef = useRef(0);

  const stopTracks = () => {
    if (recordTimerRef.current !== null) {
      window.clearInterval(recordTimerRef.current);
      recordTimerRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
    const recorder = mediaRecorderRef.current;
    mediaRecorderRef.current = null;
    if (recorder && recorder.state !== "inactive") {
      try {
        recorder.onstop = null;
        recorder.stop();
      } catch {
        // The recorder is already closing.
      }
    }
  };

  const discardDraft = () => {
    const id = draftIdRef.current;
    draftIdRef.current = null;
    if (id) void api.deleteDraft(id).catch(() => undefined);
  };

  const resetForm = () => {
    stopTracks();
    discardDraft();
    convertSeqRef.current += 1;
    analyzeSeqRef.current += 1;
    setSourceLabel("");
    setSourceKind(null);
    setWavBlob(null);
    setSourceDuration(null);
    setConverting(false);
    setRecording(false);
    setRecordSeconds(0);
    setDraft(null);
    setAnalyzing(false);
    setAnalyzeError(null);
    setSourceError(null);
    setTrimSilence(true);
    setNormalize(true);
    setDragging(false);
    setName("");
    nameTouchedRef.current = false;
    setDescription("");
    setConsentType("self");
    setConsentNote("");
    setConsentChecked(false);
    setConsentDraftId(null);
    setConsentAudioName("");
    setConsentUploading(false);
    setConsentError(null);
    setSaving(false);
    setSaveError(null);
  };

  useEffect(() => {
    if (open) {
      resetForm();
    } else {
      stopTracks();
      discardDraft();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, replaceVoice?.id]);

  useEffect(
    () => () => {
      stopTracks();
      const id = draftIdRef.current;
      draftIdRef.current = null;
      if (id) void api.deleteDraft(id).catch(() => undefined);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  // Analyze whenever the prepared WAV or the cleanup toggles change.
  useEffect(() => {
    if (!open || !wavBlob) return undefined;
    const sequence = ++analyzeSeqRef.current;
    let cancelled = false;
    setAnalyzing(true);
    setAnalyzeError(null);

    api
      .analyzeVoice(wavBlob, trimSilence, normalize)
      .then((result) => {
        if (cancelled || sequence !== analyzeSeqRef.current) {
          void api.deleteDraft(result.draft_id).catch(() => undefined);
          return;
        }
        const previous = draftIdRef.current;
        draftIdRef.current = result.draft_id;
        setDraft(result);
        if (previous && previous !== result.draft_id) {
          void api.deleteDraft(previous).catch(() => undefined);
        }
      })
      .catch((error) => {
        if (cancelled || sequence !== analyzeSeqRef.current) return;
        setDraft(null);
        setAnalyzeError(errorMessage(error));
      })
      .finally(() => {
        if (!cancelled && sequence === analyzeSeqRef.current) setAnalyzing(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, wavBlob, trimSilence, normalize, analyzeNonce]);

  const processSource = async (blob: Blob, label: string, kind: Exclude<SourceKind, null>) => {
    const sequence = ++convertSeqRef.current;
    analyzeSeqRef.current += 1;
    discardDraft();
    setDraft(null);
    setWavBlob(null);
    setSourceDuration(null);
    setAnalyzing(false);
    setAnalyzeError(null);
    setSourceError(null);
    setSaveError(null);
    setSourceLabel(label);
    setSourceKind(kind);
    setConverting(true);

    try {
      const prepared = await blobToMonoWav(blob);
      if (sequence !== convertSeqRef.current) return;
      setWavBlob(prepared.blob);
      setSourceDuration(prepared.durationS);
      if (!nameTouchedRef.current) {
        setName(kind === "microphone" ? "My voice" : deriveName(label));
      }
    } catch (error) {
      if (sequence !== convertSeqRef.current) return;
      setSourceKind(null);
      setSourceLabel("");
      setSourceError(errorMessage(error));
    } finally {
      if (sequence === convertSeqRef.current) setConverting(false);
    }
  };

  const handleFile = (file: File) => {
    if (!isLikelyAudio(file)) {
      setSourceError("That file does not look like audio. Use WAV, MP3, M4A, OGG or FLAC.");
      return;
    }
    void processSource(file, file.name, "file");
  };

  const onFileInput = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (file) handleFile(file);
    event.target.value = "";
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    const file = event.dataTransfer.files?.[0];
    if (file) handleFile(file);
  };

  const finishRecording = () => {
    const recorder = mediaRecorderRef.current;
    if (recorder && recorder.state !== "inactive") {
      recorder.stop();
    }
  };

  const cancelRecording = () => {
    stopTracks();
    setRecording(false);
    setRecordSeconds(0);
  };

  const startRecording = async () => {
    if (recording) return;
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      setSourceError("Microphone recording is not supported in this browser. Upload an audio file instead.");
      return;
    }
    setSourceError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      streamRef.current = stream;
      const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];
      const mimeType = candidates.find((type) =>
        typeof MediaRecorder.isTypeSupported === "function" ? MediaRecorder.isTypeSupported(type) : false,
      );
      const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      mediaRecorderRef.current = recorder;
      recordChunksRef.current = [];

      recorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) recordChunksRef.current.push(event.data);
      };
      recorder.onerror = () => {
        stopTracks();
        setRecording(false);
        setRecordSeconds(0);
        setSourceError("The microphone recording failed. Try again or upload a file.");
      };
      recorder.onstop = () => {
        const chunks = recordChunksRef.current;
        recordChunksRef.current = [];
        const type = recorder.mimeType || mimeType || "audio/webm";
        stopTracks();
        setRecording(false);
        setRecordSeconds(0);
        const blob = new Blob(chunks, { type: type.split(";")[0] });
        if (blob.size > 0) {
          void processSource(blob, "Microphone recording", "microphone");
        } else {
          setSourceError("The microphone did not capture any audio. Try again.");
        }
      };

      recordChunksRef.current = [];
      recorder.start(250);
      recordStartRef.current = Date.now();
      setRecording(true);
      setRecordSeconds(0);
      recordTimerRef.current = window.setInterval(() => {
        const seconds = (Date.now() - recordStartRef.current) / 1000;
        setRecordSeconds(seconds);
        if (seconds >= MAX_RECORDING_SECONDS) {
          const active = mediaRecorderRef.current;
          if (active && active.state !== "inactive") active.stop();
        }
      }, 100);
    } catch (error) {
      stopTracks();
      setRecording(false);
      const blocked =
        error instanceof DOMException && (error.name === "NotAllowedError" || error.name === "SecurityError");
      setSourceError(
        blocked
          ? "Microphone access was blocked. Allow microphone access in your browser, or upload a file instead."
          : "Could not start the microphone. Check that one is connected and not in use.",
      );
    }
  };

  const handleClose = () => {
    if (saving) return;
    stopTracks();
    discardDraft();
    setDraft(null);
    setWavBlob(null);
    onClose();
  };

  const handleConsentFile = async (file: File) => {
    if (!isLikelyAudio(file)) {
      setConsentError("That file does not look like audio. Use WAV, MP3, M4A, OGG or FLAC.");
      return;
    }
    setConsentUploading(true);
    setConsentError(null);
    try {
      const result = await api.uploadConsentAudio(file);
      setConsentDraftId(result.consent_draft_id);
      setConsentAudioName(file.name || "consent.wav");
    } catch (error) {
      setConsentError(errorMessage(error));
    } finally {
      setConsentUploading(false);
    }
  };

  const consent = consentCopy(consentType);
  const permissionNoteMissing = consentType === "permission" && consentNote.trim().length < 3;
  const hasValidDraft = Boolean(draft && !analyzing && !analyzeError && !converting);
  const canSave = isReplace
    ? hasValidDraft && !saving
    : hasValidDraft &&
      !saving &&
      name.trim().length > 0 &&
      consentChecked &&
      !permissionNoteMissing;

  const saveHint = saving
    ? isReplace
      ? "Replacing the reference clip…"
      : "Saving your voice profile…"
    : converting || analyzing
      ? "Wait for the reference check to finish."
      : !draft
        ? "Add a reference clip to continue."
        : isReplace
          ? "Checked and cleaned. Ready to replace the reference clip."
          : !name.trim()
            ? "Give this voice a name to save it."
            : permissionNoteMissing
              ? "Add a short permission note to save."
              : !consentChecked
                ? "Confirm permission to save this voice."
                : "Checked and cleaned. Ready to save on this computer.";

  const handleSave = async () => {
    if (!canSave || !draft) return;
    setSaving(true);
    setSaveError(null);
    try {
      if (replacing) {
        const voice = await api.replaceVoiceReference(replacing.id, draft.draft_id);
        draftIdRef.current = null;
        setDraft(null);
        if (onReferenceReplaced) onReferenceReplaced(voice);
        else setSaving(false);
        return;
      }
      const voice = await api.createVoice({
        draft_id: draft.draft_id,
        name: name.trim(),
        description: description.trim(),
        consent_accepted: consentChecked,
        consent_type: consentType,
        consent_note: consentNote.trim(),
        ...(consentDraftId ? { consent_audio_draft_id: consentDraftId } : {}),
      });
      draftIdRef.current = null;
      setDraft(null);
      onCreated(voice);
    } catch (error) {
      setSaveError(errorMessage(error));
      setSaving(false);
    }
  };

  const analysis = draft?.analysis ?? null;
  const score = analysis?.quality_score ?? 0;
  const showPlaceholder = !draft && !analyzing && !analyzeError;
  const noteCharCount = sourceDuration ? sourceDuration.toFixed(1) : null;

  return (
    <Modal
      open={open}
      onClose={handleClose}
      labelledBy="add-voice-title"
      className="modal--voice"
      closeOnBackdrop={!saving}
    >
      <div className="voice-modal__head">
        <div>
          <span className="eyebrow eyebrow--accent">{isReplace ? "Reference clip" : "New voice profile"}</span>
          <h2 id="add-voice-title">{isReplace ? "Replace reference clip" : "Add a voice"}</h2>
          <p>
            {isReplace
              ? `Choose a new clip for “${replacing?.name ?? "this voice"}”. It is checked and cleaned before it replaces the old clip. The profile details and past recordings stay the same.`
              : "Use 8–12 seconds of clear speech. We check and clean the clip before anything is saved."}
          </p>
        </div>
        <button type="button" className="icon-btn" onClick={handleClose} aria-label="Close" disabled={saving}>
          <X size={20} aria-hidden="true" />
        </button>
      </div>

      <div className="voice-modal__body">
        <div className="voice-modal__grid">
          <section className="voice-step" aria-labelledby="step-reference">
            <div className="step-head">
              <span className="step-num">01</span>
              <h3 id="step-reference">Reference audio</h3>
            </div>

            <input
              ref={fileInputRef}
              type="file"
              accept="audio/*,.wav,.mp3,.m4a,.ogg,.flac,.webm"
              onChange={onFileInput}
              className="visually-hidden"
              tabIndex={-1}
              aria-hidden="true"
            />

            {recording ? (
              <div className="recorder" role="status" aria-live="polite">
                <div className="recorder__visual">
                  <span className="recorder__dot" aria-hidden="true" />
                  <div>
                    <strong>Recording</strong>
                    <p>Speak naturally. Stop at 8–12 seconds.</p>
                  </div>
                  <span className="recorder__time">{formatTime(recordSeconds)}</span>
                </div>
                <div className="recorder__meter" aria-hidden="true">
                  {Array.from({ length: 28 }, (_, index) => (
                    <span key={index} style={{ animationDelay: `${(index % 9) * -0.12}s` }} />
                  ))}
                </div>
                <div className="recorder__actions">
                  <button type="button" className="btn btn--accent" onClick={finishRecording}>
                    <Square size={13} fill="currentColor" aria-hidden="true" />
                    Stop recording
                  </button>
                  <button type="button" className="btn btn--ghost" onClick={cancelRecording}>
                    Cancel
                  </button>
                </div>
                <p className="recorder__limit">Stops by itself at {MAX_RECORDING_SECONDS} seconds.</p>
              </div>
            ) : converting ? (
              <div className="source-card source-card--busy">
                <span className="source-card__icon" aria-hidden="true">
                  <Loader2 size={20} className="spin" />
                </span>
                <div className="source-card__text">
                  <strong>Converting audio…</strong>
                  <span>{sourceLabel || "Preparing a clean WAV in your browser"}</span>
                </div>
              </div>
            ) : wavBlob ? (
              <>
                <div className="source-card">
                  <span className="source-card__icon" aria-hidden="true">
                    <FileAudio size={20} />
                  </span>
                  <div className="source-card__text">
                    <strong>{sourceLabel || "Reference audio"}</strong>
                    <span>
                      {noteCharCount ? `${noteCharCount}s` : "—"} · 24 kHz mono WAV · ready
                    </span>
                  </div>
                  <div className="source-card__actions">
                    <button
                      type="button"
                      className="btn btn--tiny btn--ghost"
                      onClick={() => fileInputRef.current?.click()}
                      disabled={saving}
                    >
                      Change file
                    </button>
                    <button
                      type="button"
                      className="btn btn--tiny btn--ghost"
                      onClick={() => void startRecording()}
                      disabled={saving}
                    >
                      <Mic size={13} aria-hidden="true" />
                      Record new
                    </button>
                  </div>
                </div>

                <div className="cleanup-box">
                  <p className="cleanup-box__title">Clean-up</p>
                  <div className="switch-row">
                    <div>
                      <strong>Trim silence at the edges</strong>
                      <span>Cuts dead air before the engine reads the clip.</span>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={trimSilence}
                      aria-label="Trim silence at the edges"
                      className={cls("switch", trimSilence && "is-on")}
                      onClick={() => setTrimSilence((value) => !value)}
                      disabled={saving}
                    >
                      <span />
                    </button>
                  </div>
                  <div className="switch-row">
                    <div>
                      <strong>Normalize loudness</strong>
                      <span>Brings quiet or loud speech to a steady level.</span>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={normalize}
                      aria-label="Normalize loudness"
                      className={cls("switch", normalize && "is-on")}
                      onClick={() => setNormalize((value) => !value)}
                      disabled={saving}
                    >
                      <span />
                    </button>
                  </div>
                </div>
              </>
            ) : (
              <>
                <div
                  className={cls("dropzone", dragging && "is-dragging")}
                  onDragOver={(event) => {
                    event.preventDefault();
                    setDragging(true);
                  }}
                  onDragLeave={() => setDragging(false)}
                  onDrop={onDrop}
                >
                  <span className="dropzone__icon" aria-hidden="true">
                    <Upload size={22} />
                  </span>
                  <strong>Drop a voice clip here</strong>
                  <p>WAV, MP3, M4A, OGG or FLAC · up to 2 minutes</p>
                  <button
                    type="button"
                    className="btn btn--outline"
                    onClick={() => fileInputRef.current?.click()}
                  >
                    Choose audio file
                  </button>
                  <span className="dropzone__ideal">8–12 seconds of one person speaking works best</span>
                </div>

                <div className="record-row">
                  <span className="record-row__line" aria-hidden="true" />
                  <span className="record-row__label">or record now</span>
                  <span className="record-row__line" aria-hidden="true" />
                </div>

                <button type="button" className="btn btn--dark btn--wide" onClick={() => void startRecording()}>
                  <Mic size={16} aria-hidden="true" />
                  Record with microphone
                </button>
                <p className="record-hint">A quiet room, one speaker, no music. Stops at {MAX_RECORDING_SECONDS} seconds.</p>
              </>
            )}

            {sourceError && (
              <div className="inline-error" role="alert">
                <AlertCircle size={16} aria-hidden="true" />
                <span>{sourceError}</span>
              </div>
            )}
          </section>

          <section className="voice-step voice-step--check" aria-labelledby="step-check">
            <div className="step-head">
              <span className="step-num">02</span>
              <h3 id="step-check">Reference check</h3>
              {draft && !analyzing && !analyzeError && (
                <span className={`quality-badge quality-badge--${qualityTone(score)}`}>
                  {draft.analysis.quality_label}
                </span>
              )}
            </div>

            {showPlaceholder ? (
              <div className="check-placeholder">
                <span className="check-placeholder__icon" aria-hidden="true">
                  <AudioLines size={24} />
                </span>
                <strong>Your clip report will appear here</strong>
                <p>We check duration, noise, loudness and clipping, then clean the clip for Chatterbox.</p>
                <ol className="check-steps">
                  <li>
                    <span>1</span> Speech is trimmed and converted to 24 kHz mono
                  </li>
                  <li>
                    <span>2</span> Noise, clipping and pauses are scored
                  </li>
                  <li>
                    <span>3</span> You hear the cleaned clip before saving
                  </li>
                </ol>
              </div>
            ) : analyzeError && !analyzing ? (
              <div className="check-error" role="alert">
                <span className="check-error__icon" aria-hidden="true">
                  <AlertTriangle size={22} />
                </span>
                <strong>We could not use this clip</strong>
                <p>{analyzeError}</p>
                <div className="check-error__actions">
                  <button
                    type="button"
                    className="btn btn--outline btn--small"
                    onClick={() => setAnalyzeNonce((value) => value + 1)}
                  >
                    <RefreshCw size={14} aria-hidden="true" />
                    Check again
                  </button>
                  <button
                    type="button"
                    className="btn btn--ghost btn--small"
                    onClick={() => fileInputRef.current?.click()}
                  >
                    Choose another file
                  </button>
                </div>
              </div>
            ) : (
              <div className={cls("analysis-panel", analyzing && "is-updating")}>
                {draft && analysis && (
                  <>
                    <div className="analysis-top">
                      <div
                        className="score-ring"
                        style={{
                          background: `conic-gradient(${scoreColor(score)} ${score * 3.6}deg, var(--paper-3) 0deg)`,
                        }}
                        aria-label={`Reference score ${score} out of 100`}
                        role="img"
                      >
                        <div className="score-ring__inner">
                          <strong>{score}</strong>
                          <span>out of 100</span>
                        </div>
                      </div>
                      <div className="analysis-summary">
                        <h4>{qualityHeadline(score)}</h4>
                        <p>
                          Cleaned to <strong>{analysis.duration_s.toFixed(1)}s</strong> at 24 kHz mono. Chatterbox
                          reads up to the first 15 seconds of a reference.
                        </p>
                        {analysis.removed_silence_s >= 0.2 && (
                          <p className="analysis-summary__note">
                            Removed {analysis.removed_silence_s.toFixed(1)}s of silence from the edges.
                          </p>
                        )}
                      </div>
                    </div>

                    <AudioPlayer
                      src={draft.preview_url}
                      peaks={draft.waveform}
                      duration={draft.analysis.duration_s}
                      compact
                      tone="accent"
                      className="analysis-player"
                    />

                    <div className="metric-grid">
                      <div className={cls("metric", analysis.duration_s < 6 && "is-warn")}>
                        <span>Duration</span>
                        <strong>{analysis.duration_s.toFixed(1)}s</strong>
                        <em>{analysis.duration_s >= 6 ? "Good length" : "Short clip"}</em>
                      </div>
                      <div className={cls("metric", analysis.noise_floor_db > -38 && "is-warn")}>
                        <span>Noise floor</span>
                        <strong>{Math.round(analysis.noise_floor_db)} dB</strong>
                        <em>
                          {analysis.noise_floor_db <= -45
                            ? "Quiet room"
                            : analysis.noise_floor_db <= -38
                              ? "Usable"
                              : "Noisy"}
                        </em>
                      </div>
                      <div className={cls("metric", analysis.rms_db < -31 && "is-warn")}>
                        <span>Loudness</span>
                        <strong>{Math.round(analysis.rms_db)} dBFS</strong>
                        <em>{analysis.rms_db >= -31 ? "Clear level" : "Quiet"}</em>
                      </div>
                      <div className={cls("metric", analysis.clipping_percent > 0.2 && "is-warn")}>
                        <span>Clipping</span>
                        <strong>{analysis.clipping_percent.toFixed(1)}%</strong>
                        <em>{analysis.clipping_percent <= 0.2 ? "No distortion" : "Too hot"}</em>
                      </div>
                    </div>

                    <ul className="warning-list">
                      {analysis.warnings.map((warning, index) => {
                        const Icon =
                          warning.level === "good"
                            ? CheckCircle2
                            : warning.level === "warning"
                              ? AlertTriangle
                              : Info;
                        return (
                          <li key={index} className={`warning-item warning-item--${warning.level}`}>
                            <Icon size={15} aria-hidden="true" />
                            <span>{warning.message}</span>
                          </li>
                        );
                      })}
                    </ul>
                  </>
                )}

                {analyzing && (
                  <div className="analysis-overlay" role="status" aria-live="polite">
                    <Loader2 size={22} className="spin" aria-hidden="true" />
                    <span>{draft ? "Updating check…" : "Checking your reference…"}</span>
                  </div>
                )}
              </div>
            )}
          </section>
        </div>

        {!isReplace && (
        <section className="voice-step voice-step--details" aria-labelledby="step-details">
          <div className="step-head">
            <span className="step-num">03</span>
            <h3 id="step-details">Name and permission</h3>
          </div>

          <div className="details-grid">
            <div className="field-stack">
              <label className="field">
                <span className="field__label">
                  Voice name <em>Required</em>
                </span>
                <input
                  type="text"
                  value={name}
                  maxLength={60}
                  placeholder="e.g. Maya — narrator"
                  onChange={(event) => {
                    nameTouchedRef.current = true;
                    setName(event.target.value);
                  }}
                  disabled={saving}
                />
              </label>
              <label className="field">
                <span className="field__label">
                  Description <em>Optional</em>
                </span>
                <input
                  type="text"
                  value={description}
                  maxLength={240}
                  placeholder="Warm, low, close-mic narration"
                  onChange={(event) => setDescription(event.target.value)}
                  disabled={saving}
                />
              </label>
              <p className="field-note">
                Names and notes are only for your own library. They never leave this computer.
              </p>
            </div>

            <div className="consent-box">
              <div className="consent-box__title">
                <ShieldCheck size={17} aria-hidden="true" />
                <span>Permission to clone</span>
                <em>Required</em>
              </div>
              <p className="consent-box__lede">Choose the source of this voice. The choice is saved with the profile.</p>

              <div className="consent-options" role="radiogroup" aria-label="Voice source">
                {CONSENT_OPTIONS.map((option) => (
                  <button
                    key={option.id}
                    type="button"
                    role="radio"
                    aria-checked={consentType === option.id}
                    className={cls("choice-pill", consentType === option.id && "is-active")}
                    onClick={() => {
                      setConsentType(option.id);
                      setSaveError(null);
                    }}
                    disabled={saving}
                  >
                    <span className="choice-pill__dot" aria-hidden="true" />
                    {option.label}
                  </button>
                ))}
              </div>

              <label className="field field--compact">
                <span className="field__label">
                  {consent.label} <em>{consentType === "permission" ? "Required" : "Optional"}</em>
                </span>
                <input
                  type="text"
                  value={consentNote}
                  maxLength={200}
                  placeholder={consent.placeholder}
                  onChange={(event) => setConsentNote(event.target.value)}
                  disabled={saving}
                />
              </label>

              <div className="consent-recording">
                <span className="field__label">
                  Consent recording <em>{consentType === "permission" ? "Recommended" : "Optional"}</em>
                </span>
                <p className="field-note">
                  Upload a short recording of the speaker agreeing to the voice clone. Echo stores it beside the reference
                  clip, includes it in .echo.json and library exports, and Telno can use it when importing this voice.
                </p>
                <input
                  ref={consentInputRef}
                  type="file"
                  accept="audio/*,.wav,.mp3,.m4a,.ogg,.flac,.webm"
                  className="visually-hidden"
                  tabIndex={-1}
                  aria-hidden="true"
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    if (file) void handleConsentFile(file);
                    event.target.value = "";
                  }}
                />
                {consentDraftId ? (
                  <div className="consent-recording__saved">
                    <div className="consent-recording__meta">
                      <strong>{consentAudioName || "consent.wav"}</strong>
                      <span>Attached · saved with this voice</span>
                    </div>
                    <audio
                      controls
                      src={`/api/voices/consent-drafts/${consentDraftId}/preview`}
                      className="consent-recording__player"
                    />
                    <button
                      type="button"
                      className="btn btn--tiny btn--ghost"
                      onClick={() => {
                        setConsentDraftId(null);
                        setConsentAudioName("");
                      }}
                      disabled={saving}
                    >
                      Remove
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="btn btn--outline btn--small"
                    onClick={() => consentInputRef.current?.click()}
                    disabled={saving || consentUploading}
                  >
                    {consentUploading ? (
                      <Loader2 size={14} className="spin" aria-hidden="true" />
                    ) : (
                      <Upload size={14} aria-hidden="true" />
                    )}
                    {consentUploading ? "Uploading consent recording…" : "Upload consent recording"}
                  </button>
                )}
                {consentError && (
                  <span className="form-error" role="alert">
                    <AlertCircle size={15} aria-hidden="true" />
                    {consentError}
                  </span>
                )}
              </div>

              <label className="consent-check">
                <input
                  type="checkbox"
                  checked={consentChecked}
                  onChange={(event) => setConsentChecked(event.target.checked)}
                  disabled={saving}
                />
                <span className="consent-check__box" aria-hidden="true">
                  <Check size={13} strokeWidth={3} />
                </span>
                <span>{consent.statement}</span>
              </label>
            </div>
          </div>
        </section>
        )}
      </div>

      <div className="voice-modal__foot">
        <div className="voice-modal__foot-info">
          {saveError ? (
            <span className="form-error" role="alert">
              <AlertCircle size={15} aria-hidden="true" />
              {saveError}
            </span>
          ) : (
            <span className="foot-hint">
              {canSave ? <Lock size={14} aria-hidden="true" /> : <Info size={14} aria-hidden="true" />}
              {saveHint}
            </span>
          )}
        </div>
        <div className="voice-modal__foot-actions">
          <button type="button" className="btn btn--ghost" onClick={handleClose} disabled={saving}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn--accent"
            onClick={() => void handleSave()}
            disabled={!canSave}
            title={!canSave ? saveHint : undefined}
          >
            {saving ? (
              <Loader2 size={16} className="spin" aria-hidden="true" />
            ) : isReplace ? (
              <RefreshCw size={16} aria-hidden="true" />
            ) : (
              <Plus size={17} aria-hidden="true" />
            )}
            {saving
              ? isReplace
                ? "Replacing…"
                : "Saving…"
              : isReplace
                ? "Replace reference clip"
                : "Save voice profile"}
          </button>
        </div>
      </div>
    </Modal>
  );
}
