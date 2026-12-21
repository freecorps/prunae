import { GITHUB_API_BASE_URL, GITHUB_API_VERSION, GITHUB_USER_AGENT } from "../github/auth.ts";

export type FetchLike = typeof fetch;

export interface SignupPolicy {
  disableSignup: boolean;
  allowedEmails: readonly string[];
  allowedGithubOrgs: readonly string[];
}

export interface AdmissionInput {
  action: "create-user" | "link-account" | "sign-in";
  method: string;
  providerId?: string;
  email?: string;
  verifiedGithubOrgs?: readonly string[];
}

export type AdmissionResult =
  | { allowed: true }
  | { allowed: false; error: string; errorDescription: string };

/** Parses a comma-separated env var into unique, trimmed, lowercased entries. */
export function parseCsvList(value: unknown): string[] {
  if (typeof value !== "string" || value.trim() === "") return [];
  const seen = new Set<string>();
  for (const part of value.split(",")) {
    const normalized = part.trim().toLowerCase();
    if (normalized) seen.add(normalized);
  }
  return [...seen];
}

export function isEmailAllowed(email: string, allowlist: readonly string[]): boolean {
  const normalized = email.trim().toLowerCase();
  if (!normalized) return false;
  return allowlist.some((entry) =>
    entry.startsWith("@") ? normalized.endsWith(entry) : normalized === entry,
  );
}

/**
 * Evaluates whether a sign-up / sign-in attempt satisfies the configured registration guard:
 * - Returning users (`sign-in` / `link-account`) are always allowed.
 * - With no guard configured (`!disableSignup` and empty allowlists), all sign-ups are allowed (self-hosted default).
 * - With `allowedGithubOrgs`, new GitHub OAuth sign-ups succeed if the user is an active member of any allowed org.
 * - With `allowedEmails`, matching emails or `@domain` entries are allowed for either method.
 * - Otherwise new sign-ups are rejected with a machine-readable code and safe human description.
 */
export function evaluateUserAdmission(policy: SignupPolicy, input: AdmissionInput): AdmissionResult {
  if (input.action !== "create-user") return { allowed: true };

  const hasAllowlist = policy.allowedEmails.length > 0 || policy.allowedGithubOrgs.length > 0;
  if (!policy.disableSignup && !hasAllowlist) return { allowed: true };

  if (input.email && policy.allowedEmails.length > 0 && isEmailAllowed(input.email, policy.allowedEmails)) {
    return { allowed: true };
  }

  if (input.method === "oauth" && input.providerId === "github" && policy.allowedGithubOrgs.length > 0) {
    const memberOrgs = new Set((input.verifiedGithubOrgs ?? []).map((o) => o.toLowerCase()));
    if (policy.allowedGithubOrgs.some((org) => memberOrgs.has(org))) {
      return { allowed: true };
    }
    return {
      allowed: false,
      error: "signup_restricted",
      errorDescription: `Sign-up is currently limited to members of: ${policy.allowedGithubOrgs.join(", ")}.`,
    };
  }

  if (policy.allowedGithubOrgs.length > 0 && policy.allowedEmails.length === 0) {
    return {
      allowed: false,
      error: "signup_disabled",
      errorDescription: `Email sign-up is disabled. Sign in with GitHub as a member of: ${policy.allowedGithubOrgs.join(", ")}.`,
    };
  }

  return {
    allowed: false,
    error: "signup_disabled",
    errorDescription: "New registrations are currently disabled.",
  };
}

function githubHeaders(accessToken: string): Record<string, string> {
  return {
    authorization: `Bearer ${accessToken}`,
    accept: "application/vnd.github+json",
    "x-github-api-version": GITHUB_API_VERSION,
    "user-agent": GITHUB_USER_AGENT,
  };
}

/**
 * Lists the authenticated user's GitHub organization logins (lowercased) using their `read:org` OAuth token.
 * Falls back to `/user/memberships/orgs/{org}` for any required org not present on the first page of `/user/orgs`.
 */
export async function fetchVerifiedGitHubOrgs(
  accessToken: string,
  requiredOrgs: readonly string[] = [],
  fetchImpl: FetchLike = fetch,
  apiBaseUrl: string = GITHUB_API_BASE_URL,
): Promise<string[]> {
  const base = apiBaseUrl.replace(/\/+$/, "");
  const headers = githubHeaders(accessToken);
  const orgs = new Set<string>();

  try {
    const res = await fetchImpl(`${base}/user/orgs?per_page=100`, { headers });
    if (res.ok) {
      const json: unknown = await res.json();
      if (Array.isArray(json)) {
        for (const item of json) {
          if (item && typeof item === "object" && typeof (item as { login?: unknown }).login === "string") {
            const login = (item as { login: string }).login.trim().toLowerCase();
            if (login) orgs.add(login);
          }
        }
      }
    }
  } catch {
    // Fall through to targeted membership checks below.
  }

  for (const target of requiredOrgs) {
    const login = target.trim().toLowerCase();
    if (!login || orgs.has(login)) continue;
    try {
      const res = await fetchImpl(`${base}/user/memberships/orgs/${encodeURIComponent(login)}`, { headers });
      if (!res.ok) continue;
      const json: unknown = await res.json();
      if (json && typeof json === "object" && (json as { state?: unknown }).state === "active") {
        orgs.add(login);
      }
    } catch {
      // Ignore individual network failures; user remains unverified for this org.
    }
  }

  return [...orgs];
}

/** GitHub's per-account noreply address (`<id>+<login>@users.noreply.github.com`), or null without a login. */
export function githubNoreplyEmail(profile: Record<string, unknown>): string | null {
  const login = typeof profile.login === "string" ? profile.login.trim() : "";
  const id = typeof profile.id === "number" || typeof profile.id === "string" ? String(profile.id).trim() : "";
  if (!login || !id) return null;
  return `${id}+${login}@users.noreply.github.com`.toLowerCase();
}

export interface GitHubOAuthUserInfo {
  user: {
    name: string;
    email: string;
    image?: string;
    emailVerified: boolean;
  };
  data: Record<string, unknown> & {
    id: number | string;
    login?: string;
    _verifiedGithubOrgs: string[];
  };
}

/**
 * Fetches GitHub user profile, primary verified email (falling back to the account's noreply address), and verified
 * organization memberships (only when `allowedOrgs` is non-empty) for Better Auth's
 * `socialProviders.github.getUserInfo`. Attaches `_verifiedGithubOrgs` onto `data` so `user.validateUserInfo` can
 * enforce `SIGNUP_ALLOWED_GITHUB_ORGS` with zero extra round-trips.
 */
export async function fetchGitHubUserInfoWithOrgs(
  accessToken: string,
  allowedOrgs: readonly string[],
  fetchImpl: FetchLike = fetch,
  apiBaseUrl: string = GITHUB_API_BASE_URL,
): Promise<GitHubOAuthUserInfo | null> {
  const base = apiBaseUrl.replace(/\/+$/, "");
  const headers = githubHeaders(accessToken);

  const userRes = await fetchImpl(`${base}/user`, { headers });
  if (!userRes.ok) return null;
  const profile = (await userRes.json()) as Record<string, unknown> | null;
  if (!profile || (typeof profile.id !== "number" && typeof profile.id !== "string")) return null;

  let email = typeof profile.email === "string" && profile.email.trim() !== "" ? profile.email.trim() : "";
  let emailVerified = false;

  const [emailsResult, verifiedOrgs] = await Promise.all([
    fetchImpl(`${base}/user/emails`, { headers })
      .then(async (res) => (res.ok ? ((await res.json()) as unknown) : null))
      .catch(() => null),
    allowedOrgs.length > 0
      ? fetchVerifiedGitHubOrgs(accessToken, allowedOrgs, fetchImpl, apiBaseUrl)
      : Promise.resolve<string[]>([]),
  ]);

  if (Array.isArray(emailsResult)) {
    const entries = emailsResult.filter(
      (e): e is { email: string; primary?: boolean; verified?: boolean } =>
        Boolean(e && typeof e === "object" && typeof (e as { email?: unknown }).email === "string"),
    );
    if (!email) {
      const preferred = entries.find((e) => e.primary && e.verified) ?? entries.find((e) => e.primary) ?? entries[0];
      if (preferred) email = preferred.email;
    }
    const matched = entries.find((e) => e.email.toLowerCase() === email.toLowerCase());
    emailVerified = matched?.verified === true;
  }

  // The `prunae` GitHub App does not request the "Email addresses" permission, so `/user/emails` answers 403 and a
  // user whose GitHub email is private has none on `/user`. Fall back to their GitHub noreply address (unique to the
  // account, never verified here) instead of failing the whole sign-in with `unable_to_get_user_info`.
  if (!email) {
    email = githubNoreplyEmail(profile) ?? "";
    emailVerified = false;
  }
  if (!email) return null;

  const name =
    (typeof profile.name === "string" && profile.name.trim() !== "" ? profile.name.trim() : "") ||
    (typeof profile.login === "string" ? profile.login.trim() : "") ||
    email;
  const image = typeof profile.avatar_url === "string" && profile.avatar_url ? profile.avatar_url : undefined;

  return {
    user: {
      name,
      email,
      ...(image !== undefined ? { image } : {}),
      emailVerified,
    },
    data: {
      ...profile,
      id: profile.id,
      email,
      _verifiedGithubOrgs: verifiedOrgs,
    },
  };
}
