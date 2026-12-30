import { EmberError, v } from "@freecorps/ember-server";
import { internal } from "./_generated/api";
import { action, internalMutation, internalQuery, type MutationCtx } from "./_generated/server";
import { getGitHubAppAuth, GITHUB_API_BASE_URL, GITHUB_API_VERSION, GITHUB_USER_AGENT } from "../src/github/auth.ts";

/**
 * Global directory (`global:main`): maps GitHub App installations & repositories to org shards.
 *
 * Only routing metadata lives here. Tenant rows (`repositories`, `reviews`, …) are written on `org:<orgShardKey>` by
 * the webhook dispatcher (`ember/http.ts`) after these mutations return the shard to target.
 */

const vAccountType = v.union(v.literal("Organization"), v.literal("User"));
const vRepoRef = v.object({ githubRepoId: v.number(), fullName: v.string() });

/** The org shard key of a GitHub account: its login, lowercased (`org:<orgShardKey>`). */
export function orgShardKeyForLogin(login: string): string {
  return login.toLowerCase();
}

function putInstallation(
  ctx: MutationCtx,
  args: {
    githubInstallationId: number;
    accountLogin: string;
    accountType: "Organization" | "User";
    orgShardKey: string;
    suspended: boolean;
  },
) {
  const existing = ctx.db
    .query("installations")
    .withIndex("by_installation_id", (q) => q.eq("githubInstallationId", args.githubInstallationId))
    .first();

  const doc = {
    ...args,
    accountLogin: args.accountLogin.toLowerCase(),
    updatedAt: ctx.now,
  };

  if (existing) {
    ctx.db.patch(existing._id, doc);
    return existing._id;
  }
  return ctx.db.insert("installations", doc);
}

/**
 * Routes `fullName` and drops the routes the same repository left behind under earlier names. A name another repository
 * has taken since carries that repository's id, so it is never touched. Returns the org shard keys of dropped routes.
 */
function putRepoRoute(
  ctx: MutationCtx,
  args: { fullName: string; githubRepoId: number; githubInstallationId: number; orgShardKey: string },
) {
  const fullName = args.fullName.toLowerCase();
  const existing = ctx.db
    .query("repoDirectory")
    .withIndex("by_full_name", (q) => q.eq("fullName", fullName))
    .first();

  const doc = {
    fullName,
    githubRepoId: args.githubRepoId,
    githubInstallationId: args.githubInstallationId,
    orgShardKey: args.orgShardKey,
    updatedAt: ctx.now,
  };

  const routeId = existing?._id ?? ctx.db.insert("repoDirectory", doc);
  if (existing) ctx.db.patch(existing._id, doc);

  const stale = ctx.db
    .query("repoDirectory")
    .withIndex("by_github_repo_id", (q) => q.eq("githubRepoId", args.githubRepoId))
    .collect()
    .filter((row) => row._id !== routeId);
  for (const row of stale) ctx.db.delete(row._id);
  return { replaced: stale.map((row) => row.orgShardKey) };
}

export const upsertInstallation = internalMutation({
  args: {
    githubInstallationId: v.number(),
    accountLogin: v.string(),
    accountType: vAccountType,
    orgShardKey: v.string(),
    suspended: v.boolean(),
  },
  handler: (ctx, args) => putInstallation(ctx, args),
});

export const resolveByInstallationId = internalQuery({
  args: { githubInstallationId: v.number() },
  handler: (ctx, { githubInstallationId }) =>
    ctx.db
      .query("installations")
      .withIndex("by_installation_id", (q) => q.eq("githubInstallationId", githubInstallationId))
      .first(),
});

/** Lists all installations linked to `orgShardKey` (from `global:main`). */
export const listForOrg = internalQuery({
  args: { orgShardKey: v.string() },
  handler: (ctx, { orgShardKey }) =>
    ctx.db
      .query("installations")
      .collect()
      .filter((row) => row.orgShardKey === orgShardKey),
});

export const upsertRepoRoute = internalMutation({
  args: {
    fullName: v.string(),
    githubRepoId: v.number(),
    githubInstallationId: v.number(),
    orgShardKey: v.string(),
  },
  handler: (ctx, args) => putRepoRoute(ctx, args),
});

export const resolveRepoRoute = internalQuery({
  args: { fullName: v.string() },
  handler: (ctx, { fullName }) =>
    ctx.db
      .query("repoDirectory")
      .withIndex("by_full_name", (q) => q.eq("fullName", fullName.toLowerCase()))
      .first(),
});

/**
 * `installation.created` / `unsuspend` / `suspend` (and `new_permissions_accepted`): upserts the installation and
 * routes every listed repository to its org shard. Returns the shard key the caller must sync `repositories` on.
 */
export const syncInstallation = internalMutation({
  args: {
    githubInstallationId: v.number(),
    accountLogin: v.string(),
    accountType: vAccountType,
    suspended: v.boolean(),
    repositories: v.array(vRepoRef),
  },
  handler: (ctx, { repositories, ...installation }) => {
    const existing = ctx.db
      .query("installations")
      .withIndex("by_installation_id", (q) => q.eq("githubInstallationId", installation.githubInstallationId))
      .first();
    const orgShardKey = existing?.orgShardKey ?? orgShardKeyForLogin(installation.accountLogin);
    putInstallation(ctx, { ...installation, orgShardKey });
    for (const repo of repositories) {
      putRepoRoute(ctx, { ...repo, githubInstallationId: installation.githubInstallationId, orgShardKey });
    }
    return { orgShardKey, routed: repositories.length };
  },
});

/**
 * Re-binds a GitHub App installation (and all of its repository routes) from its default GitHub-login shard key to a
 * Better Auth organization shard key (`org:<organizationId>`). Refuses if already bound to a different org unless
 * `verifiedOwner` is true (caller proved access via GitHub's `/user/installations` endpoint).
 */
export const bindInstallationOrg = internalMutation({
  args: { githubInstallationId: v.number(), orgShardKey: v.string(), verifiedOwner: v.optional(v.boolean()) },
  handler: (ctx, { githubInstallationId, orgShardKey, verifiedOwner }) => {
    const existing = ctx.db
      .query("installations")
      .withIndex("by_installation_id", (q) => q.eq("githubInstallationId", githubInstallationId))
      .first();
    if (!existing) throw new EmberError("NotFound", "GitHub App installation not found");
    const defaultKey = orgShardKeyForLogin(existing.accountLogin);
    if (!verifiedOwner && existing.orgShardKey !== defaultKey && existing.orgShardKey !== orgShardKey) {
      throw new EmberError("Forbidden", "GitHub App installation is already linked to another organization");
    }
    ctx.db.patch(existing._id, { orgShardKey, updatedAt: ctx.now });
    const routes = ctx.db
      .query("repoDirectory")
      .withIndex("by_installation_id", (q) => q.eq("githubInstallationId", githubInstallationId))
      .collect();
    for (const route of routes) {
      ctx.db.patch(route._id, { orgShardKey, updatedAt: ctx.now });
    }
    return {
      orgShardKey,
      accountLogin: existing.accountLogin,
      repositories: routes.map((r) => ({ githubRepoId: r.githubRepoId, fullName: r.fullName })),
    };
  },
});

/**
 * The caller's active organization (the token's `org` claim). `expected` is the one the page means: the claim may have
 * moved on while the call waited for its token, and an installation must not be bound to the organization that came next.
 */
function activeOrgOf(claim: unknown, expected: string | undefined, doing: string): string {
  const orgId = typeof claim === "string" ? claim.trim() : "";
  if (!orgId) throw new EmberError("Forbidden", `Select or create an organization before ${doing}`);
  if (expected !== undefined && expected !== orgId) {
    throw new EmberError("Forbidden", "The active organization changed meanwhile. Try again");
  }
  return orgId;
}

/**
 * Links an installed GitHub App (`?installation_id=...` after GitHub's setup redirect) to the caller's active Better
 * Auth organization so webhooks and dashboard queries target the exact same `org:<claims.org>` shard.
 */
export const linkToActiveOrg = action({
  args: { githubInstallationId: v.number(), organizationId: v.optional(v.string()) },
  handler: async (ctx, { githubInstallationId, organizationId }) => {
    const identity = await ctx.auth.require();
    const orgId = activeOrgOf(identity.claims?.org, organizationId, "linking a GitHub App installation");
    const bound = await ctx
      .onShard("global:main")
      .runMutation(internal.installations.bindInstallationOrg, { githubInstallationId, orgShardKey: orgId });
    if (bound.repositories.length > 0) {
      await ctx
        .onShard(`org:${orgId}`)
        .runMutation(internal.repos.syncInstalled, { repositories: bound.repositories });
    }
    return { orgShardKey: bound.orgShardKey, accountLogin: bound.accountLogin, repositoriesSynced: bound.repositories.length };
  },
});

interface GitHubUserInstallation {
  installationId: number;
  login: string;
  accountType: "Organization" | "User";
  avatarUrl?: string;
}

async function fetchUserInstallations(githubAccessToken: string): Promise<GitHubUserInstallation[]> {
  const res = await fetch(`${GITHUB_API_BASE_URL}/user/installations?per_page=100`, {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${githubAccessToken}`,
      "x-github-api-version": GITHUB_API_VERSION,
      "user-agent": GITHUB_USER_AGENT,
    },
  });
  if (!res.ok) return [];
  const body = (await res.json()) as {
    installations?: Array<{
      id?: unknown;
      account?: { login?: unknown; type?: unknown; avatar_url?: unknown };
    }>;
  };
  const out: GitHubUserInstallation[] = [];
  for (const item of Array.isArray(body.installations) ? body.installations : []) {
    if (typeof item.id === "number" && typeof item.account?.login === "string") {
      out.push({
        installationId: item.id,
        login: item.account.login,
        accountType: item.account.type === "User" ? "User" : "Organization",
        ...(typeof item.account.avatar_url === "string" ? { avatarUrl: item.account.avatar_url } : {}),
      });
    }
  }
  return out;
}

/**
 * Lists the signed-in user's GitHub organizations and `@prunae` GitHub App installations using their GitHub OAuth
 * access token (never logged or persisted). Powers the GitHub-backed organization switcher.
 */
export const listGitHubOrgs = action({
  args: { githubAccessToken: v.string() },
  handler: async (ctx, { githubAccessToken }) => {
    await ctx.auth.require();
    const token = githubAccessToken.trim();
    if (!token) return { orgs: [] };

    const headers = {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "x-github-api-version": GITHUB_API_VERSION,
      "user-agent": GITHUB_USER_AGENT,
    };

    const [installations, orgsRes] = await Promise.all([
      fetchUserInstallations(token),
      fetch(`${GITHUB_API_BASE_URL}/user/orgs?per_page=100`, { headers }).catch(() => null),
    ]);

    const byLogin = new Map<
      string,
      { login: string; name: string; accountType: "Organization" | "User"; avatarUrl?: string; installationId?: number }
    >();

    for (const inst of installations) {
      byLogin.set(inst.login.toLowerCase(), {
        login: inst.login,
        name: inst.login,
        accountType: inst.accountType,
        ...(inst.avatarUrl ? { avatarUrl: inst.avatarUrl } : {}),
        installationId: inst.installationId,
      });
    }

    if (orgsRes?.ok) {
      const orgList = (await orgsRes.json()) as Array<{ login?: unknown; avatar_url?: unknown }>;
      for (const org of Array.isArray(orgList) ? orgList : []) {
        if (typeof org.login !== "string") continue;
        const key = org.login.toLowerCase();
        if (!byLogin.has(key)) {
          byLogin.set(key, {
            login: org.login,
            name: org.login,
            accountType: "Organization",
            ...(typeof org.avatar_url === "string" ? { avatarUrl: org.avatar_url } : {}),
          });
        }
      }
    }

    return {
      orgs: [...byLogin.values()].sort(
        (a, b) => Number(b.installationId !== undefined) - Number(a.installationId !== undefined) || a.login.localeCompare(b.login),
      ),
    };
  },
});

/**
 * Fetches all repositories currently accessible to the active organization's GitHub App installation(s) directly
 * from `GET /installation/repositories`, updating both `global:main` routes and `org:<claims.org>` repositories.
 * When `githubInstallationId` + `githubAccessToken` are supplied, verifies the caller has access to that installation
 * via `GET /user/installations` and binds it to the active org shard first.
 */
export const syncFromGitHub = action({
  args: {
    githubInstallationId: v.optional(v.number()),
    githubAccessToken: v.optional(v.string()),
    organizationId: v.optional(v.string()),
  },
  handler: async (ctx, { githubInstallationId, githubAccessToken, organizationId }) => {
    const identity = await ctx.auth.require();
    const orgId = activeOrgOf(identity.claims?.org, organizationId, "syncing GitHub repositories");

    const appId = typeof ctx.env.GITHUB_APP_ID === "string" ? ctx.env.GITHUB_APP_ID : undefined;
    const privateKey = typeof ctx.env.GITHUB_APP_PRIVATE_KEY === "string" ? ctx.env.GITHUB_APP_PRIVATE_KEY : undefined;
    if (!appId || !privateKey) {
      throw new EmberError("FailedPrecondition", "GitHub App credentials are not configured on this server");
    }

    const global = ctx.onShard("global:main");
    if (githubInstallationId !== undefined) {
      let verified: GitHubUserInstallation | undefined;
      if (githubAccessToken && githubAccessToken.trim() !== "") {
        const userInstalls = await fetchUserInstallations(githubAccessToken.trim());
        verified = userInstalls.find((i) => i.installationId === githubInstallationId);
      }
      const existing = await global.runQuery(internal.installations.resolveByInstallationId, { githubInstallationId });
      if (!existing && verified) {
        await global.runMutation(internal.installations.upsertInstallation, {
          githubInstallationId: verified.installationId,
          accountLogin: verified.login,
          accountType: verified.accountType,
          orgShardKey: orgId,
          suspended: false,
        });
      } else {
        await global.runMutation(internal.installations.bindInstallationOrg, {
          githubInstallationId,
          orgShardKey: orgId,
          verifiedOwner: verified !== undefined,
        });
      }
    }

    const linked = await global.runQuery(internal.installations.listForOrg, { orgShardKey: orgId });
    if (linked.length === 0) {
      return { installations: 0, repositoriesSynced: 0 };
    }

    const auth = getGitHubAppAuth({ GITHUB_APP_ID: appId, GITHUB_APP_PRIVATE_KEY: privateKey });
    let totalSynced = 0;

    for (const inst of linked) {
      const token = await auth.getInstallationAccessToken(inst.githubInstallationId);
      const repos: Array<{ githubRepoId: number; fullName: string }> = [];
      let page = 1;
      while (page <= 10) {
        const res = await fetch(`${GITHUB_API_BASE_URL}/installation/repositories?per_page=100&page=${page}`, {
          headers: {
            accept: "application/vnd.github+json",
            authorization: `Bearer ${token}`,
            "x-github-api-version": GITHUB_API_VERSION,
            "user-agent": GITHUB_USER_AGENT,
          },
        });
        if (!res.ok) break;
        const body = (await res.json()) as { repositories?: Array<{ id?: unknown; full_name?: unknown }> };
        const batch = Array.isArray(body.repositories) ? body.repositories : [];
        for (const r of batch) {
          if (typeof r.id === "number" && typeof r.full_name === "string") {
            repos.push({ githubRepoId: r.id, fullName: r.full_name });
          }
        }
        if (batch.length < 100) break;
        page++;
      }

      if (repos.length > 0) {
        await global.runMutation(internal.installations.syncInstallation, {
          githubInstallationId: inst.githubInstallationId,
          accountLogin: inst.accountLogin,
          accountType: inst.accountType,
          suspended: inst.suspended,
          repositories: repos,
        });
        await ctx.onShard(`org:${orgId}`).runMutation(internal.repos.syncInstalled, { repositories: repos });
        totalSynced += repos.length;
      }
    }

    return { installations: linked.length, repositoriesSynced: totalSynced };
  },
});

/**
 * `installation.deleted`: drops the installation and all its repository routes. Returns the shard and the GitHub
 * repository ids that the caller must disable there (`null` when the installation was never known).
 */
export const removeInstallation = internalMutation({
  args: { githubInstallationId: v.number(), accountLogin: v.string() },
  handler: (ctx, { githubInstallationId, accountLogin }) => {
    const existing = ctx.db
      .query("installations")
      .withIndex("by_installation_id", (q) => q.eq("githubInstallationId", githubInstallationId))
      .first();
    const routes = ctx.db
      .query("repoDirectory")
      .withIndex("by_installation_id", (q) => q.eq("githubInstallationId", githubInstallationId))
      .collect();
    for (const route of routes) ctx.db.delete(route._id);
    if (existing) ctx.db.delete(existing._id);
    return {
      orgShardKey: existing?.orgShardKey ?? orgShardKeyForLogin(accountLogin),
      githubRepoIds: routes.map((r) => r.githubRepoId),
    };
  },
});

/**
 * `installation_repositories.added` / `removed`: routes added repositories and drops removed ones. The installation
 * row is upserted from the payload's account so the directory heals if `installation.created` was missed.
 */
export const syncInstallationRepos = internalMutation({
  args: {
    githubInstallationId: v.number(),
    accountLogin: v.string(),
    accountType: vAccountType,
    added: v.array(vRepoRef),
    removed: v.array(vRepoRef),
  },
  handler: (ctx, { added, removed, ...installation }) => {
    const existing = ctx.db
      .query("installations")
      .withIndex("by_installation_id", (q) => q.eq("githubInstallationId", installation.githubInstallationId))
      .first();
    const orgShardKey = existing?.orgShardKey ?? orgShardKeyForLogin(installation.accountLogin);
    putInstallation(ctx, { ...installation, orgShardKey, suspended: existing?.suspended ?? false });

    for (const repo of added) {
      putRepoRoute(ctx, { ...repo, githubInstallationId: installation.githubInstallationId, orgShardKey });
    }
    for (const repo of removed) {
      const route = ctx.db
        .query("repoDirectory")
        .withIndex("by_full_name", (q) => q.eq("fullName", repo.fullName.toLowerCase()))
        .first();
      if (route && route.githubInstallationId === installation.githubInstallationId) ctx.db.delete(route._id);
    }
    return { orgShardKey };
  },
});

/**
 * Resolves where a repository's events go: its `repoDirectory` route, else its installation (e.g. a repository created
 * after an "all repositories" install, which GitHub announces with no `installation_repositories` event). `suspended`
 * comes from the installation. `null`: neither is known, so the event belongs to no tenant.
 *
 * With `githubRepoId` and an installation, a route that belongs to another repository (its name was reused) is ignored.
 * `source: "installation"` therefore means the caller should store the route (`upsertRepoRoute`).
 */
export const resolveRepository = internalQuery({
  args: { fullName: v.string(), githubInstallationId: v.optional(v.number()), githubRepoId: v.optional(v.number()) },
  handler: (ctx, { fullName, githubInstallationId, githubRepoId }) => {
    const stored = ctx.db
      .query("repoDirectory")
      .withIndex("by_full_name", (q) => q.eq("fullName", fullName.toLowerCase()))
      .first();
    const reused = githubRepoId !== undefined && githubInstallationId !== undefined && stored?.githubRepoId !== githubRepoId;
    const route = reused ? null : stored;
    const installationId = route?.githubInstallationId ?? githubInstallationId;
    const installation =
      installationId === undefined
        ? null
        : ctx.db
            .query("installations")
            .withIndex("by_installation_id", (q) => q.eq("githubInstallationId", installationId))
            .first();

    if (route) {
      return {
        orgShardKey: route.orgShardKey,
        githubInstallationId: route.githubInstallationId,
        suspended: installation?.suspended ?? false,
        source: "repoDirectory" as const,
      };
    }
    if (!installation) return null;
    return {
      orgShardKey: installation.orgShardKey,
      githubInstallationId: installation.githubInstallationId,
      suspended: installation.suspended,
      source: "installation" as const,
    };
  },
});

export const recordWebhookDelivery = internalMutation({
  args: {
    deliveryId: v.string(),
    event: v.string(),
    action: v.optional(v.string()),
  },
  handler: (ctx, { deliveryId, event, action }) => {
    const existing = ctx.db
      .query("webhookDeliveries")
      .withIndex("by_delivery_id", (q) => q.eq("deliveryId", deliveryId))
      .first();
    if (existing) return { duplicate: true as const };

    ctx.db.insert("webhookDeliveries", {
      deliveryId,
      event,
      ...(action !== undefined ? { action } : {}),
      receivedAt: ctx.now,
    });
    return { duplicate: false as const };
  },
});

/** Forgets a delivery whose dispatch failed, so GitHub's redelivery of it is processed instead of deduplicated. */
export const forgetWebhookDelivery = internalMutation({
  args: { deliveryId: v.string() },
  handler: (ctx, { deliveryId }) => {
    const existing = ctx.db
      .query("webhookDeliveries")
      .withIndex("by_delivery_id", (q) => q.eq("deliveryId", deliveryId))
      .first();
    if (existing) ctx.db.delete(existing._id);
    return null;
  },
});
