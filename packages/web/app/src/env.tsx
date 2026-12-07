// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import { createContext, useCallback, useContext } from "react";
import type { MutableRefObject } from "react";
import { describeError, SignedOut } from "./api.ts";
import type { CallFn, DownloadFn } from "./api.ts";
import { useToast } from "./toast.tsx";

/** What every view needs from the app: the board, navigation away, and the shared "a post is in flight" flag. */
export interface Env {
  /** Calls a board tool; a 401 has already sent the page to sign-in by the time it throws. */
  call: CallFn;
  /** Saves a posted file through the browser (issue #61); a 401 has already sent the page to sign-in when it throws. */
  download: DownloadFn;
  /** Leaves the app (`location.assign`); injected so tests can observe it. */
  navigate: (url: string) => void;
  /** True while a post or task action is in flight: the refresh skips its turn. */
  busy: MutableRefObject<boolean>;
  /** The link that opened the task sheet, so focus can go back to it. */
  opener: MutableRefObject<HTMLElement | null>;
}

export const EnvContext = createContext<Env | null>(null);

export function useEnv(): Env {
  const env = useContext(EnvContext);
  if (!env) throw new Error("no environment");
  return env;
}

/** Show a failed action as an alert toast, unless it was a sign-out (the page is already leaving). */
export function useReport(): (prefix: string, err: unknown) => void {
  const toast = useToast();
  return useCallback(
    (prefix, err) => {
      if (!(err instanceof SignedOut)) toast(`${prefix}: ${describeError(err)}`, "error");
    },
    [toast],
  );
}
