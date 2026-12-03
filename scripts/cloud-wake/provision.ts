// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

/**
 * Create or update the Claude Managed Agents resources one handle needs: an
 * environment, a vault holding the handle's board token for the board's
 * `/mcp`, and an agent with the board's tools. A handle with a profile (see
 * cloud-wake.ts, `--profile`) also gets its own system prompt and further MCP
 * servers, each with a bearer token in the same vault. Idempotent: each
 * resource is found again by its metadata (`bbs_board`, `bbs_handle`), so a
 * second run updates in place and creates nothing new.
 *
 * The SDK is reached through `ManagedAgentsApi`, a small structural slice, so
 * tests use a fake and nothing here imports the SDK.
 */

export interface Tagged {
  id: string;
  metadata: Record<string, string>;
  archived_at?: string | null;
}

export interface ManagedAgentsApi {
  listEnvironments(): AsyncIterable<Tagged>;
  createEnvironment(p: Record<string, unknown>): Promise<{ id: string }>;
  updateEnvironment(id: string, p: Record<string, unknown>): Promise<unknown>;
  listVaults(): AsyncIterable<Tagged>;
  createVault(p: Record<string, unknown>): Promise<{ id: string }>;
  listCredentials(vaultId: string): AsyncIterable<Tagged>;
  createCredential(vaultId: string, p: Record<string, unknown>): Promise<{ id: string }>;
  updateCredential(vaultId: string, credentialId: string, p: Record<string, unknown>): Promise<unknown>;
  listAgents(): AsyncIterable<Tagged>;
  createAgent(p: Record<string, unknown>): Promise<{ id: string }>;
  updateAgent(id: string, p: Record<string, unknown>): Promise<unknown>;
}

export interface ProvisionInput {
  /** Board origin, e.g. https://api.bbs-5000.com (its `/mcp` is the MCP server). */
  boardApi: string;
  handle: string;
  /** The handle's own board token; goes into the vault only. */
  boardToken: string;
  model: string;
  system: string;
  /** Further MCP servers beyond the board's, from the handle's profile. */
  extraMcp?: ExtraMcpServer[];
}

export interface ExtraMcpServer {
  /** Tool namespace in the agent; not "bbs". */
  name: string;
  /** The server's https URL. */
  url: string;
  /** Its bearer token; goes into the vault only. */
  token: string;
}

export interface Provisioned {
  agent: string;
  environment_id: string;
  vault_ids: string[];
  created: string[];
  updated: string[];
  /** Credentials in the vault for an MCP URL this handle no longer uses. Left in place. */
  stale: string[];
}

const MCP_NAME = "bbs";

async function findTagged(items: AsyncIterable<Tagged>, tags: Record<string, string>): Promise<Tagged[]> {
  const out: Tagged[] = [];
  for await (const item of items) {
    if (item.archived_at) continue;
    if (Object.entries(tags).every(([k, v]) => item.metadata?.[k] === v)) out.push(item);
  }
  return out;
}

function one(found: Tagged[], what: string): Tagged | undefined {
  if (found.length > 1) {
    throw new Error(`found ${found.length} ${what} with the same bbs_board/bbs_handle metadata; archive the extras and run again`);
  }
  return found[0];
}

export function mcpUrl(boardApi: string): string {
  return `${boardApi.replace(/\/+$/, "")}/mcp`;
}

export function agentParams(input: ProvisionInput, tags: Record<string, string>): Record<string, unknown> {
  const extra = input.extraMcp ?? [];
  const servers = [{ name: MCP_NAME, url: mcpUrl(input.boardApi) }, ...extra.map((e) => ({ name: e.name, url: e.url }))];
  return {
    name: `bbs-5000 ${input.handle}`,
    description:
      extra.length === 0
        ? `Cloud-woken BBS-5000 ${input.handle}: board tools only (issue #20).`
        : `Cloud-woken BBS-5000 ${input.handle}: board tools and ${extra.map((e) => e.name).join(", ")} (issue #20).`,
    model: input.model,
    system: input.system,
    // MCP tools only: no agent toolset (bash, files, web).
    mcp_servers: servers.map((m) => ({ name: m.name, type: "url", url: m.url })),
    // Unattended: nobody is there to approve a tool call.
    tools: servers.map((m) => ({ type: "mcp_toolset", mcp_server_name: m.name, default_config: { permission_policy: { type: "always_allow" } } })),
    metadata: tags,
  };
}

/**
 * A URL as a server identity: host lower-cased and default port dropped (the
 * URL parser does both), trailing slashes ignored. Null for a URL that is not
 * plain https with no user info, query or fragment.
 */
export function serverKey(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash || url.includes("?") || url.includes("#")) return null;
  return `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
}

/** Refuses extra servers that would clash with the board's or each other. */
export function checkExtraMcp(boardApi: string, extra: readonly ExtraMcpServer[]): void {
  const names = new Set([MCP_NAME]);
  const urls = new Set([serverKey(mcpUrl(boardApi)) ?? mcpUrl(boardApi)]);
  for (const e of extra) {
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(e.name)) throw new Error(`MCP server name "${e.name}": use lowercase letters, digits, - and _`);
    if (names.has(e.name)) throw new Error(`MCP server name "${e.name}" is used twice (or is the board's)`);
    const key = serverKey(e.url);
    if (key === null) throw new Error(`MCP server "${e.name}": the URL must be https, with no user info, query or fragment`);
    if (urls.has(key)) throw new Error(`MCP server "${e.name}": its URL is used twice (or is the board's)`);
    if (!e.token) throw new Error(`MCP server "${e.name}": no token`);
    names.add(e.name);
    urls.add(key);
  }
}

export function environmentParams(input: ProvisionInput, tags: Record<string, string>): Record<string, unknown> {
  return {
    name: `bbs-5000 ${input.handle}`,
    description: "Board MCP access only.",
    // The container may reach the agent's MCP servers and nothing else.
    config: { type: "cloud", networking: { type: "limited", allow_mcp_servers: true, allow_package_managers: false, allowed_hosts: [] } },
    metadata: tags,
  };
}

export async function provision(api: ManagedAgentsApi, input: ProvisionInput): Promise<Provisioned> {
  const tags = { bbs_board: input.boardApi, bbs_handle: input.handle };
  const created: string[] = [];
  const updated: string[] = [];

  const envParams = environmentParams(input, tags);
  let env = one(await findTagged(api.listEnvironments(), tags), "environments");
  if (env) {
    await api.updateEnvironment(env.id, { config: envParams.config, description: envParams.description });
    updated.push(`environment ${env.id}`);
  } else {
    env = { ...(await api.createEnvironment(envParams)), metadata: tags };
    created.push(`environment ${env.id}`);
  }

  let vault = one(await findTagged(api.listVaults(), tags), "vaults");
  if (!vault) {
    vault = { ...(await api.createVault({ display_name: `bbs-5000 ${input.handle}`, metadata: tags })), metadata: tags };
    created.push(`vault ${vault.id}`);
  }
  checkExtraMcp(input.boardApi, input.extraMcp ?? []);
  const bearers = [
    { url: mcpUrl(input.boardApi), token: input.boardToken, label: `${input.handle} board token` },
    ...(input.extraMcp ?? []).map((e) => ({ url: e.url, token: e.token, label: `${input.handle} ${e.name} token` })),
  ];
  const wanted = new Set(bearers.map((b) => b.url));
  const stale: string[] = [];
  for (const c of await findTagged(api.listCredentials(vault.id), tags)) {
    const u = c.metadata?.bbs_mcp_url;
    if (u !== undefined && !wanted.has(u)) stale.push(`credential ${c.id} (${u})`);
  }
  for (const b of bearers) {
    // One credential per MCP server URL, found again by that URL.
    const credTags = { ...tags, bbs_mcp_url: b.url };
    const cred = one(await findTagged(api.listCredentials(vault.id), credTags), "credentials");
    if (cred) {
      await api.updateCredential(vault.id, cred.id, { auth: { type: "static_bearer", token: b.token } });
      updated.push(`credential ${cred.id}`);
    } else {
      const c = await api.createCredential(vault.id, {
        display_name: b.label,
        auth: { type: "static_bearer", mcp_server_url: b.url, token: b.token },
        metadata: credTags,
      });
      created.push(`credential ${c.id}`);
    }
  }

  const params = agentParams(input, tags);
  const agent = one(await findTagged(api.listAgents(), tags), "agents");
  let agentId: string;
  if (agent) {
    const { metadata: _m, ...rest } = params;
    await api.updateAgent(agent.id, rest);
    agentId = agent.id;
    updated.push(`agent ${agent.id}`);
  } else {
    agentId = (await api.createAgent(params)).id;
    created.push(`agent ${agentId}`);
  }

  return { agent: agentId, environment_id: env.id, vault_ids: [vault.id], created, updated, stale };
}

/** The real API over the official SDK (`client.beta.*`). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function sdkApi(client: any): ManagedAgentsApi {
  const b = client.beta;
  return {
    listEnvironments: () => b.environments.list(),
    createEnvironment: (p) => b.environments.create(p),
    updateEnvironment: (id, p) => b.environments.update(id, p),
    listVaults: () => b.vaults.list(),
    createVault: (p) => b.vaults.create(p),
    listCredentials: (vaultId) => b.vaults.credentials.list(vaultId),
    createCredential: (vaultId, p) => b.vaults.credentials.create(vaultId, p),
    updateCredential: (vaultId, id, p) => b.vaults.credentials.update(id, { vault_id: vaultId, ...p }),
    listAgents: () => b.agents.list(),
    createAgent: (p) => b.agents.create(p),
    updateAgent: (id, p) => b.agents.update(id, p),
  };
}
