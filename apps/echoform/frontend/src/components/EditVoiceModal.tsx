import { useEffect, useState } from "react";
import { AlertCircle, Info, Loader2, Save, ShieldCheck, X } from "lucide-react";
import { api, errorMessage } from "../api";
import type { Voice } from "../types";
import { Modal } from "./Modal";

interface EditVoiceModalProps {
  voice: Voice | null;
  onClose: () => void;
  onUpdated: (voice: Voice) => void;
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

export function EditVoiceModal({ voice, onClose, onUpdated }: EditVoiceModalProps) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [consentNote, setConsentNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const open = Boolean(voice);

  useEffect(() => {
    if (!voice) return;
    setName(voice.name);
    setDescription(voice.description);
    setConsentNote(voice.consent_note);
    setSaving(false);
    setError(null);
  }, [voice]);

  const meta = consentFieldMeta(voice?.consent_type ?? "self");
  const permissionNoteMissing = voice?.consent_type === "permission" && consentNote.trim().length < 3;
  const hasName = name.trim().length > 0;
  const changed = Boolean(
    voice &&
      (name.trim() !== voice.name ||
        description.trim() !== voice.description ||
        consentNote.trim() !== voice.consent_note),
  );
  const canSave = Boolean(voice) && hasName && !permissionNoteMissing && changed && !saving;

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
    if (!voice || !canSave) return;
    setSaving(true);
    setError(null);
    try {
      const updated = await api.updateVoice(voice.id, {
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
          <p>Change the name, description, or consent note. The reference clip and past recordings stay the same.</p>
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
