/**
 * The weekly digest, sent on its own (`digests.ts` makes it).
 *
 * ```text
 * Monday 12:00 UTC (crons.ts) ─▶ startWeekly (global:main) ─▶ runWeekly in every org shard: the week had reviews, and was
 *   not sent yet → `digest.weekly` webhook + one `deliver` per member who confirmed an address
 * deliver / deliverCode (action, org shard) ─▶ send (global:main, where the email component keeps its state)
 * ```
 *
 * Only members who ask get emails. GitHub accounts seldom come with a verified address, so each one types theirs and
 * confirms it with a code. Every email is `sensitive`: what the component holds on `global:main` is deleted when the
 * send ends, so no tenant data stays there.
 */
import { Email } from "@freecorps/ember-email";
import { EmberError, v } from "@freecorps/ember-server";
import { internal } from "./_generated/api";
import { components, env, fromAuth, internalAction, internalMutation, internalQuery, mutation, query, type DatabaseReader } from "./_generated/server";
import { buildDigestData, orgNameOf, sendDigestWebhook } from "./digests";
import { isMember } from "./localReviews";
import { auditLog } from "./rules";
import { digestTitle, renderDigestHtml, renderDigestText, type DigestData } from "../src/digests/render.ts";

const email = new Email(components.email);

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;
const CODE_TTL_MS = 15 * 60_000;
const CODE_ATTEMPTS = 5;
/** Codes one member may ask for per day: they go to an address nobody has confirmed. */
const CODES_PER_DAY = 5;

/** The last Monday 12:00 UTC at or before `now`. A run that starts late or twice gets the same week. */
export function weekEnd(now: number): number {
  // 1970-01-05 was a Monday.
  const first = 4 * DAY_MS + 12 * HOUR_MS;
  return first + Math.floor((now - first) / WEEK_MS) * WEEK_MS;
}

function subscriptionOf(db: DatabaseReader, userId: string) {
  return db.query("digestSubscriptions").withIndex("by_user", q => q.eq("userId", userId)).first() ?? null;
}

// ---------------------------------------------------------------------------------------------------------------
// Settings: each member's own emails
// ---------------------------------------------------------------------------------------------------------------

export const get = query({
  shard: { org: fromAuth("org") },
  args: {},
  handler: ctx => {
    const row = subscriptionOf(ctx.db, ctx.auth.require().subject);
    return {
      available: Boolean(env.DIGEST_FROM),
      address: row?.address ?? null,
      pending: row?.pending && row.pending.expiresAt > ctx.now ? row.pending.address : null,
    };
  },
});

/** Sends a code to `address`. Emails start once `confirm` gets it back. */
export const requestCode = mutation({
  shard: { org: fromAuth("org") },
  args: { address: v.string() },
  handler: (ctx, args) => {
    const { subject } = ctx.auth.require();
    if (!isMember(ctx.db, subject)) throw new EmberError("Forbidden", "Only members of the organization can get its digest.");
    if (!env.DIGEST_FROM) throw new EmberError("ValidationError", "This server can't send emails.");
    const address = args.address.trim();
    if (address.length > 254 || !/^[^\s@<>()[\]\\,;:"]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(address)) throw new EmberError("ValidationError", "Enter a valid email address.");
    if (/@users\.noreply\.github\.com$/i.test(address)) throw new EmberError("ValidationError", "GitHub's noreply addresses receive no email.");
    const row = subscriptionOf(ctx.db, subject);
    const sameDay = row !== null && ctx.now - row.codesSince < DAY_MS;
    if (sameDay && row.codes >= CODES_PER_DAY) throw new EmberError("ValidationError", "Too many codes today. Try again tomorrow.");
    const code = String(crypto.getRandomValues(new Uint32Array(1))[0]! % 1_000_000).padStart(6, "0");
    const values = {
      pending: { address, code, expiresAt: ctx.now + CODE_TTL_MS, attempts: 0 },
      codes: sameDay ? row.codes + 1 : 1,
      codesSince: sameDay ? row.codesSince : ctx.now,
    };
    if (row) ctx.db.patch(row._id, values);
    const id = row?._id ?? ctx.db.insert("digestSubscriptions", { userId: subject, ...values });
    ctx.scheduler.runAfter(0, internal.digestEmail.deliverCode, { id, expiresAt: values.pending.expiresAt });
    return null;
  },
});

/** Says how it went instead of throwing: a throw would roll back the count of wrong codes. */
export const confirm = mutation({
  shard: { org: fromAuth("org") },
  args: { code: v.string() },
  handler: (ctx, { code }): "confirmed" | "wrong" | "expired" => {
    const { subject } = ctx.auth.require();
    const row = subscriptionOf(ctx.db, subject);
    const pending = row?.pending;
    if (!row || !pending || pending.expiresAt <= ctx.now || !isMember(ctx.db, subject)) return "expired";
    if (code.trim() !== pending.code) {
      const attempts = pending.attempts + 1;
      ctx.db.patch(row._id, { pending: attempts < CODE_ATTEMPTS ? { ...pending, attempts } : undefined });
      return attempts < CODE_ATTEMPTS ? "wrong" : "expired";
    }
    ctx.db.patch(row._id, { address: pending.address, pending: undefined });
    auditLog.log(ctx, { action: "digest_email.on", target: row._id });
    return "confirmed";
  },
});

/** Stops the emails and forgets the address, also one that waits for its code. */
export const turnOff = mutation({
  shard: { org: fromAuth("org") },
  args: {},
  handler: ctx => {
    const row = subscriptionOf(ctx.db, ctx.auth.require().subject);
    if (!row) return null;
    ctx.db.patch(row._id, { address: undefined, pending: undefined });
    if (row.address) auditLog.log(ctx, { action: "digest_email.off", target: row._id });
    return null;
  },
});

// ---------------------------------------------------------------------------------------------------------------
// The weekly run
// ---------------------------------------------------------------------------------------------------------------

export const startWeekly = internalAction({
  args: {},
  handler: async ctx => {
    const results = await ctx.shards.fanOut("org", internal.digestEmail.runWeekly, { until: weekEnd(Date.now()) });
    const failed = results.filter(result => !result.ok);
    for (const result of failed) console.error(`weekly digest: ${result.shard} failed`, result.error.code);
    // Run again: organizations that were served skip the week.
    if (failed.length) throw new Error(`The weekly digest failed in ${failed.length} of ${results.length} organizations.`);
    return null;
  },
});

/** Sends the week that ends at `until`, once. A week without reviews sends nothing. */
export const runWeekly = internalMutation({
  args: { until: v.number() },
  handler: (ctx, { until }) => {
    const settings = ctx.db.query("orgSettings").first() ?? null;
    if ((settings?.digestSentUntil ?? 0) >= until) return null;
    const data = buildDigestData(ctx, { now: until, days: 7, orgName: orgNameOf(ctx.db.query("auth:organization").first()?.name) });
    if (data.reviews.total === 0) return null;
    if (settings) ctx.db.patch(settings._id, { digestSentUntil: until });
    else ctx.db.insert("orgSettings", { modelRoles: [], digestSentUntil: until, updatedAt: ctx.now });
    sendDigestWebhook(ctx, data);
    for (const row of ctx.db.query("digestSubscriptions").collect()) {
      if (!isMember(ctx.db, row.userId)) ctx.db.delete(row._id);
      else if (row.address && env.DIGEST_FROM) ctx.scheduler.runAfter(0, internal.digestEmail.deliver, { id: row._id, to: row.address, data });
    }
    return null;
  },
});

// ---------------------------------------------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------------------------------------------

export const deliver = internalAction({
  args: { id: v.id("digestSubscriptions"), to: v.string(), data: v.any() },
  handler: async (ctx, args) => {
    const data = args.data as DigestData;
    const url = ctx.env.DASHBOARD_URL;
    const footer = `You turned this email on in Prunae. Turn it off under Settings → Weekly digest${url ? `: ${url}/#/settings` : "."}`;
    await ctx.onShard("global:main").runMutation(internal.digestEmail.send, {
      to: args.to,
      subject: digestTitle(data).replace(/\s+/g, " "),
      html: renderDigestHtml(data, footer),
      text: renderDigestText(data, footer),
      key: `digest:${args.id}:${data.periodEnd}`,
      deliverWithinMs: DAY_MS,
    });
    return null;
  },
});

export const pendingCode = internalQuery({
  args: { id: v.id("digestSubscriptions"), expiresAt: v.number() },
  handler: (ctx, { id, expiresAt }) => {
    const pending = ctx.db.get(id)?.pending;
    return pending?.expiresAt === expiresAt ? pending : null;
  },
});

export const deliverCode = internalAction({
  args: { id: v.id("digestSubscriptions"), expiresAt: v.number() },
  handler: async (ctx, args) => {
    const pending = await ctx.runQuery(internal.digestEmail.pendingCode, args);
    if (!pending) return null;
    await ctx.onShard("global:main").runMutation(internal.digestEmail.send, {
      to: pending.address,
      subject: "Confirm your email for the Prunae weekly digest",
      text: `Your code is ${pending.code}. Enter it in Prunae under Settings → Weekly digest. It expires in 15 minutes.\n\nIf you didn't ask for this, ignore this email: you won't get the digest.\n`,
      key: `digest-code:${args.id}:${args.expiresAt}`,
      deliverWithinMs: CODE_TTL_MS,
    });
    return null;
  },
});

/** Runs on `global:main`, where the component's state and delivery events are. */
export const send = internalMutation({
  args: { to: v.string(), subject: v.string(), html: v.optional(v.string()), text: v.string(), key: v.string(), deliverWithinMs: v.number() },
  handler: (ctx, { to, subject, html, text, key, deliverWithinMs }) => {
    if (!env.DIGEST_FROM) return null;
    email.send(ctx, { from: env.DIGEST_FROM, to, subject, text, ...(html ? { html } : {}), idempotencyKey: key, sensitive: { deliverWithinMs } });
    return null;
  },
});
