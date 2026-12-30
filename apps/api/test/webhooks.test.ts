import { GitHubClient } from "../src/github/client.ts";
import { setReviewRuntime } from "../src/review/runtime.ts";
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { signGitHubPayload } from "../src/github/signature.ts";
import {
  hasPrunaeMention,
  isPrunaeBot,
  parsePrunaeMention,
  stripMarkdownCode,
} from "../src/github/mentions.ts";

const BASE = "http://prunae.test";
const WEBHOOK_SECRET = "whsec_test_prunae";
const ADMIN = { authorization: "Bearer admin-secret", "content-type": "application/json" };

let deliverySeq = 0;

async function deliver(event: string, payload: unknown, deliveryId = `wh-${Date.now()}-${++deliverySeq}`) {
  const body = JSON.stringify(payload);
  const res = await SELF.fetch(`${BASE}/webhooks/github`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": event,
      "x-github-delivery": deliveryId,
      "x-hub-signature-256": await signGitHubPayload(WEBHOOK_SECRET, body),
    },
    body,
  });
  return { status: res.status, body: (await res.json()) as any, deliveryId };
}

/** Reads a table of a shard through Ember's admin data API. */
async function rows(shard: string, table: string): Promise<any[]> {
  const url = `${BASE}/api/_ember/data/list?shard=${encodeURIComponent(shard)}&table=${table}&limit=200`;
  const res = await SELF.fetch(url, { headers: ADMIN });
  const body = (await res.json()) as any;
  expect(body.ok, JSON.stringify(body)).toBe(true);
  return body.value.page ?? body.value.rows ?? body.value;
}

/** Runs any (also internal) function on a shard through Ember's admin run API. */
async function run(fn: string, args: unknown, shard: string): Promise<any> {
  const res = await SELF.fetch(`${BASE}/api/_ember/run`, {
    method: "POST",
    headers: ADMIN,
    body: JSON.stringify({ fn, args, shard }),
  });
  const body = (await res.json()) as any;
  expect(body.ok, JSON.stringify(body)).toBe(true);
  return body.value;
}

/** Runs a public, org-routed function through the admin API as a member of `shard`'s organization (`org` claim). */
async function runAsMember(fn: string, args: unknown, shard: string): Promise<any> {
  const as = { subject: "heitor", claims: { org: shard.replace(/^org:/, "") } };
  const res = await SELF.fetch(`${BASE}/api/_ember/run`, { method: "POST", headers: ADMIN, body: JSON.stringify({ fn, args, shard, as }) });
  const body = (await res.json()) as any;
  expect(body.ok, JSON.stringify(body)).toBe(true);
  return body.value;
}

function account(login: string, type: "Organization" | "User" = "Organization") {
  return { login, id: 9000, type };
}

function repo(id: number, fullName: string) {
  return { id, node_id: `R_${id}`, name: fullName.split("/")[1], full_name: fullName, private: false };
}

function installationCreated(installationId: number, login: string, repos: ReturnType<typeof repo>[]) {
  return {
    action: "created",
    installation: { id: installationId, account: account(login), suspended_at: null },
    repositories: repos,
    sender: { login: "hhs0001", type: "User" },
  };
}

function pullRequestEvent(
  action: string,
  opts: {
    installationId: number;
    repoId: number;
    fullName: string;
    number: number;
    headSha: string;
    draft?: boolean;
    author?: string;
    sender?: string;
  },
) {
  return {
    action,
    number: opts.number,
    pull_request: {
      number: opts.number,
      title: `PR #${opts.number}`,
      state: action === "closed" ? "closed" : "open",
      draft: opts.draft ?? false,
      user: { login: opts.author ?? "octocat", type: "User" },
      head: { ref: "feature", sha: opts.headSha },
      base: { ref: "main", sha: "base0000" },
    },
    repository: { ...repo(opts.repoId, opts.fullName), default_branch: "main" },
    installation: { id: opts.installationId },
    sender: { login: opts.sender ?? opts.author ?? "octocat", type: "User" },
  };
}

describe("installation directory sync", () => {
  it("installation.created + installation_repositories.added/removed sync global:main and org:<key>", async () => {
    const created = await deliver(
      "installation",
      installationCreated(1001, "Acme-Corp", [repo(501, "Acme-Corp/api"), repo(502, "Acme-Corp/web")]),
    );
    expect(created.status).toBe(202);
    expect(created.body.dispatch).toMatchObject({
      kind: "installation",
      action: "created",
      orgShardKey: "acme-corp",
      routed: 2,
      repositoriesUpserted: 2,
    });

    const installations = (await rows("global:main", "installations")).filter((i) => i.githubInstallationId === 1001);
    expect(installations).toHaveLength(1);
    expect(installations[0]).toMatchObject({
      accountLogin: "acme-corp",
      accountType: "Organization",
      orgShardKey: "acme-corp",
      suspended: false,
    });

    let routes = (await rows("global:main", "repoDirectory")).filter((r) => r.githubInstallationId === 1001);
    expect(routes.map((r) => r.fullName).sort()).toEqual(["acme-corp/api", "acme-corp/web"]);
    expect(routes.every((r) => r.orgShardKey === "acme-corp")).toBe(true);

    let repos = await rows("org:acme-corp", "repositories");
    expect(repos.map((r) => r.fullName).sort()).toEqual(["acme-corp/api", "acme-corp/web"]);
    expect(repos.every((r) => r.enabled && r.autoReview)).toBe(true);
    expect(repos.find((r) => r.githubRepoId === 501)).toMatchObject({ owner: "Acme-Corp", name: "api" });

    // Tenant rows never land on the global directory shard.
    expect(await rows("global:main", "repositories")).toEqual([]);

    const added = await deliver("installation_repositories", {
      action: "added",
      installation: { id: 1001, account: account("Acme-Corp") },
      repository_selection: "selected",
      repositories_added: [repo(503, "Acme-Corp/docs")],
      repositories_removed: [],
      sender: { login: "hhs0001", type: "User" },
    });
    expect(added.body.dispatch).toMatchObject({ kind: "installation", action: "added", repositoriesUpserted: 1 });

    const removed = await deliver("installation_repositories", {
      action: "removed",
      installation: { id: 1001, account: account("Acme-Corp") },
      repository_selection: "selected",
      repositories_added: [],
      repositories_removed: [repo(502, "Acme-Corp/web")],
      sender: { login: "hhs0001", type: "User" },
    });
    expect(removed.body.dispatch).toMatchObject({ kind: "installation", action: "removed", repositoriesDisabled: 1 });

    routes = (await rows("global:main", "repoDirectory")).filter((r) => r.githubInstallationId === 1001);
    expect(routes.map((r) => r.fullName).sort()).toEqual(["acme-corp/api", "acme-corp/docs"]);

    repos = await rows("org:acme-corp", "repositories");
    expect(repos.map((r) => [r.fullName, r.enabled]).sort()).toEqual([
      ["acme-corp/api", true],
      ["acme-corp/docs", true],
      ["acme-corp/web", false],
    ]);
  });

  it("installation.suspend / unsuspend / deleted keep the directory and repositories in sync", async () => {
    await deliver("installation", installationCreated(1002, "Globex", [repo(601, "Globex/core")]));

    await deliver("installation", {
      action: "suspend",
      installation: { id: 1002, account: account("Globex"), suspended_at: "2026-12-01T00:00:00Z" },
    });
    let inst = (await rows("global:main", "installations")).find((i) => i.githubInstallationId === 1002);
    expect(inst.suspended).toBe(true);

    await deliver("installation", {
      action: "unsuspend",
      installation: { id: 1002, account: account("Globex"), suspended_at: null },
    });
    inst = (await rows("global:main", "installations")).find((i) => i.githubInstallationId === 1002);
    expect(inst.suspended).toBe(false);

    const deleted = await deliver("installation", {
      action: "deleted",
      installation: { id: 1002, account: account("Globex") },
      repositories: [repo(601, "Globex/core")],
    });
    expect(deleted.body.dispatch).toMatchObject({ kind: "installation", orgShardKey: "globex", repositoriesDisabled: 1 });
    expect((await rows("global:main", "installations")).some((i) => i.githubInstallationId === 1002)).toBe(false);
    expect((await rows("global:main", "repoDirectory")).some((r) => r.githubInstallationId === 1002)).toBe(false);
    const repos = await rows("org:globex", "repositories");
    expect(repos).toHaveLength(1);
    expect(repos[0].enabled).toBe(false);
  });
});

describe("pull_request dispatch", () => {
  const base = { installationId: 2001, repoId: 701, fullName: "Initech/tps", number: 7 };

  it("follows the organization's automatic review settings", async () => {
    const shard = "org:globex-auto";
    const pr = { installationId: 2101, repoId: 751, fullName: "Globex-Auto/first", number: 1 };
    await deliver("installation", installationCreated(2101, "Globex-Auto", [repo(751, "Globex-Auto/first")]));
    expect(await runAsMember("profiles:getAutomation", {}, shard)).toEqual({ autoReviewNewRepos: true, reviewDrafts: false });

    // Each switch is saved on its own, next to the review defaults.
    await runAsMember("profiles:setAutomation", { reviewDrafts: true }, shard);
    await runAsMember("profiles:setOrgDefaults", { values: { level: "quiet" } }, shard);
    await runAsMember("profiles:setAutomation", { autoReviewNewRepos: false }, shard);
    expect(await runAsMember("profiles:getAutomation", {}, shard)).toEqual({ autoReviewNewRepos: false, reviewDrafts: true });
    expect((await runAsMember("profiles:getOrgDefaults", {}, shard)).values).toEqual({ level: "quiet" });

    // A draft is reviewed when it opens; marking the same head ready does not review it again.
    const opened = await deliver("pull_request", pullRequestEvent("opened", { ...pr, draft: true, headSha: "auto0001" }));
    expect(opened.body.dispatch).toMatchObject({ kind: "review", trigger: "opened", status: "enqueued" });
    const ready = await deliver("pull_request", pullRequestEvent("ready_for_review", { ...pr, headSha: "auto0001" }));
    expect(ready.body.dispatch).toMatchObject({ status: "skipped", reason: "duplicate_head_sha" });
    // A clean review that could not approve the draft gets to when it is marked ready, and at no other event.
    const review = async () => (await rows(shard, "reviews"))[0];
    for (let i = 0; !["completed", "failed"].includes((await review()).status) && i < 400; i++) await new Promise((resolve) => setTimeout(resolve, 25));
    const { _id: reviewId } = await review();
    await run("reviews:recordPublication", { reviewId, verdict: "approve", githubReviewId: 1, approvalWithheld: true, updates: [] }, shard);
    await run("reviews:markStatus", { reviewId, status: "completed" }, shard);
    let asked = 0;
    setReviewRuntime({ github: () => ({ approvalState: async () => { asked += 1; return "blocked"; } }) as any });
    try {
      await deliver("pull_request", pullRequestEvent("reopened", { ...pr, headSha: "auto0001" }));
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(asked).toBe(0);
      await deliver("pull_request", pullRequestEvent("ready_for_review", { ...pr, headSha: "auto0001" }));
      for (let i = 0; asked === 0 && i < 200; i++) await new Promise((resolve) => setTimeout(resolve, 25));
      expect(asked).toBe(1);
    } finally {
      setReviewRuntime(null);
    }

    // A new repository starts with auto-review off, however Prunae learns about it; existing ones keep theirs.
    await deliver("installation_repositories", {
      action: "added", installation: { id: 2101, account: account("Globex-Auto"), suspended_at: null },
      repositories_added: [repo(752, "Globex-Auto/second")], repositories_removed: [], sender: { login: "hhs0001", type: "User" },
    });
    const auto = Object.fromEntries((await rows(shard, "repositories")).map((r) => [r.githubRepoId, r.autoReview]));
    expect(auto).toEqual({ 751: true, 752: false });
    const second = { ...pr, repoId: 752, fullName: "Globex-Auto/second" };
    expect((await deliver("pull_request", pullRequestEvent("opened", { ...second, headSha: "auto0002" }))).body.dispatch)
      .toMatchObject({ status: "skipped", reason: "auto_review_off" });
  });

  it("enqueues reviews on the org shard, skipping drafts and duplicate head SHAs", async () => {
    await deliver("installation", installationCreated(2001, "Initech", [repo(701, "Initech/tps")]));

    const opened = await deliver("pull_request", pullRequestEvent("opened", { ...base, headSha: "head0001" }));
    expect(opened.status).toBe(202);
    expect(opened.body.dispatch).toMatchObject({
      kind: "review",
      orgShardKey: "initech",
      prNumber: 7,
      trigger: "opened",
      status: "enqueued",
    });
    expect(opened.body.dispatch.reviewId).toBeTruthy();
    expect(opened.body.dispatch.workflowId).toBeTruthy();

    // Same head again (e.g. a reopened PR or a re-sent event): already reviewed / in flight.
    const again = await deliver("pull_request", pullRequestEvent("synchronize", { ...base, headSha: "head0001" }));
    expect(again.body.dispatch).toMatchObject({ kind: "review", status: "skipped", reason: "duplicate_head_sha" });

    const pushed = await deliver("pull_request", pullRequestEvent("synchronize", { ...base, headSha: "head0002" }));
    expect(pushed.body.dispatch).toMatchObject({ kind: "review", trigger: "synchronize", status: "enqueued" });

    // Drafts are ignored on opened / synchronize, then reviewed when marked ready.
    const draft = { ...base, number: 8, draft: true };
    const draftOpened = await deliver("pull_request", pullRequestEvent("opened", { ...draft, headSha: "draft001" }));
    expect(draftOpened.body.dispatch).toEqual({ kind: "ignored", reason: "draft" });
    const draftPushed = await deliver("pull_request", pullRequestEvent("synchronize", { ...draft, headSha: "draft002" }));
    expect(draftPushed.body.dispatch).toEqual({ kind: "ignored", reason: "draft" });
    const ready = await deliver(
      "pull_request",
      pullRequestEvent("ready_for_review", { ...draft, draft: false, headSha: "draft002" }),
    );
    expect(ready.body.dispatch).toMatchObject({ kind: "review", prNumber: 8, trigger: "opened", status: "enqueued" });

    const repoRow = (await rows("org:initech", "repositories")).find((r) => r.githubRepoId === 701);
    const reviews = (await rows("org:initech", "reviews")).filter((r) => r.repoId === repoRow._id);
    expect(reviews.map((r) => [r.prNumber, r.headSha, r.trigger]).sort()).toEqual([
      [7, "head0001", "opened"],
      [7, "head0002", "synchronize"],
      [8, "draft002", "opened"],
    ]);
    expect(await rows("global:main", "reviews")).toEqual([]);

    // Self-triggered events are ignored.
    const bot = await deliver(
      "pull_request",
      pullRequestEvent("synchronize", { ...base, headSha: "head0003", sender: "Prunae[bot]" }),
    );
    expect(bot.body.dispatch).toEqual({ kind: "ignored", reason: "self_triggered" });

    // Duplicate deliveries are acknowledged without dispatching again.
    const replay = await deliver(
      "pull_request",
      pullRequestEvent("synchronize", { ...base, headSha: "head0004" }),
      opened.deliveryId,
    );
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({ accepted: true, duplicate: true });
    expect(replay.body.dispatch).toBeUndefined();
  });

  it("skips suspended installations, disabled repositories, autoReview off and unknown repositories", async () => {
    await deliver(
      "installation",
      installationCreated(2002, "Umbrella", [repo(801, "Umbrella/labs"), repo(802, "Umbrella/vault")]),
    );
    const pr = { installationId: 2002, repoId: 801, fullName: "Umbrella/labs", number: 1 };

    // Disabled from the dashboard.
    await runAsMember(
      "repos:upsert",
      { githubRepoId: 802, owner: "Umbrella", name: "vault", defaultBranch: "main", enabled: false, autoReview: true },
      "org:umbrella",
    );
    const disabled = await deliver(
      "pull_request",
      pullRequestEvent("opened", { ...pr, repoId: 802, fullName: "Umbrella/vault", headSha: "v0000001" }),
    );
    expect(disabled.body.dispatch).toMatchObject({ kind: "review", status: "skipped", reason: "repo_disabled" });

    // autoReview off: automatic triggers skip.
    await runAsMember(
      "repos:upsert",
      { githubRepoId: 801, owner: "Umbrella", name: "labs", defaultBranch: "main", enabled: true, autoReview: false },
      "org:umbrella",
    );
    const off = await deliver("pull_request", pullRequestEvent("opened", { ...pr, headSha: "l0000001" }));
    expect(off.body.dispatch).toMatchObject({ kind: "review", status: "skipped", reason: "auto_review_off" });

    // Suspended installation.
    await runAsMember(
      "repos:upsert",
      { githubRepoId: 801, owner: "Umbrella", name: "labs", defaultBranch: "main", enabled: true, autoReview: true },
      "org:umbrella",
    );
    await deliver("installation", {
      action: "suspend",
      installation: { id: 2002, account: account("Umbrella"), suspended_at: "2026-12-01T00:00:00Z" },
    });
    const suspended = await deliver("pull_request", pullRequestEvent("opened", { ...pr, headSha: "l0000002" }));
    expect(suspended.body.dispatch).toMatchObject({
      kind: "review",
      orgShardKey: "umbrella",
      status: "skipped",
      reason: "installation_suspended",
    });

    const unknown = await deliver(
      "pull_request",
      pullRequestEvent("opened", { installationId: 9999, repoId: 999, fullName: "Nobody/x", number: 1, headSha: "x1" }),
    );
    expect(unknown.body.dispatch).toMatchObject({ kind: "review", status: "skipped", reason: "unknown_repository" });

    const umbrellaReviews = await rows("org:umbrella", "reviews");
    expect(umbrellaReviews).toEqual([]);
  });

  it("routes a repository missing from repoDirectory through its installation and cancels reviews on close", async () => {
    await deliver("installation", installationCreated(2003, "Hooli", []));
    const pr = { installationId: 2003, repoId: 901, fullName: "Hooli/nucleus", number: 3 };

    const opened = await deliver("pull_request", pullRequestEvent("opened", { ...pr, headSha: "n0000001" }));
    expect(opened.body.dispatch).toMatchObject({ kind: "review", orgShardKey: "hooli", status: "enqueued" });
    const repos = await rows("org:hooli", "repositories");
    expect(repos).toHaveLength(1);
    expect(repos[0]).toMatchObject({ fullName: "hooli/nucleus", enabled: true, autoReview: true, defaultBranch: "main" });
    // The review finds its GitHub access through the stored route.
    expect(await run("installations:resolveRepoRoute", { fullName: "Hooli/nucleus" }, "global:main"))
      .toMatchObject({ githubRepoId: 901, githubInstallationId: 2003, orgShardKey: "hooli" });

    const closed = await deliver("pull_request", pullRequestEvent("closed", { ...pr, headSha: "n0000001" }));
    expect(closed.body.dispatch).toMatchObject({ kind: "pull_request_closed", orgShardKey: "hooli", prNumber: 3 });
    expect(typeof closed.body.dispatch.canceled).toBe("number");
  });
});

describe("repository renames and transfers", () => {
  const route = (fullName: string) => run("installations:resolveRepoRoute", { fullName }, "global:main");
  const event = (action: string, id: number, fullName: string, installation: number) =>
    ({ action, changes: {}, repository: repo(id, fullName), installation: { id: installation }, sender: { login: "admin", type: "User" } });

  it("moves the route, the settings and the chats to the new name", async () => {
    await deliver("installation", installationCreated(29101, "Renco", [repo(2951, "Renco/old"), repo(2952, "Renco/other")]));
    const [before] = (await rows("org:renco", "repositories")).filter((r) => r.githubRepoId === 2951);
    const review = { installationId: 29101, repoId: 2951, number: 3 };
    await deliver("pull_request", pullRequestEvent("opened", { ...review, fullName: "Renco/old", headSha: "r0000001" }));
    await deliver("issue_comment", {
      action: "created", issue: { number: 3, title: "Old", pull_request: { url: "https://api.github.com/x" } },
      comment: { id: 29_510, body: "@prunae help", user: { login: "dev", type: "User" } },
      repository: repo(2951, "Renco/old"), installation: { id: 29101 }, sender: { login: "dev", type: "User" },
    });
    await run("repos:disableByGithubIds", { githubRepoIds: [2951] }, "org:renco");

    const renamed = await deliver("repository", event("renamed", 2951, "Renco/New", 29101));
    expect(renamed.body.dispatch).toEqual({ kind: "repository", action: "renamed", orgShardKey: "renco" });
    expect(await route("renco/new")).toMatchObject({ githubRepoId: 2951, githubInstallationId: 29101 });
    expect(await route("renco/old")).toBeNull();
    // A rename changes no setting: a repository someone disabled stays disabled.
    const [after] = (await rows("org:renco", "repositories")).filter((r) => r.githubRepoId === 2951);
    expect(after).toMatchObject({ _id: before._id, owner: "Renco", name: "New", fullName: "renco/new", enabled: false });
    expect((await rows("org:renco", "chatThreads")).map((t) => t.repoFullName)).toEqual(["renco/new"]);

    // The old name is free again: a new repository takes it without disturbing the renamed one.
    await deliver("pull_request", pullRequestEvent("opened", { installationId: 29101, repoId: 2953, fullName: "Renco/old", number: 1, headSha: "r0000002" }));
    expect(await route("renco/old")).toMatchObject({ githubRepoId: 2953 });
    expect(await route("renco/new")).toMatchObject({ githubRepoId: 2951 });
    expect(await route("renco/other")).toMatchObject({ githubRepoId: 2952 });
  });

  it("follows a rename whose event was missed, also when the old name was reused first", async () => {
    await deliver("installation", installationCreated(29102, "Missco", [repo(2961, "Missco/old")]));
    await deliver("pull_request", pullRequestEvent("opened", { installationId: 29102, repoId: 2962, fullName: "Missco/old", number: 1, headSha: "m0000001" }));
    expect(await route("missco/old")).toMatchObject({ githubRepoId: 2962 });
    await deliver("pull_request", pullRequestEvent("opened", { installationId: 29102, repoId: 2961, fullName: "Missco/new", number: 1, headSha: "m0000002" }));
    expect(await route("missco/new")).toMatchObject({ githubRepoId: 2961 });
    expect(await route("missco/old")).toMatchObject({ githubRepoId: 2962 });
    expect((await rows("org:missco", "repositories")).map((r) => [r.githubRepoId, r.fullName]).sort()).toEqual([[2961, "missco/new"], [2962, "missco/old"]]);
  });

  it("hands a transferred repository over to its new organization", async () => {
    await deliver("installation", installationCreated(29103, "Seller", [repo(2971, "Seller/app")]));
    await deliver("installation", installationCreated(29104, "Buyer", []));
    const moved = await deliver("repository", event("transferred", 2971, "Buyer/app", 29104));
    expect(moved.body.dispatch).toMatchObject({ kind: "repository", orgShardKey: "buyer" });
    expect(await route("buyer/app")).toMatchObject({ orgShardKey: "buyer", githubInstallationId: 29104 });
    expect(await route("seller/app")).toBeNull();
    expect(await rows("org:seller", "repositories")).toMatchObject([{ githubRepoId: 2971, enabled: false }]);
    // A transfer to an account without the App changes nothing.
    const away = await deliver("repository", event("transferred", 2971, "Stranger/app", 29199));
    expect(away.body.dispatch).toEqual({ kind: "ignored", reason: "unknown_repository" });
  });
});

describe("comment dispatch", () => {
  const installationId = 3001;
  const repository = { ...repo(1101, "Wayne/batcave"), default_branch: "main" };

  function issueComment(body: string, user = "bruce", extra: Record<string, unknown> = {}) {
    return {
      action: "created",
      issue: { number: 12, title: "Gadgets", pull_request: { url: "https://api.github.com/repos/x/y/pulls/12" } },
      comment: { id: Math.floor(Math.random() * 1e9), body, user: { login: user, type: "User" } },
      repository,
      installation: { id: installationId },
      sender: { login: user, type: "User" },
      ...extra,
    };
  }

  function reviewComment(body: string, opts: { user?: string; inReplyToId?: number; headSha?: string } = {}) {
    const user = opts.user ?? "bruce";
    return {
      action: "created",
      comment: {
        id: Math.floor(Math.random() * 1e9),
        body,
        path: "src/belt.ts",
        user: { login: user, type: "User" },
        ...(opts.inReplyToId !== undefined ? { in_reply_to_id: opts.inReplyToId } : {}),
      },
      pull_request: {
        number: 12,
        title: "Gadgets",
        draft: false,
        user: { login: "bruce", type: "User" },
        head: { sha: opts.headSha ?? "w0000001" },
        base: { sha: "wbase001" },
      },
      repository,
      installation: { id: installationId },
      sender: { login: user, type: "User" },
    };
  }

  it("routes @prunae review, chat mentions and ignores bot comments, code and plain comments", async () => {
    await deliver("installation", installationCreated(installationId, "Wayne", [repo(1101, "Wayne/batcave")]));

    // Review comments carry the PR head: `@prunae review` enqueues a mention-triggered review.
    const review = await deliver("pull_request_review_comment", reviewComment("@Prunae review please"));
    expect(review.body.dispatch).toMatchObject({
      kind: "review",
      orgShardKey: "wayne",
      prNumber: 12,
      trigger: "mention",
      status: "enqueued",
    });
    const reviews = await rows("org:wayne", "reviews");
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).toMatchObject({ trigger: "mention", headSha: "w0000001", prNumber: 12 });

    // Issue comments need the PR fetched from GitHub; without App credentials the request is recorded cleanly.
    const fromConversation = await deliver("issue_comment", issueComment("hey @prunae review"));
    expect(fromConversation.body.dispatch).toMatchObject({
      kind: "review",
      status: "skipped",
      reason: "pr_metadata_unavailable",
    });

    // An inline thread can outlive its pull request.
    const merged = reviewComment("@prunae review", { headSha: "w0000002" });
    const closed = await deliver("pull_request_review_comment", { ...merged, pull_request: { ...merged.pull_request, state: "closed" } });
    expect(closed.body.dispatch).toMatchObject({ kind: "review", status: "skipped", reason: "pr_closed" });

    const chat = await deliver("issue_comment", issueComment("@prunae why is `foo()` unsafe here?"));
    expect(chat.status).toBe(202);
    expect(chat.body.dispatch).toMatchObject({
      kind: "chat",
      seam: "chat:handleComment",
      status: "queued",
      mode: "chat",
      request: {
        orgShardKey: "wayne",
        githubInstallationId: installationId,
        prNumber: 12,
        source: "issue_comment",
        trigger: "mention",
        command: { kind: "chat", instruction: "why is unsafe here?" },
        finding: null,
      },
    });

    // Without GitHub access nobody's permission can be read, so nothing is muted.
    const unverified = await deliver("issue_comment", issueComment("@prunae ignore"));
    expect(unverified.body.dispatch.status).toBe("permission_denied");
    expect(await rows("org:wayne", "pullRequestSettings")).toHaveLength(0);

    setReviewRuntime({ github: () => new GitHubClient({ auth: { token: "test" }, fetch: async () => Response.json({ permission: "write" }) }) });
    const ignore = await deliver("issue_comment", issueComment("@prunae ignore: generated code")).finally(() => setReviewRuntime(null));
    expect(ignore.body.dispatch.request.command).toEqual({ kind: "ignore", reason: "generated code" });
    expect(ignore.body.dispatch).toMatchObject({ status: "pr_ignored", mode: "notice" });

    const inCode = await deliver("issue_comment", issueComment("Run `@prunae review` or\n```\n@prunae review\n```"));
    expect(inCode.body.dispatch).toEqual({ kind: "ignored", reason: "no_mention" });

    const selfComment = await deliver("issue_comment", issueComment("@prunae review", "prunae[bot]"));
    expect(selfComment.body.dispatch).toEqual({ kind: "ignored", reason: "self_triggered" });

    const plainReply = await deliver("pull_request_review_comment", reviewComment("looks fine", { inReplyToId: 4242 }));
    expect(plainReply.body.dispatch).toEqual({ kind: "ignored", reason: "no_mention" });

    const issueOnly = await deliver("issue_comment", {
      ...issueComment("@prunae review"),
      issue: { number: 99, title: "Bug" },
    });
    expect(issueOnly.body.dispatch).toEqual({ kind: "ignored", reason: "not_a_pull_request" });

    expect(await rows("org:wayne", "reviews")).toHaveLength(1);
  });

  it("routes replies in a prunae[bot] finding thread to the chat module", async () => {
    await deliver("installation", installationCreated(3002, "Stark", [repo(1201, "Stark/armor")]));
    const opened = await deliver(
      "pull_request",
      pullRequestEvent("opened", { installationId: 3002, repoId: 1201, fullName: "Stark/armor", number: 5, headSha: "s1" }),
    );
    const { reviewId } = opened.body.dispatch;
    const repoRow = (await rows("org:stark", "repositories"))[0];

    // A posted Prunae finding whose inline comment id is 777.
    await SELF.fetch(`${BASE}/api/_ember/data/insert`, {
      method: "POST",
      headers: ADMIN,
      body: JSON.stringify({
        shard: "org:stark",
        table: "findings",
        doc: {
          reviewId,
          repoId: repoRow._id,
          prNumber: 5,
          path: "src/repulsor.ts",
          line: 10,
          severity: "high",
          category: "correctness",
          confidence: 0.9,
          title: "Unchecked power draw",
          body: "…",
          status: "posted",
          githubCommentId: 777,
          createdAt: Date.now(),
        },
      }),
    }).then(async (res) => expect(((await res.json()) as any).ok).toBe(true));

    const reply = await deliver("pull_request_review_comment", {
      action: "created",
      comment: { id: 778, in_reply_to_id: 777, body: "This is guarded upstream.", path: "src/repulsor.ts", user: { login: "tony" } },
      pull_request: { number: 5, title: "Armor", user: { login: "tony" }, head: { sha: "s1" }, base: { sha: "b1" } },
      repository: repo(1201, "Stark/armor"),
      installation: { id: 3002 },
      sender: { login: "tony" },
    });
    expect(reply.body.dispatch).toMatchObject({
      kind: "chat",
      status: "queued",
      mode: "chat",
      request: {
        source: "pull_request_review_comment",
        trigger: "thread_reply",
        command: { kind: "chat", instruction: "This is guarded upstream." },
        comment: { id: 778, inReplyToId: 777, author: "tony", path: "src/repulsor.ts" },
        finding: { reviewId },
      },
    });
    expect(reply.body.dispatch.request.finding.findingId).toBeTruthy();
  });
});

describe("@prunae mention parser", () => {
  it("detects mentions case-insensitively on word boundaries", () => {
    expect(hasPrunaeMention("@prunae help")).toBe(true);
    expect(hasPrunaeMention("Hey @PRUNAE, thoughts?")).toBe(true);
    expect(hasPrunaeMention("(@prunae)")).toBe(true);
    expect(hasPrunaeMention("@prunae[bot] review")).toBe(true);
    expect(hasPrunaeMention("mail me@prunae.dev")).toBe(false);
    expect(hasPrunaeMention("@prunaebot review")).toBe(false);
    expect(hasPrunaeMention("@prunae-dev review")).toBe(false);
    expect(hasPrunaeMention("prunae review")).toBe(false);
  });

  it("ignores fenced code blocks, inline code and quoted replies", () => {
    expect(hasPrunaeMention("```\n@prunae review\n```")).toBe(false);
    expect(hasPrunaeMention("~~~ts\nconst x = '@prunae';\n~~~")).toBe(false);
    expect(hasPrunaeMention("````\n```\n@prunae review\n```\n````")).toBe(false);
    expect(hasPrunaeMention("```\nunclosed fence\n@prunae review")).toBe(false);
    expect(hasPrunaeMention("use `@prunae review` to re-run")).toBe(false);
    expect(hasPrunaeMention("use ``code with ` and @prunae`` here")).toBe(false);
    expect(hasPrunaeMention("> @prunae review\n\nagreed")).toBe(false);
    expect(hasPrunaeMention("```\ncode\n```\n@prunae review")).toBe(true);
    expect(hasPrunaeMention("a stray ` backtick then @prunae review")).toBe(true);
    expect(stripMarkdownCode("a `b` c")).toBe("a     c");
  });

  it("extracts review, ignore and chat commands", () => {
    expect(parsePrunaeMention("@prunae review")).toEqual({ kind: "review" });
    expect(parsePrunaeMention("@prunae: Review!")).toEqual({ kind: "review" });
    expect(parsePrunaeMention("@prunae re-review")).toEqual({ kind: "review" });
    expect(parsePrunaeMention("Could you @prunae review this?")).toEqual({ kind: "review" });
    expect(parsePrunaeMention("@prunae ignore this file, it is generated")).toEqual({
      kind: "ignore",
      reason: "this file, it is generated",
    });
    expect(parsePrunaeMention("@prunae reviewers think otherwise")).toEqual({
      kind: "chat",
      instruction: "reviewers think otherwise",
    });
    expect(parsePrunaeMention("@prunae explain `parse()`\n```\n@prunae review\n```")).toEqual({
      kind: "chat",
      instruction: "explain",
    });
    expect(parsePrunaeMention("@prunae")).toEqual({ kind: "chat", instruction: "" });
    expect(parsePrunaeMention("no mention here")).toBeNull();
    expect(parsePrunaeMention("```\n@prunae review\n```")).toBeNull();
  });

  it("recognizes the prunae[bot] login case-insensitively", () => {
    expect(isPrunaeBot("prunae[bot]")).toBe(true);
    expect(isPrunaeBot("Prunae[Bot]")).toBe(true);
    expect(isPrunaeBot("prunae")).toBe(false);
    expect(isPrunaeBot(null)).toBe(false);
  });
});

describe("workflow_run ingestion", () => {
  it("requires an opted-in repo and one current PR, and orders attempts independently of delivery", async () => {
    const base = { installationId: 9211, repoId: 9212, fullName: "CiPilot/api", number: 17, headSha: "a".repeat(40) };
    const shard = "org:cipilot";
    await deliver("installation", installationCreated(base.installationId, "CiPilot", [repo(base.repoId, base.fullName)]));
    await deliver("pull_request", pullRequestEvent("opened", base));
    const pr = { number: base.number, head: { sha: base.headSha }, base: { repo: { id: base.repoId } } };
    const event = {
      action: "completed", repository: repo(base.repoId, base.fullName), installation: { id: base.installationId },
      workflow_run: { id: 50669020650, workflow_id: 5, run_attempt: 1, event: "pull_request",
        head_sha: base.headSha, conclusion: "failure", pull_requests: [pr] },
    };
    const send = (patch = {}) => deliver("workflow_run", { ...event, workflow_run: { ...event.workflow_run, ...patch } });
    expect((await send()).body.dispatch.status).toBe("disabled");
    await runAsMember("profiles:setOrgDefaults", { values: { "ci.enabled": true } }, shard);
    for (const patch of [{ pull_requests: [] }, { pull_requests: [pr, pr] }, { event: "push" }, { head_sha: "b".repeat(40) }]) {
      expect((await send(patch)).body.dispatch.kind).toBe("ignored");
    }
    const first = await send();
    expect(first.body.dispatch.status).toBe("recorded");
    expect((await deliver("workflow_run", event, first.deliveryId)).body.duplicate).toBe(true);
    expect((await send()).body.dispatch.status).toBe("stale");
    expect((await send({ run_attempt: 2, conclusion: "success" })).body.dispatch.status).toBe("recorded");
    expect((await send()).body.dispatch.status).toBe("stale");
    await deliver("pull_request", pullRequestEvent("synchronize", { ...base, headSha: "b".repeat(40) }));
    expect((await send({ run_attempt: 3 })).body.dispatch.status).toBe("unmatched");
    expect(await rows(shard, "ciRuns")).toMatchObject([{ attempt: 2, conclusion: "success" }]);
    expect(await rows("global:main", "ciRuns")).toEqual([]);
  });
});

describe("private CI diagnosis", () => {
  it("reads only the matching attempt, drops credentials, and clears the summary on success", async () => {
    const base = { installationId: 9321, repoId: 9322, fullName: "CiJobs/api", number: 42, headSha: "c".repeat(40) };
    const shard = "org:cijobs";
    await deliver("installation", installationCreated(base.installationId, "CiJobs", [repo(base.repoId, base.fullName)]));
    const opened = await deliver("pull_request", pullRequestEvent("opened", base));
    const reviewId = opened.body.dispatch.reviewId;
    await runAsMember("profiles:setOrgDefaults", { values: { "ci.enabled": true } }, shard);
    const calls: string[] = [];
    const client = new GitHubClient({ auth: { token: "test-installation" }, fetch: async (input, init) => {
      const path = new URL(input).pathname;
      calls.push(path);
      if (path.endsWith("/pulls/42")) {
        if (new Headers(init.headers).get("accept")?.includes("diff")) {
          return new Response("diff --git a/app.ts b/app.ts\n--- a/app.ts\n+++ b/app.ts\n@@ -0,0 +1 @@\n+broken()\n");
        }
        return Response.json({ id: 42, number: 42, node_id: "pr", state: "open", title: "Fix", draft: false,
          merged: false, html_url: "", created_at: "", updated_at: "", base: { ref: "main", sha: "base" },
          head: { ref: "change", sha: base.headSha } });
      }
      if (path.endsWith("/actions/runs/55/attempts/2/jobs")) {
        return Response.json({ jobs: [{ id: 33, conclusion: "failure", steps: [{ number: 4, conclusion: "failure" }] }] });
      }
      if (path.endsWith("/actions/jobs/33/logs") && init.redirect === "manual") {
        return Response.redirect("https://storage.blob.core.windows.net/ci-log", 302);
      }
      if (path === "/ci-log" && !new Headers(init.headers).has("authorization") && init.redirect === "manual") {
        return new Response("app.ts(1,3): error TS2304: secret=never-persist-this");
      }
      return new Response(null, { status: 404 });
    } });
    setReviewRuntime({ github: () => client });
    try {
      const event = { githubRepoId: base.repoId, fullName: base.fullName, installationId: base.installationId,
        prNumber: 42, headSha: base.headSha, workflowId: 9, runId: 55, attempt: 2, conclusion: "failure" };
      await run("ci:record", event, shard);
      const read = () => runAsMember("reviews:get", { reviewId }, shard);
      await expect.poll(async () => (await read()).ci, { timeout: 10000 }).toMatchObject([
        { kind: "compiler", state: "completed", jobId: 33, step: 4, location: { path: "app.ts", line: 1 } },
      ]);
      const records = await rows(shard, "ciRuns");
      expect(JSON.stringify(records)).not.toContain("never-persist-this");
      expect(calls.filter(path => path === "/ci-log")).toHaveLength(1);
      await run("ci:record", { ...event, attempt: 3, conclusion: "success" }, shard);
      await run("ci:finish", {
        id: records[0]._id, runId: 55, attempt: 2, diagnosis: { kind: "job", state: "partial" },
      }, shard);
      expect((await read()).ci).toBeUndefined();
    } finally {
      setReviewRuntime(null);
    }
  });
});
