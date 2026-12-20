import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, Loader2, RefreshCw } from "lucide-react";
import { api, errorMessage } from "./api";
import { AddVoiceModal } from "./components/AddVoiceModal";
import { LogoMark } from "./components/Brand";
import { LoginScreen } from "./components/LoginScreen";
import { ConfirmDialog } from "./components/ConfirmDialog";
import { EditVoiceModal } from "./components/EditVoiceModal";
import { Sidebar } from "./components/Sidebar";
import { Toast } from "./components/Toast";
import { isEngineId, normalizeSettings } from "./lib/constants";
import { Library } from "./pages/Library";
import { Studio } from "./pages/Studio";
import { SystemPage } from "./pages/System";
import { Voices } from "./pages/Voices";
import type {
  AuthState,
  Generation,
  RouteName,
  StudioPrefill,
  SystemInfo,
  ToastData,
  ToastTone,
  Voice,
} from "./types";

const ROUTE_HASHES: Record<RouteName, string> = {
  studio: "#/studio",
  voices: "#/voices",
  library: "#/library",
  system: "#/system",
};

function readRoute(): RouteName {
  try {
    const raw = window.location.hash.replace(/^#\/?/, "").split("?")[0].toLowerCase();
    if (raw === "voices" || raw === "library" || raw === "system") return raw;
  } catch {
    // Fall through to the studio.
  }
  return "studio";
}

function readStoredVoiceId(): string | null {
  try {
    return window.localStorage.getItem("echo.voiceId");
  } catch {
    return null;
  }
}

const GENERATIONS_PAGE_SIZE = 200;

// Load every page so Library search, filters and counts cover all recordings.
async function fetchAllGenerations(): Promise<Generation[]> {
  const all: Generation[] = [];
  let offset = 0;
  for (let page = 0; page < 100; page += 1) {
    const batch = await api.generations({ limit: GENERATIONS_PAGE_SIZE, offset });
    all.push(...batch);
    if (batch.length < GENERATIONS_PAGE_SIZE) break;
    offset += batch.length;
  }
  return all;
}

export default function App() {
  const [route, setRoute] = useState<RouteName>(() => readRoute());
  const [auth, setAuth] = useState<AuthState | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [authError, setAuthError] = useState<string | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [system, setSystem] = useState<SystemInfo | null>(null);
  const [voices, setVoices] = useState<Voice[]>([]);
  const [generations, setGenerations] = useState<Generation[]>([]);
  const [loading, setLoading] = useState(true);
  const [bootError, setBootError] = useState<string | null>(null);
  const [voiceId, setVoiceId] = useState<string | null>(() => readStoredVoiceId());
  const [addOpen, setAddOpen] = useState(false);
  const [editingVoice, setEditingVoice] = useState<Voice | null>(null);
  const [replacingVoice, setReplacingVoice] = useState<Voice | null>(null);
  const [prefill, setPrefill] = useState<StudioPrefill | null>(null);
  const [toast, setToast] = useState<ToastData | null>(null);
  const [pendingVoiceDelete, setPendingVoiceDelete] = useState<Voice | null>(null);
  const [deletingVoice, setDeletingVoice] = useState(false);
  const toastTimer = useRef<number | null>(null);

  const notify = useCallback((message: string, tone: ToastTone = "info") => {
    const id = Date.now() + Math.random();
    setToast({ id, message, tone });
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => {
      setToast((current) => (current && current.id === id ? null : current));
    }, 4600);
  }, []);

  useEffect(
    () => () => {
      if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    },
    [],
  );

  const checkAuth = useCallback(async () => {
    setAuthLoading(true);
    setAuthError(null);
    try {
      const state = await api.me();
      setAuth(state);
    } catch (error) {
      setAuthError(errorMessage(error));
    } finally {
      setAuthLoading(false);
    }
  }, []);

  const bootstrap = useCallback(async () => {
    setLoading(true);
    setBootError(null);
    try {
      const [nextSystem, nextVoices, nextGenerations] = await Promise.all([
        api.system(),
        api.voices(),
        fetchAllGenerations(),
      ]);
      setSystem(nextSystem);
      setVoices(nextVoices);
      setGenerations(nextGenerations);
    } catch (error) {
      setBootError(errorMessage(error));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void checkAuth();
  }, [checkAuth]);

  useEffect(() => {
    if (auth?.authenticated) {
      void bootstrap();
    } else if (auth && !auth.authenticated) {
      setLoading(false);
    }
  }, [auth?.authenticated, bootstrap]);

  useEffect(() => {
    const handleUnauthorized = () => {
      setAuth((current) =>
        current ? { ...current, authenticated: false, user: null, auth_method: null, api_key: null } : current,
      );
      setSystem(null);
      setVoices([]);
      setGenerations([]);
      setBootError(null);
      setEditingVoice(null);
      setReplacingVoice(null);
      setAddOpen(false);
    };
    window.addEventListener("echo:unauthorized", handleUnauthorized);
    return () => window.removeEventListener("echo:unauthorized", handleUnauthorized);
  }, []);

  const handleLogout = useCallback(async () => {
    try {
      await api.logout();
    } catch {
      // Clear the local view even if the server request fails.
    }
    setSystem(null);
    setVoices([]);
    setGenerations([]);
    setEditingVoice(null);
    setReplacingVoice(null);
    setAddOpen(false);
    await checkAuth();
  }, [checkAuth]);

  useEffect(() => {
    const handleHash = () => setRoute(readRoute());
    window.addEventListener("hashchange", handleHash);
    if (!window.location.hash) {
      window.history.replaceState(null, "", ROUTE_HASHES.studio);
    }
    return () => window.removeEventListener("hashchange", handleHash);
  }, []);

  const navigate = useCallback((next: RouteName) => {
    if (readRoute() === next) setRoute(next);
    else window.location.hash = ROUTE_HASHES[next];
    window.scrollTo({ top: 0, behavior: "auto" });
  }, []);

  useEffect(() => {
    if (loading) return;
    if (voices.length === 0) {
      if (voiceId !== null) setVoiceId(null);
      return;
    }
    if (!voiceId || !voices.some((voice) => voice.id === voiceId)) {
      setVoiceId(voices[0].id);
    }
  }, [voices, voiceId, loading]);

  useEffect(() => {
    try {
      if (voiceId) window.localStorage.setItem("echo.voiceId", voiceId);
      else window.localStorage.removeItem("echo.voiceId");
    } catch {
      // Ignore storage failures.
    }
  }, [voiceId]);

  // Keep the server-side engine status fresh (model load, preparing, errors).
  const booted = Boolean(system);
  useEffect(() => {
    if (!booted) return undefined;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      api
        .system()
        .then((fresh) => setSystem(fresh))
        .catch(() => undefined);
    }, 8000);
    return () => window.clearInterval(timer);
  }, [booted]);

  const refreshSystem = useCallback(async (): Promise<SystemInfo | null> => {
    try {
      const fresh = await api.system();
      setSystem(fresh);
      return fresh;
    } catch {
      return null;
    }
  }, []);

  const refreshGenerations = useCallback(async (): Promise<Generation[] | null> => {
    try {
      const fresh = await fetchAllGenerations();
      setGenerations(fresh);
      return fresh;
    } catch {
      return null;
    }
  }, []);

  // Background tabs slow down timers, so refresh the server state on return.
  useEffect(() => {
    const handleVisibility = () => {
      if (document.hidden) return;
      void refreshSystem();
      void refreshGenerations();
    };
    document.addEventListener("visibilitychange", handleVisibility);
    return () => document.removeEventListener("visibilitychange", handleVisibility);
  }, [refreshSystem, refreshGenerations]);

  const hasActive = generations.some(
    (generation) => generation.status === "queued" || generation.status === "running",
  );

  // While any job runs, keep the Library cards moving even if Studio is closed.
  useEffect(() => {
    if (!hasActive) return undefined;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      fetchAllGenerations()
        .then((fresh) => setGenerations(fresh))
        .catch(() => undefined);
    }, 2500);
    return () => window.clearInterval(timer);
  }, [hasActive]);

  const handleVoiceCreated = useCallback(
    (voice: Voice) => {
      setVoices((previous) => [voice, ...previous.filter((item) => item.id !== voice.id)]);
      setVoiceId(voice.id);
      setAddOpen(false);
      setPrefill(null);
      navigate("studio");
      notify(`“${voice.name}” is ready to use.`, "success");
      void refreshSystem();
    },
    [navigate, notify, refreshSystem],
  );

  const handleVoiceUpdated = useCallback(
    (voice: Voice) => {
      setVoices((previous) => previous.map((item) => (item.id === voice.id ? voice : item)));
      setEditingVoice(null);
      notify(`“${voice.name}” was updated.`, "success");
    },
    [notify],
  );

  const handleReferenceReplaced = useCallback(
    (voice: Voice) => {
      setVoices((previous) => previous.map((item) => (item.id === voice.id ? voice : item)));
      setReplacingVoice(null);
      notify(`Reference clip for “${voice.name}” was replaced.`, "success");
    },
    [notify],
  );

  const handleExportVoice = useCallback(
    async (voice: Voice) => {
      try {
        const exported = await api.exportVoice(voice.id);
        const slug =
          voice.name
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-+|-+$/g, "") || "voice";
        const blob = new Blob([JSON.stringify(exported, null, 2)], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = `${slug}.echo.json`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        URL.revokeObjectURL(url);
        notify(`“${voice.name}” was exported. Import it in Telno under Extensions → Clone a voice.`, "success");
      } catch (error) {
        notify(errorMessage(error), "error");
      }
    },
    [notify],
  );

  const handleExportLibrary = useCallback(async () => {
    setBulkBusy(true);
    try {
      const exported = await api.exportLibrary();
      const blob = new Blob([JSON.stringify(exported, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      const stamp = new Date().toISOString().slice(0, 10);
      link.href = url;
      link.download = `echo-library-${stamp}.echo.library.json`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      const count = Array.isArray(exported.voices) ? exported.voices.length : 0;
      notify(`Exported ${count} voice ${count === 1 ? "profile" : "profiles"} with consent recordings in one library file.`, "success");
    } catch (error) {
      notify(errorMessage(error), "error");
    } finally {
      setBulkBusy(false);
    }
  }, [notify]);

  const handleImportLibrary = useCallback(
    async (file: File) => {
      setBulkBusy(true);
      try {
        if (file.size > 60 * 1024 * 1024) {
          throw new Error("That library file is too large. Use a file under 60 MB.");
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(await file.text());
        } catch {
          throw new Error("That file is not valid JSON.");
        }
        const result = await api.importLibrary(parsed);
        const fresh = await api.voices();
        setVoices(fresh);
        notify(
          `Imported ${result.imported} voice ${result.imported === 1 ? "profile" : "profiles"}${
            result.skipped ? ` and skipped ${result.skipped} existing` : ""
          }.`,
          "success",
        );
        void refreshSystem();
      } catch (error) {
        notify(errorMessage(error), "error");
      } finally {
        setBulkBusy(false);
      }
    },
    [notify, refreshSystem],
  );

  const handleDeleteVoice = async () => {
    if (!pendingVoiceDelete) return;
    const target = pendingVoiceDelete;
    setDeletingVoice(true);
    try {
      await api.deleteVoice(target.id);
      const remaining = voices.filter((voice) => voice.id !== target.id);
      setVoices(remaining);
      if (voiceId === target.id) setVoiceId(remaining[0]?.id ?? null);
      setPendingVoiceDelete(null);
      setEditingVoice((current) => (current?.id === target.id ? null : current));
      setReplacingVoice((current) => (current?.id === target.id ? null : current));
      notify(`“${target.name}” was deleted.`, "success");
      void refreshSystem();
      void refreshGenerations();
    } catch (error) {
      notify(errorMessage(error), "error");
      setPendingVoiceDelete(null);
    } finally {
      setDeletingVoice(false);
    }
  };

  const handleUseVoice = (id: string) => {
    setVoiceId(id);
    navigate("studio");
  };

  const handleReuse = (generation: Generation) => {
    const hasVoice = Boolean(generation.voice_id && voices.some((voice) => voice.id === generation.voice_id));
    const nextVoiceId = hasVoice
      ? generation.voice_id
      : voiceId && voices.some((voice) => voice.id === voiceId)
        ? voiceId
        : voices[0]?.id ?? null;
    if (nextVoiceId) setVoiceId(nextVoiceId);
    const engine = isEngineId(generation.engine) ? generation.engine : "nano";
    setPrefill({
      nonce: Date.now(),
      text: generation.text,
      engine,
      language: generation.language || "en",
      settings: normalizeSettings(generation.settings),
      voiceId: nextVoiceId,
    });
    navigate("studio");
    notify(
      hasVoice
        ? "Script and settings loaded. Generate a new take."
        : "Script and settings loaded. Pick a voice to generate it.",
      "info",
    );
  };

  if (authLoading) {
    return (
      <div className="boot-screen">
        <div className="boot-card">
          <LogoMark size={54} />
          <span className="eyebrow eyebrow--accent">Protected voice studio</span>
          <h1>Echo</h1>
          <div className="boot-loader" role="status">
            <Loader2 size={17} className="spin" aria-hidden="true" />
            Checking your sign-in
          </div>
        </div>
      </div>
    );
  }

  if (authError) {
    return (
      <div className="boot-screen">
        <div className="boot-card boot-card--error">
          <LogoMark size={54} />
          <span className="eyebrow eyebrow--accent">Protected voice studio</span>
          <h1>Echo</h1>
          <div className="boot-error">
            <AlertTriangle size={20} aria-hidden="true" />
            <div>
              <strong>Cannot reach the Echo server</strong>
              <p>{authError}</p>
            </div>
          </div>
          <div className="boot-actions">
            <button type="button" className="btn btn--accent" onClick={() => void checkAuth()}>
              <RefreshCw size={16} aria-hidden="true" /> Try again
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!auth || !auth.authenticated) {
    return (
      <LoginScreen
        sso={auth?.sso ?? null}
        onAuthenticated={(state) => {
          setAuth(state);
          setBootError(null);
        }}
      />
    );
  }

  if (loading && !system) {
    return (
      <div className="boot-screen">
        <div className="boot-card">
          <LogoMark size={54} />
          <span className="eyebrow eyebrow--accent">Voice cloning studio</span>
          <h1>Echo</h1>
          <p className="boot-text">Starting your studio.</p>
          <div className="boot-loader" role="status">
            <Loader2 size={17} className="spin" aria-hidden="true" />
            Checking the engine and your library
          </div>
        </div>
      </div>
    );
  }

  if (!system) {
    return (
      <div className="boot-screen">
        <div className="boot-card boot-card--error">
          <LogoMark size={54} />
          <span className="eyebrow eyebrow--accent">Voice cloning studio</span>
          <h1>Echo</h1>
          <div className="boot-error">
            <AlertTriangle size={20} aria-hidden="true" />
            <div>
              <strong>Cannot reach the Echo server</strong>
              <p>{bootError ?? "The backend did not answer. Try again."}</p>
            </div>
          </div>
          <div className="boot-actions">
            <button type="button" className="btn btn--accent" onClick={() => void bootstrap()}>
              <RefreshCw size={16} aria-hidden="true" /> Try again
            </button>
          </div>
        </div>
      </div>
    );
  }

  const completedCount = generations.filter((generation) => generation.status === "done").length;

  return (
    <div className="app-shell">
      <Sidebar
        route={route}
        onNavigate={navigate}
        system={system}
        voiceCount={voices.length}
        recordingCount={completedCount}
        userEmail={auth.user?.email ?? null}
        authMethod={auth.auth_method}
        onLogout={() => void handleLogout()}
      />

      <main className="app-main">
        <div className="page-container" key={route}>
          {route === "studio" && (
            <Studio
              system={system}
              voices={voices}
              voiceId={voiceId}
              onVoiceChange={setVoiceId}
              onAddVoice={() => setAddOpen(true)}
              onGenerationsChanged={refreshGenerations}
              notify={notify}
              prefill={prefill}
              navigate={navigate}
            />
          )}

          {route === "voices" && (
            <Voices
              system={system}
              voices={voices}
              onAdd={() => setAddOpen(true)}
              onUse={handleUseVoice}
              onEditRequest={(voice) => setEditingVoice(voice)}
              onReplaceRequest={(voice) => setReplacingVoice(voice)}
              onExportRequest={(voice) => void handleExportVoice(voice)}
              onDeleteRequest={(voice) => setPendingVoiceDelete(voice)}
              onExportLibrary={() => void handleExportLibrary()}
              onImportLibrary={(file) => void handleImportLibrary(file)}
              bulkBusy={bulkBusy}
            />
          )}

          {route === "library" && (
            <Library
              system={system}
              generations={generations}
              onRefresh={refreshGenerations}
              onReuse={handleReuse}
              notify={notify}
              navigate={navigate}
            />
          )}

          {route === "system" && (
            <SystemPage
              system={system}
              auth={auth}
              onRefresh={refreshSystem}
              onSystemChange={setSystem}
              notify={notify}
            />
          )}
        </div>
      </main>

      <AddVoiceModal
        open={addOpen || Boolean(replacingVoice)}
        onClose={() => {
          setAddOpen(false);
          setReplacingVoice(null);
        }}
        onCreated={handleVoiceCreated}
        replaceVoice={replacingVoice}
        onReferenceReplaced={handleReferenceReplaced}
      />

      <EditVoiceModal
        voice={editingVoice}
        onClose={() => setEditingVoice(null)}
        onUpdated={handleVoiceUpdated}
        onSilentUpdate={(voice) =>
          setVoices((previous) => previous.map((item) => (item.id === voice.id ? voice : item)))
        }
      />

      <ConfirmDialog
        open={Boolean(pendingVoiceDelete)}
        title={pendingVoiceDelete ? `Delete “${pendingVoiceDelete.name}”?` : "Delete voice?"}
        message="Its reference audio will be removed from this computer. Recordings already made with this voice stay in your Library."
        confirmLabel="Delete voice"
        busy={deletingVoice}
        onConfirm={() => void handleDeleteVoice()}
        onCancel={() => {
          if (!deletingVoice) setPendingVoiceDelete(null);
        }}
      />

      <Toast toast={toast} onDismiss={() => setToast(null)} />
    </div>
  );
}
