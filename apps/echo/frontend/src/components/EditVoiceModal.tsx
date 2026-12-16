import { useEffect, useRef, useState } from "react";
import { AlertCircle, Info, Loader2, Save, ShieldCheck, Upload, X } from "lucide-react";
import { api, errorMessage } from "../api";
import { isLikelyAudio } from "../lib/audio";
import type { Voice } from "../types";
import { Modal } from "./Modal";

interface EditVoiceModalProps {
  voice: Voice | null;
  onClose: () => void;
  onUpdated: (voice: Voice) => void;
  onSilentUpdate?: (voice: Voice) => void;
}

interface ConsentFieldMeta {
  sourceLabel: string;
  label: string;
  placeholder: string;
  required: boolean;
  help: string;
}

function consentFieldMeta(type: string): ConsentFieldMeta {
  if (type === "permission") {
    return {
      sourceLabel: "Someone else's voice",
      label: "Permission note",
      placeholder: "For example: signed release from Maya, 16 Dec 2026",
      required: true,
      help: "Describe how you got permission. This note is saved with the voice.",
    };
  }
  if (type === "synthetic") {
    return {
      sourceLabel: "Synthetic voice",
      label: "Source note",
      placeholder: "For example: synthetic voice from a TTS model",
      required: false,
      help: "Optional note about where this synthetic voice came from.",
    };
  }
  return {
    sourceLabel: "My own voice",
    label: "Consent note",
    placeholder: "For example: my own voice, recorded 16 Dec 2026",
    required: false,
    help: "Optional note about your consent record.",
  };
}

export function EditVoiceModal({ voice, onClose, onUpdated, onSilentUpdate }: EditVoiceModalProps) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [consentNote, setConsentNote] = useState("");
  const [currentVoice, setCurrentVoice] = useState<Voice | null>(null);
  const [consentBusy, setConsentBusy] = useState(false);
  const [consentError, setConsentError] = useState<string | null>(null);
  const [consentMessage, setConsentMessage] = useState<string | null>(null);
  const [consentKey, setConsentKey] = useState(0);
  const consentInputRef = useRef<HTMLInputElement | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const open = Boolean(voice);
  const activeVoice = currentVoice ?? voice;

  useEffect(() => {
    if (!voice) return;
    setCurrentVoice(voice);
    setName(voice.name);
    setDescription(voice.description);
    setConsentNote(voice.consent_note);
    setConsentBusy(false);
    setConsentError(null);
    setConsentMessage(null);
    setSaving(false);
    setError(null);
  }, [voice]);

  const meta = consentFieldMeta(activeVoice?.consent_type ?? "self");
  const permissionNoteMissing = activeVoice?.consent_type === "permission" && consentNote.trim().length < 3;
  const hasName = name.trim().length > 0;
  const changed = Boolean(
    activeVoice &&
      (name.trim() !== activeVoice.name ||
        description.trim() !== activeVoice.description ||
        consentNote.trim() !== activeVoice.consent_note),
  );
  const canSave = Boolean(activeVoice) && hasName && !permissionNoteMissing && changed && !saving;

  const hint = saving
    ? "Saving changes…"
    : !hasName
      ? "Give this voice a name to save it."
      : permissionNoteMissing
        ? "Add a short permission note to save."
        : !changed
          ? "Change a field to save."
          : "Changes stay on this computer.";

  const handleClose = () => {
    if (!saving) onClose();
  };

  const handleSave = async () => {
    if (!activeVoice || !canSave) return;
    setSaving(true);
    setError(null);
    try {
      const updated = await api.updateVoice(activeVoice.id, {
        name: name.trim(),
        description: description.trim(),
        consent_note: consentNote.trim(),
      });
      onUpdated(updated);
    } catch (err) {
      setError(errorMessage(err));
      setSaving(false);
    }
  };

  const handleConsentUpload = async (file: File) => {
    if (!activeVoice || !isLikelyAudio(file)) {
      setConsentError("That file does not look like audio. Use WAV, MP3, M4A, OGG or FLAC.");
      return;
    }
    setConsentBusy(true);
    setConsentError(null);
    setConsentMessage(null);
    try {
      const updated = await api.replaceVoiceConsentAudio(activeVoice.id, file);
      setCurrentVoice(updated);
      setConsentKey((value) => value + 1);
      setConsentMessage("Consent recording saved with this voice.");
      onSilentUpdate?.(updated);
    } catch (err) {
      setConsentError(errorMessage(err));
    } finally {
      setConsentBusy(false);
    }
  };

  const handleConsentDelete = async () => {
    if (!activeVoice) return;
    setConsentBusy(true);
    setConsentError(null);
    setConsentMessage(null);
    try {
      const updated = await api.deleteVoiceConsentAudio(activeVoice.id);
      setCurrentVoice(updated);
      setConsentKey((value) => value + 1);
      setConsentMessage("Consent recording removed.");
      onSilentUpdate?.(updated);
    } catch (err) {
      setConsentError(errorMessage(err));
    } finally {
      setConsentBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={handleClose}
      labelledBy="edit-voice-title"
      className="modal--voice modal--edit-voice"
      closeOnBackdrop={!saving}
    >
      <div className="voice-modal__head">
        <div>
          <span className="eyebrow eyebrow--accent">Voice profile</span>
          <h2 id="edit-voice-title">Edit voice</h2>
          <p>Change the name, description, consent note, or consent recording. The reference clip and past recordings stay the same.</p>
        </div>
        <button type="button" className="icon-btn" onClick={handleClose} aria-label="Close" disabled={saving}>
          <X size={20} aria-hidden="true" />
        </button>
      </div>

      <div className="voice-modal__body">
        <div className="field-stack edit-voice__fields">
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
                setName(event.target.value);
                setError(null);
              }}
              disabled={saving}
              autoFocus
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
              onChange={(event) => {
                setDescription(event.target.value);
                setError(null);
              }}
              disabled={saving}
            />
          </label>

          <div className="consent-box">
            <div className="consent-box__title">
              <ShieldCheck size={17} aria-hidden="true" />
              <span>Consent record</span>
            </div>
            <p className="consent-box__lede">
              Source: {meta.sourceLabel}. {meta.help}
            </p>
            <label className="field field--compact">
              <span className="field__label">
                {meta.label} <em>{meta.required ? "Required" : "Optional"}</em>
              </span>
              <input
                type="text"
                value={consentNote}
                maxLength={200}
                placeholder={meta.placeholder}
                onChange={(event) => {
                  setConsentNote(event.target.value);
                  setError(null);
                }}
                disabled={saving}
              />
            </label>

            <div className="consent-recording">
              <span className="field__label">
                Consent recording <em>{activeVoice?.has_consent_audio ? "Saved" : "Optional"}</em>
              </span>
              <p className="field-note">
                {activeVoice?.has_consent_audio
                  ? "A recorded consent clip is stored beside the reference clip and included in exports."
                  : "Upload a short recording of the speaker agreeing to the voice clone. It is included in exports and used by Telno on import."}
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
                  if (file) void handleConsentUpload(file);
                  event.target.value = "";
                }}
              />
              {activeVoice?.has_consent_audio && activeVoice.consent_audio_url && (
                <div className="consent-recording__saved">
                  <div className="consent-recording__meta">
                    <strong>consent.wav</strong>
                    <span>Saved beside reference.wav</span>
                  </div>
                  <audio
                    key={consentKey}
                    controls
                    src={`${activeVoice.consent_audio_url}?v=${consentKey}`}
                    className="consent-recording__player"
                  />
                </div>
              )}
              <div className="consent-recording__actions">
                <button
                  type="button"
                  className="btn btn--outline btn--small"
                  onClick={() => consentInputRef.current?.click()}
                  disabled={saving || consentBusy}
                >
                  {consentBusy ? <Loader2 size={14} className="spin" aria-hidden="true" /> : <Upload size={14} aria-hidden="true" />}
                  {activeVoice?.has_consent_audio ? "Replace recording" : "Upload recording"}
                </button>
                {activeVoice?.has_consent_audio && (
                  <button
                    type="button"
                    className="btn btn--ghost btn--small"
                    onClick={() => void handleConsentDelete()}
                    disabled={saving || consentBusy}
                  >
                    Remove
                  </button>
                )}
              </div>
              {consentError && (
                <span className="form-error" role="alert">
                  <AlertCircle size={15} aria-hidden="true" />
                  {consentError}
                </span>
              )}
              {consentMessage && <span className="provider-message">{consentMessage}</span>}
            </div>
          </div>

          <p className="field-note">These details are only for your own library. They never leave this computer.</p>
        </div>
      </div>

      <div className="voice-modal__foot">
        <div className="voice-modal__foot-info">
          {error ? (
            <span className="form-error" role="alert">
              <AlertCircle size={15} aria-hidden="true" />
              {error}
            </span>
          ) : (
            <span className="foot-hint">
              <Info size={14} aria-hidden="true" />
              {hint}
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
            title={!canSave ? hint : undefined}
          >
            {saving ? (
              <Loader2 size={16} className="spin" aria-hidden="true" />
            ) : (
              <Save size={16} aria-hidden="true" />
            )}
            {saving ? "Saving…" : "Save changes"}
          </button>
        </div>
      </div>
    </Modal>
  );
}
