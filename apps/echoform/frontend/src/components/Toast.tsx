import { AlertCircle, CheckCircle2, Info, X } from "lucide-react";
import type { ToastData } from "../types";

interface ToastProps {
  toast: ToastData | null;
  onDismiss: () => void;
}

export function Toast({ toast, onDismiss }: ToastProps) {
  if (!toast) return null;
  const Icon = toast.tone === "success" ? CheckCircle2 : toast.tone === "error" ? AlertCircle : Info;
  return (
    <div className={`toast toast--${toast.tone}`} role="status" aria-live="polite">
      <Icon size={18} aria-hidden="true" />
      <span className="toast__message">{toast.message}</span>
      <button type="button" className="toast__close" onClick={onDismiss} aria-label="Dismiss message">
        <X size={15} aria-hidden="true" />
      </button>
    </div>
  );
}
