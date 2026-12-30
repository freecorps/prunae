import type { EmberClient } from "@freecorps/ember-client";
import { createContext, useContext } from "react";

/* -------------------------------------------------------------------------------------------------------------------
 * Types
 * ----------------------------------------------------------------------------------------------------------------- */

/** `live`: a Better Auth session on the attached Prunae API. `preview`: local demo data, no backend involved. */
export type AuthMode = "live" | "preview";
export type AuthStatus = "loading" | "signed-out" | "signed-in";
/** Whether `/api/auth/*` answered the session probe. */
export type BackendStatus = "checking" | "online" | "offline";

export interface PrunaeUser {
  id: string;
  name: string;
  email: string;
  image?: string | null;
}

export interface PrunaeOrg {
  id: string;
  slug: string;
  name: string;
  /** Shard the org's tenant data lives on (`org:<key>`). */
  shard: string;
  role?: string;
  logo?: string | null;
}

export interface PrunaeSession {
  mode: AuthMode;
  user: PrunaeUser;
  orgs: PrunaeOrg[];
  activeOrgId?: string | null;
}

export type AuthResult = { ok: true } | { ok: false; error: string };

export interface EmailCredentials {
  email: string;
  password: string;
}

export interface SignUpInput extends EmailCredentials {
  name: string;
}

export interface SessionContextValue {
  status: AuthStatus;
  backend: BackendStatus;
  session: PrunaeSession | null;
  user: PrunaeUser | null;
  orgs: PrunaeOrg[];
  activeOrg: PrunaeOrg | null;
  setActiveOrg: (orgId: string) => void;
  /**
   * Runs a call that the server routes by the token's organization with `orgId` as that one. Switches wait for it, for a
   * few seconds at most: pass the call its `organizationId` too.
   */
  runInOrg: <T>(orgId: string, work: () => Promise<T>) => Promise<T>;
  /** True when a local preview workspace may be opened (dev builds, or no backend attached). */
  previewAvailable: boolean;
  signIn: {
    email: (input: EmailCredentials) => Promise<AuthResult>;
    github: () => Promise<AuthResult>;
    preview: () => void;
  };
  signUp: {
    email: (input: SignUpInput) => Promise<AuthResult>;
  };
  signOut: () => Promise<void>;
  /** Syncs the signed-in user's GitHub organizations & installed repos into Better Auth orgs. */
  syncGitHubOrgs?: () => Promise<{ ok: boolean; syncedOrgs: number; syncedRepos: number; error?: string }>;
  /** The user's GitHub access token, read when a call must prove GitHub access (never stored). Null without one. */
  githubAccessToken?: () => Promise<string | null>;
  /** The same-origin Ember client, or null where none can run (tests, server render). */
  client: EmberClient | null;
}

/* -------------------------------------------------------------------------------------------------------------------
 * Preview workspace
 * ----------------------------------------------------------------------------------------------------------------- */

export const PREVIEW_USER: PrunaeUser = {
  id: "preview-user",
  name: "Preview User",
  email: "preview@prunae.dev",
  image: null,
};

export const PREVIEW_ORGS: PrunaeOrg[] = [
  { id: "org_freecorps", slug: "freecorps", name: "FreeCorps", shard: "org:freecorps", role: "owner" },
  { id: "org_acme", slug: "acme-robotics", name: "Acme Robotics", shard: "org:acme-robotics", role: "member" },
  { id: "org_personal", slug: "personal", name: "Personal", shard: "org:personal", role: "owner" },
];

export const PREVIEW_SESSION: PrunaeSession = {
  mode: "preview",
  user: PREVIEW_USER,
  orgs: PREVIEW_ORGS,
  activeOrgId: PREVIEW_ORGS[0]?.id ?? null,
};

/* -------------------------------------------------------------------------------------------------------------------
 * Context (provided by `PrunaeEmberProvider` in `./ember.tsx`)
 * ----------------------------------------------------------------------------------------------------------------- */

export const SessionContext = createContext<SessionContextValue | null>(null);

/** Auth + org state: `status`, `user`, `activeOrg`, `setActiveOrg`, `signIn`, `signUp`, `signOut`. */
export function useSession(): SessionContextValue {
  const ctx = useContext(SessionContext);
  if (!ctx) throw new Error("useSession must be used inside <PrunaeEmberProvider>");
  return ctx;
}
