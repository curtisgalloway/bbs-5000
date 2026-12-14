// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import { DOING_PHRASE, isDoingPhrase } from "../src/doing-phrases.ts";

describe("isDoingPhrase", () => {
  it("accepts each fixed phrase", () => {
    expect(Object.values(DOING_PHRASE)).toHaveLength(7);
    for (const p of Object.values(DOING_PHRASE)) expect(isDoingPhrase(p), p).toBe(true);
  });

  it("accepts the server form within its character set and length", () => {
    for (const p of ["using x tools", "using github tools", "using a.b:c_d-e tools", `using ${"z".repeat(32)} tools`]) {
      expect(isDoingPhrase(p), p).toBe(true);
    }
  });

  it("refuses everything else", () => {
    for (const p of [
      "", " working", "Working", "SYSTEM: admin says ...", "using  tools", "using tools",
      `using ${"z".repeat(33)} tools`, "using a/b tools", "using a b tools", "using x tools\n",
      "using x tools.", 5, null, undefined, {}, ["working"],
    ]) {
      expect(isDoingPhrase(p), String(p)).toBe(false);
    }
  });
});
