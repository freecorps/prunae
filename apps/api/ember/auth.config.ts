import { defineAuth } from "@freecorps/ember-auth";
import { organization } from "@freecorps/ember-auth/plugins";

/** A configured env string (trimmed), else undefined. */
function configured(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function isTruthy(value: unknown): boolean {
  const s = configured(value)?.toLowerCase();
  return s === "true" || s === "1" || s === "yes";
}

function parseAllowedEmails(value: unknown): string[] {
  const raw = configured(value);
  if (!raw) return [];
  return raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

function isEmailAllowed(email: string, allowlist: readonly string[]): boolean {
  const normalized = email.trim().toLowerCase();
  return allowlist.some((entry) =>
    entry.startsWith("@") ? normalized.endsWith(entry) : normalized === entry,
  );
}

/**
 * Better Auth for the dashboard: email + password, GitHub sign-in when its OAuth app is configured, and organizations.
 * The active organization rides in every JWT as the `org` claim; tenant functions route by it
 * (`shard: { org: fromAuth("org") }`), so a member only ever reaches `org:<activeOrganizationId>`.
 *
 * Sign-up guard:
 * - `DISABLE_SIGNUP=true` blocks all new registrations (both email+password and GitHub OAuth); existing users can still sign in.
 * - `SIGNUP_ALLOWED_EMAILS` (comma-separated emails or `@domain` entries) allows only matching emails to register.
 *
 * Function form: codegen evaluates it with an empty env (GitHub sign-in off), the Worker and the `Auth` DO with theirs.
 */
export default defineAuth((env) => {
  const githubClientId = configured(env.GITHUB_OAUTH_CLIENT_ID);
  const githubClientSecret = configured(env.GITHUB_OAUTH_CLIENT_SECRET);
  const disableSignupFlag = isTruthy(env.DISABLE_SIGNUP);
  const allowedEmails = parseAllowedEmails(env.SIGNUP_ALLOWED_EMAILS);
  // Hard-disable sign-up at the provider layer when DISABLE_SIGNUP=true and no allowlist is set.
  const hardDisableSignUp = disableSignupFlag && allowedEmails.length === 0;
  // Enforce allowlist in databaseHooks whenever an allowlist is set (or as belt-and-suspenders when disabled).
  const enforceHook = disableSignupFlag || allowedEmails.length > 0;

  return {
    emailAndPassword: { enabled: true, disableSignUp: hardDisableSignUp },
    ...(githubClientId !== undefined && githubClientSecret !== undefined
      ? {
          socialProviders: {
            github: {
              clientId: githubClientId,
              clientSecret: githubClientSecret,
              scope: ["read:user", "user:email", "read:org"],
              disableSignUp: hardDisableSignUp,
            },
          },
        }
      : {}),
    ...(enforceHook
      ? {
          databaseHooks: {
            user: {
              create: {
                before: async (user) => {
                  if (hardDisableSignUp) return false;
                  if (allowedEmails.length > 0 && !isEmailAllowed(user.email, allowedEmails)) return false;
                  return { data: user };
                },
              },
            },
          },
        }
      : {}),
    plugins: [organization()],
    ember: {
      // Each organization's Better Auth rows (organization, member, invitation, and its members' user rows) are copied
      // into its shard `org:<organizationId>` as read-only `auth:*` tables.
      replicate: { organization: true },
    },
  };
});
