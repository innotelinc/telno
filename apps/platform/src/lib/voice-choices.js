import { clonesFor } from './voice-clone.js';
import { VOICES } from './presets.js';

/**
 * Voices offered to voice agents, interview agents and greetings.
 *
 * Platform voices keep their short aliases; an account's cloned and Echo-
 * imported voices are added as `clone:<row id>` values with a readable label,
 * so every screen that writes a voice into a line or a workflow shows the same
 * list and the same names.
 */
export function voiceChoices(accountId) {
  const clones = accountId ? clonesFor(accountId) : [];
  const seen = new Set(VOICES.map((voice) => voice.value));
  const imported = clones
    .filter((clone) => !seen.has(clone.voice))
    .map((clone) => ({
      value: clone.voice,
      label: `Cloned — ${clone.name}`,
      cloned: true,
      id: clone.id,
      name: clone.name,
      provider: clone.provider,
      source: clone.source,
    }));
  return [...VOICES, ...imported];
}

export function voiceLabel(voice, choices = VOICES) {
  const value = String(voice || '').trim();
  if (!value) return 'Platform voice';
  const match = (choices || []).find((choice) => choice.value === value);
  if (match) return match.label;
  if (value.startsWith('clone:')) return `Cloned voice (${value.slice(6)})`;
  return value;
}
