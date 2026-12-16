import type { EngineId, GenerationSettings, SystemInfo, Voice } from "../types";

export const DEFAULT_SETTINGS: GenerationSettings = {
  temperature: 0.8,
  top_p: 0.95,
  top_k: 1000,
  repetition_penalty: 1.2,
  exaggeration: 0.5,
  cfg_weight: 0.5,
  min_p: 0.0,
  norm_loudness: true,
  seed: null,
};

export const ENGINE_IDS: EngineId[] = ["nano", "turbo", "multilingual"];

export const EVENT_TAGS = [
  "[chuckle]",
  "[laugh]",
  "[sigh]",
  "[gasp]",
  "[cough]",
  "[clear throat]",
  "[sniff]",
  "[groan]",
  "[shush]",
];

export const SAMPLE_SCRIPTS: { title: string; text: string }[] = [
  {
    title: "Warm intro",
    text: "Hi, this is a quick note to say hello. I wanted to share something I have been working on, and I hope it makes your day a little brighter. Let me know what you think.",
  },
  {
    title: "Product note",
    text: "Meet the new Fieldnotes speaker. It is small enough to carry anywhere, and clear enough to fill a room. [chuckle] Honestly, I did not expect it to sound this good either.",
  },
  {
    title: "Story time",
    text: "The lighthouse had been dark for thirty years. Then, one rainy evening, a stranger climbed the stairs with a box of matches and a question nobody could answer. [sigh] Some doors are only locked from the inside.",
  },
];

export const STUDIO_STORAGE_KEY = "echoform.studioDraft.v1";

export function isEngineId(value: unknown): value is EngineId {
  return value === "nano" || value === "turbo" || value === "multilingual";
}

export function recommendedEngine(system: SystemInfo): EngineId {
  const engine = system.hardware.recommended_engine;
  return isEngineId(engine) ? engine : system.device === "cpu" ? "nano" : "turbo";
}

export function engineLabel(system: SystemInfo | null, engineId: EngineId): string {
  return system?.engines.find((engine) => engine.id === engineId)?.label ?? `Chatterbox ${engineId}`;
}

export function findVoice(voices: Voice[], id: string | null): Voice | null {
  if (!id) return null;
  return voices.find((voice) => voice.id === id) ?? null;
}

export function normalizeSettings(raw: unknown): GenerationSettings {
  const input = raw && typeof raw === "object" ? (raw as Partial<GenerationSettings>) : {};
  const numberOr = (value: unknown, fallback: number): number =>
    typeof value === "number" && Number.isFinite(value) ? value : fallback;
  const seedRaw = input.seed;
  const seed =
    typeof seedRaw === "number" && Number.isFinite(seedRaw) && seedRaw > 0 ? Math.round(seedRaw) : null;
  return {
    temperature: numberOr(input.temperature, DEFAULT_SETTINGS.temperature),
    top_p: numberOr(input.top_p, DEFAULT_SETTINGS.top_p),
    top_k: numberOr(input.top_k, DEFAULT_SETTINGS.top_k),
    repetition_penalty: numberOr(input.repetition_penalty, DEFAULT_SETTINGS.repetition_penalty),
    exaggeration: numberOr(input.exaggeration, DEFAULT_SETTINGS.exaggeration),
    cfg_weight: numberOr(input.cfg_weight, DEFAULT_SETTINGS.cfg_weight),
    min_p: numberOr(input.min_p, DEFAULT_SETTINGS.min_p),
    norm_loudness: typeof input.norm_loudness === "boolean" ? input.norm_loudness : DEFAULT_SETTINGS.norm_loudness,
    seed,
  };
}

export function wordCount(text: string): number {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

export function languageName(system: SystemInfo | null, code: string): string {
  return system?.languages.find((language) => language.code === code)?.name ?? code.toUpperCase();
}
