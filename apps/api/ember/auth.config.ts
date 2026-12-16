import { defineAuth } from "@freecorps/ember-auth";
import { organization } from "@freecorps/ember-auth/plugins";

/** A configured env string (trimmed), else undefined. */
function configured(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/**
 * Better Auth for the dashboard: email + password, GitHub sign-in when its OAuth app is configured, and organizations.
 * The active organization rides in every JWT as the `org` claim; tenant functions route by it
 * (`shard: { org: fromAuth("org") }`), so a member only ever reaches `org:<activeOrganizationId>`.
 *
 * Function form: codegen evaluates it with an empty env (GitHub sign-in off), the Worker and the `Auth` DO with theirs.
 */
export default defineAuth((env) => {
  const githubClientId = configured(env.GITHUB_OAUTH_CLIENT_ID);
  const githubClientSecret = configured(env.GITHUB_OAUTH_CLIENT_SECRET);
  return {
    emailAndPassword: { enabled: true },
    ...(githubClientId !== undefined && githubClientSecret !== undefined
      ? { socialProviders: { github: { clientId: githubClientId, clientSecret: githubClientSecret } } }
      : {}),
    plugins: [organization()],
    ember: {
      // Each organization's Better Auth rows (organization, member, invitation, and its members' user rows) are copied
      // into its shard `org:<organizationId>` as read-only `auth:*` tables.
      replicate: { organization: true },
    },
  };
});
