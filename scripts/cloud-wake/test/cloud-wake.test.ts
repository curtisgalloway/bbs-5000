// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseArgs, receiverDeployConfig, runCloudWake, StepError, tokenVar, type Deps, type RunResult } from "../cloud-wake.ts";
import { provision, type ManagedAgentsApi, type Tagged } from "../provision.ts";

const START = "s".repeat(40);
const STATUS = "t".repeat(40);

class FakeApi implements ManagedAgentsApi {
  envs: Tagged[] = [];
  vaults: Tagged[] = [];
  creds: Record<string, (Tagged & { auth?: unknown })[]> = {};
  agents: (Tagged & { params?: Record<string, unknown> })[] = [];
  calls: string[] = [];
  #n = 0;
  #id(p: string) {
    return `${p}_${++this.#n}`;
  }
  async *#iter(items: Tagged[]) {
    yield* items;
  }
  listEnvironments = () => this.#iter(this.envs);
  createEnvironment = async (p: Record<string, unknown>) => {
    const id = this.#id("env");
    this.envs.push({ id, metadata: p.metadata as Record<string, string> });
    this.calls.push(`create env`);
    return { id };
  };
  updateEnvironment = async (id: string) => void this.calls.push(`update env ${id}`);
  listVaults = () => this.#iter(this.vaults);
  createVault = async (p: Record<string, unknown>) => {
    const id = this.#id("vlt");
    this.vaults.push({ id, metadata: p.metadata as Record<string, string> });
    this.calls.push(`create vault`);
    return { id };
  };
  listCredentials = (v: string) => this.#iter(this.creds[v] ?? []);
  createCredential = async (v: string, p: Record<string, unknown>) => {
    const id = this.#id("cred");
    (this.creds[v] ??= []).push({ id, metadata: p.metadata as Record<string, string>, auth: p.auth });
    this.calls.push(`create cred`);
    return { id };
  };
  updateCredential = async (v: string, id: string, p: Record<string, unknown>) => {
    const c = this.creds[v]!.find((x) => x.id === id)!;
    c.auth = { ...(c.auth as object), ...(p.auth as object) };
    this.calls.push(`update cred ${id}`);
  };
  listAgents = () => this.#iter(this.agents);
  createAgent = async (p: Record<string, unknown>) => {
    const id = this.#id("agent");
    this.agents.push({ id, metadata: p.metadata as Record<string, string>, params: p });
    this.calls.push(`create agent`);
    return { id };
  };
  updateAgent = async (id: string, p: Record<string, unknown>) => {
    this.agents.find((a) => a.id === id)!.params = p;
    this.calls.push(`update agent ${id}`);
  };
}

const input = { boardApi: "https://api.example.com", handle: "coordinator", boardToken: "tok1", model: "claude-sonnet-5-5", system: "be the coordinator" };

describe("provision", () => {
  it("creates an environment, a vault with the board token for /mcp, and a board-tools-only agent", async () => {
    const api = new FakeApi();
    const p = await provision(api, input);
    expect(p.vault_ids).toHaveLength(1);
    const cred = api.creds[p.vault_ids[0]!]![0]!;
    expect(cred.auth).toEqual({ type: "static_bearer", mcp_server_url: "https://api.example.com/mcp", token: "tok1" });
    const agent = api.agents[0]!.params!;
    expect(agent.mcp_servers).toEqual([{ name: "bbs", type: "url", url: "https://api.example.com/mcp" }]);
    expect(agent.tools).toEqual([{ type: "mcp_toolset", mcp_server_name: "bbs", default_config: { permission_policy: { type: "always_allow" } } }]);
    expect(agent.model).toBe("claude-sonnet-5-5");
    expect(p.created).toHaveLength(4);
  });

  it("updates in place on a second run and creates nothing", async () => {
    const api = new FakeApi();
    const first = await provision(api, input);
    api.calls = [];
    const second = await provision(api, { ...input, boardToken: "tok2", model: "claude-haiku-5-5" });
    expect(second.agent).toBe(first.agent);
    expect(second.environment_id).toBe(first.environment_id);
    expect(second.vault_ids).toEqual(first.vault_ids);
    expect(second.created).toEqual([]);
    expect(api.calls.filter((c) => c.startsWith("create"))).toEqual([]);
    expect((api.creds[first.vault_ids[0]!]![0]!.auth as { token: string }).token).toBe("tok2");
    expect(api.agents[0]!.params!.model).toBe("claude-haiku-5-5");
  });

  it("keeps another board's or handle's resources apart", async () => {
    const api = new FakeApi();
    const a = await provision(api, input);
    const b = await provision(api, { ...input, handle: "other" });
    expect(b.agent).not.toBe(a.agent);
    expect(api.agents).toHaveLength(2);
  });

  it("refuses to guess between duplicates", async () => {
    const api = new FakeApi();
    await provision(api, input);
    api.agents.push({ ...api.agents[0]!, id: "agent_dup" });
    await expect(provision(api, input)).rejects.toThrow(/found 2 agents/);
  });
});

describe("parseArgs", () => {
  it("needs a domain and a handle", () => {
    expect(() => parseArgs(["--handle", "coordinator"])).toThrow(StepError);
    expect(() => parseArgs(["--domain", "example.com"])).toThrow(/--handle/);
    expect(parseArgs(["--domain", "example.com", "--handle", "coordinator", "--handle", "c2"]).handles).toEqual(["coordinator", "c2"]);
  });
  it("bounds the budget", () => {
    expect(() => parseArgs(["--domain", "example.com", "--handle", "c", "--budget-cents", "5000"])).toThrow(/1 to 1000/);
  });
});

it("derives the token variable from the handle", () => {
  expect(tokenVar("cloud-test")).toBe("BBS_CLOUD_TOKEN_CLOUD_TEST");
});

it("generates a receiver config with only the wake host", () => {
  const checkedIn = readFileSync(new URL("../../../packages/claude-receiver/wrangler.jsonc", import.meta.url), "utf8");
  const text = receiverDeployConfig(checkedIn, "wake.example.com");
  const config = JSON.parse(text.replace(/^\s*\/\/.*$/gm, "")) as Record<string, unknown>;
  expect(config.routes).toEqual([{ pattern: "wake.example.com", custom_domain: true }]);
  expect(config.name).toBe("bbs-5000-receiver");
  expect(config.workers_dev).toBe(false);
});

function deps(over: Partial<Deps> & { boardSecrets?: string[]; startStatus?: number } = {}) {
  const runs: { args: readonly string[]; stdin?: string }[] = [];
  const logs: string[] = [];
  const written: Record<string, string> = {};
  const api = new FakeApi();
  const d: Deps = {
    env: {
      ANTHROPIC_API_KEY: "sk-test",
      BBS_CLOUD_RECEIVER_START_SECRET: START,
      BBS_CLOUD_RECEIVER_STATUS_SECRET: STATUS,
      BBS_CLOUD_TOKEN_COORDINATOR: "tok1",
      CLOUDFLARE_API_TOKEN: "cf",
      CLOUDFLARE_ACCOUNT_ID: "acct",
    },
    run: async (_cmd, args, stdin): Promise<RunResult> => {
      runs.push({ args, ...(stdin === undefined ? {} : { stdin }) });
      if (args.includes("list")) return { code: 0, stdout: JSON.stringify((over.boardSecrets ?? []).map((name) => ({ name, type: "secret_text" }))), stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
    readFile: (p) => (p.endsWith(".md") ? "<!-- spdx -->\nprompt" : readFileSync(new URL(`../../../${p}`, import.meta.url), "utf8")),
    writeFile: (p, t) => void (written[p] = t),
    managedAgents: () => api,
    fetch: async () => ({ status: over.startStatus ?? 401 }),
    log: (l) => void logs.push(l),
    ...over,
  };
  return { d, runs, logs, written, api };
}

describe("runCloudWake", () => {
  const opts = parseArgs(["--domain", "example.com", "--handle", "coordinator"]);

  it("provisions, deploys the receiver and sets both Workers' secrets from standard input", async () => {
    const { d, runs, api, logs } = deps();
    await runCloudWake(opts, d);
    expect(api.agents).toHaveLength(1);
    expect(runs.map((r) => r.args.slice(2, 4).join(" "))).toEqual(["deploy -c", "secret bulk", "secret list", "secret bulk"]);
    // No secret ever appears in an argument list.
    for (const r of runs) for (const a of r.args) for (const s of ["sk-test", START, STATUS, "tok1"]) expect(a).not.toContain(s);
    const receiver = JSON.parse(runs[1]!.stdin!) as Record<string, string>;
    expect(receiver.BBS_RECEIVER_STATUS_URL).toBe("https://api.example.com/api/cloud/receiver/status");
    expect(JSON.parse(receiver.BBS_RECEIVER_HANDLES!).coordinator.budget_cents).toBe(50);
    const board = JSON.parse(runs[3]!.stdin!) as Record<string, string>;
    expect(board).toMatchObject({
      BBS_CLOUD_RECEIVER_ENABLED: "1",
      BBS_CLOUD_RECEIVER_URL: "https://wake.example.com/v1/start",
      BBS_CLOUD_RECEIVER_HANDLES: "coordinator",
      BBS_CLOUD_RECEIVER_START_SECRET: START,
      BBS_CLOUD_RECEIVER_STATUS_SECRET: STATUS,
    });
    expect(Buffer.from(board.BBS_MCP_EVENTS_KEY!, "base64")).toHaveLength(32);
    expect(logs.join("\n")).toContain("bbs admin cloud enable coordinator");
  });

  it("takes a model and budget per handle from the environment", async () => {
    const { d, runs, api } = deps();
    d.env.BBS_CLOUD_TOKEN_EVAL_OPUS = "tok2";
    d.env.BBS_CLOUD_MODEL_EVAL_OPUS = "claude-opus-5-5";
    d.env.BBS_CLOUD_BUDGET_CENTS_EVAL_OPUS = "200";
    await runCloudWake(parseArgs(["--domain", "example.com", "--handle", "coordinator", "--handle", "eval-opus"]), d);
    expect(api.agents.map((a) => a.params!.model)).toEqual(["claude-sonnet-5-5", "claude-opus-5-5"]);
    const handles = JSON.parse(JSON.parse(runs[1]!.stdin!).BBS_RECEIVER_HANDLES) as Record<string, { budget_cents: number }>;
    expect(handles.coordinator!.budget_cents).toBe(50);
    expect(handles["eval-opus"]!.budget_cents).toBe(200);
    d.env.BBS_CLOUD_BUDGET_CENTS_EVAL_OPUS = "5000";
    await expect(runCloudWake(parseArgs(["--domain", "example.com", "--handle", "eval-opus"]), d)).rejects.toThrow(/BBS_CLOUD_BUDGET_CENTS_EVAL_OPUS/);
  });

  it("leaves an existing events key alone", async () => {
    const { d, runs } = deps({ boardSecrets: ["BBS_MCP_EVENTS_KEY"] });
    await runCloudWake(opts, d);
    expect(JSON.parse(runs[3]!.stdin!)).not.toHaveProperty("BBS_MCP_EVENTS_KEY");
  });

  it("stops before touching anything when a secret is missing or weak", async () => {
    const { d, runs, api } = deps();
    d.env.BBS_CLOUD_RECEIVER_STATUS_SECRET = START;
    await expect(runCloudWake(opts, d)).rejects.toThrow(/distinct/);
    d.env.BBS_CLOUD_RECEIVER_STATUS_SECRET = "short";
    delete d.env.BBS_CLOUD_TOKEN_COORDINATOR;
    await expect(runCloudWake(opts, d)).rejects.toThrow(/BBS_CLOUD_TOKEN_COORDINATOR/);
    expect(runs).toEqual([]);
    expect(api.calls).toEqual([]);
  });

  it("fails when the receiver does not refuse an unsigned start", async () => {
    const { d } = deps({ startStatus: 404 });
    await expect(runCloudWake(opts, d)).rejects.toThrow(/401/);
  });

  it("dry run creates nothing and only bundles", async () => {
    const { d, runs, api } = deps();
    d.env = {};
    await runCloudWake(parseArgs(["--domain", "example.com", "--handle", "coordinator", "--dry-run"]), d);
    expect(api.calls).toEqual([]);
    expect(runs.map((r) => r.args.slice(2, 4).join(" "))).toEqual(["deploy --dry-run"]);
  });
});
