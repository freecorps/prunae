import {
  DEFAULT_REPO_FILE_OVERRIDES,
  renderProfileYaml,
  sanitizeLayer,
  validateLayerInput,
  type ProfileLayer,
  type RepoFileOverrides,
} from "@freecorps/prunae-core/profile";
import { Check, Copy } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { SegmentedControl } from "@/components/common/segmented-control";
import type { RepositoryRow } from "@/components/reviews/types";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { useReviewsData, type OrgProfile } from "@/lib/use-reviews-data";
import { EffectiveConfig, ProfileEditor } from "./profile-editor";
import { resolveScope } from "./scope";

/** The layer as it would be stored: empty values dropped, values normalized. */
function stored(layer: ProfileLayer): string {
  return JSON.stringify(sanitizeLayer(layer, "draft").layer);
}

function SaveBar({
  errors,
  dirty,
  saving,
  onRevert,
  onSave,
  children,
}: {
  errors: readonly string[];
  dirty: boolean;
  saving: boolean;
  onRevert: () => void;
  onSave: () => void;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      {children}
      <p role={errors.length > 0 ? "alert" : undefined} className="min-w-0 flex-1 text-[12px] text-destructive">
        {errors[0] ?? ""}
      </p>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className="pressable h-7 px-2.5 text-[12px]"
        disabled={!dirty || saving}
        onClick={onRevert}
      >
        Revert
      </Button>
      <Button
        type="button"
        size="sm"
        className="pressable h-7 px-3 text-[12px]"
        disabled={!dirty || saving || errors.length > 0}
        onClick={onSave}
      >
        {saving ? "Saving…" : "Save"}
      </Button>
    </div>
  );
}

/* -------------------------------------------------------------------------------------------------------------------
 * Org defaults (Settings)
 * ----------------------------------------------------------------------------------------------------------------- */

const GUARD_OPTIONS = [
  { id: "behavior", label: "Behaviour only" },
  { id: "all", label: "Everything" },
] as const;

/** The org's review defaults: the level, models per role, every knob, and what `.prunae.yaml` may change. */
export function OrgReviewDefaults({ search = "" }: { search?: string }) {
  const { orgProfile } = useReviewsData();
  if (orgProfile === undefined) return <p className="text-[12.5px] text-muted-foreground">Loading review defaults…</p>;
  if (orgProfile === null) {
    return <p className="text-[12.5px] text-muted-foreground">Review defaults are unavailable for this workspace.</p>;
  }
  // A saved (or pushed) org layer restarts the draft from the confirmed values.
  return <OrgDefaultsForm key={JSON.stringify(orgProfile)} initial={orgProfile} search={search} />;
}

function OrgDefaultsForm({ initial, search }: { initial: OrgProfile; search: string }) {
  const { saveOrgProfile } = useReviewsData();
  const [draft, setDraft] = useState<ProfileLayer>(initial.values);
  const [guard, setGuard] = useState<RepoFileOverrides>(initial.repoFileOverrides);
  const [saving, setSaving] = useState(false);
  const errors = useMemo(() => validateLayerInput(draft).errors, [draft]);
  const dirty = stored(draft) !== stored(initial.values) || guard !== initial.repoFileOverrides;

  const save = async () => {
    setSaving(true);
    const ok = await saveOrgProfile(validateLayerInput(draft).layer, guard).catch(() => false);
    setSaving(false);
    if (ok) toast.success("Review defaults saved", { description: "Future reviews of every repository use them." });
    else toast.error("Couldn't save the review defaults", { description: "The Prunae API did not accept the change." });
  };

  return (
    <div className="flex flex-col gap-4 border-t border-border pt-3">
      <div hidden={search !== ""} className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[13px]" id="repo-file-overrides">
            .prunae.yaml may change
          </p>
          <p className="text-[12px] text-muted-foreground">
            Behaviour only keeps models, reasoning, the time budget and generation samples in the dashboard.
          </p>
        </div>
        <SegmentedControl
          label=".prunae.yaml may change"
          variant="track"
          layoutId="settings-repo-file-overrides"
          value={guard}
          onChange={setGuard}
          options={GUARD_OPTIONS}
        />
      </div>
      <ProfileEditor
        scope="org"
        layer={draft}
        onChange={setDraft}
        repoFileOverrides={guard}
        disabled={saving}
        search={search}
      />
      <p className="text-[12px] text-muted-foreground">
        Endpoints for each model role are assigned in Costs &amp; Models.
      </p>
      <SaveBar
        errors={errors}
        dirty={dirty}
        saving={saving}
        onRevert={() => {
          setDraft(initial.values);
          setGuard(initial.repoFileOverrides);
        }}
        onSave={() => void save()}
      />
    </div>
  );
}

/* -------------------------------------------------------------------------------------------------------------------
 * Repository profile (Repositories)
 * ----------------------------------------------------------------------------------------------------------------- */

export interface RepoProfileSheetProps {
  repo: RepositoryRow | null;
  onOpenChange: (open: boolean) => void;
}

/** A repository's review-profile overrides over the org defaults, its effective config and a `.prunae.yaml` export. */
export function RepoProfileSheet({ repo, onOpenChange }: RepoProfileSheetProps) {
  return (
    <Sheet open={repo !== null} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        className="w-full gap-0 p-0 data-[state=closed]:duration-200 data-[state=open]:duration-300 sm:max-w-xl"
      >
        {repo ? <RepoProfileBody key={repo.id} repo={repo} onDone={() => onOpenChange(false)} /> : null}
      </SheetContent>
    </Sheet>
  );
}

function RepoProfileBody({ repo, onDone }: { repo: RepositoryRow; onDone: () => void }) {
  const { orgProfile, saveRepoProfile } = useReviewsData();
  const org = orgProfile?.values;
  const guard = orgProfile?.repoFileOverrides ?? DEFAULT_REPO_FILE_OVERRIDES;
  const [draft, setDraft] = useState<ProfileLayer>(repo.reviewLayer);
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState(false);
  const errors = useMemo(() => validateLayerInput(draft).errors, [draft]);
  const dirty = stored(draft) !== stored(repo.reviewLayer);
  const effective = useMemo(
    () => resolveScope("repo", validateLayerInput(draft).layer, org ? { org } : {}, guard),
    [draft, org, guard],
  );

  const save = async () => {
    setSaving(true);
    const ok = await saveRepoProfile(repo.id, validateLayerInput(draft).layer).catch(() => false);
    setSaving(false);
    if (ok) {
      toast.success(`Review profile saved for ${repo.fullName}`);
      onDone();
    } else {
      toast.error(`Couldn't save the review profile for ${repo.fullName}`, {
        description: "The Prunae API did not accept the change.",
      });
    }
  };

  const copy = async () => {
    const yaml = renderProfileYaml(effective.values, {
      repoFileOverrides: guard,
      header: `${repo.fullName}: effective Prunae review profile (dashboard layers)`,
    });
    try {
      await navigator.clipboard.writeText(yaml);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
      toast.success("Copied the review section", { description: "Paste it into .prunae.yaml at the repository root." });
    } catch {
      toast.error("Couldn't copy the review section");
    }
  };

  return (
    <>
      <SheetHeader className="gap-1 border-b border-border p-4 pr-12">
        <SheetTitle className="text-[14px] font-medium">Review profile</SheetTitle>
        <SheetDescription className="text-[12.5px]">
          <span className="font-mono text-foreground">{repo.fullName}</span> overrides the org defaults.{" "}
          <span className="font-mono">.prunae.yaml</span> on the PR base overrides these.
        </SheetDescription>
      </SheetHeader>
      <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto p-4">
        <ProfileEditor
          scope="repo"
          layer={draft}
          lower={org ? { org } : {}}
          onChange={setDraft}
          repoFileOverrides={guard}
          disabled={saving || !repo.enabled}
        />
        <section aria-label="Effective config" className="rounded-lg border border-border bg-muted/20 p-3">
          <header className="mb-2 flex items-center justify-between gap-2">
            <h3 className="text-[12px] font-medium">Effective config</h3>
            <span className="font-mono text-[11px] text-muted-foreground">org &lt; repo</span>
          </header>
          <EffectiveConfig profile={effective} />
          <p className="mt-2 text-[11.5px] text-muted-foreground">
            {guard === "behavior"
              ? "At review time .prunae.yaml can still change behaviour keys; locked keys stay as shown."
              : "At review time .prunae.yaml can change any of these keys."}
          </p>
        </section>
      </div>
      <div className="border-t border-border p-3">
        <SaveBar
          errors={errors}
          dirty={dirty}
          saving={saving}
          onRevert={() => setDraft(repo.reviewLayer)}
          onSave={() => void save()}
        >
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="pressable h-7 gap-1.5 px-2.5 text-[12px]"
            onClick={() => void copy()}
          >
            {copied ? (
              <Check className="size-3 text-success" aria-hidden="true" />
            ) : (
              <Copy className="size-3" aria-hidden="true" />
            )}
            Copy as .prunae.yaml
          </Button>
        </SaveBar>
      </div>
    </>
  );
}
