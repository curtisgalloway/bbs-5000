// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";

export type ToastKind = "ok" | "error";

/** A confirmation is `role="status"`; a failed action is `role="alert"`. */
export type ShowToast = (text: string, kind?: ToastKind) => void;

const ToastContext = createContext<ShowToast>(() => {});

export const useToast = (): ShowToast => useContext(ToastContext);

const OK_MS = 4000;
const ERROR_MS = 8000;

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toast, setToast] = useState<{ id: number; text: string; kind: ToastKind } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const next = useRef(0);

  const show = useCallback<ShowToast>((text, kind = "ok") => {
    clearTimeout(timer.current);
    next.current += 1;
    setToast({ id: next.current, text, kind });
    timer.current = setTimeout(() => setToast(null), kind === "error" ? ERROR_MS : OK_MS);
  }, []);

  useEffect(() => () => clearTimeout(timer.current), []);
  const value = useMemo(() => show, [show]);

  // Both live regions stay mounted from the start, empty, and the text goes into them: a region added
  // together with its text is often not announced. Only the one holding text is drawn as a toast.
  const slot = (kind: ToastKind) => {
    const shown = toast !== null && toast.kind === kind;
    return (
      <div className={shown ? `toast toast-${kind}` : undefined} role={kind === "error" ? "alert" : "status"}>
        {shown ? (
          <span key={toast.id}>
            <span className="shape" aria-hidden="true">{kind === "error" ? "✕" : "✓"}</span> {toast.text}
          </span>
        ) : null}
      </div>
    );
  };

  return (
    <ToastContext.Provider value={value}>
      {children}
      {slot("ok")}
      {slot("error")}
    </ToastContext.Provider>
  );
}
