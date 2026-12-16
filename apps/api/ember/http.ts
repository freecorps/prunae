import { httpRouter } from "@freecorps/ember-server";
import { internal } from "./_generated/api";
import { httpAction } from "./_generated/server";
import { verifyGitHubSignature } from "../src/github/signature.ts";

const http = httpRouter();

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

http.route({
  path: "/status",
  method: "GET",
  handler: httpAction(async () => json({ ok: true, service: "prunae" })),
});

http.route({
  path: "/webhooks/github",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const secret = ctx.env.GITHUB_WEBHOOK_SECRET;
    if (!secret) {
      return json({ error: "webhook_secret_not_configured" }, 503);
    }

    const rawBody = await request.text();
    const signature = request.headers.get("x-hub-signature-256");
    const valid = await verifyGitHubSignature(secret, rawBody, signature);
    if (!valid) {
      return json({ error: "invalid_signature" }, 401);
    }

    const event = request.headers.get("x-github-event") ?? "unknown";
    const deliveryId = request.headers.get("x-github-delivery");
    if (!deliveryId) {
      return json({ error: "missing_delivery_id" }, 400);
    }

    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      return json({ error: "invalid_json" }, 400);
    }

    const action = typeof payload.action === "string" ? payload.action : undefined;
    const dedupe = await ctx.runMutation(internal.installations.recordWebhookDelivery, {
      deliveryId,
      event,
      ...(action !== undefined ? { action } : {}),
    });

    if (dedupe.duplicate) {
      return json({ accepted: true, duplicate: true, event, deliveryId }, 200);
    }

    // Event dispatch (installation, pull_request, issue_comment, pull_request_review_comment)
    // is tracked in Epic 1.
    return json({ accepted: true, duplicate: false, event, deliveryId }, 202);
  }),
});

export default http;
