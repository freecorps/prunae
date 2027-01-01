/**
 * What a signed-in user's GitHub account may do with an installation of the App, read with their own user access token.
 *
 * `GET /user/installations` lists an installation for anyone who can read one of its repositories, so being listed is
 * not enough to decide where its events go. Tokens are only sent to GitHub: never logged, stored or put in an error.
 */
import { EmberError } from "@freecorps/ember-server";
import { GITHUB_API_BASE_URL, GITHUB_API_VERSION, GITHUB_USER_AGENT } from "./auth.ts";

const PER_PAGE = 100;
/** Pages read before giving up. A list this long proves nothing, so callers refuse. */
const MAX_PAGES = 50;

export interface UserInstallation {
  installationId: number;
  accountId: number;
  login: string;
  accountType: "Organization" | "User";
  suspended: boolean;
  avatarUrl?: string;
}

/** GETs `path` with a user or installation token. Network failures become an error that is safe to show. */
export async function githubGet(token: string, path: string): Promise<Response> {
  try {
    return await fetch(`${GITHUB_API_BASE_URL}${path}`, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": GITHUB_API_VERSION,
        "user-agent": GITHUB_USER_AGENT,
      },
    });
  } catch {
    throw new EmberError("FailedPrecondition", "Could not reach GitHub to check your access. Try again.");
  }
}

/** Every installation of the App listed for the user. Throws when GitHub does not answer with the complete list. */
export async function fetchUserInstallations(userToken: string): Promise<UserInstallation[]> {
  const out: UserInstallation[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await githubGet(userToken, `/user/installations?per_page=${PER_PAGE}&page=${page}`);
    if (!res.ok) {
      throw new EmberError(
        "FailedPrecondition",
        `GitHub could not confirm your access to its App installations (HTTP ${res.status}). Sign out, sign in with GitHub again and retry.`,
      );
    }
    const body = (await res.json().catch(() => null)) as {
      installations?: Array<{
        id?: unknown;
        account?: { id?: unknown; login?: unknown; type?: unknown; avatar_url?: unknown } | null;
        suspended_at?: unknown;
      }>;
    } | null;
    const batch = Array.isArray(body?.installations) ? body.installations : [];
    for (const { id, account, suspended_at: suspendedAt } of batch) {
      if (typeof id !== "number" || typeof account?.id !== "number" || typeof account.login !== "string") continue;
      out.push({
        installationId: id,
        accountId: account.id,
        login: account.login,
        accountType: account.type === "User" ? "User" : "Organization",
        suspended: typeof suspendedAt === "string",
        ...(typeof account.avatar_url === "string" ? { avatarUrl: account.avatar_url } : {}),
      });
    }
    if (batch.length < PER_PAGE) return out;
  }
  throw new EmberError("FailedPrecondition", "GitHub lists too many App installations for this account to check.");
}

/**
 * Whether the user is the personal account the App is installed on, or an owner of the organization it is installed on.
 * GitHub answers the organization role only when the App has the "Members: read" permission; without it, `false`.
 */
export async function ownsInstallationAccount(userToken: string, installation: UserInstallation): Promise<boolean> {
  if (installation.accountType === "User") {
    const res = await githubGet(userToken, "/user");
    if (!res.ok) return false;
    const user = (await res.json().catch(() => null)) as { id?: unknown } | null;
    return user?.id === installation.accountId;
  }
  const res = await githubGet(userToken, `/user/memberships/orgs/${encodeURIComponent(installation.login)}`);
  if (!res.ok) return false;
  const membership = (await res.json().catch(() => null)) as {
    state?: unknown;
    role?: unknown;
    organization?: { id?: unknown } | null;
  } | null;
  return (
    membership?.state === "active" &&
    membership.role === "admin" &&
    membership.organization?.id === installation.accountId
  );
}

/**
 * Whether the user administers every repository of the installation. `installationToken` reads how many there are,
 * because the user's own list leaves out the ones they cannot see.
 */
export async function administersEveryRepository(
  userToken: string,
  installationId: number,
  installationToken: () => Promise<string>,
): Promise<boolean> {
  const administered = new Set<number>();
  for (let page = 1; ; page++) {
    if (page > MAX_PAGES) return false;
    const res = await githubGet(
      userToken,
      `/user/installations/${installationId}/repositories?per_page=${PER_PAGE}&page=${page}`,
    );
    if (!res.ok) return false;
    const body = (await res.json().catch(() => null)) as {
      repositories?: Array<{ id?: unknown; permissions?: { admin?: unknown } }>;
    } | null;
    const batch = Array.isArray(body?.repositories) ? body.repositories : [];
    for (const repo of batch) {
      if (typeof repo.id !== "number" || repo.permissions?.admin !== true) return false;
      administered.add(repo.id);
    }
    if (batch.length < PER_PAGE) break;
  }
  if (administered.size === 0) return false;

  const token = await installationToken().catch(() => null);
  if (token === null) return false;
  const res = await githubGet(token, "/installation/repositories?per_page=1");
  if (!res.ok) return false;
  const body = (await res.json().catch(() => null)) as { total_count?: unknown } | null;
  return body?.total_count === administered.size;
}

/**
 * Whether the user can open a repository. Anything but GitHub answering with that very repository is a no: the name may
 * belong to another one by now.
 */
export async function canOpenRepository(userToken: string, repo: { owner: string; name: string; githubRepoId: number }): Promise<boolean> {
  const res = await githubGet(userToken, `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`);
  if (!res.ok) return false;
  const found = (await res.json().catch(() => null)) as { id?: unknown } | null;
  return found?.id === repo.githubRepoId;
}
