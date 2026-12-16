import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { signGitHubPayload } from "../src/github/signature.ts";

const BASE = "http://prunae.test";
const WEBHOOK_SECRET = "whsec_test_prunae";

async function rpc(kind: "query" | "mutation", fn: string, args: unknown, shard = "org:freecorps") {
  const res = await SELF.fetch(`${BASE}/api/${kind}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer user:heitor|heitor@freecorps.com.br|Heitor|${shard.replace(/^org:/, "")}` },
    body: JSON.stringify({ fn, args, shard }),
  });
  return { status: res.status, body: (await res.json()) as any };
}

describe("prunae-api scaffold", () => {
  it("responds to GET /health and GET /status", async () => {
    const health = await SELF.fetch(`${BASE}/health`);
    expect(health.status).toBe(200);

    const status = await SELF.fetch(`${BASE}/status`);
    expect(status.status).toBe(200);
    expect(await status.json()).toEqual({ ok: true, service: "prunae" });
  });

  it("verifies GitHub HMAC-SHA256 signatures and deduplicates webhook deliveries", async () => {
    const payload = JSON.stringify({ action: "opened", number: 1 });
    const bad = await SELF.fetch(`${BASE}/webhooks/github`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-github-delivery": "deliv-001",
        "x-hub-signature-256": "sha256=" + "0".repeat(64),
      },
      body: payload,
    });
    expect(bad.status).toBe(401);

    const sig = await signGitHubPayload(WEBHOOK_SECRET, payload);
    const first = await SELF.fetch(`${BASE}/webhooks/github`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-github-delivery": "deliv-001",
        "x-hub-signature-256": sig,
      },
      body: payload,
    });
    expect(first.status).toBe(202);
    expect(await first.json()).toMatchObject({ accepted: true, duplicate: false, event: "pull_request" });

    const replay = await SELF.fetch(`${BASE}/webhooks/github`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-github-delivery": "deliv-001",
        "x-hub-signature-256": sig,
      },
      body: payload,
    });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ accepted: true, duplicate: true });
  });

  it("stores repositories and enqueues durable reviews in an isolated org shard", async () => {
    const repoRes = await rpc("mutation", "repos:upsert", {
      githubRepoId: 42,
      owner: "freecorps",
      name: "ember",
      defaultBranch: "main",
      enabled: true,
      autoReview: true,
    });
    expect(repoRes.status).toBe(200);
    const repoId = repoRes.body.value as string;
    expect(typeof repoId).toBe("string");

    const listRes = await rpc("query", "repos:list", {});
    expect(listRes.status).toBe(200);
    expect(listRes.body.value).toHaveLength(1);
    expect(listRes.body.value[0].fullName).toBe("freecorps/ember");

    const enqueueRes = await rpc("mutation", "reviews:enqueue", {
      repoId,
      prNumber: 455,
      prTitle: "feat: enforce read-only replicated tables",
      prAuthor: "hhs0001",
      baseSha: "aaaa1111",
      headSha: "bbbb2222",
      trigger: "opened",
    });
    expect(enqueueRes.status).toBe(200);
    expect(enqueueRes.body.value.reviewId).toBeTruthy();
    expect(enqueueRes.body.value.workflowId).toBeTruthy();
  });
});
