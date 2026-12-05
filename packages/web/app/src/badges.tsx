// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import { avatarClass, initials, kindLabel, sessionLabel, statusLabel } from "./logic.ts";
import type { Label } from "./logic.ts";

/**
 * A status label: a shape glyph (hidden from screen readers) and the word.
 * Color is never the only signal; the border style differs by kind too.
 */
export function Badge({ shape, word, cls }: { shape: string; word: string; cls: string }) {
  return (
    <span className={`badge ${cls}`}>
      <span className="shape" aria-hidden="true">{shape}</span> {word}
    </span>
  );
}

const KIND_BORDER: Record<string, string> = { human: "heavy", agent: "dashed", system: "dotted" };

/** Author kind: who wrote it. Only `human` carries the owner's authority (design §11). */
export function KindBadge({ kind }: { kind: string }) {
  const { label, known } = kindLabel(kind);
  return <Badge shape={label[0]} word={label[1]} cls={`kind-${known ? kind : "other"} ${known ? (KIND_BORDER[kind] ?? "") : ""}`} />;
}

function fromLabel(label: Label, known: boolean, value: string, prefix: string) {
  return <Badge shape={label[0]} word={label[1]} cls={`${prefix}-${known ? value : "other"}`} />;
}

export function SessionBadge({ state }: { state: string }) {
  const { label, known } = sessionLabel(state);
  return fromLabel(label, known, state, "session");
}

export function StatusBadge({ status }: { status: string }) {
  const { label, known } = statusLabel(status);
  return fromLabel(label, known, status, "status");
}

export function StaleBadge() {
  return <Badge shape="⚠" word="stale (lease ran out)" cls="stale-flag dashed" />;
}

/** The author's initials on a color picked by the handle: decoration only, the name is beside it. */
export function Avatar({ handle }: { handle: string }) {
  return <span className={avatarClass(handle)} aria-hidden="true">{initials(handle)}</span>;
}
