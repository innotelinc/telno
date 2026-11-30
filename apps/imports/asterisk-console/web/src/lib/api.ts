/** Typed-ish fetch wrapper: same-origin cookies + CSRF header on mutations. */

export type Session = { sub: number; username: string; name: string; role: 'admin' | 'operator' | 'readonly' };
/** State the first-run setup wizard starts from. */
/** A carrier the wizard can prefill from, and what the operator typed last time. */
export type CarrierPreset = { id: string; label: string; host: string; port: number; usernameHint: string; note: string };
export type CarrierSaved = {
  preset: string; label: string; host: string; port: string;
  username: string; secret: string; numbers: string[] | string; destination: string;
};

export type SetupState = {
  completed: boolean;
  adminExists: boolean;
  counts: Record<string, number>;
  carrier?: { presets: CarrierPreset[]; saved: CarrierSaved };
  settings: {
    pbx_name: string; pbx_timezone: string; pbx_language: string;
    ami_host: string; ami_port: string; ami_user: string; ami_secret: string;
    ast_config_dir: string;
  };
};
/** An Asterisk line the console can install, with its upstream release and support date. */
export type EngineVersion = { id: string; label: string; image: string; release: string; support: string; recommended?: boolean };
/** Docker reachability, the engine container if one exists, and install progress. */
/** Which engine the switch runs, and the containers it started for it. */
export type EngineChoice = 'asterisk' | 'cantus';
/** What the console can confirm is running: both up is its own answer. */
export type EngineRunState = 'asterisk' | 'cantus' | 'both' | 'none' | 'unknown';
export type EngineState = {
  /** Running now; null when neither engine is up. */
  kind: EngineChoice | null;
  state: EngineRunState;
  /** What the switch is set to run, which can differ from `kind`. */
  requested: EngineChoice;
  /** What is running, in words: the same two fields `running` carries. */
  label: string;
  detail: string;
  running: { state: EngineRunState; kind: EngineChoice | null; label: string; detail: string; requested: EngineChoice };
  engines: { id: EngineChoice; label: string; blurb: string }[];
  cantus: {
    image: string;
    port: number;
    config: string;
    secretSet: boolean;
    containers: { role: string; name: string; running: boolean; status: string; image: string }[];
    error: string | null;
  };
  docker: { available: boolean; socket: string; error: string | null };
  versions: EngineVersion[];
  installed: { id: string; version: string; image: string; running: boolean; status: string; startedAt: string | null } | null;
  install: { phase: 'idle' | 'pulling' | 'configuring' | 'starting' | 'waiting' | 'done' | 'error'; message: string; error: string | null; startedAt: string | null; finishedAt: string | null };
  settings: { ami_host: string; ami_port: string; ami_user: string; ami_secret: string; ast_config_dir: string; engine_version: string };
};
/** One line an adapter answers, with the values to type into the unit. */
export type AdapterLine = {
  label: string;
  account: string;
  extension: string;
  name: string;
  enabled: boolean;
  /** Empty for a read-only session, which may see the line but not its password. */
  secret: string;
  server: string;
  port: number;
  /** True when the server is unset because the configured address is loopback. */
  serverMissing: boolean;
  fields: { key: string; value: string }[];
};
/** The vendor file a unit fetches, and where from. */
export type AdapterFile = {
  name: string;
  downloadUrl: string;
  /** Null until a provisioning token exists, since the device has no session. */
  deviceUrl: string | null;
};
/** A file a unit could fetch, once the panels have an address worth writing. */
/** A unit on a shelf: its MAC, its slots, and anything wrong with them. */
export type AdapterUnit = {
  id: number;
  name: string;
  mac: string;
  displayMac: string;
  enabled: boolean;
  location: string;
  notes: string;
  slots: { label: string; line: AdapterLine | null }[];
  configured: number;
  warnings: string[];
  file: AdapterFile | null;
};
/** One of the three model panels: HT802, DP750, T54W. */
export type AdapterModelPanel = {
  id: string;
  label: string;
  vendor: string;
  kind: string;
  lines: number;
  lineLabels: string[];
  blurb: string;
  setup: string[];
  /** Vendor file format: 'xml' for Grandstream, 'cfg' for Yealink. */
  format: string;
  count: number;
  units: AdapterUnit[];
};
export type AdapterPanels = {
  sipHost: string;
  sipPort: number;
  /** True when sipHost is loopback, so no device could reach it. */
  sipHostMissing: boolean;
  /** The setting, named, that supplies a reachable address. */
  sipAddressSetting: string;
  models: AdapterModelPanel[];
  unrecognisedModels: number;
  units: number;
  provisioningTokenSet: boolean;
};
/** One thing the switch needs before a real fax will arrive, asked of the switch. */
export type FaxCheck = { id: string; label: string; status: 'ok' | 'fail' | 'unknown'; detail: string };
export type FaxPreflight = { ok: boolean; consoleUrl: string; checks: FaxCheck[] };
/** The paste-on-the-host install for a version, when the console has no socket. */
export type EngineCommand = { version: string; command: string; compose: string };
/** Whether Asterisk was told to re-read its music-on-hold classes, and why not. */
export type MohReload = { reloaded: boolean; reason: string };
export type Field = {
  key: string; label: string; type: string; required?: boolean; unique?: boolean;
  options?: [string, string][]; help?: string; default?: any; list?: boolean;
  width?: number; relation?: string; secret?: boolean; wide?: boolean;
  /** A destination field that writes the sibling type field when a value is picked. */
  setsType?: string;
};
export type Entity = {
  label: string; plural: string; icon: string; fields: Field[]; searchable?: string[];
  order?: string; configFile?: string; system?: boolean; ai?: 'recording' | 'jingle';
};
export type Meta = {
  app: {
    name: string; version: string; asteriskConfigDir: string; amiConfigured: boolean;
    /**
     * Which engine is running, read from container state. `kind` is null when
     * nothing is up; `requested` is what was chosen.
     */
    engine: {
      state: EngineRunState; kind: EngineChoice | null;
      label: string; detail: string; requested: EngineChoice;
    };
    seeded: boolean; setupCompleted: boolean;
  };
  nav: { id: string; label: string; items: { key?: string; entity?: string; label: string; icon: string }[] }[];
  entities: Record<string, Entity>;
  settingsGroups: { group: string; items: Field[] }[];
  modules: { id: string; label: string; group: string; entity: string | null }[];
  destinations: Record<string, { value: any; label: string }[]>;
};

function cookie(name: string): string {
  const match = document.cookie.match(new RegExp(`(?:^|; )${name}=([^;]*)`));
  return match ? decodeURIComponent(match[1]) : '';
}

/**
 * Where the API lives. Empty means the origin that served the page, which is how
 * the console is deployed. The iOS app bundles this build and runs from
 * capacitor://localhost, so it is compiled with VITE_API_BASE_URL set to the
 * console origin and every request below becomes absolute and credentialed.
 */
const API_BASE = String((import.meta as any).env?.VITE_API_BASE_URL || '').replace(/\/+$/, '');

/** Absolute URL for an API path; a path that is already absolute is left alone. */
export function apiUrl(path: string) {
  return /^[a-z]+:\/\//i.test(path) ? path : `${API_BASE}${path}`;
}

/**
 * The CSRF token. The web app reads it from ac_csrf, the same double-submit
 * cookie as before; the bundled app cannot read a cookie belonging to another
 * origin, so the server hands the token back in the login and session bodies.
 */
let csrfToken = '';
function rememberCsrf(value?: string) {
  if (value) csrfToken = String(value);
}
function csrfHeader() {
  return csrfToken || cookie('ac_csrf');
}

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function request<T = any>(path: string, options: { method?: string; body?: any; raw?: boolean } = {}): Promise<T> {
  const method = options.method || 'GET';
  const headers: Record<string, string> = {};
  if (method !== 'GET' && method !== 'HEAD') {
    headers['x-csrf'] = csrfHeader();
    if (options.raw) headers['Content-Type'] = 'text/csv';
    else headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(apiUrl(path), {
    method,
    headers,
    credentials: 'include',
    body: options.body === undefined ? undefined : options.raw ? options.body : JSON.stringify(options.body)
  });
  const text = await res.text();
  let data: any = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = text; }
  }
  if (!res.ok) {
    throw new ApiError((data && data.error) || `Request failed (${res.status})`, res.status);
  }
  rememberCsrf(data && data.csrf);
  return data as T;
}

export const api = {
  me: () => request<{ user: Session | null; needsSetup: boolean }>('/api/auth/me'),
  login: (username: string, password: string) =>
    request<{ user: Session }>('/api/auth/login', { method: 'POST', body: { username, password } }),
  setup: (body: { username: string; password: string; name?: string; email?: string }) =>
    request<{ user: Session }>('/api/auth/setup', { method: 'POST', body }),
  logout: () => request('/api/auth/logout', { method: 'POST' }),

  setupState: () => request<SetupState>('/api/setup'),
  completeSetup: (body: Record<string, any>) =>
    request<{ ok: boolean; carrier?: any; values?: Record<string, any> }>('/api/setup/complete', { method: 'POST', body }),

  // Emptying the system: what can go, and the carrier records the wizard saved.
  resetInfo: () =>
    request<{ tables: { id: string; label: string; detail: string }[]; carrier: CarrierSaved }>('/api/system/reset'),
  resetSystem: (body: { clear: string[]; rebuild?: boolean }) =>
    request<{
      cleared: Record<string, number>; clearedTotal: number;
      rebuilt: any; rebuildError: string | null;
    }>('/api/system/reset', { method: 'POST', body }),
  testAmi: (body: { host: string; port: number | string; user: string; secret: string }) =>
    request<{ ok: boolean; error?: string }>('/api/setup/ami-test', { method: 'POST', body }),
  engineState: () => request<EngineState>('/api/setup/engine'),
  adapters: () => request<AdapterPanels>('/api/adapters'),
  faxPreflight: () => request<FaxPreflight>('/api/fax/preflight'),
  // Power the container the installer made, without pulling or recreating it.
  startEngine: () =>
    request<{ started: boolean; alreadyRunning?: boolean; needsDocker?: boolean; error?: string }>(
      '/api/setup/engine/start', { method: 'POST' }
    ),
  stopEngine: () =>
    request<{ stopped: boolean; alreadyStopped?: boolean; needsDocker?: boolean; error?: string }>(
      '/api/setup/engine/stop', { method: 'POST' }
    ),
  installEngine: (version: string, engine: EngineChoice = 'asterisk') =>
    request<{ started: boolean; alreadyRunning?: boolean; needsDocker?: boolean; error?: string; command?: string; compose?: string }>(
      '/api/setup/engine/install', { method: 'POST', body: { version, engine } }
    ),
  engineCommand: (version: string) => request<EngineCommand>(`/api/setup/engine/command?version=${encodeURIComponent(version)}`),
  // The from-source build for a line, when the rolling registry tag is behind.
  engineBuild: (version: string) =>
    request<{ version: string; image: string; command: string }>(`/api/setup/engine/build?version=${encodeURIComponent(version)}`),

  meta: () => request<Meta>('/api/meta'),
  list: (entity: string, query: Record<string, any> = {}) => {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) if (v !== '' && v !== undefined && v !== null) params.set(k, String(v));
    const qs = params.toString();
    return request<{ rows: any[]; total: number }>(`/api/entities/${entity}${qs ? `?${qs}` : ''}`);
  },
  create: (entity: string, body: any) => request<{ row: any; token?: string }>(`/api/entities/${entity}`, { method: 'POST', body }),
  update: (entity: string, id: number, body: any) => request<{ row: any }>(`/api/entities/${entity}/${id}`, { method: 'PUT', body }),
  remove: (entity: string, id: number) => request<{ ok: boolean; reload?: MohReload }>(`/api/entities/${entity}/${id}`, { method: 'DELETE' }),
  exportUrl: (entity: string) => apiUrl(`/api/entities/${entity}/export.csv`),
  importCsv: (entity: string, csv: string) => request<{ imported: number; errors: string[] }>(`/api/entities/${entity}/import`, { method: 'POST', body: csv, raw: true }),
  download: async (entity: string) => {
    const res = await fetch(apiUrl(`/api/entities/${entity}/export.csv`), { credentials: 'include' });
    if (!res.ok) throw new ApiError('Export failed', res.status);
    return res.blob();
  },

  settings: () => request<{ values: Record<string, string> }>('/api/settings'),
  saveSettings: (values: Record<string, any>) => request<{ values: Record<string, string> }>('/api/settings', { method: 'PUT', body: values }),

  config: (write = false) => request<any>(`/api/config${write ? '?write=1' : ''}`),
  dialplanTest: (number: string, callerId: string) =>
    request<any>('/api/tools/dialplan-test', { method: 'POST', body: { number, callerId } }),

  dashboard: () => request<any>('/api/dashboard'),
  cdr: (query: Record<string, any> = {}) => {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) if (v !== '' && v !== undefined && v !== null) params.set(k, String(v));
    return request<{ rows: any[]; total: number }>(`/api/cdr?${params.toString()}`);
  },
  clearCdr: () => request('/api/cdr', { method: 'DELETE' }),
  audit: () => request<{ rows: any[] }>('/api/audit'),

  aiStatus: () => request<{
    configured: boolean; ttsModel: string; sttModel: string; voices: string[]; output: string;
  }>('/api/ai/status'),
  createRecording: (body: { name: string; text: string; voice?: string; language?: string }) =>
    request<{ row: any; file: string; text: string }>('/api/ai/recordings', { method: 'POST', body }),
  // A recording built from audio the operator already has (upload or mic).
  uploadRecording: async (name: string, blob: Blob, filename?: string) => {
    const res = await fetch(apiUrl('/api/recordings/audio'), {
      method: 'POST',
      headers: {
        'x-csrf': csrfHeader(),
        'Content-Type': 'application/octet-stream',
        'x-name': encodeURIComponent(name),
        'x-filename': encodeURIComponent(filename || 'recording.wav')
      },
      credentials: 'include',
      body: blob
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new ApiError((data && data.error) || `Upload failed (${res.status})`, res.status);
    return data as { row: any; file: string; converted: boolean; source: string };
  },
  // Replace one recording's audio in place, keeping every reference to it.
  replaceRecordingAudio: async (id: number, file: File | Blob, filename?: string) => {
    const res = await fetch(apiUrl(`/api/entities/recordings/${id}/audio`), {
      method: 'POST',
      headers: {
        'x-csrf': csrfHeader(),
        'Content-Type': 'application/octet-stream',
        'x-filename': encodeURIComponent(filename || (file instanceof File ? file.name : 'recording.wav'))
      },
      credentials: 'include',
      body: file
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new ApiError((data && data.error) || `Upload failed (${res.status})`, res.status);
    return data as { row: any; file: string; converted: boolean; source: string };
  },
  // Generate speech into a recording that already exists, so repairing one whose
  // file is missing keeps its name and every reference to it.
  generateRecordingAudio: (id: number, body: { text: string; voice?: string }) =>
    request<{ row: any; file: string; converted: boolean; source: string }>(
      `/api/entities/recordings/${id}/audio/ai`, { method: 'POST', body }
    ),
  createJingle: (body: { name: string; prompt: string; voice?: string }) =>
    request<{ row: any; file: string; tagline: string; seconds: number; directory: string; reload: MohReload }>('/api/ai/jingle', { method: 'POST', body }),
  // Upload own hold music; the server converts it to 8 kHz mono WAV.
  uploadMusicAudio: async (id: number, file: File) => {
    const res = await fetch(apiUrl(`/api/entities/music/${id}/audio`), {
      method: 'POST',
      headers: {
        'x-csrf': csrfHeader(),
        'Content-Type': 'application/octet-stream',
        'x-filename': encodeURIComponent(file.name)
      },
      credentials: 'include',
      body: file
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new ApiError((data && data.error) || `Upload failed (${res.status})`, res.status);
    return data as { file: string; directory: string; bytes: number; converted: boolean; source: string; replace: boolean; reload: MohReload };
  },
  // Ask Asterisk to re-read the hold-music directories; says whether it did.
  reloadMusic: () => request<{ reload: MohReload }>('/api/moh/reload', { method: 'POST' }),
  transcribe: async (blob: Blob) => {
    const res = await fetch(apiUrl('/api/ai/transcribe?format=wav'), {
      method: 'POST',
      headers: { 'x-csrf': csrfHeader(), 'Content-Type': 'audio/wav' },
      credentials: 'include',
      body: blob
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new ApiError((data && data.error) || 'Transcription failed', res.status);
    return data as { text: string };
  }
};

export function saveBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
