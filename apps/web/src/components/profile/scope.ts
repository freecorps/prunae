import { resolveReviewProfile, type ProfileLayer, type RepoFileOverrides } from "@freecorps/prunae-core/profile";

/** Which layer an editor edits: the org defaults, or one repository over them. */
export type ProfileScope = "org" | "repo";

/** Layers below the edited one (the org layer when a repository is edited). */
export interface LowerLayers {
  org?: ProfileLayer;
}

/** Resolves the edited layer over the lower ones (no `.prunae.yaml`: it is read at review time). */
export function resolveScope(scope: ProfileScope, layer: ProfileLayer, lower: LowerLayers, guard?: RepoFileOverrides) {
  return resolveReviewProfile({
    ...(scope === "org" ? { org: layer } : { org: lower.org ?? {}, repo: layer }),
    ...(guard ? { repoFileOverrides: guard } : {}),
  });
}
