import { EmberClient, makeFunctionReference, rateLimited } from "@freecorps/ember-client";
import { EmberProvider } from "@freecorps/ember-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import {
  PREVIEW_SESSION,
  SessionContext,
  type AuthResult,
  type AuthStatus,
  type BackendStatus,
  type EmailCredentials,
  type PrunaeOrg,
  type PrunaeSession,
  type PrunaeUser,
  type SessionContextValue,
  type SignUpInput,
} from "./session";

/** How long a call that needs a certain organization may keep a switch waiting. The server checks which one it meant. */
const WORK_TURN_MS = 5_000;
/** No answer by then counts as a failure, so nothing waits for ever for its turn. */
const AUTH_TIMEOUT_MS = 15_000;
const ACTIVE_ORG_KEY = "prunae-active-org";
const PREVIEW_KEY = "prunae-preview";

const LIST_GITHUB_ORGS_REF = makeFunctionReference<
  "action",
  { githubAccessToken: string },
  {
    orgs: Array<{
      login: string;
      name: string;
      accountType: "Organization" | "User";
      avatarUrl?: string;
      installationId?: number;
    }>;
  }
>("installations:listGitHubOrgs");

const SYNC_FROM_GITHUB_REF = makeFunctionReference<
  "action",
  { githubInstallationId?: number; githubAccessToken?: string; organizationId?: string },
  { installations: number; repositoriesSynced: number }
>("installations:syncFromGitHub");

/* -------------------------------------------------------------------------------------------------------------------
 * Small, dependency-free Better Auth client (same origin, cookie session)
 * ----------------------------------------------------------------------------------------------------------------- */

type Fetch = typeof fetch;

class BackendUnavailableError extends Error {}
/** The user signed out, or somebody else signed in, while work of the session before was under way. */
class SessionEndedError extends Error {
  constructor() {
    super("The session ended meanwhile.");
  }
}

function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function readStored(key: string): string | null {
  try {
    return storage()?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function writeStored(key: string, value: string | null): void {
  try {
    if (value === null) storage()?.removeItem(key);
    else storage()?.setItem(key, value);
  } catch {
    // Storage is a convenience here, never a requirement.
  }
}

function resolveBaseUrl(explicit?: string): string {
  if (explicit) return explicit.replace(/\/+$/, "");
  if (typeof window === "undefined") return "";
  const origin = window.location?.origin;
  return origin && origin !== "null" ? origin : "";
}

async function readJson(res: Response): Promise<unknown> {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // An HTML page (a static host or the Vite dev server without a proxy target) means no API is attached.
    throw new BackendUnavailableError("The auth endpoint did not answer with JSON");
  }
}

function errorMessage(body: unknown, fallback: string): string {
  if (body && typeof body === "object") {
    const record = body as Record<string, unknown>;
    if (typeof record.message === "string" && record.message) return record.message;
    if (typeof record.error === "string" && record.error) return record.error;
  }
  return fallback;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function toUser(raw: unknown): PrunaeUser | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const id = asString(r.id);
  const email = asString(r.email);
  if (!id || !email) return null;
  return { id, email, name: asString(r.name) ?? email.split("@")[0] ?? email, image: asString(r.image) ?? null };
}

function toOrg(raw: unknown): PrunaeOrg | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const id = asString(r.id);
  if (!id) return null;
  const slug = asString(r.slug) ?? id;
  return {
    id,
    slug,
    name: asString(r.name) ?? slug,
    shard: `org:${id}`,
    ...(asString(r.role) ? { role: asString(r.role) } : {}),
    ...(asString(r.logo) ? { logo: asString(r.logo) } : {}),
  };
}

function personalOrg(user: PrunaeUser): PrunaeOrg {
  return { id: `personal_${user.id}`, slug: "personal", name: "Personal", shard: `org:${user.id}`, role: "owner" };
}

function defaultOrgSlug(user: PrunaeUser): string {
  const base = (user.name || user.email.split("@")[0] || "workspace")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 28);
  const suffix =
    user.id
      .replace(/[^a-zA-Z0-9]/g, "")
      .toLowerCase()
      .slice(-6) || "org";
  return `${base || "workspace"}-${suffix}`;
}

interface AuthApi {
  getSession(): Promise<PrunaeSession | null>;
  signInEmail(input: EmailCredentials): Promise<AuthResult>;
  signUpEmail(input: SignUpInput): Promise<AuthResult>;
  signInSocial(provider: "github"): Promise<{ url: string } | { error: string }>;
  signOut(): Promise<void>;
  /** Whether the server took it. */
  setActiveOrganization(orgId: string): Promise<boolean>;
  createOrganization(input: { name: string; slug: string; logo?: string }): Promise<PrunaeOrg | null>;
  updateOrganization(
    organizationId: string,
    data: { name?: string; slug?: string; logo?: string },
  ): Promise<PrunaeOrg | null>;
  /** `null`: the server did not say. */
  listOrganizations(): Promise<PrunaeOrg[] | null>;
  /** `wanted` is asked between its two requests: the second must not go out for a session that ended. */
  githubAccessToken(wanted: () => boolean): Promise<string | null>;
  token(): Promise<string | null>;
}

function createAuthApi(baseUrl: string, fetchImpl: Fetch): AuthApi {
  const url = (path: string) => `${baseUrl}/api/auth${path}`;

  const request = async (path: string, init?: { method?: "GET" | "POST"; body?: unknown }): Promise<Response> => {
    try {
      return await fetchImpl(url(path), {
        method: init?.method ?? "GET",
        signal: AbortSignal.timeout(AUTH_TIMEOUT_MS),
        credentials: "include",
        headers:
          init?.body === undefined
            ? { accept: "application/json" }
            : { "content-type": "application/json", accept: "application/json" },
        ...(init?.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      });
    } catch {
      throw new BackendUnavailableError("The Prunae API could not be reached");
    }
  };

  const mutate = async (path: string, body: unknown, fallback: string): Promise<AuthResult> => {
    try {
      const res = await request(path, { method: "POST", body });
      const json = await readJson(res);
      if (!res.ok) return { ok: false, error: errorMessage(json, fallback) };
      return { ok: true };
    } catch (error) {
      if (error instanceof BackendUnavailableError) {
        return { ok: false, error: "Can't reach the Prunae API. Check your connection or open the preview workspace." };
      }
      return { ok: false, error: fallback };
    }
  };

  const createDefaultOrg = async (user: PrunaeUser): Promise<PrunaeOrg | null> => {
    try {
      const name = user.name.trim() || "Personal";
      const slug = defaultOrgSlug(user);
      const res = await request("/organization/create", { method: "POST", body: { name, slug } });
      if (!res.ok) return null;
      const json = await readJson(res);
      return toOrg(json);
    } catch {
      return null;
    }
  };

  const listOrgs = async (user: PrunaeUser): Promise<PrunaeOrg[]> => {
    try {
      const res = await request("/organization/list");
      if (!res.ok) return [personalOrg(user)];
      const json = await readJson(res);
      const orgs = Array.isArray(json) ? json.map(toOrg).filter((o): o is PrunaeOrg => o !== null) : [];
      if (orgs.length > 0) return orgs;
      const created = await createDefaultOrg(user);
      return created ? [created] : [personalOrg(user)];
    } catch {
      return [personalOrg(user)];
    }
  };

  return {
    async getSession() {
      const res = await request("/get-session");
      if (res.status === 404 || res.status >= 500) throw new BackendUnavailableError(`get-session: ${res.status}`);
      const json = await readJson(res);
      if (!res.ok || !json || typeof json !== "object") return null;
      const body = json as { user?: unknown; session?: { activeOrganizationId?: unknown } };
      const user = toUser(body.user);
      if (!user) return null;
      const orgs = await listOrgs(user);
      let activeOrgId = asString(body.session?.activeOrganizationId) ?? null;
      const firstReal = orgs.find((o) => !o.id.startsWith("personal_"));
      if (firstReal && (!activeOrgId || !orgs.some((o) => o.id === activeOrgId))) {
        try {
          await request("/organization/set-active", { method: "POST", body: { organizationId: firstReal.id } });
          activeOrgId = firstReal.id;
        } catch {
          // Leave activeOrgId as-is; UI still renders without crashing.
        }
      }
      return { mode: "live", user, orgs, activeOrgId };
    },
    signInEmail: (input) =>
      mutate(
        "/sign-in/email",
        { email: input.email, password: input.password, rememberMe: true },
        "Invalid email or password.",
      ),
    signUpEmail: (input) =>
      mutate(
        "/sign-up/email",
        { name: input.name, email: input.email, password: input.password },
        "Could not create the account.",
      ),
    async signInSocial(provider) {
      try {
        const callbackURL = typeof window === "undefined" ? "/" : window.location.href;
        const errorCallbackURL = typeof window === "undefined" ? "/#/signin" : `${window.location.origin}/#/signin`;
        const res = await request("/sign-in/social", {
          method: "POST",
          body: { provider, callbackURL, errorCallbackURL },
        });
        const json = await readJson(res);
        const redirect = json && typeof json === "object" ? asString((json as Record<string, unknown>).url) : undefined;
        if (!res.ok || !redirect)
          return { error: errorMessage(json, "GitHub sign-in is not enabled on this server yet.") };
        return { url: redirect };
      } catch {
        return { error: "GitHub sign-in needs the Prunae API. Open the preview workspace to look around." };
      }
    },
    async signOut() {
      try {
        await request("/sign-out", { method: "POST", body: {} });
      } catch {
        // Signing out locally is what matters; a dead backend has no session to end.
      }
    },
    async setActiveOrganization(orgId) {
      try {
        return (await request("/organization/set-active", { method: "POST", body: { organizationId: orgId } })).ok;
      } catch {
        return false;
      }
    },
    async createOrganization(input) {
      try {
        // A new organization would become the active one, out of turn.
        const body = { ...input, keepCurrentActiveOrganization: true };
        const res = await request("/organization/create", { method: "POST", body });
        if (!res.ok) return null;
        return toOrg(await readJson(res));
      } catch {
        return null;
      }
    },
    async updateOrganization(organizationId, data) {
      try {
        const res = await request("/organization/update", { method: "POST", body: { organizationId, data } });
        if (!res.ok) return null;
        return toOrg(await readJson(res));
      } catch {
        return null;
      }
    },
    async listOrganizations() {
      try {
        const res = await request("/organization/list");
        if (!res.ok) return null;
        const json = await readJson(res);
        return Array.isArray(json) ? json.map(toOrg).filter((o): o is PrunaeOrg => o !== null) : null;
      } catch {
        return null;
      }
    },
    async githubAccessToken(wanted) {
      try {
        // Better Auth 1.7 `/get-access-token` expects `{ accountId }` (from `/list-accounts`), not `{ providerId }`.
        const accountsRes = await request("/list-accounts");
        if (!accountsRes.ok) return null;
        const accountsJson = await readJson(accountsRes);
        const accounts = Array.isArray(accountsJson) ? accountsJson : [];
        const githubAccount = accounts.find((a): a is Record<string, unknown> =>
          Boolean(a && typeof a === "object" && (a as Record<string, unknown>).providerId === "github"),
        );
        const accountId = githubAccount ? asString(githubAccount.id) : undefined;
        if (!accountId || !wanted()) return null;
        const res = await request("/get-access-token", { method: "POST", body: { accountId } });
        if (!res.ok) return null;
        const json = await readJson(res);
        return json && typeof json === "object"
          ? (asString((json as Record<string, unknown>).accessToken) ?? null)
          : null;
      } catch {
        return null;
      }
    },
    async token() {
      // `null` tells the Ember client that nobody is signed in. Any other failure throws: the client asks again.
      const res = await request("/token");
      if (res.status === 401) return null;
      if (res.status === 429) throw rateLimited(res);
      if (!res.ok) throw new BackendUnavailableError(`token: ${res.status}`);
      const json = await readJson(res);
      const token = json && typeof json === "object" ? asString((json as Record<string, unknown>).token) : undefined;
      if (!token) throw new BackendUnavailableError("The token endpoint did not answer with a token");
      return token;
    },
  };
}

/* -------------------------------------------------------------------------------------------------------------------
 * Ember client (same origin)
 * ----------------------------------------------------------------------------------------------------------------- */

const clients = new Map<string, EmberClient>();

/**
 * One client per origin for the page's lifetime (StrictMode mounts twice; closing on unmount would hand the second
 * mount a dead client). Nothing connects until a query subscribes. Skipped under Vitest/happy-dom and without a
 * WebSocket implementation.
 */
function browserEmberClient(baseUrl: string): EmberClient | null {
  if (!baseUrl || typeof window === "undefined" || typeof window.WebSocket !== "function") return null;
  if (import.meta.env.MODE === "test" || navigator.userAgent.includes("HappyDOM")) return null;
  const cached = clients.get(baseUrl);
  if (cached) return cached;
  try {
    const client = new EmberClient({ url: baseUrl, defaultShard: "global:main" });
    clients.set(baseUrl, client);
    return client;
  } catch {
    return null;
  }
}

/* -------------------------------------------------------------------------------------------------------------------
 * Provider
 * ----------------------------------------------------------------------------------------------------------------- */

export interface PrunaeEmberProviderProps {
  children: ReactNode;
  /** API origin. Defaults to `window.location.origin` (Prunae's web app and API are always same-origin). */
  baseUrl?: string;
  /** Injected `fetch` (tests). */
  fetch?: Fetch;
  /** Skip the session probe and start from this session (`null`: signed out). */
  initialSession?: PrunaeSession | null;
  /** Ember client override; `null` runs without one. */
  client?: EmberClient | null;
  /** Allow the local preview workspace. Default: dev builds, or whenever the API is unreachable. */
  allowPreview?: boolean;
}

export function PrunaeEmberProvider({
  children,
  baseUrl: baseUrlProp,
  fetch: fetchProp,
  initialSession,
  client: clientProp,
  allowPreview,
}: PrunaeEmberProviderProps) {
  const baseUrl = useMemo(() => resolveBaseUrl(baseUrlProp), [baseUrlProp]);
  const api = useMemo(
    () => createAuthApi(baseUrl, fetchProp ?? ((input, init) => globalThis.fetch(input, init))),
    [baseUrl, fetchProp],
  );
  const [client] = useState<EmberClient | null>(() =>
    clientProp === undefined ? browserEmberClient(baseUrl) : clientProp,
  );

  const hasInitial = initialSession !== undefined;
  const [session, setSession] = useState<PrunaeSession | null>(() => {
    if (hasInitial) return initialSession;
    return readStored(PREVIEW_KEY) === "1" ? PREVIEW_SESSION : null;
  });
  const [status, setStatus] = useState<AuthStatus>(() => (hasInitial || session ? statusOf(session) : "loading"));
  const [backend, setBackend] = useState<BackendStatus>(() =>
    initialSession?.mode === "live" ? "online" : hasInitial ? "offline" : "checking",
  );
  const [activeOrgId, setActiveOrgId] = useState<string | null>(() => readStored(ACTIVE_ORG_KEY));
  const githubSyncedUserRef = useRef<string | null>(null);

  // Session probe on mount (skipped when a session was injected). A live session wins over a stored preview.
  useEffect(() => {
    if (hasInitial) return;
    let cancelled = false;
    void probeSession(api).then(({ live, backend: reachable }) => {
      if (cancelled) return;
      const next = live ?? (readStored(PREVIEW_KEY) === "1" ? PREVIEW_SESSION : null);
      setBackend(reachable);
      setSession(next);
      setStatus(statusOf(next));
    });
    return () => {
      cancelled = true;
    };
  }, [api, hasInitial]);

  // Ember identity follows the Better Auth session: short-lived JWTs from `/api/auth/token` (they carry the org claim).
  const liveUserId = session?.mode === "live" ? session.user.id : null;
  const authUserRef = useRef<string | null>(null);
  /** Goes up when the session ends or is somebody else's. */
  const sessionEraRef = useRef(0);
  /** The organization the user picked on this page (a background sync leaves it), and the last one the server took. */
  const pickedOrgRef = useRef<string | null>(null);
  const serverOrgRef = useRef<string | null>(null);
  /** The organization last put on the screen on this page, known at once (the state is a render behind). */
  const shownOrgRef = useRef<string | null>(null);
  useEffect(() => {
    if (!client) return;
    const before = authUserRef.current;
    authUserRef.current = liveUserId;
    if (before !== liveUserId) {
      sessionEraRef.current++;
      pickedOrgRef.current = serverOrgRef.current = shownOrgRef.current = null;
    }
    if (liveUserId === null) client.clearAuth();
    // Somebody else's session: nothing of the one before stays on the screen while the new token is on its way.
    else client.setAuth(() => api.token(), { otherPerson: before !== null && before !== liveUserId });
  }, [api, client, liveUserId]);

  const orgs = useMemo(() => session?.orgs ?? [], [session]);
  const activeOrg =
    orgs.find((o) => o.id === activeOrgId) ?? orgs.find((o) => o.id === session?.activeOrgId) ?? orgs[0] ?? null;

  // The server keeps one active organization per session, and every token names it: changes of it go one at a time, so
  // the last one asked for is the one that stays. What waits for its turn ends with the session that asked for it.
  const orgTurnRef = useRef<Promise<unknown>>(Promise.resolve());
  const inTurn = useCallback(<T,>(work: () => Promise<T>): Promise<T> => {
    const era = sessionEraRef.current;
    const turn = orgTurnRef.current.then(() => {
      if (era !== sessionEraRef.current) throw new SessionEndedError();
      return work();
    });
    orgTurnRef.current = turn.catch(() => undefined);
    return turn;
  }, []);

  /** Only in a turn. Whether the server took it. */
  const activateOrg = useCallback(
    async (orgId: string): Promise<boolean> => {
      const era = sessionEraRef.current;
      const taken = await api.setActiveOrganization(orgId);
      if (era !== sessionEraRef.current) throw new SessionEndedError();
      if (taken) serverOrgRef.current = orgId;
      else if (serverOrgRef.current === orgId) serverOrgRef.current = null;
      // The same user with another `org` claim: only what the claim routes starts over.
      client?.setAuth(() => api.token(), { samePerson: true });
      return taken;
    },
    [api, client],
  );

  /**
   * Only in a turn. The organization the server has in the end: `orgId`, or else `back`. That one is asked for again,
   * because a refusal clears the server's choice and a request without an answer may have changed it.
   */
  const switchOrg = useCallback(
    async (orgId: string, back: string | null): Promise<string | null> => {
      if (await activateOrg(orgId)) return orgId;
      return back !== null && back !== orgId && (await activateOrg(back)) ? back : null;
    },
    [activateOrg],
  );

  const runInOrg = useCallback(
    async <T,>(orgId: string, work: () => Promise<T>, onScreen = true): Promise<T> => {
      const era = sessionEraRef.current;
      const { running } = await inTurn(async () => {
        // The switch to it may have failed, or another one been picked, while this waited.
        if (onScreen && shownOrgRef.current !== null && shownOrgRef.current !== orgId) {
          throw new Error("The organization on the screen changed meanwhile. Try again.");
        }
        if (!(await activateOrg(orgId))) throw new Error("Could not switch to the organization. Try again.");
        const started = work();
        const waited = new Promise((resolve) => setTimeout(resolve, WORK_TURN_MS));
        await Promise.race([started.catch(() => undefined), waited]);
        // (Wrapped: a turn that returned the promise itself would wait for it.)
        return { running: started };
      });
      await running.catch(() => undefined);
      // The caller goes on from here, and must not do so in the next user's session.
      if (era !== sessionEraRef.current) throw new SessionEndedError();
      return running;
    },
    [activateOrg, inTurn],
  );

  const showOrg = useCallback((orgId: string | null) => {
    shownOrgRef.current = orgId;
    setActiveOrgId(orgId);
    writeStored(ACTIVE_ORG_KEY, orgId);
  }, []);

  const sessionOrgId = session?.activeOrgId ?? null;
  const setActiveOrg = useCallback(
    (orgId: string) => {
      pickedOrgRef.current = orgId;
      showOrg(orgId);
      if (session?.mode !== "live" || orgId.startsWith("personal_")) return;
      const switched = inTurn(async () => {
        // Picked over meanwhile: the later one's turn comes.
        if (pickedOrgRef.current !== orgId) return;
        const back = serverOrgRef.current ?? sessionOrgId;
        const now = await switchOrg(orgId, back);
        if (now === orgId || pickedOrgRef.current !== orgId) return;
        pickedOrgRef.current = null;
        showOrg(now ?? back);
        toast.error("Could not switch organization", { description: "Check your connection and try again." });
      });
      // Rejects only when the session ended before its turn.
      switched.catch(() => undefined);
    },
    [inTurn, session?.mode, sessionOrgId, showOrg, switchOrg],
  );

  const completeLiveSignIn = useCallback(
    async (result: AuthResult): Promise<AuthResult> => {
      if (!result.ok) return result;
      const { live, backend: reachable } = await probeSession(api);
      setBackend(reachable);
      if (!live) return { ok: false, error: "Signed in, but the session could not be loaded. Try again." };
      writeStored(PREVIEW_KEY, null);
      setSession(live);
      setStatus("signed-in");
      return { ok: true };
    },
    [api],
  );

  const syncGitHubOrgs = useCallback(async (): Promise<{
    ok: boolean;
    syncedOrgs: number;
    syncedRepos: number;
    error?: string;
  }> => {
    if (session?.mode !== "live" || !client) {
      return { ok: false, syncedOrgs: 0, syncedRepos: 0, error: "Sign in with GitHub to sync organizations." };
    }
    const era = sessionEraRef.current;
    /** What was asked for this session is of no use to the next one, and must not go on with its cookie. */
    const mine = async <T,>(answer: Promise<T>): Promise<T> => {
      await answer.catch(() => undefined);
      if (era !== sessionEraRef.current) throw new SessionEndedError();
      return answer;
    };
    /** Tokens name the server's active organization, and open only that one: it has to be the one on the screen. */
    const backToShown = async () => {
      if (era !== sessionEraRef.current) return;
      const turn = inTurn(async () => {
        const shown = shownOrgRef.current ?? activeOrg?.id;
        if (shown && shown !== serverOrgRef.current && !shown.startsWith("personal_")) await activateOrg(shown);
      });
      await turn.catch(() => undefined);
    };
    try {
      const ghToken = await mine(api.githubAccessToken(() => era === sessionEraRef.current));
      if (!ghToken) {
        if (activeOrg?.id !== sessionOrgId) await backToShown();
        return {
          ok: false,
          syncedOrgs: 0,
          syncedRepos: 0,
          error: "No GitHub OAuth token found. Sign out and sign in with GitHub again.",
        };
      }

      const { orgs: ghOrgs } = await mine(client.action(LIST_GITHUB_ORGS_REF, { githubAccessToken: ghToken }));
      const listed = await mine(api.listOrganizations());
      if (!listed) throw new Error("Could not load your organizations. Try again.");
      let currentOrgs = listed;
      let syncedOrgs = 0;
      let syncedRepos = 0;
      let preferredOrgId: string | null = null;
      const autoPlaceholderSlug = session.user ? defaultOrgSlug(session.user) : "";
      let claimedPlaceholder = false;
      let failure: string | null = null;
      let linkedAny = false;

      for (const ghOrg of ghOrgs) {
        const slug = ghOrg.login.toLowerCase();
        let match = currentOrgs.find((o) => o.slug.toLowerCase() === slug || o.name.toLowerCase() === slug);

        // If the user only had the auto-created personal placeholder org (e.g. "Heitor Stein") and this is their
        // first installed GitHub org, rename it in-place so existing endpoints & repos stay on the same shard!
        if (!match && !claimedPlaceholder && ghOrg.installationId !== undefined) {
          const placeholder = currentOrgs.find(
            (o) =>
              o.slug === autoPlaceholderSlug ||
              (currentOrgs.length === 1 && o.name.toLowerCase() === session.user.name.trim().toLowerCase()),
          );
          if (placeholder) {
            const renamed = await mine(
              api.updateOrganization(placeholder.id, {
                name: ghOrg.name,
                slug,
                ...(ghOrg.avatarUrl ? { logo: ghOrg.avatarUrl } : {}),
              }),
            );
            if (renamed) {
              match = renamed;
              currentOrgs = currentOrgs.map((o) => (o.id === placeholder.id ? renamed : o));
              claimedPlaceholder = true;
              preferredOrgId = renamed.id;
              syncedOrgs++;
            }
          }
        }

        if (!match) {
          const created = await mine(
            api.createOrganization({
              name: ghOrg.name,
              slug,
              ...(ghOrg.avatarUrl ? { logo: ghOrg.avatarUrl } : {}),
            }),
          );
          if (created) {
            match = created;
            currentOrgs = [...currentOrgs, created];
            syncedOrgs++;
          }
        }
        if (match && ghOrg.installationId !== undefined) {
          const organizationId = match.id;
          const githubInstallationId = ghOrg.installationId;
          try {
            const res = await mine(
              runInOrg(
                organizationId,
                () =>
                  client
                    .action(SYNC_FROM_GITHUB_REF, {
                      githubInstallationId,
                      githubAccessToken: ghToken,
                      organizationId,
                    })
                    .catch((error: unknown) => {
                      failure ??= error instanceof Error ? error.message : "Could not link a GitHub App installation.";
                      throw error;
                    }),
                false, // It visits every organization, whichever is on the screen.
              ),
            );
            syncedRepos += res.repositoriesSynced;
            linkedAny = true;
            preferredOrgId ??= organizationId;
          } catch (error) {
            if (error instanceof SessionEndedError) throw error;
            // One installation the user may not link must not stop the others.
          }
        }
      }

      const refreshed = (await mine(api.listOrganizations())) ?? currentOrgs;
      const settle = inTurn(async () => {
        const picked = pickedOrgRef.current;
        // Those the user is still a member of, the one to end on first. The organization of the last visit stays, unless
        // the placeholder just became a GitHub organization.
        const wanted = [
          picked,
          claimedPlaceholder ? preferredOrgId : null,
          activeOrgId,
          preferredOrgId,
          serverOrgRef.current,
          sessionOrgId,
        ];
        const ids = refreshed.map((o) => o.id);
        const [target = null, back = null] = new Set([
          ...wanted.filter((id) => id !== null && ids.includes(id)),
          ...ids,
        ]);
        if (!target) return { target, now: null };
        const now = await switchOrg(target, back);
        // (One picked while the server was asked has its own turn next, and is on the screen already.)
        if (now && pickedOrgRef.current === picked) {
          if (now !== target) pickedOrgRef.current = null;
          showOrg(now);
        }
        return { target, now };
      });
      const { target, now } = await mine(settle);
      setSession((prev) =>
        prev
          ? { ...prev, orgs: refreshed.length > 0 ? refreshed : prev.orgs, activeOrgId: now ?? prev.activeOrgId }
          : prev,
      );
      if (now !== target) throw new Error("Synced, but could not switch back to your organization. Pick it again.");
      if (failure !== null && !linkedAny) return { ok: false, syncedOrgs, syncedRepos, error: failure };
      return { ok: true, syncedOrgs, syncedRepos };
    } catch (error) {
      // The loop above may have left the server on another organization.
      await backToShown();
      return {
        ok: false,
        syncedOrgs: 0,
        syncedRepos: 0,
        error: error instanceof Error ? error.message : "Could not sync GitHub organizations.",
      };
    }
  }, [activateOrg, activeOrg, activeOrgId, api, client, inTurn, runInOrg, session, sessionOrgId, showOrg, switchOrg]);

  // Once per signed-in user session, discover GitHub orgs & installations automatically in the background.
  useEffect(() => {
    if (hasInitial || session?.mode !== "live" || !client) return;
    if (githubSyncedUserRef.current === session.user.id) return;
    githubSyncedUserRef.current = session.user.id;
    void syncGitHubOrgs();
  }, [client, hasInitial, session?.mode, session?.user.id, syncGitHubOrgs]);

  const value = useMemo<SessionContextValue>(
    () => ({
      status,
      backend,
      session,
      user: session?.user ?? null,
      orgs,
      activeOrg,
      setActiveOrg,
      runInOrg,
      syncGitHubOrgs,
      // (By user, not by era: a view may ask as it mounts, just before this provider's effect starts the era.)
      githubAccessToken: () => api.githubAccessToken(() => authUserRef.current === liveUserId),
      previewAvailable: allowPreview ?? (import.meta.env.DEV || backend === "offline"),
      signIn: {
        email: async (input) => completeLiveSignIn(await api.signInEmail(input)),
        github: async () => {
          const result = await api.signInSocial("github");
          if ("error" in result) return { ok: false, error: result.error };
          window.location.assign(result.url);
          return { ok: true };
        },
        preview: () => {
          writeStored(PREVIEW_KEY, "1");
          setSession(PREVIEW_SESSION);
          setStatus("signed-in");
        },
      },
      signUp: {
        email: async (input) => completeLiveSignIn(await api.signUpEmail(input)),
      },
      signOut: async () => {
        sessionEraRef.current++;
        if (session?.mode === "live") await api.signOut();
        writeStored(PREVIEW_KEY, null);
        setSession(null);
        setStatus("signed-out");
      },
      client,
    }),
    [
      status,
      backend,
      session,
      orgs,
      activeOrg,
      setActiveOrg,
      runInOrg,
      syncGitHubOrgs,
      allowPreview,
      completeLiveSignIn,
      api,
      client,
      liveUserId,
    ],
  );

  const content = <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
  return client ? <EmberProvider client={client}>{content}</EmberProvider> : content;
}

async function probeSession(api: AuthApi): Promise<{ live: PrunaeSession | null; backend: BackendStatus }> {
  try {
    return { live: await api.getSession(), backend: "online" };
  } catch {
    return { live: null, backend: "offline" };
  }
}

function statusOf(session: PrunaeSession | null): AuthStatus {
  return session ? "signed-in" : "signed-out";
}
