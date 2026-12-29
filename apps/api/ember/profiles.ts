/**
 * Review profiles on the org shard (docs/CONFIG.md): the org layer (`orgSettings.modelRoles` for models and reasoning,
 * `orgSettings.reviewDefaults` for every other setting, `orgSettings.repoFileOverrides` for the cost guard) and the
 * repository layer (`repositories.reviewProfile`, mirrored onto the legacy columns other readers still use).
 *
 * Every write is validated against the settings descriptor in `@freecorps/prunae-core` (`REVIEW_SETTINGS`); a bad
 * value rejects the whole edit. The `.prunae.yaml` layer is read by the review pipeline from the PR base, never here.
 */
import { EmberError, v } from "@freecorps/ember-server";
import {
  DEFAULT_REPO_FILE_OVERRIDES,
  legacyRepoColumns,
  orgLayerFromSettings,
  repoLayerFromRow,
  splitOrgLayer,
  validateLayerInput,
  type ProfileLayer,
} from "@freecorps/prunae-core";
import type { Doc } from "./_generated/dataModel";
import { fromAuth, mutation, query, type DatabaseReader } from "./_generated/server";
import { auditLog } from "./rules";

const vRepoFileOverrides = v.union(v.literal("all"), v.literal("behavior"));

function orgSettingsOf(ctx: { db: DatabaseReader }): Doc<"orgSettings"> | null {
  return ctx.db.query("orgSettings").first() ?? null;
}

/** The org layer as the pipeline and the dashboard read it. */
export function orgProfileLayer(settings: Doc<"orgSettings"> | null) {
  return orgLayerFromSettings(settings ? { modelRoles: settings.modelRoles, reviewDefaults: settings.reviewDefaults } : null);
}

/** The repository layer of a row (legacy columns under `reviewProfile`). */
export function repoProfileLayer(repo: Doc<"repositories">) {
  return repoLayerFromRow(repo);
}

function validated(values: unknown): ProfileLayer {
  const { layer, errors } = validateLayerInput(values);
  if (errors.length > 0) throw new EmberError("ValidationError", `Invalid review settings: ${errors.join("; ")}`);
  return layer;
}

/** The org's review defaults: its layer (models included) and the `.prunae.yaml` cost guard. */
export const getOrgDefaults = query({
  shard: { org: fromAuth("org") },
  args: {},
  handler: (ctx) => {
    const settings = orgSettingsOf(ctx);
    return {
      values: orgProfileLayer(settings).layer,
      repoFileOverrides: settings?.repoFileOverrides ?? DEFAULT_REPO_FILE_OVERRIDES,
    };
  },
});

/**
 * Replaces the org's review defaults. Model and reasoning keys update `modelRoles` (each role keeps its endpoint);
 * the chat role is untouched.
 */
export const setOrgDefaults = mutation({
  shard: { org: fromAuth("org") },
  args: { values: v.any(), repoFileOverrides: v.optional(vRepoFileOverrides) },
  handler: (ctx, { values, repoFileOverrides }) => {
    ctx.auth.require();
    const layer = validated(values);
    const existing = orgSettingsOf(ctx);
    const { modelRoles, reviewDefaults } = splitOrgLayer(layer, existing?.modelRoles ?? []);
    const patch = {
      modelRoles: modelRoles.map((r) => ({
        role: r.role,
        ...(r.endpointId !== undefined ? { endpointId: r.endpointId as NonNullable<Doc<"orgSettings">["modelRoles"][number]["endpointId"]> } : {}),
        model: r.model,
        reasoning: r.reasoning,
      })),
      reviewDefaults,
      repoFileOverrides: repoFileOverrides ?? existing?.repoFileOverrides ?? DEFAULT_REPO_FILE_OVERRIDES,
      updatedAt: ctx.now,
    };
    let id: Doc<"orgSettings">["_id"];
    if (existing) {
      ctx.db.patch(existing._id, patch);
      id = existing._id;
    } else {
      id = ctx.db.insert("orgSettings", patch);
    }
    auditLog.log(ctx, { action: "profile.org_updated", target: id, data: { values: layer, repoFileOverrides: patch.repoFileOverrides } });
    return null;
  },
});

/** When automatic reviews start (Settings → Automatic reviews). */
export function orgAutomation(ctx: { db: DatabaseReader }): { autoReviewNewRepos: boolean; reviewDrafts: boolean } {
  const settings = orgSettingsOf(ctx);
  return { autoReviewNewRepos: settings?.autoReviewNewRepos ?? true, reviewDrafts: settings?.reviewDrafts ?? false };
}

export const getAutomation = query({
  shard: { org: fromAuth("org") },
  args: {},
  handler: (ctx) => orgAutomation(ctx),
});

/** Changes the given switches and keeps the others. */
export const setAutomation = mutation({
  shard: { org: fromAuth("org") },
  args: { autoReviewNewRepos: v.optional(v.boolean()), reviewDrafts: v.optional(v.boolean()) },
  handler: (ctx, { autoReviewNewRepos, reviewDrafts }) => {
    ctx.auth.require();
    const values = {
      ...(autoReviewNewRepos !== undefined ? { autoReviewNewRepos } : {}),
      ...(reviewDrafts !== undefined ? { reviewDrafts } : {}),
    };
    if (Object.keys(values).length === 0) return null;
    const existing = orgSettingsOf(ctx);
    if (existing) ctx.db.patch(existing._id, { ...values, updatedAt: ctx.now });
    const target = existing?._id ?? ctx.db.insert("orgSettings", { modelRoles: [], ...values, updatedAt: ctx.now });
    auditLog.log(ctx, { action: "settings.automation_updated", target, data: values });
    return null;
  },
});

/**
 * Replaces a repository's review profile layer. The legacy columns (`reviewModel`, `mechanicalModel`,
 * `reviewInstructions`, `timeBudgetSeconds`) are rewritten from it so chat, checks and autofix keep reading them.
 */
export const setRepoProfile = mutation({
  shard: { org: fromAuth("org") },
  args: { repoId: v.id("repositories"), values: v.any() },
  handler: (ctx, { repoId, values }) => {
    ctx.auth.require();
    const repo = ctx.db.get(repoId);
    if (!repo?.enabled) throw new EmberError("NotFound", "Repository is not installed");
    const layer = validated(values);
    ctx.db.patch(repoId, { reviewProfile: layer, ...legacyRepoColumns(layer), updatedAt: ctx.now });
    auditLog.log(ctx, { action: "profile.repo_updated", target: repoId, data: { values: layer } });
    return null;
  },
});
