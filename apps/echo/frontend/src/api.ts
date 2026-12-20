import type {
  ApiKeyRecord,
  AuthState,
  DraftResult,
  EngineId,
  Generation,
  GenerationSettings,
  LibraryFilter,
  LibraryPage,
  ProviderInfo,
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
    if (response.status === 401 && path !== "/api/auth/login" && path !== "/api/auth/me") {
      window.dispatchEvent(new Event("echo:unauthorized"));
    }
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
  consent_audio_draft_id?: string;
}

export interface ConsentDraft {
  consent_draft_id: string;
  filename: string;
  mime: string;
  size_bytes: number;
  preview_url: string;
}

export interface BulkImportResult {
  imported: number;
  skipped: number;
  voices: Voice[];
}

export interface UpdateVoicePayload {
  name: string;
  description: string;
  consent_note: string;
}

export interface VoiceExport {
  format: "echo.voice.v1";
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
  consent?: {
    filename: string;
    mime: string;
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

function audioUploadInit(file: File): RequestInit {
  const form = new FormData();
  form.append("file", file, file.name || "consent.wav");
  return { method: "POST", body: form };
}

export const api = {
  me: () => request<AuthState>("/api/auth/me"),

  login: (email: string, password: string) =>
    request<AuthState>("/api/auth/login", jsonInit("POST", { email, password })),

  logout: () => request<{ ok: boolean }>("/api/auth/logout", { method: "POST" }),

  apiKeys: () => request<{ items: ApiKeyRecord[] }>("/api/auth/api-keys"),

  createApiKey: (name: string) =>
    request<{ api_key: ApiKeyRecord; key: string }>("/api/auth/api-keys", jsonInit("POST", { name })),

  deleteApiKey: (keyId: string) =>
    request<void>(`/api/auth/api-keys/${keyId}`, { method: "DELETE" }),

  changePassword: (currentPassword: string, newPassword: string) =>
    request<{ ok: boolean; user: AuthState["user"] }>(
      "/api/auth/password",
      jsonInit("POST", { current_password: currentPassword, new_password: newPassword }),
    ),

  adminUsers: () => request<{ items: AuthState["user"][] }>("/api/admin/users"),

  updateUser: (userId: string, disabled: boolean) =>
    request<{ user: AuthState["user"] }>(
      `/api/admin/users/${userId}`,
      jsonInit("PATCH", { disabled }),
    ),

  providers: () => request<{ items: ProviderInfo[] }>("/api/settings/providers"),

  saveProvider: (providerId: string, payload: { api_key?: string; base_url?: string }) =>
    request<{ provider: ProviderInfo }>(`/api/settings/providers/${providerId}`, jsonInit("PUT", payload)),

  deleteProvider: (providerId: string) =>
    request<{ provider: ProviderInfo }>(`/api/settings/providers/${providerId}`, { method: "DELETE" }),

  testProvider: (providerId: string) =>
    request<{ ok: boolean; status: number; message: string }>(`/api/settings/providers/${providerId}/test`, {
      method: "POST",
    }),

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

  uploadConsentAudio: (file: File) =>
    request<ConsentDraft>("/api/voices/consent-audio", audioUploadInit(file)),

  replaceVoiceConsentAudio: (voiceId: string, file: File) =>
    request<Voice>(`/api/voices/${voiceId}/consent-audio`, audioUploadInit(file)),

  deleteVoiceConsentAudio: (voiceId: string) =>
    request<Voice>(`/api/voices/${voiceId}/consent-audio`, { method: "DELETE" }),

  exportLibrary: () => request<{ format: "echo.library.v1"; voices: unknown[] }>("/api/voices/export"),

  importLibrary: (data: unknown) =>
    request<BulkImportResult>("/api/voices/import", jsonInit("POST", data)),

  createVoice: (payload: CreateVoicePayload) =>
    request<Voice>("/api/voices", jsonInit("POST", payload)),

  updateVoice: (voiceId: string, payload: UpdateVoicePayload) =>
    request<Voice>(`/api/voices/${voiceId}`, jsonInit("PATCH", payload)),

  replaceVoiceReference: (voiceId: string, draftId: string) =>
    request<Voice>(`/api/voices/${voiceId}/reference`, jsonInit("POST", { draft_id: draftId })),

  exportVoice: (voiceId: string) => request<VoiceExport>(`/api/voices/${voiceId}/export`),

  deleteVoice: (voiceId: string) =>
    request<void>(`/api/voices/${voiceId}`, { method: "DELETE" }),

  generations: (params?: { limit?: number; offset?: number }) => {
    const query = new URLSearchParams();
    if (params?.limit) query.set("limit", String(params.limit));
    if (params?.offset) query.set("offset", String(params.offset));
    const search = query.toString();
    return request<Generation[]>(`/api/generations${search ? `?${search}` : ""}`);
  },

  library: (params: { status?: LibraryFilter; voice?: string; q?: string; limit?: number; offset?: number }) => {
    const query = new URLSearchParams();
    if (params.status && params.status !== "all") query.set("status", params.status);
    if (params.voice && params.voice !== "all") query.set("voice", params.voice);
    const needle = params.q?.trim();
    if (needle) query.set("q", needle);
    if (params.limit) query.set("limit", String(params.limit));
    if (params.offset) query.set("offset", String(params.offset));
    const search = query.toString();
    return request<LibraryPage>(`/api/generations/library${search ? `?${search}` : ""}`);
  },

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
