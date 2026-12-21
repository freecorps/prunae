import { LoaderCircle } from "lucide-react";
import { useId, useState, type FormEvent, type KeyboardEvent } from "react";
import { toast } from "sonner";
import { ListSearch } from "@/components/common/list-search";
import { SearchableSelect } from "@/components/common/searchable-select";
import { SegmentedControl } from "@/components/common/segmented-control";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useListSearch } from "@/lib/list-search";
import {
  BACKTEST_MODELS,
  formatBytes,
  REASONING_EFFORTS,
  type BacktestConfig,
  type BacktestFixture,
  type QualityOutcome,
  type StartBacktestArgs,
} from "@/lib/use-quality-data";
import { cn } from "@/lib/utils";
import { ArmBadge } from "./paired-scorecard";

const isMac = typeof navigator !== "undefined" && /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent);

export interface BacktestDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Prefills both arms (the selected run's configs, or the defaults). */
  initialA: BacktestConfig;
  initialB: BacktestConfig;
  fixtures: readonly BacktestFixture[];
  onStart: (args: StartBacktestArgs) => Promise<QualityOutcome>;
}

function sameConfig(a: BacktestConfig, b: BacktestConfig): boolean {
  return (
    a.model === b.model &&
    a.reasoning === b.reasoning &&
    a.promptRevision.trim() === b.promptRevision.trim() &&
    (a.pipeline ?? "single") === (b.pipeline ?? "single")
  );
}

/**
 * Configure a paired backtest: two arms (model, reasoning, prompt revision) and the R2 fixtures both replay.
 * ⌘↵ / Ctrl↵ starts it from anywhere in the form.
 */
export function BacktestDialog({ open, onOpenChange, initialA, initialB, fixtures, onStart }: BacktestDialogProps) {
  const id = useId();
  const [configA, setConfigA] = useState(initialA);
  const [configB, setConfigB] = useState(initialB);
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set(fixtures.map((f) => f.r2Key)));
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const chosen = fixtures.filter((f) => selected.has(f.r2Key));
  const totalBytes = chosen.reduce((sum, f) => sum + f.sizeBytes, 0);
  const labelled = chosen.reduce((sum, f) => sum + f.groundTruth, 0);
  const allSelected = chosen.length === fixtures.length && fixtures.length > 0;

  // "Select all" acts on what the search shows; the rest of the selection is kept.
  const search = useListSearch(fixtures, (f) => `${f.repoFullName}#${f.prNumber} ${f.title}`);
  const visibleSelected = search.visible.length > 0 && search.visible.every((f) => selected.has(f.r2Key));

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (saving) return;
    if (fixtures.length > 0 && chosen.length === 0) {
      setError("Pick at least one fixture to replay.");
      return;
    }
    if (sameConfig(configA, configB)) {
      setError("A and B are identical. Change the pipeline, model, reasoning or prompt revision of one arm.");
      return;
    }
    setSaving(true);
    const result = await onStart({
      configA: { ...configA, label: configA.label.trim() || "A" },
      configB: { ...configB, label: configB.label.trim() || "B" },
      fixtureKeys: allSelected ? [] : chosen.map((f) => f.r2Key),
    });
    setSaving(false);
    if (result.ok) onOpenChange(false);
    else toast.error("Couldn't start the backtest", { description: result.error });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void submit();
    }
  };

  const toggle = (key: string) => {
    setError(null);
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[88svh] gap-0 overflow-y-auto p-0 sm:max-w-2xl">
        {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- ⌘↵ submits from any field */}
        <form className="min-w-0" onSubmit={(e) => void submit(e)} onKeyDown={onKeyDown} noValidate>
          <DialogHeader className="border-b border-border px-5 py-4">
            <DialogTitle className="text-[15px] tracking-tight">New paired backtest</DialogTitle>
            <DialogDescription className="text-[12.5px]">
              Both arms replay the same archived PRs, so any difference is the configuration&apos;s.
            </DialogDescription>
          </DialogHeader>

          <div className="grid gap-px bg-border sm:grid-cols-2">
            <ArmFields
              arm="A"
              idPrefix={`${id}-a`}
              config={configA}
              onChange={(next) => {
                setError(null);
                setConfigA(next);
              }}
            />
            <ArmFields
              arm="B"
              idPrefix={`${id}-b`}
              config={configB}
              onChange={(next) => {
                setError(null);
                setConfigB(next);
              }}
            />
          </div>

          {(configA.pipeline === "staged" || configB.pipeline === "staged") && (
            <p className="px-5 pb-3 text-xs text-muted-foreground">
              Staged replay uses archived files only. Each arm stops starting calls after 12 calls or $1 estimated per
              fixture. The final call can exceed $1.
            </p>
          )}
          <fieldset className="m-0 min-w-0 border-0 border-t border-solid border-border p-0">
            <legend className="sr-only">Fixtures</legend>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-5 pt-3 pb-2">
              <span className="text-[12px] font-medium">R2 fixtures</span>
              <span className="font-mono text-[11px] text-muted-foreground tabular-nums" data-testid="fixture-summary">
                {chosen.length}/{fixtures.length} PRs · {labelled} labelled issues · {formatBytes(totalBytes)}
              </span>
              <button
                type="button"
                className="ml-auto rounded text-[12px] text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
                onClick={() => {
                  setError(null);
                  setSelected((prev) => {
                    const next = new Set(prev);
                    for (const f of search.visible) {
                      if (visibleSelected) next.delete(f.r2Key);
                      else next.add(f.r2Key);
                    }
                    return next;
                  });
                }}
              >
                {visibleSelected ? "Select none" : "Select all"}
              </button>
            </div>
            {search.searchable ? (
              <ListSearch
                label="Search fixtures"
                value={search.query}
                onChange={search.setQuery}
                className="mx-5 mb-2"
              />
            ) : null}
            {fixtures.length === 0 ? (
              <p className="px-5 pb-4 text-[12.5px] text-muted-foreground">
                No fixtures archived yet: the run replays the org&apos;s default set.
              </p>
            ) : search.visible.length === 0 ? (
              <p className="px-5 pb-4 text-[12.5px] text-muted-foreground">No fixtures match this search.</p>
            ) : (
              <ul className="m-0 max-h-52 list-none overflow-y-auto px-3 pb-3">
                {search.visible.map((fixture) => {
                  const checked = selected.has(fixture.r2Key);
                  return (
                    <li key={fixture.r2Key}>
                      <label
                        className={cn(
                          "flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-[12.5px] transition-colors duration-150 hover:bg-accent/60",
                          !checked && "text-muted-foreground",
                        )}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggle(fixture.r2Key)}
                          className="size-3.5 shrink-0 accent-[var(--ember)]"
                        />
                        <span className="shrink-0 font-mono text-[11.5px] text-muted-foreground">
                          {fixture.repoFullName.split("/")[1]}#{fixture.prNumber}
                        </span>
                        <span className="min-w-0 flex-1 truncate">{fixture.title}</span>
                        <span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
                          {fixture.groundTruth} labelled
                        </span>
                      </label>
                    </li>
                  );
                })}
              </ul>
            )}
          </fieldset>

          {error ? (
            <p role="alert" className="border-t border-border px-5 py-2.5 text-[12px] text-destructive">
              {error}
            </p>
          ) : null}

          <DialogFooter className="items-center border-t border-border px-5 py-3">
            <span className="mr-auto hidden text-[11.5px] text-muted-foreground sm:block">
              <kbd className="rounded border border-border px-1 font-mono text-[11px]">{isMac ? "⌘" : "Ctrl"}</kbd>{" "}
              <kbd className="rounded border border-border px-1 font-mono text-[11px]">↵</kbd> to start
            </span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="pressable text-[13px]"
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button type="submit" size="sm" className="pressable text-[13px]" disabled={saving}>
              {saving ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : null}
              Start backtest
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ArmFields({
  arm,
  idPrefix,
  config,
  onChange,
}: {
  arm: "A" | "B";
  idPrefix: string;
  config: BacktestConfig;
  onChange: (config: BacktestConfig) => void;
}) {
  // A model typed elsewhere (a live run's config) stays selectable.
  const models = BACKTEST_MODELS.includes(config.model as (typeof BACKTEST_MODELS)[number])
    ? BACKTEST_MODELS
    : [config.model, ...BACKTEST_MODELS];
  return (
    <fieldset className="m-0 min-w-0 space-y-3 border-0 bg-background px-5 py-4">
      <legend className="sr-only">Arm {arm}</legend>
      <div className="flex items-center gap-2">
        <ArmBadge arm={arm} />
        <Label htmlFor={`${idPrefix}-label`} className="sr-only">
          Arm {arm} name
        </Label>
        <Input
          id={`${idPrefix}-label`}
          value={config.label}
          onChange={(e) => onChange({ ...config, label: e.target.value })}
          className="h-7 border-transparent bg-transparent px-1.5 text-[13px] font-medium shadow-none hover:border-border focus-visible:border-border"
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${idPrefix}-model`} className="text-[12px] text-muted-foreground">
          Model
        </Label>
        <SearchableSelect
          id={`${idPrefix}-model`}
          value={config.model}
          onValueChange={(model) => onChange({ ...config, model })}
          options={models.map((model) => ({ value: model, label: model, className: "font-mono text-[12px]" }))}
          searchLabel="Search models…"
          emptyText="No models match."
          className="h-8 w-full font-mono text-[12px]"
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <span className="text-[12px] text-muted-foreground">Reasoning</span>
        <SegmentedControl
          label={`Arm ${arm} reasoning effort`}
          variant="track"
          layoutId={`${idPrefix}-reasoning`}
          value={config.reasoning}
          onChange={(reasoning) => onChange({ ...config, reasoning })}
          options={REASONING_EFFORTS.map((effort) => ({ id: effort, label: effort }))}
          className="self-start"
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <span className="text-[12px] text-muted-foreground">Pipeline</span>
        <SegmentedControl
          label={`Arm ${arm} pipeline`}
          variant="track"
          layoutId={`${idPrefix}-pipeline`}
          value={config.pipeline ?? "single"}
          onChange={(pipeline) => onChange({ ...config, pipeline })}
          options={
            [
              { id: "single", label: "Single call" },
              { id: "staged", label: "Staged" },
            ] as const
          }
          className="self-start"
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${idPrefix}-prompt`} className="text-[12px] text-muted-foreground">
          Prompt revision
        </Label>
        <Input
          id={`${idPrefix}-prompt`}
          value={config.promptRevision}
          spellCheck={false}
          onChange={(e) => onChange({ ...config, promptRevision: e.target.value })}
          className="h-8 font-mono text-[12px]"
        />
      </div>
    </fieldset>
  );
}
