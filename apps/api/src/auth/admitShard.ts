import type { AdmitShard } from "@freecorps/ember-server";

/**
 * Which shards a client may reach, asked in the Worker before the shard is: a Durable Object is made by its first
 * contact, so an invented `org:<name>` would cost storage before any function could refuse the caller. A client reaches
 * its token's active organization and the directory. The functions' own `fromAuth("org")` stays the access check, and
 * webhooks, jobs and `ctx.onShard` are not asked. Sockets are anonymous here unless the client sets `tokenInUpgrade`.
 */
export const admitShard: AdmitShard = (identity, { shard, kind, key }) =>
  kind === "org" ? identity?.claims?.org === key : shard === "global:main";
