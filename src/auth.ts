// Loads and refreshes Codex CLI OAuth tokens from ~/.codex/auth.json.
//
// Uses the same refresh flow as the Codex CLI itself
// (POST https://auth.openai.com/oauth/token, client_id=app_EMoamEEZ73f0CkXaXp7hrann),
// so refreshes performed here are interchangeable with refreshes performed by
// the codex binary.

import { homedir } from "node:os";
import { join } from "node:path";

// Codex's well-known public OAuth client id. See codex-rs/login/src/auth/manager.rs.
const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const REFRESH_URL = "https://auth.openai.com/oauth/token";

// Refresh slightly before the access token actually expires so a request never
// races the upstream 401.
const REFRESH_SAFETY_WINDOW_MS = 60_000;

export type AuthFile = {
  OPENAI_API_KEY: string | null;
  auth_mode?: string;
  last_refresh?: string | null;
  tokens: {
    id_token: string;
    access_token: string;
    refresh_token: string;
    account_id: string;
  };
};

export type AuthSnapshot = {
  accessToken: string;
  accountId: string;
  expiresAt: number; // epoch ms; 0 if unknown
};

const DEFAULT_AUTH_PATH = join(homedir(), ".codex", "auth.json");
const DEFAULT_GROK_AUTH_PATH = join(homedir(), ".grok", "auth.json");

export class CodexAuth {
  private readonly path: string;
  private cached: AuthFile | null = null;
  private mtimeMs = 0;
  private inflightRefresh: Promise<void> | null = null;

  constructor(path: string = DEFAULT_AUTH_PATH) {
    this.path = path;
  }

  async snapshot(): Promise<AuthSnapshot> {
    const auth = await this.load();
    return toSnapshot(auth);
  }

  async refreshIfStale(): Promise<AuthSnapshot> {
    const snap = await this.snapshot();
    if (snap.expiresAt > 0 && Date.now() < snap.expiresAt - REFRESH_SAFETY_WINDOW_MS) {
      return snap;
    }
    await this.refresh();
    return this.snapshot();
  }

  async forceRefresh(): Promise<AuthSnapshot> {
    await this.refresh();
    return this.snapshot();
  }

  // Coalesces concurrent refreshes so a burst of 401s only triggers one network
  // request to the OAuth server.
  private refresh(): Promise<void> {
    if (this.inflightRefresh) return this.inflightRefresh;
    this.inflightRefresh = this.refreshOnce().finally(() => {
      this.inflightRefresh = null;
    });
    return this.inflightRefresh;
  }

  private async refreshOnce(): Promise<void> {
    const auth = await this.load();
    const refreshToken = auth.tokens.refresh_token;
    if (!refreshToken) {
      throw new Error(
        `codex auth.json at ${this.path} has no refresh_token; re-run \`codex login\``,
      );
    }

    const res = await fetch(REFRESH_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: CLIENT_ID,
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`codex token refresh failed: ${res.status} ${body}`);
    }
    const data = (await res.json()) as {
      id_token?: string;
      access_token?: string;
      refresh_token?: string;
    };

    const updated: AuthFile = {
      ...auth,
      tokens: {
        id_token: data.id_token ?? auth.tokens.id_token,
        access_token: data.access_token ?? auth.tokens.access_token,
        refresh_token: data.refresh_token ?? auth.tokens.refresh_token,
        account_id:
          extractAccountId(data.id_token) ?? auth.tokens.account_id,
      },
      last_refresh: new Date().toISOString(),
    };

    await Bun.write(this.path, JSON.stringify(updated, null, 2));
    this.cached = updated;
    const stat = await Bun.file(this.path).stat();
    this.mtimeMs = stat.mtimeMs;
  }

  // Re-reads from disk if the file was rewritten by another process (e.g. a
  // running codex CLI that just refreshed its own tokens).
  private async load(): Promise<AuthFile> {
    const file = Bun.file(this.path);
    const stat = await file.stat().catch(() => null);
    if (!stat) {
      throw new Error(
        `codex auth.json not found at ${this.path}; run \`codex login\` first`,
      );
    }
    if (this.cached && stat.mtimeMs === this.mtimeMs) return this.cached;
    const text = await file.text();
    const parsed = JSON.parse(text) as AuthFile;
    if (!parsed?.tokens?.access_token) {
      throw new Error(
        `codex auth.json at ${this.path} has no access_token; run \`codex login\``,
      );
    }
    this.cached = parsed;
    this.mtimeMs = stat.mtimeMs;
    return parsed;
  }
}

export type GrokAuthEntry = {
  key?: string;
  auth_mode?: string;
  create_time?: string;
  user_id?: string;
  email?: string;
  refresh_token?: string;
  expires_at?: string;
  oidc_issuer?: string;
  oidc_client_id?: string;
  [key: string]: unknown;
};

export type GrokAuthFile = Record<string, GrokAuthEntry>;

export class GrokAuth {
  private readonly path: string;
  private cached: GrokAuthFile | null = null;
  private mtimeMs = 0;
  private inflightRefresh: Promise<void> | null = null;

  constructor(path: string = DEFAULT_GROK_AUTH_PATH) {
    this.path = path;
  }

  async snapshot(): Promise<AuthSnapshot> {
    const { entry } = await this.loadEntry();
    return {
      accessToken: entry.key ?? "",
      accountId: "",
      expiresAt: grokExpiryMs(entry),
    };
  }

  async refreshIfStale(): Promise<AuthSnapshot> {
    const snap = await this.snapshot();
    if (snap.expiresAt > 0 && Date.now() < snap.expiresAt - REFRESH_SAFETY_WINDOW_MS) {
      return snap;
    }
    await this.refresh();
    return this.snapshot();
  }

  async forceRefresh(): Promise<AuthSnapshot> {
    await this.refresh();
    return this.snapshot();
  }

  private refresh(): Promise<void> {
    if (this.inflightRefresh) return this.inflightRefresh;
    this.inflightRefresh = this.refreshOnce().finally(() => {
      this.inflightRefresh = null;
    });
    return this.inflightRefresh;
  }

  private async refreshOnce(): Promise<void> {
    const auth = await this.load();
    const { authKey, entry } = selectGrokEntry(auth, this.path);
    if (!entry.refresh_token) {
      throw new Error(`grok auth.json at ${this.path} has no refresh_token; run \`grok login\``);
    }
    const issuer = entry.oidc_issuer ?? grokIssuerFromKey(authKey);
    const clientId = entry.oidc_client_id ?? grokClientIdFromKey(authKey);
    if (!issuer || !clientId) {
      throw new Error(
        `grok auth.json at ${this.path} is missing OIDC issuer/client id; run \`grok login\``,
      );
    }

    const tokenEndpoint = await grokTokenEndpoint(issuer);
    const res = await fetch(tokenEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        grant_type: "refresh_token",
        refresh_token: entry.refresh_token,
      }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`grok token refresh failed: ${res.status} ${body}`);
    }
    const data = (await res.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
    };

    const updatedEntry: GrokAuthEntry = {
      ...entry,
      key: data.access_token ?? entry.key,
      refresh_token: data.refresh_token ?? entry.refresh_token,
      expires_at:
        typeof data.expires_in === "number"
          ? new Date(Date.now() + data.expires_in * 1000).toISOString()
          : entry.expires_at,
      oidc_issuer: issuer,
      oidc_client_id: clientId,
    };
    const updated = { ...auth, [authKey]: updatedEntry };
    await Bun.write(this.path, JSON.stringify(updated, null, 2));
    this.cached = updated;
    const stat = await Bun.file(this.path).stat();
    this.mtimeMs = stat.mtimeMs;
  }

  private async loadEntry(): Promise<{ authKey: string; entry: GrokAuthEntry }> {
    return selectGrokEntry(await this.load(), this.path);
  }

  private async load(): Promise<GrokAuthFile> {
    const file = Bun.file(this.path);
    const stat = await file.stat().catch(() => null);
    if (!stat) {
      throw new Error(`grok auth.json not found at ${this.path}; run \`grok login\` first`);
    }
    if (this.cached && stat.mtimeMs === this.mtimeMs) return this.cached;
    const text = await file.text();
    const parsed = JSON.parse(text) as GrokAuthFile;
    selectGrokEntry(parsed, this.path);
    this.cached = parsed;
    this.mtimeMs = stat.mtimeMs;
    return parsed;
  }
}

function selectGrokEntry(auth: GrokAuthFile, path: string): { authKey: string; entry: GrokAuthEntry } {
  const entries = Object.entries(auth).filter(([, entry]) => entry && typeof entry.key === "string");
  const preferred =
    entries.find(([key]) => key.startsWith("https://auth.x.ai")) ??
    entries.find(([key]) => key.startsWith("https://accounts.x.ai")) ??
    entries[0];
  if (!preferred) {
    throw new Error(`grok auth.json at ${path} has no session token; run \`grok login\``);
  }
  return { authKey: preferred[0], entry: preferred[1] };
}

function grokExpiryMs(entry: GrokAuthEntry): number {
  if (typeof entry.expires_at === "string") {
    const parsed = Date.parse(entry.expires_at);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (entry.key) return jwtExpiryMs(entry.key) ?? 0;
  return 0;
}

function grokIssuerFromKey(key: string): string | null {
  const marker = "::";
  return key.includes(marker) ? key.slice(0, key.indexOf(marker)) : null;
}

function grokClientIdFromKey(key: string): string | null {
  const marker = "::";
  return key.includes(marker) ? key.slice(key.indexOf(marker) + marker.length) : null;
}

async function grokTokenEndpoint(issuer: string): Promise<string> {
  const res = await fetch(`${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`);
  if (!res.ok) return `${issuer.replace(/\/$/, "")}/oauth2/token`;
  const data = (await res.json()) as { token_endpoint?: string };
  return data.token_endpoint ?? `${issuer.replace(/\/$/, "")}/oauth2/token`;
}

function toSnapshot(auth: AuthFile): AuthSnapshot {
  return {
    accessToken: auth.tokens.access_token,
    accountId: auth.tokens.account_id,
    expiresAt: jwtExpiryMs(auth.tokens.access_token) ?? 0,
  };
}

function jwtExpiryMs(jwt: string): number | null {
  const claims = decodeJwtClaims(jwt);
  if (!claims) return null;
  const exp = claims["exp"];
  if (typeof exp !== "number") return null;
  return exp * 1000;
}

function extractAccountId(jwt: string | undefined): string | null {
  if (!jwt) return null;
  const claims = decodeJwtClaims(jwt);
  if (!claims) return null;
  // Codex stores this same value under tokens.account_id; the canonical claim
  // is the chatgpt account id namespaced under the OpenAI auth claim.
  const auth = claims["https://api.openai.com/auth"] as
    | Record<string, unknown>
    | undefined;
  const id = auth?.["chatgpt_account_id"];
  return typeof id === "string" ? id : null;
}

function decodeJwtClaims(jwt: string): Record<string, unknown> | null {
  const parts = jwt.split(".");
  if (parts.length < 2) return null;
  const payload = parts[1];
  if (!payload) return null;
  try {
    const padded = payload + "==".slice(0, (4 - (payload.length % 4)) % 4);
    const json = Buffer.from(
      padded.replace(/-/g, "+").replace(/_/g, "/"),
      "base64",
    ).toString("utf8");
    return JSON.parse(json);
  } catch {
    return null;
  }
}
