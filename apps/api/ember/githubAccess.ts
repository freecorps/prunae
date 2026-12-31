/**
 * Shared plumbing of the Epic 8 modules (visual checks, pre-merge checks, autofix): the repository's GitHub adapter
 * (runtime override, else the App installation client, else `null`) and the R2 bucket.
 */
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import type { ActionCtx } from "./_generated/server";
import { SnapshotCache } from "../src/context/snapshotCache.ts";
import { CONFIG_FILE_NAMES, emptyConfig, parsePrunaeConfig, unreadableConfig, type PrunaeConfig } from "../src/checks/runner.ts";
import { getGitHubAppAuth } from "../src/github/auth.ts";
import { createInstallationClient } from "../src/github/client.ts";
import { guardOutbound } from "../src/github/outbound.ts";
import { getReviewRuntime, type ReviewGitHub } from "../src/review/runtime.ts";
import { orgKeyOfShard, redactText } from "../src/review/trace.ts";

/** The R2 bucket type, named through `SnapshotCache` so codegen does not need the Workers types. */
export type Bucket = ConstructorParameters<typeof SnapshotCache>[0]["bucket"];

const GLOBAL_SHARD = "global:main";

export function describeError(error: unknown): string {
  return redactText(error instanceof Error ? error.message : String(error)).slice(0, 500);
}

export function bucketOf(ctx: ActionCtx): Bucket | null {
  const bucket = ctx.env.EMBER_FILES as Bucket | undefined;
  return bucket && typeof bucket.put === "function" && typeof bucket.get === "function" ? bucket : null;
}

/**
 * The installation that reads a repository, or `null`. On an org shard only while the repository is routed to that org:
 * its rows outlive a link that moved to another organization, its access must not.
 */
export async function installationIdOf(ctx: ActionCtx, fullName: string): Promise<number | null> {
  try {
    const route = await ctx.onShard(GLOBAL_SHARD).runQuery(internal.installations.resolveRepoRoute, { fullName });
    if (!route || (ctx.shard.startsWith("org:") && route.orgShardKey !== orgKeyOfShard(ctx.shard))) return null;
    return route.githubInstallationId;
  } catch {
    return null;
  }
}

/** The repository's GitHub adapter, or `null` when none is configured. */
export async function githubForRepo(ctx: ActionCtx, repo: Pick<Doc<"repositories">, "owner" | "name" | "fullName">): Promise<ReviewGitHub | null> {
  const runtime = getReviewRuntime();
  const installationId = await installationIdOf(ctx, repo.fullName);
  try {
    if (runtime.github) return guardOutbound(await runtime.github({ owner: repo.owner, repo: repo.name, installationId, env: ctx.env }));
    const appId = typeof ctx.env.GITHUB_APP_ID === "string" ? ctx.env.GITHUB_APP_ID : undefined;
    const privateKey = typeof ctx.env.GITHUB_APP_PRIVATE_KEY === "string" ? ctx.env.GITHUB_APP_PRIVATE_KEY : undefined;
    if (!appId || !privateKey || installationId === null) return null;
    return guardOutbound(createInstallationClient(getGitHubAppAuth({ GITHUB_APP_ID: appId, GITHUB_APP_PRIVATE_KEY: privateKey }), installationId));
  } catch (error) {
    console.warn(`prunae: GitHub unavailable for ${repo.fullName}: ${describeError(error)}`);
    return null;
  }
}

export type WriteAccess = "granted" | "denied" | "unknown";

/** Whether `login` may push to the repository. `unknown` when GitHub cannot tell; callers must treat it as a refusal. */
export async function writeAccess(github: ReviewGitHub | null, repo: Pick<Doc<"repositories">, "owner" | "name" | "fullName">, login: string): Promise<WriteAccess> {
  if (!github?.canWrite) return "unknown";
  try {
    return (await github.canWrite(repo.owner, repo.name, login)) ? "granted" : "denied";
  } catch (error) {
    console.warn(`prunae: permission of a commenter on ${repo.fullName} not read: ${describeError(error)}`);
    return "unknown";
  }
}

/**
 * The repository's `.prunae.yaml` (or `.yml`) at `sha`, read through the R2 snapshot cache (the tree first, so an
 * absent file costs no GitHub read). Read failures are reported separately from a confirmed absent file.
 */
export async function loadPrunaeConfig(
  bucket: Bucket | null,
  github: ReviewGitHub | null,
  repo: Pick<Doc<"repositories">, "owner" | "name">,
  sha: string,
): Promise<PrunaeConfig> {
  if (!bucket || !github) return unreadableConfig("Policy source unavailable");
  try {
    const cache = new SnapshotCache({
      bucket,
      github: {
        getFileContent: (owner, name, path, ref) => github.getFileContent(owner, name, path, ref),
        getRepoTree: (owner, name, treeSha, recursive) => github.getRepoTree(owner, name, treeSha, recursive),
      },
      owner: repo.owner,
      repo: repo.name,
    });
    const tree = await cache.getTree(sha).catch(() => null);
    const present = tree && !tree.truncated ? new Set(tree.files.map((f) => f.path)) : null;
    for (const name of CONFIG_FILE_NAMES) {
      if (present && !present.has(name)) continue;
      const file = await cache.getFile(sha, name);
      if (file.kind === "text") return parsePrunaeConfig(file.text);
      if (file.kind !== "missing" || present?.has(name)) throw new Error("Policy file unavailable");
    }
    return emptyConfig();
  } catch (error) {
    return unreadableConfig(`.prunae.yaml not read: ${describeError(error)}`);
  }
}
