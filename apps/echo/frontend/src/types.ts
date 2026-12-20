export type EngineId = "nano" | "turbo" | "multilingual";
export type GenerationStatus = "queued" | "running" | "done" | "failed" | "cancelled";
export type ToastTone = "success" | "error" | "info";

export interface WarningItem {
  level: "warning" | "info" | "good";
  message: string;
}

export interface VoiceAnalysis {
  duration_s: number;
  original_duration_s: number;
  trimmed_start_s: number;
  removed_silence_s: number;
  truncated: boolean;
  sample_rate: number;
  peak_db: number;
  rms_db: number;
  loudness_after_db: number;
  noise_floor_db: number;
  clipping_percent: number;
  silence_percent: number;
  active_percent: number;
  quality_score: number;
  quality_label: string;
  warnings: WarningItem[];
  passed: boolean;
}

export interface Voice {
  id: string;
  name: string;
  description: string;
  language: string;
  consent_type: "self" | "permission" | "synthetic" | string;
  consent_note: string;
  created_at: string;
  duration_s: number;
  original_duration_s: number;
  sample_rate: number;
  quality_score: number;
  quality_label: string;
  metrics: VoiceAnalysis;
  waveform: number[];
  preview_url: string;
  has_consent_audio?: boolean;
  consent_audio_url?: string | null;
}

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  auth_source: string;
  role: string;
  created_at: string | null;
  last_login_at: string | null;
  disabled?: boolean;
  disabled_at?: string | null;
  has_password?: boolean;
}

export interface AuthState {
  authenticated: boolean;
  user: AuthUser | null;
  auth_method: "session" | "api_key" | null;
  api_key: { id: string; name: string; prefix: string } | null;
  can_manage_users?: boolean;
  can_change_password?: boolean;
  sso: { enabled: boolean; provider: string; login_url: string | null };
}

export interface ApiKeyRecord {
  id: string;
  name: string;
  prefix: string;
  created_at: string;
  last_used_at: string | null;
}

export interface ProviderInfo {
  id: string;
  label: string;
  env_key: string;
  env_url: string;
  configured: boolean;
  source: "vault" | "environment" | "none";
  hint: string;
  base_url: string;
  default_base_url: string;
  updated_at: string | null;
  updated_by: string;
}

export interface DraftResult {
  draft_id: string;
  filename: string;
  analysis: VoiceAnalysis;
  waveform: number[];
  preview_url: string;
}

export interface EngineInfo {
  id: EngineId;
  label: string;
  short: string;
  tagline: string;
  description: string;
  languages: string[];
  language_label: string;
  tags: boolean;
  cpu_friendly: boolean;
  repo: string;
  cached: boolean;
  loaded: boolean;
  preparing: boolean;
  recommended: boolean;
  supports: string[];
}

export interface SystemInfo {
  version: string;
  installed: boolean;
  device: string;
  device_label: string;
  loaded_engine: EngineId | null;
  preparing_engine: EngineId | null;
  last_error: string | null;
  load_hint: string | null;
  hardware: {
    cores: number;
    memory: { total_gb: number; available_gb: number } | null;
    recommended_engine: EngineId;
  };
  engines: EngineInfo[];
  languages: { code: string; name: string }[];
  limits: {
    max_upload_mb: number;
    max_upload_seconds: number;
    min_ref_seconds: number;
    max_ref_seconds: number;
    max_text_chars: number;
  };
  data_dir: string;
  frontend_built: boolean;
  stats: { voices: number; generations: number; recordings: number };
  providers?: ProviderInfo[];
  watermark: string;
}

export interface GenerationSettings {
  temperature: number;
  top_p: number;
  top_k: number;
  repetition_penalty: number;
  exaggeration: number;
  cfg_weight: number;
  min_p: number;
  norm_loudness: boolean;
  seed: number | null;
}

export interface Generation {
  id: string;
  voice_id: string | null;
  voice_name: string;
  engine: EngineId;
  language: string;
  text: string;
  settings: GenerationSettings;
  seed: number;
  status: GenerationStatus;
  progress: number;
  stage: string;
  error: string | null;
  duration_s: number | null;
  elapsed_s: number | null;
  total_chunks: number;
  completed_chunks: number;
  waveform: number[];
  char_count: number;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  audio_url: string | null;
}

export type LibraryFilter = "all" | "done" | "active" | "problem";

export interface GenerationCounts {
  all: number;
  done: number;
  active: number;
  problem: number;
}

export interface LibraryPage {
  items: Generation[];
  total: number;
  counts: GenerationCounts;
  voices: string[];
}

export interface StudioPrefill {
  nonce: number;
  text: string;
  engine: EngineId;
  language: string;
  settings: Partial<GenerationSettings>;
  voiceId?: string | null;
}

export interface ToastData {
  id: number;
  message: string;
  tone: ToastTone;
}

export type RouteName = "studio" | "voices" | "library" | "system";
