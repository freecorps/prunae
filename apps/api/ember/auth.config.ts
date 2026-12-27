import { defineAuth } from "@freecorps/ember-auth";
import { organization } from "@freecorps/ember-auth/plugins";
import {
  evaluateUserAdmission,
  fetchGitHubUserInfoWithOrgs,
  fetchVerifiedGitHubOrgs,
  parseCsvList,
  type SignupPolicy,
} from "../src/auth/githubOrgGate.ts";

/** A configured env string (trimmed), else undefined. */
function configured(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function isTruthy(value: unknown): boolean {
  const s = configured(value)?.toLowerCase();
  return s === "true" || s === "1" || s === "yes";
}

/** Short-lived per-isolate cache so `session.create.before` reuses the org list fetched in `getUserInfo`. */
const VERIFIED_ORG_CACHE = new Map<string, { orgs: string[]; at: number }>();
const VERIFIED_ORG_TTL_MS = 60_000;

function cacheVerifiedOrgs(accessToken: string, orgs: string[]): void {
  if (VERIFIED_ORG_CACHE.size > 100) VERIFIED_ORG_CACHE.clear();
  VERIFIED_ORG_CACHE.set(accessToken, { orgs, at: Date.now() });
}

function readCachedOrgs(accessToken: string): string[] | null {
  const hit = VERIFIED_ORG_CACHE.get(accessToken);
  if (!hit) return null;
  if (Date.now() - hit.at > VERIFIED_ORG_TTL_MS) {
    VERIFIED_ORG_CACHE.delete(accessToken);
    return null;
  }
  return hit.orgs;
}

interface AdapterLike {
  findOne<T = Record<string, unknown>>(args: {
    model: string;
    where: Array<{ field: string; value: string }>;
  }): Promise<T | null>;
  create<T = Record<string, unknown>>(args: { model: string; data: Record<string, unknown> }): Promise<T>;
}

/**
 * Auto-joins a GitHub-authenticated user into any existing Better Auth organization whose `slug` matches one of their
 * verified allowed GitHub organizations (e.g. `freecorps`), returning the first matched organization ID so their new
 * session lands directly in the shared org shard.
 */
async function ensureSharedGitHubOrgs(
  adapter: AdapterLike,
  userId: string,
  allowedGithubOrgs: readonly string[],
): Promise<string | null> {
  const account = await adapter.findOne<{ accessToken?: string | null }>({
    model: "account",
    where: [
      { field: "userId", value: userId },
      { field: "providerId", value: "github" },
    ],
  });
  const accessToken = typeof account?.accessToken === "string" && account.accessToken ? account.accessToken : null;
  if (!accessToken) return null;

  const verifiedOrgs =
    readCachedOrgs(accessToken) ?? (await fetchVerifiedGitHubOrgs(accessToken, allowedGithubOrgs));
  const allowedSet = new Set(allowedGithubOrgs);
  const matchedSlugs = verifiedOrgs.filter((slug) => allowedSet.has(slug));
  let firstOrgId: string | null = null;

  for (const slug of matchedSlugs) {
    const org = await adapter.findOne<{ id?: string }>({
      model: "organization",
      where: [{ field: "slug", value: slug }],
    });
    const orgId = typeof org?.id === "string" ? org.id : null;
    if (!orgId) continue;
    firstOrgId ??= orgId;

    const existingMember = await adapter.findOne<{ id?: string }>({
      model: "member",
      where: [
        { field: "organizationId", value: orgId },
        { field: "userId", value: userId },
      ],
    });
    if (!existingMember) {
      await adapter.create({
        model: "member",
        data: {
          organizationId: orgId,
          userId,
          role: "member",
          createdAt: new Date(),
        },
      });
    }
  }

  return firstOrgId;
}

/**
 * Better Auth for the dashboard: email + password, GitHub sign-in when its OAuth app is configured, and organizations.
 * The active organization rides in every JWT as the `org` claim; tenant functions route by it
 * (`shard: { org: fromAuth("org") }`), so a member only ever reaches `org:<activeOrganizationId>`.
 *
 * Sign-up guard:
 * - `DISABLE_SIGNUP=true` closes public registrations (existing users can still sign in).
 * - `SIGNUP_ALLOWED_EMAILS` (comma-separated emails or `@domain` entries) allows matching emails to register.
 * - `SIGNUP_ALLOWED_GITHUB_ORGS` (comma-separated GitHub org logins, e.g. `freecorps`) allows members of those GitHub
 *   organizations to register/sign in via GitHub OAuth and automatically joins them into the matching Better Auth org.
 *
 * Function form: codegen evaluates it with an empty env (GitHub sign-in off), the Worker and the `Auth` DO with theirs.
 */
export default defineAuth((env) => {
  const githubClientId = configured(env.GITHUB_OAUTH_CLIENT_ID);
  const githubClientSecret = configured(env.GITHUB_OAUTH_CLIENT_SECRET);
  const disableSignup = isTruthy(env.DISABLE_SIGNUP);
  const allowedEmails = parseCsvList(env.SIGNUP_ALLOWED_EMAILS);
  const allowedGithubOrgs = parseCsvList(env.SIGNUP_ALLOWED_GITHUB_ORGS);
  const policy: SignupPolicy = { disableSignup, allowedEmails, allowedGithubOrgs };

  // Email/password sign-up stays hard-disabled whenever DISABLE_SIGNUP=true and no email allowlist is set.
  const disableEmailSignUp = disableSignup && allowedEmails.length === 0;
  // GitHub OAuth sign-up is hard-disabled only when DISABLE_SIGNUP=true and neither email nor GitHub org allowlist is set.
  const disableGithubSignUp = disableSignup && allowedEmails.length === 0 && allowedGithubOrgs.length === 0;
  const enforceGuard = disableSignup || allowedEmails.length > 0 || allowedGithubOrgs.length > 0;

  return {
    emailAndPassword: { enabled: true, disableSignUp: disableEmailSignUp },
    ...(githubClientId !== undefined && githubClientSecret !== undefined
      ? {
          socialProviders: {
            github: {
              clientId: githubClientId,
              clientSecret: githubClientSecret,
              scope: ["read:user", "user:email", "read:org"],
              disableSignUp: disableGithubSignUp,
              // Always ours, not Better Auth's default: it falls back to the GitHub noreply address when the user's
              // email is private (the GitHub App has no email permission), and verifies org membership when gated.
              getUserInfo: async (token: { accessToken?: string }) => {
                const accessToken = token.accessToken;
                if (!accessToken) return null;
                const info = await fetchGitHubUserInfoWithOrgs(accessToken, allowedGithubOrgs);
                if (!info) return null;
                if (allowedGithubOrgs.length > 0) cacheVerifiedOrgs(accessToken, info.data._verifiedGithubOrgs);
                return { user: info.user, data: info.data as never };
              },
            },
          },
        }
      : {}),
    ...(enforceGuard
      ? {
          user: {
            validateUserInfo: ({ user, source }) => {
              const rawProfile = source.oauth?.profile;
              const verifiedGithubOrgs = Array.isArray(rawProfile?._verifiedGithubOrgs)
                ? rawProfile._verifiedGithubOrgs.filter((entry): entry is string => typeof entry === "string")
                : undefined;
              const verdict = evaluateUserAdmission(policy, {
                action: source.action,
                method: source.method,
                ...(source.oauth?.providerId !== undefined ? { providerId: source.oauth.providerId } : {}),
                ...(typeof user.email === "string" ? { email: user.email } : {}),
                ...(verifiedGithubOrgs !== undefined ? { verifiedGithubOrgs } : {}),
              });
              if (!verdict.allowed) {
                return { error: verdict.error, errorDescription: verdict.errorDescription };
              }
            },
          },
        }
      : {}),
    ...(allowedGithubOrgs.length > 0
      ? {
          databaseHooks: {
            session: {
              create: {
                before: async (session, ctx) => {
                  const adapter = ctx?.context?.adapter as AdapterLike | undefined;
                  if (!adapter) return { data: session };
                  try {
                    const orgId = await ensureSharedGitHubOrgs(adapter, session.userId, allowedGithubOrgs);
                    if (orgId && !session.activeOrganizationId) {
                      return { data: { ...session, activeOrganizationId: orgId } };
                    }
                  } catch {
                    // Never block an already-authorized sign-in on a transient GitHub API error.
                  }
                  return { data: session };
                },
              },
            },
          },
        }
      : {}),
    // Auth reads the session from its database on every request, not from a copy in a cookie.
    session: { cookieCache: { enabled: false } },
    plugins: [organization()],
    ember: {
      // Each organization's Better Auth rows (organization, member, invitation, and its members' user rows) are copied
      // into its shard `org:<organizationId>` as read-only `auth:*` tables.
      replicate: { organization: true },
    },
  };
});
