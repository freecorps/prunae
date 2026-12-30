import type { AdmitShard } from "@freecorps/ember-server";

const LOOKUPS_PER_MINUTE = 60;
const MINUTE_MS = 60_000;
const MAX_ADDRESSES = 10_000;
/** Lookups of the current minute by address, in this isolate. The address that asked last is the last entry. */
const lookups = { since: 0, by: new Map<string, number>() };

function mayLookUp(ipKey: string): boolean {
  const now = Date.now();
  if (now - lookups.since >= MINUTE_MS) {
    lookups.since = now;
    lookups.by.clear();
  }
  const count = (lookups.by.get(ipKey) ?? 0) + 1;
  lookups.by.delete(ipKey);
  // Full: only the address that has been quiet longest loses its count.
  if (lookups.by.size >= MAX_ADDRESSES) lookups.by.delete(lookups.by.keys().next().value!);
  lookups.by.set(ipKey, count);
  return count <= LOOKUPS_PER_MINUTE;
}

/**
 * Which shards a client may reach, asked in the Worker before the shard is: a Durable Object is made by its first
 * contact, so an invented `org:<name>` would cost storage before any function could refuse the caller.
 *
 * Over HTTP the token is known, and names the only organization of its caller. A socket says who it is once it is open,
 * so there the organization has to exist (Ember keeps a yes for a day). The client's `tokenInUpgrade` would tell it
 * sooner, in a header that Workers Logs does not redact. The functions' own `fromAuth("org")` stays the access check, and
 * webhooks, jobs and `ctx.onShard` are not asked.
 */
export const admitShard: AdmitShard = (identity, { shard, kind, key, via, ipKey, organizationExists }) => {
  if (kind !== "org") return shard === "global:main";
  if (identity?.claims?.org === key) return true;
  return via === "socket" && organizationExists(key, { limit: () => mayLookUp(ipKey) });
};
