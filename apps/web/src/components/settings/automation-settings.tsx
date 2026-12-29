import { toast } from "sonner";
import { Switch } from "@/components/ui/switch";
import { useReviewsData, type OrgAutomation } from "@/lib/use-reviews-data";

const TOGGLES: readonly { key: keyof OrgAutomation; label: string; hint: string }[] = [
  {
    key: "autoReviewNewRepos",
    label: "Auto-review new repositories",
    hint: "Repositories the GitHub App gains access to start with auto-review on.",
  },
  {
    key: "reviewDrafts",
    label: "Review draft pull requests",
    hint: "Off: drafts wait until they are marked ready for review.",
  },
];

/** When reviews start on their own, for the whole organization (`profiles:setAutomation`). */
export function AutomationSettings() {
  const { automation, saveAutomation } = useReviewsData();
  if (automation === undefined) return <p className="text-[12.5px] text-muted-foreground">Loading…</p>;
  if (automation === null) {
    return <p className="text-[12.5px] text-muted-foreground">These settings are unavailable for this workspace.</p>;
  }

  const save = async (patch: Partial<OrgAutomation>) => {
    const ok = await saveAutomation(patch).catch(() => false);
    if (!ok) toast.error("Couldn't save the setting", { description: "The Prunae API did not accept the change." });
  };

  return (
    <ul className="m-0 -mb-1 list-none divide-y divide-border border-t border-border p-0">
      {TOGGLES.map((toggle) => (
        <li key={toggle.key} className="flex items-center justify-between gap-4 py-3 last:pb-0">
          <div className="min-w-0">
            <p className="text-[13px]" id={`setting-${toggle.key}`}>
              {toggle.label}
            </p>
            <p className="text-[12px] text-muted-foreground">{toggle.hint}</p>
          </div>
          <Switch
            checked={automation[toggle.key]}
            aria-labelledby={`setting-${toggle.key}`}
            onCheckedChange={(checked) => void save({ [toggle.key]: checked })}
          />
        </li>
      ))}
    </ul>
  );
}
