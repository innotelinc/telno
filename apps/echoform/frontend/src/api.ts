import type {
  DraftResult,
  EngineId,
  Generation,
  GenerationSettings,
  SystemInfo,
  Voice,
} from "./types";

export class ApiError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

async function readError(response: Response): Promise<string> {
  try {
    const data = await response.json();
    if (typeof data?.detail === "string") return data.detail;
    if (Array.isArray(data?.detail) && data.detail.length > 0) {
      return String(data.detail[0]?.msg ?? "Some fields are missing or invalid.");
    }
  } catch {
    // Fall through to the generic message.
  }
  if (response.status === 413) return "That file is too large.";
  if (response.status >= 500) return "The local server had a problem. Check the terminal for details.";
  return `Request failed (${response.status}).`;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, init);
  } catch {
    throw new ApiError("Cannot reach the local server. Make sure `bun run dev` is still running.", 0);
  }
  if (!response.ok) {
    throw new ApiError(await readError(response), response.status);
  }
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

function jsonInit(method: string, body: unknown): RequestInit {
  return {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

export interface CreateVoicePayload {
  draft_id: string;
  name: string;
  description: string;
  consent_accepted: boolean;
  consent_type: "self" | "permission" | "synthetic";
  consent_note: string;
}

export interface UpdateVoicePayload {
  name: string;
  description: string;
  consent_note: string;
}

export interface VoiceExport {
  format: "echoform.voice.v1";
  exported_at: string;
  voice: {
    name: string;
    description: string;
    language: string;
    consent_type: string;
    consent_note: string;
    duration_s: number;
    sample_rate: number;
    quality_score: number;
    quality_label: string;
  };
  sample: {
    filename: string;
    mime: string;
    duration_s: number;
    sample_rate: number;
    base64: string;
  };
}

export interface CreateGenerationPayload {
  voice_id: string;
  engine: EngineId;
  text: string;
  language: string;
  settings: GenerationSettings;
}

export const api = {
  system: () => request<SystemInfo>("/api/system"),

  prepareEngine: (engine: EngineId) =>
    request<SystemInfo>("/api/system/prepare", jsonInit("POST", { engine })),

  voices: () => request<Voice[]>("/api/voices"),

  analyzeVoice: (wav: Blob, trimSilence: boolean, normalize: boolean) => {
    const form = new FormData();
    form.append("file", wav, "reference.wav");
    form.append("trim_silence", String(trimSilence));
    form.append("normalize", String(normalize));
    return request<DraftResult>("/api/voices/analyze", { method: "POST", body: form });
  },

  deleteDraft: (draftId: string) =>
    request<void>(`/api/voices/drafts/${draftId}`, { method: "DELETE" }),

  createVoice: (payload: CreateVoicePayload) =>
    request<Voice>("/api/voices", jsonInit("POST", payload)),

  updateVoice: (voiceId: string, payload: UpdateVoicePayload) =>
    request<Voice>(`/api/voices/${voiceId}`, jsonInit("PATCH", payload)),

  replaceVoiceReference: (voiceId: string, draftId: string) =>
    request<Voice>(`/api/voices/${voiceId}/reference`, jsonInit("POST", { draft_id: draftId })),

  exportVoice: (voiceId: string) => request<VoiceExport>(`/api/voices/${voiceId}/export`),

  deleteVoice: (voiceId: string) =>
    request<void>(`/api/voices/${voiceId}`, { method: "DELETE" }),

  generations: () => request<Generation[]>("/api/generations"),

  generation: (generationId: string) =>
    request<Generation>(`/api/generations/${generationId}`),

  createGeneration: (payload: CreateGenerationPayload) =>
    request<Generation>("/api/generations", jsonInit("POST", payload)),

  cancelGeneration: (generationId: string) =>
    request<Generation>(`/api/generations/${generationId}/cancel`, { method: "POST" }),

  deleteGeneration: (generationId: string) =>
    request<void>(`/api/generations/${generationId}`, { method: "DELETE" }),
};

export function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return "Something went wrong. Try again.";
}
