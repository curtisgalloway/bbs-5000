// SPDX-FileCopyrightText: 2026 Curtis Galloway
// SPDX-License-Identifier: Apache-2.0

const USAGE =
  "usage: npm run setup -- [--domain <name>] [--handle <name>] [--dry-run] [--rotate-admin-token | --keep-admin] [--change-hosts] [--link-cli] [--require-approval [--approver-allow-synced]] [--apple-app-ids <TEAMID.bundle.id,...>] [--shoephone <file.json>] [--json]";

export interface Parsed {
  domain?: string;
  handle: string;
  dryRun: boolean;
  rotateAdminToken: boolean;
  changeHosts: boolean;
  linkCli: boolean;
  json: boolean;
  /** Require a passkey's approval for the gated human-only actions (design §12). Present only when given. */
  requireApproval?: true;
  /** Let a passkey that syncs between devices approve too. Present only when given, with `--require-approval`. */
  approverAllowSynced?: true;
  /** Native apps that may use the web host's passkeys (`BBS_APPLE_APP_IDS`). Present only when given. */
  appleAppIds?: string;
  /** A JSON file `{ origin, approvers }`: the Shoephone daemon and its pinned approver keys (design §12 item 18). With `--require-approval`. */
  shoephoneFile?: string;
  /** Deploy without touching or checking the admin credential, from a machine that holds no token. Present only when given. */
  keepAdmin?: true;
}

/** Parse argv; returns an error message instead of throwing. */
export function parseArgs(argv: readonly string[]): Parsed | string {
  const out: Parsed = { handle: "admin", dryRun: false, rotateAdminToken: false, changeHosts: false, linkCli: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    const value = (name: string): string | undefined => {
      if (a === name) return argv[++i];
      if (a.startsWith(`${name}=`)) return a.slice(name.length + 1);
      return undefined;
    };
    if (a === "--dry-run") out.dryRun = true;
    else if (a === "--rotate-admin-token") out.rotateAdminToken = true;
    else if (a === "--change-hosts") out.changeHosts = true;
    else if (a === "--link-cli") out.linkCli = true;
    else if (a === "--json") out.json = true;
    else if (a === "--require-approval") out.requireApproval = true;
    else if (a === "--approver-allow-synced") out.approverAllowSynced = true;
    else if (a === "--keep-admin") out.keepAdmin = true;
    else if (a === "--domain" || a.startsWith("--domain=")) {
      const v = value("--domain");
      if (!v) return `--domain needs a value\n${USAGE}`;
      out.domain = v;
    } else if (a === "--apple-app-ids" || a.startsWith("--apple-app-ids=")) {
      const v = value("--apple-app-ids");
      if (!v) return `--apple-app-ids needs a value\n${USAGE}`;
      const ids = v.split(",").map((s) => s.trim());
      // A 10-character Apple team id, a dot, then a bundle id with at least one dot.
      if (!ids.every((id) => /^[A-Z0-9]{10}\.[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(id))) {
        return `--apple-app-ids takes TEAMID.bundle.id, comma-separated (for example ABCDE12345.com.example.bbs)\n${USAGE}`;
      }
      out.appleAppIds = ids.join(",");
    } else if (a === "--shoephone" || a.startsWith("--shoephone=")) {
      const v = value("--shoephone");
      if (!v) return `--shoephone needs a file\n${USAGE}`;
      out.shoephoneFile = v;
    } else if (a === "--handle" || a.startsWith("--handle=")) {
      const v = value("--handle");
      if (!v) return `--handle needs a value\n${USAGE}`;
      out.handle = v;
    } else return `unknown argument: ${a}\n${USAGE}`;
  }
  if (out.approverAllowSynced && !out.requireApproval) {
    return `--approver-allow-synced only means something with --require-approval\n${USAGE}`;
  }
  if (out.shoephoneFile && !out.requireApproval) {
    return `--shoephone only means something with --require-approval\n${USAGE}`;
  }
  if (out.keepAdmin && out.rotateAdminToken) {
    return `--keep-admin leaves the admin credential alone and --rotate-admin-token replaces it; give one\n${USAGE}`;
  }
  return out;
}
