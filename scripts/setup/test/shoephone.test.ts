// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import { generateConfig, parseShoephone } from "../config.ts";

const approver = { name: "phone", credential_id: "Y3JlZA", alg: -7, jwk: { kty: "EC", crv: "P-256", x: "eA", y: "eQ" } };

describe("the Shoephone vars (design §12 item 18)", () => {
  it("reads a good file and keeps only the key's public fields", () => {
    const read = parseShoephone(JSON.stringify({ origin: "https://approve.example", approvers: [{ ...approver, extra: 1 }] }));
    expect(read).toEqual({ origin: "https://approve.example", approvers: JSON.stringify([approver]) });
  });

  it("refuses what the board would not use", () => {
    expect(parseShoephone("not json")).toMatch(/not JSON/);
    expect(parseShoephone(JSON.stringify({ origin: "http://approve.example", approvers: [approver] }))).toMatch(/https/);
    expect(parseShoephone(JSON.stringify({ origin: "https://approve.example/x", approvers: [approver] }))).toMatch(/no path/);
    expect(parseShoephone(JSON.stringify({ origin: "https://approve.example", approvers: [] }))).toMatch(/non-empty/);
    expect(parseShoephone(JSON.stringify({ origin: "https://approve.example", approvers: [{ ...approver, alg: -257 }] }))).toMatch(/alg -7/);
  });

  it("writes the two vars only when approval is required", () => {
    const vars = { origin: "https://approve.example", approvers: JSON.stringify([approver]) };
    const on = generateConfig("{}", undefined, undefined, undefined, { required: true }, undefined, vars) as { vars: Record<string, string> };
    expect(on.vars).toMatchObject({ BBS_REQUIRE_APPROVAL: "1", BBS_SHOEPHONE_ORIGIN: "https://approve.example", BBS_SHOEPHONE_APPROVERS: vars.approvers });
    const off = generateConfig("{}", undefined, undefined, undefined, {}, undefined, vars) as { vars?: Record<string, string> };
    expect(off.vars?.BBS_SHOEPHONE_ORIGIN).toBeUndefined();
  });
});
