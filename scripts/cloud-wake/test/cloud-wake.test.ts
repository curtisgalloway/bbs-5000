// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { loadProfile, parseArgs, profilePaths, PROFILE_DIR, receiverDeployConfig, runCloudWake, StepError, tokenVar, type Deps, type RunResult } from "../cloud-wake.ts";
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

describe("provision with extra MCP servers", () => {
  const extra = [{ name: "app", url: "https://app.example.com/mcp", token: "apptok" }];

  it("gives the agent each server's toolset and a credential per server in one vault", async () => {
    const api = new FakeApi();
    const p = await provision(api, { ...input, handle: "app-inbox", extraMcp: extra });
    const creds = api.creds[p.vault_ids[0]!]!;
    expect(creds.map((c) => c.auth)).toEqual([
      { type: "static_bearer", mcp_server_url: "https://api.example.com/mcp", token: "tok1" },
      { type: "static_bearer", mcp_server_url: "https://app.example.com/mcp", token: "apptok" },
    ]);
    const agent = api.agents[0]!.params!;
    expect(agent.mcp_servers).toEqual([
      { name: "bbs", type: "url", url: "https://api.example.com/mcp" },
      { name: "app", type: "url", url: "https://app.example.com/mcp" },
    ]);
    expect((agent.tools as { mcp_server_name: string }[]).map((t) => t.mcp_server_name)).toEqual(["bbs", "app"]);
    // A second run with a new token updates that credential only.
    api.calls = [];
    await provision(api, { ...input, handle: "app-inbox", extraMcp: [{ ...extra[0]!, token: "apptok2" }] });
    expect(api.calls.filter((c) => c.startsWith("create"))).toEqual([]);
    expect((creds[1]!.auth as { token: string }).token).toBe("apptok2");
  });

  it("reports, and keeps, a credential for a server the handle dropped", async () => {
    const api = new FakeApi();
    await provision(api, { ...input, handle: "app-inbox", extraMcp: extra });
    const again = await provision(api, { ...input, handle: "app-inbox", extraMcp: [] });
    expect(again.stale).toEqual([expect.stringContaining("(https://app.example.com/mcp)")]);
    expect(api.creds[again.vault_ids[0]!]).toHaveLength(2);
    expect((api.agents[0]!.params!.mcp_servers as unknown[]).length).toBe(1);
  });

  it("refuses a clash with the board, a repeat, plain http or a bad name", async () => {
    const api = new FakeApi();
    for (const bad of [
      [{ name: "bbs", url: "https://x.example.com/mcp", token: "t" }],
      [{ name: "app", url: "https://api.example.com/mcp", token: "t" }],
      [extra[0]!, { ...extra[0]!, name: "app2" }],
      [{ name: "app", url: "http://app.example.com/mcp", token: "t" }],
      [{ name: "App!", url: "https://app.example.com/mcp", token: "t" }],
      [{ name: "app", url: "https://app.example.com/mcp", token: "" }],
      // The same server written differently is still the same server.
      [{ name: "app", url: "https://API.example.com:443/mcp/", token: "t" }],
      [extra[0]!, { ...extra[0]!, name: "app2", url: "https://app.example.com/mcp/" }],
      [{ name: "app", url: "https://u:pw@app.example.com/mcp", token: "t" }],
      [{ name: "app", url: "https://app.example.com/mcp?key=x", token: "t" }],
    ]) {
      await expect(provision(api, { ...input, extraMcp: bad })).rejects.toThrow();
    }
    expect(api.agents).toHaveLength(0);
  });
});

describe("loadProfile", () => {
  const files: Record<string, string> = {
    "/p/profile.json": JSON.stringify({
      system_prompt_file: "prompt.md",
      mcp_servers: [{ name: "app", url: "https://app.example.com/mcp", token_env: "APP_TOKEN" }],
    }),
    "/p/prompt.md": "<!--\nSPDX\n-->\n\nYou file things.",
  };
  const read = (p: string) => {
    const f = files[p];
    if (f === undefined) throw new Error("ENOENT");
    return f;
  };

  it("reads the prompt next to the profile and strips the license comment", () => {
    expect(loadProfile("/p/profile.json", read)).toEqual({
      system: "You file things.",
      servers: [{ name: "app", url: "https://app.example.com/mcp", tokenEnv: "APP_TOKEN" }],
    });
  });

  it("refuses a missing file, bad JSON, unknown keys, a token in the file and bad servers", () => {
    const withFile = (text: string) => (p: string) => (p === "/p/x.json" ? text : read(p));
    expect(() => loadProfile("/p/none.json", read)).toThrow(/cannot read/);
    expect(() => loadProfile("/p/x.json", withFile("{"))).toThrow(/not JSON/);
    expect(() => loadProfile("/p/x.json", withFile('{"system_prompt_file":"prompt.md","token":"x"}'))).toThrow(/unknown key/);
    expect(() => loadProfile("/p/x.json", withFile('{"system_prompt_file":"missing.md"}'))).toThrow(/cannot read missing.md/);
    expect(() =>
      loadProfile("/p/x.json", withFile('{"system_prompt_file":"prompt.md","mcp_servers":[{"name":"app","url":"https://a.example.com/mcp","token_env":"lower"}]}')),
    ).toThrow(/token_env/);
    expect(() =>
      loadProfile("/p/x.json", withFile('{"system_prompt_file":"prompt.md","mcp_servers":[{"name":"bbs","url":"https://a.example.com/mcp","token_env":"A_TOKEN"}]}')),
    ).toThrow(/used twice/);
    // Never one of the script's own secrets, which would go to the profile's server.
    for (const v of ["ANTHROPIC_API_KEY", "CLOUDFLARE_API_TOKEN", "BBS_CLOUD_TOKEN_COORDINATOR", "PATH", "APP_KEY"]) {
      expect(() =>
        loadProfile("/p/x.json", withFile(`{"system_prompt_file":"prompt.md","mcp_servers":[{"name":"app","url":"https://a.example.com/mcp","token_env":"${v}"}]}`)),
      ).toThrow(/token_env/);
    }
    // The prompt must sit inside the profile's folder.
    for (const f of ["/etc/passwd", "../secret.md", "sub/../../x.md"]) {
      expect(() => loadProfile("/p/x.json", withFile(JSON.stringify({ system_prompt_file: f })))).toThrow(/inside the profile's folder/);
    }
  });
});

describe("parseArgs", () => {
  it("needs a domain and a handle", () => {
    expect(() => parseArgs(["--handle", "coordinator"])).toThrow(StepError);
    expect(() => parseArgs(["--domain", "example.com"])).toThrow(/--handle/);
    expect(parseArgs(["--domain", "example.com", "--handle", "coordinator", "--handle", "c2"]).handles).toEqual(["coordinator", "c2"]);
  });
  it("takes a profile only for a named handle, once", () => {
    const base = ["--domain", "example.com", "--handle", "coordinator", "--handle", "app-inbox"];
    expect(parseArgs([...base, "--profile", "app-inbox=profiles/app.json"]).profiles).toEqual({ "app-inbox": "profiles/app.json" });
    expect(() => parseArgs([...base, "--profile", "other=x.json"])).toThrow(/not a --handle/);
    expect(() => parseArgs([...base, "--profile", "app-inbox"])).toThrow(/<handle>=<file>/);
    expect(() => parseArgs([...base, "--profile", "app-inbox=a.json", "--profile", "app-inbox=b.json"])).toThrow(/two profiles/);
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

  it("gives a profiled handle its own prompt and servers, and needs its token", async () => {
    const files: Record<string, string> = {
      "/x/app.json": JSON.stringify({
        system_prompt_file: "app.md",
        mcp_servers: [{ name: "app", url: "https://app.example.com/mcp", token_env: "APP_AGENT_TOKEN" }],
      }),
      "/x/app.md": "<!-- spdx -->\nfile the inbox",
    };
    const two = parseArgs(["--domain", "example.com", "--handle", "coordinator", "--handle", "app-inbox", "--profile", "app-inbox=/x/app.json"]);
    const { d, runs, api, logs, written } = deps();
    const plainRead = d.readFile;
    d.readFile = (p) => files[p] ?? plainRead(p);
    d.env.BBS_CLOUD_TOKEN_APP_INBOX = "tok2";
    await expect(runCloudWake(two, d)).rejects.toThrow(/APP_AGENT_TOKEN/);
    expect(api.calls).toEqual([]);
    d.env.APP_AGENT_TOKEN = "apptok";
    await runCloudWake(two, d);
    const byHandle = (h: string) => api.agents.find((a) => a.metadata.bbs_handle === h)!.params!;
    expect(byHandle("coordinator").system).toBe("prompt");
    expect(byHandle("app-inbox").system).toBe("file the inbox");
    expect((byHandle("app-inbox").mcp_servers as { name: string }[]).map((m) => m.name)).toEqual(["bbs", "app"]);
    expect((byHandle("coordinator").mcp_servers as { name: string }[]).map((m) => m.name)).toEqual(["bbs"]);
    for (const r of runs) for (const a of r.args) expect(a).not.toContain("apptok");
    expect(JSON.parse(runs[3]!.stdin!).BBS_CLOUD_RECEIVER_HANDLES).toBe("coordinator,app-inbox");
    expect(logs.join("\n")).toContain("app-inbox: profile /x/app.json, board tools + app (https://app.example.com/mcp)");
    for (const l of logs) expect(l).not.toContain("apptok");
    for (const t of Object.values(written)) expect(t).not.toContain("apptok");
  });

  it("refuses a profile server that is the board itself before changing anything", async () => {
    const files: Record<string, string> = {
      "/x/app.json": JSON.stringify({
        system_prompt_file: "app.md",
        mcp_servers: [{ name: "app", url: "https://api.example.com/mcp/", token_env: "APP_AGENT_TOKEN" }],
      }),
      "/x/app.md": "file the inbox",
    };
    const two = parseArgs(["--domain", "example.com", "--handle", "coordinator", "--handle", "app-inbox", "--profile", "app-inbox=/x/app.json"]);
    const { d, runs, api } = deps();
    const plainRead = d.readFile;
    d.readFile = (p) => files[p] ?? plainRead(p);
    d.env.BBS_CLOUD_TOKEN_APP_INBOX = "tok2";
    d.env.APP_AGENT_TOKEN = "apptok";
    await expect(runCloudWake(two, d)).rejects.toThrow(/app-inbox: .*board/);
    expect(api.calls).toEqual([]);
    expect(runs).toEqual([]);
  });

  it("handles a handle named like an object property", async () => {
    const o = parseArgs(["--domain", "example.com", "--handle", "constructor"]);
    const { d, api } = deps();
    d.env.BBS_CLOUD_TOKEN_CONSTRUCTOR = "tokc";
    await runCloudWake(o, d);
    expect((api.agents[0]!.params!.mcp_servers as unknown[]).length).toBe(1);
    expect(parseArgs(["--domain", "example.com", "--handle", "constructor", "--profile", "constructor=x.json"]).profiles).toEqual({ constructor: "x.json" });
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

describe("profiles found in the repository", () => {
  it("gives github-checker its checked-in profile: GitHub's read-only PR tools, Sonnet, a 20 cent cap", async () => {
    const two = parseArgs(["--domain", "example.com", "--handle", "coordinator", "--handle", "github-checker"]);
    const { d, api, logs } = deps();
    const realRead = (p: string) => readFileSync(new URL(`../../../${p}`, import.meta.url), "utf8");
    d.readFile = realRead;
    expect(profilePaths(two, d.readFile)).toEqual({ "github-checker": `${PROFILE_DIR}/github-checker.json` });
    d.env.BBS_CLOUD_TOKEN_GITHUB_CHECKER = "tok2";
    await expect(runCloudWake(two, d)).rejects.toThrow(/GITHUB_CHECKER_TOKEN/);
    d.env.GITHUB_CHECKER_TOKEN = "ghtok";
    await runCloudWake(two, d);
    const agent = api.agents.find((a) => a.metadata.bbs_handle === "github-checker")!.params!;
    expect(agent.model).toBe("claude-sonnet-5-5");
    expect(agent.mcp_servers).toEqual([
      { name: "bbs", type: "url", url: "https://api.example.com/mcp" },
      { name: "github", type: "url", url: "https://api.githubcopilot.com/mcp/x/pull_requests/readonly" },
    ]);
    expect(String(agent.system)).toContain("You are `github-checker`");
    expect(String(agent.system)).not.toContain("SPDX");
    // The coordinator keeps its own prompt and board tools only.
    const coord = api.agents.find((a) => a.metadata.bbs_handle === "coordinator")!.params!;
    expect((coord.mcp_servers as unknown[]).length).toBe(1);
    expect(logs.join("\n")).toContain("github-checker (claude-sonnet-5-5, 20c)");
  });

  it("gives reviewer its checked-in profile: GitHub's read-only repo and PR tools, Opus, a 100 cent cap", async () => {
    const two = parseArgs(["--domain", "example.com", "--handle", "coordinator", "--handle", "reviewer"]);
    const { d, api, logs } = deps();
    d.readFile = (p: string) => readFileSync(new URL(`../../../${p}`, import.meta.url), "utf8");
    expect(profilePaths(two, d.readFile)).toEqual({ reviewer: `${PROFILE_DIR}/reviewer.json` });
    d.env.BBS_CLOUD_TOKEN_REVIEWER = "tok2";
    await expect(runCloudWake(two, d)).rejects.toThrow(/GITHUB_REVIEWER_TOKEN/);
    d.env.GITHUB_REVIEWER_TOKEN = "ghtok";
    await runCloudWake(two, d);
    const agent = api.agents.find((a) => a.metadata.bbs_handle === "reviewer")!.params!;
    expect(agent.model).toBe("claude-opus-5-5");
    // Read-only GitHub only: a reviewer that could push or merge would not be independent.
    expect(agent.mcp_servers).toEqual([
      { name: "bbs", type: "url", url: "https://api.example.com/mcp" },
      { name: "github_repos", type: "url", url: "https://api.githubcopilot.com/mcp/x/repos/readonly" },
      { name: "github_prs", type: "url", url: "https://api.githubcopilot.com/mcp/x/pull_requests/readonly" },
    ]);
    expect(String(agent.system)).toContain("You are `reviewer`");
    expect(String(agent.system)).not.toContain("SPDX");
    expect(logs.join("\n")).toContain("reviewer (claude-opus-5-5, 100c)");
  });

  it("gives moderator its checked-in profile: the board's tools only, Sonnet, a 100 cent cap", async () => {
    const two = parseArgs(["--domain", "example.com", "--handle", "coordinator", "--handle", "moderator"]);
    const { d, api, logs } = deps();
    d.readFile = (p) => readFileSync(new URL(`../../../${p}`, import.meta.url), "utf8");
    expect(profilePaths(two, d.readFile)).toEqual({ moderator: `${PROFILE_DIR}/moderator.json` });
    d.env.BBS_CLOUD_TOKEN_MODERATOR = "tok3";
    await runCloudWake(two, d);
    const agent = api.agents.find((a) => a.metadata.bbs_handle === "moderator")!.params!;
    expect(agent.model).toBe("claude-sonnet-5-5");
    expect(agent.mcp_servers).toEqual([{ name: "bbs", type: "url", url: "https://api.example.com/mcp" }]);
    expect(String(agent.system)).toContain("You are `moderator`");
    expect(String(agent.system)).not.toContain("SPDX");
    expect(logs.join("\n")).toContain("moderator (claude-sonnet-5-5, 100c)");
  });

  it("gives each worker handle the shared worker profile, with its own GitHub token: contents and PR tools, Sonnet, 300 cents", async () => {
    const o = parseArgs(["--domain", "example.com", "--handle", "coordinator", "--handle", "worker-app", "--handle", "worker-site"]);
    const { d, api, logs } = deps();
    d.readFile = (p) => readFileSync(new URL(`../../../${p}`, import.meta.url), "utf8");
    expect(profilePaths(o, d.readFile)).toEqual({ "worker-app": `${PROFILE_DIR}/worker.json`, "worker-site": `${PROFILE_DIR}/worker.json` });
    Object.assign(d.env, { BBS_CLOUD_TOKEN_WORKER_APP: "w1", BBS_CLOUD_TOKEN_WORKER_SITE: "w2", GITHUB_WORKER_TOKEN_WORKER_APP: "gh-app" });
    await expect(runCloudWake(o, d)).rejects.toThrow(/GITHUB_WORKER_TOKEN_WORKER_SITE \(or GITHUB_WORKER_TOKEN\)/);
    d.env.GITHUB_WORKER_TOKEN_WORKER_SITE = "gh-site";
    await runCloudWake(o, d);
    // Each handle's vault holds its own GitHub token, never the other's.
    const vaultOf = (h: string) => JSON.stringify(api.creds[api.vaults.find((v) => v.metadata.bbs_handle === h)!.id]);
    expect(vaultOf("worker-app")).toContain("gh-app");
    expect(vaultOf("worker-app")).not.toContain("gh-site");
    expect(vaultOf("worker-site")).toContain("gh-site");
    expect(vaultOf("worker-site")).not.toContain("gh-app");
    for (const h of ["worker-app", "worker-site"]) {
      const agent = api.agents.find((a) => a.metadata.bbs_handle === h)!.params!;
      expect(agent.model).toBe("claude-sonnet-5-5");
      expect(agent.mcp_servers).toEqual([
        { name: "bbs", type: "url", url: "https://api.example.com/mcp" },
        { name: "github_repos", type: "url", url: "https://api.githubcopilot.com/mcp/x/repos" },
        { name: "github_prs", type: "url", url: "https://api.githubcopilot.com/mcp/x/pull_requests" },
      ]);
      expect(String(agent.system)).toContain("BBS-5000 worker agent");
      expect(logs.join("\n")).toContain(`${h} (claude-sonnet-5-5, 300c)`);
    }
    // A handle that only looks like a worker gets no profile.
    expect(profilePaths(parseArgs(["--domain", "example.com", "--handle", "workers"]), d.readFile)).toEqual({});
  });

  it("lets BBS_CLOUD_PROFILE_<HANDLE> pick a profile by name: a GitLab worker gets GitLab's MCP server and its own token", async () => {
    const o = parseArgs(["--domain", "example.com", "--handle", "worker-app", "--handle", "worker-ops"]);
    const { d, api, logs } = deps();
    d.readFile = (p) => readFileSync(new URL(`../../../${p}`, import.meta.url), "utf8");
    Object.assign(d.env, {
      BBS_CLOUD_PROFILE_WORKER_OPS: "worker-gitlab",
      BBS_CLOUD_TOKEN_WORKER_APP: "w1",
      BBS_CLOUD_TOKEN_WORKER_OPS: "w2",
      GITHUB_WORKER_TOKEN_WORKER_APP: "gh-app",
    });
    expect(profilePaths(o, d.readFile, d.env)).toEqual({ "worker-app": `${PROFILE_DIR}/worker.json`, "worker-ops": `${PROFILE_DIR}/worker-gitlab.json` });
    await expect(runCloudWake(o, d)).rejects.toThrow(/GITLAB_WORKER_TOKEN_WORKER_OPS \(or GITLAB_WORKER_TOKEN\)/);
    d.env.GITLAB_WORKER_TOKEN_WORKER_OPS = "gl-ops";
    await runCloudWake(o, d);
    const ops = api.agents.find((a) => a.metadata.bbs_handle === "worker-ops")!.params!;
    expect(ops.mcp_servers).toEqual([
      { name: "bbs", type: "url", url: "https://api.example.com/mcp" },
      { name: "gitlab", type: "url", url: "https://gitlab.com/api/v4/mcp" },
    ]);
    expect(String(ops.system)).toContain("merge request");
    const vaultOf = (h: string) => JSON.stringify(api.creds[api.vaults.find((v) => v.metadata.bbs_handle === h)!.id]);
    expect(vaultOf("worker-ops")).toContain("gl-ops");
    expect(vaultOf("worker-ops")).not.toContain("gh-app");
    expect(vaultOf("worker-app")).not.toContain("gl-ops");
    expect(logs.join("\n")).toContain("worker-ops (claude-sonnet-5-5, 300c)");
    // --profile still wins; a bad or missing name is refused before anything changes.
    const withFlag = parseArgs(["--domain", "example.com", "--handle", "worker-ops", "--profile", "worker-ops=/x/p.json"]);
    expect(profilePaths(withFlag, d.readFile, d.env)).toEqual({ "worker-ops": "/x/p.json" });
    expect(() => profilePaths(o, d.readFile, { BBS_CLOUD_PROFILE_WORKER_OPS: "../secrets" })).toThrow(/must be a profile name/);
    expect(() => profilePaths(o, d.readFile, { BBS_CLOUD_PROFILE_WORKER_OPS: "nope" })).toThrow(/no profile/);
    // The coordinator keeps its own prompt.
    const coord = parseArgs(["--domain", "example.com", "--handle", "coordinator"]);
    expect(profilePaths(coord, d.readFile, { BBS_CLOUD_PROFILE_COORDINATOR: "worker-gitlab" })).toEqual({});
  });

  it("lets the per-handle environment variables win over the profile's model and budget", async () => {
    const one = parseArgs(["--domain", "example.com", "--handle", "github-checker"]);
    const { d, logs } = deps();
    d.readFile = (p) => readFileSync(new URL(`../../../${p}`, import.meta.url), "utf8");
    Object.assign(d.env, { BBS_CLOUD_TOKEN_GITHUB_CHECKER: "t", GITHUB_CHECKER_TOKEN: "g", BBS_CLOUD_MODEL_GITHUB_CHECKER: "claude-opus-5-5", BBS_CLOUD_BUDGET_CENTS_GITHUB_CHECKER: "35" });
    await runCloudWake(one, d);
    expect(logs.join("\n")).toContain("github-checker (claude-opus-5-5, 35c)");
  });

  it("refuses a bad model or budget in a profile", () => {
    const withProfile = (extra: Record<string, unknown>) => (p: string) =>
      p.endsWith(".json") ? JSON.stringify({ system_prompt_file: "a.md", ...extra }) : "prompt";
    expect(() => loadProfile("/p/x.json", withProfile({ model: "Bad Model" }))).toThrow(/model/);
    expect(() => loadProfile("/p/x.json", withProfile({ budget_cents: 5000 }))).toThrow(/budget_cents/);
    expect(loadProfile("/p/x.json", withProfile({ model: "claude-sonnet-5-5", budget_cents: 20 }))).toMatchObject({ model: "claude-sonnet-5-5", budgetCents: 20 });
  });

  it("never picks up a repository profile for the coordinator", () => {
    const o = parseArgs(["--domain", "example.com", "--handle", "coordinator"]);
    expect(profilePaths(o, () => "{}")).toEqual({});
  });

  it("uses no repository profile for a handle that has none", () => {
    const o = parseArgs(["--domain", "example.com", "--handle", "coordinator"]);
    expect(profilePaths(o, (p) => readFileSync(new URL(`../../../${p}`, import.meta.url), "utf8"))).toEqual({});
  });
});
