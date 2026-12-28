import { Archive, ArchiveRestore, History, LoaderCircle, Trash2 } from "lucide-react";
import { useEffect, useId, useState, type FormEvent, type ReactNode } from "react";
import { toast } from "sonner";
import { SearchableSelect } from "@/components/common/searchable-select";
import { formatAgo } from "@/components/reviews/format";
import { Tag } from "@/components/reviews/review-badges";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import type {
  CorrectionChange,
  CorrectionDetail,
  CorrectionRef,
  RegressionActions,
  RegressionCorrection,
  RegressionMemory,
  RegressionReport,
} from "@/lib/use-quality-data";
import { cn } from "@/lib/utils";

const NO_TEST = "none";
const MIN_CONDITION = 10;
const MAX_CONDITION = 500;

const correctionKey = (c: CorrectionRef) => `${c.reviewId}:${c.fixSha}`;
const correctionRef = ({ reviewId, fixSha }: CorrectionRef): CorrectionRef => ({ reviewId, fixSha });
const changeKey = (c: CorrectionChange) => `${c.change}:${c.path}:${c.line}`;
const lineRange = (c: { line: number; endLine: number }) =>
  c.endLine > c.line ? `${c.line}–${c.endLine}` : String(c.line);
const prLabel = (c: { repoFullName: string; prNumber: number }) =>
  `${c.repoFullName.split("/")[1] ?? c.repoFullName}#${c.prNumber}`;

/**
 * Regression memory: corrections of merged pull requests waiting for a person, and the ones already confirmed. Only a
 * person turns a correction into a memory.
 */
export function RegressionMemoryPanel({
  report,
  actions,
  now,
}: {
  report: RegressionReport;
  actions: RegressionActions;
  now: number;
}) {
  const [recording, setRecording] = useState<RegressionCorrection | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const run = async (id: string, action: Promise<{ ok: boolean; error?: string }>, failure: string) => {
    setBusy(id);
    const result = await action;
    setBusy(null);
    if (!result.ok) toast.error(failure, { description: result.error });
  };

  return (
    <div className="space-y-4">
      {report.enabled ? null : (
        <p className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-[12.5px] text-muted-foreground">
          Regression memory is off. Turn it on in the review profile of the organization or of a repository to record
          corrections.
        </p>
      )}

      {report.enabled ? (
        <Section title="Corrections to confirm" count={report.corrections.length}>
          {report.corrections.length === 0 ? (
            <Empty>
              Nothing waiting. Commits on the default branch that say “This reverts commit” or “Fixes:” with the full
              SHA of a reviewed merge show up here.
            </Empty>
          ) : (
            <ul className="m-0 list-none p-0">
              {report.corrections.map((correction) => (
                <li
                  key={correctionKey(correction)}
                  className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-border/60 px-4 py-2.5 last:border-0"
                >
                  <div className="min-w-0 flex-1 basis-64">
                    <p className="truncate text-[12.5px]">{correction.prTitle}</p>
                    <p className="mt-0.5 flex flex-wrap items-center gap-2 font-mono text-[11px] text-muted-foreground">
                      <span>{prLabel(correction)}</span>
                      <Tag>{correction.fixKind}</Tag>
                      <CommitLink repo={correction.repoFullName} sha={correction.fixSha} />
                    </p>
                  </div>
                  {correction.dismissible ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="pressable h-7 px-2.5 text-[12px]"
                      aria-label={`Dismiss the correction of ${prLabel(correction)} in ${correction.fixSha.slice(0, 7)}`}
                      disabled={busy === correctionKey(correction)}
                      onClick={() =>
                        void run(
                          correctionKey(correction),
                          actions.dismiss(correctionRef(correction)),
                          "Couldn't dismiss the correction",
                        )
                      }
                    >
                      Not a bug
                    </Button>
                  ) : null}
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="pressable h-7 px-2.5 text-[12px]"
                    aria-label={`Record the correction of ${prLabel(correction)} in ${correction.fixSha.slice(0, 7)}`}
                    onClick={() => setRecording(correction)}
                  >
                    Record
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </Section>
      ) : null}

      <Section title="Memories" count={report.memories.length}>
        {report.memories.length === 0 ? (
          <Empty>No confirmed regressions yet.</Empty>
        ) : (
          <ul aria-label="Regression memories" className="m-0 list-none p-0">
            {report.memories.map((memory) => (
              <MemoryRow
                key={memory.id}
                memory={memory}
                now={now}
                busy={busy === memory.id}
                onArchive={(archived) =>
                  void run(memory.id, actions.setArchived(memory.id, archived), "Couldn't update the memory")
                }
                onRemove={() => void run(memory.id, actions.remove(memory.id), "Couldn't delete the memory")}
              />
            ))}
          </ul>
        )}
      </Section>

      {recording ? (
        <RecordDialog
          key={correctionKey(recording)}
          correction={recording}
          actions={actions}
          onClose={() => setRecording(null)}
        />
      ) : null}
    </div>
  );
}

function Section({ title, count, children }: { title: string; count: number; children: ReactNode }) {
  return (
    <section aria-label={title} className="overflow-hidden rounded-xl border border-border bg-card">
      <header className="flex items-center gap-2 border-b border-border px-4 py-3">
        <h2 className="text-[13px] font-medium">{title}</h2>
        <span className="font-mono text-[11px] text-muted-foreground tabular-nums">{count}</span>
      </header>
      {children}
    </section>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="mx-auto max-w-lg px-4 py-8 text-center text-[12.5px] text-muted-foreground">{children}</p>;
}

function CommitLink({ repo, sha }: { repo: string; sha: string }) {
  return (
    <a
      href={`https://github.com/${repo}/commit/${sha}`}
      target="_blank"
      rel="noreferrer"
      className="rounded underline-offset-2 outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring/50"
    >
      {sha.slice(0, 7)}
    </a>
  );
}

/** The corrected lines with their diff sign, so added protection and removed faults never look alike. */
function Block({ change, code }: Pick<CorrectionChange, "change" | "code">) {
  const sign = change === "added" ? "+" : "−";
  return (
    <pre className="m-0 max-h-44 overflow-auto rounded-md border border-border/70 bg-muted/40 px-2.5 py-2 font-mono text-[11.5px] leading-relaxed">
      {code
        .split("\n")
        .map((line) => `${sign} ${line}`)
        .join("\n")}
    </pre>
  );
}

function MemoryRow({
  memory,
  now,
  busy,
  onArchive,
  onRemove,
}: {
  memory: RegressionMemory;
  now: number;
  busy: boolean;
  onArchive: (archived: boolean) => void;
  onRemove: () => void;
}) {
  const archived = memory.status === "archived";
  return (
    <li className="flex flex-col gap-2 border-b border-border/60 px-4 py-3 last:border-0">
      <div className="flex items-start gap-3">
        <div className={cn("min-w-0 flex-1", archived && "text-muted-foreground")}>
          <p className="text-[12.5px] leading-snug break-words">{memory.condition}</p>
          <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[11px] text-muted-foreground">
            {archived ? <Tag>archived</Tag> : null}
            <span className="break-all">
              {memory.path}:{lineRange(memory)}
            </span>
            {memory.symbol ? <span className="break-all">· {memory.symbol}</span> : null}
          </p>
        </div>
        <div className="flex shrink-0 items-center">
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="pressable size-7"
            disabled={busy}
            aria-label={archived ? "Restore memory" : "Archive memory"}
            title={archived ? "Restore" : "Archive"}
            onClick={() => onArchive(!archived)}
          >
            {archived ? <ArchiveRestore aria-hidden="true" /> : <Archive aria-hidden="true" />}
          </Button>
          {archived ? (
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="pressable size-7"
              disabled={busy}
              aria-label="Delete memory"
              title="Delete"
              onClick={onRemove}
            >
              <Trash2 aria-hidden="true" />
            </Button>
          ) : null}
        </div>
      </div>
      {archived ? null : <Block change={memory.change} code={memory.code} />}
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[11px] text-muted-foreground">
        <History className="size-3" aria-hidden="true" />
        <span>
          Bug from {prLabel(memory)}, {memory.fixKind === "revert" ? "reverted" : "fixed"} in{" "}
          <CommitLink repo={memory.repoFullName} sha={memory.fixSha} />
        </span>
        {memory.testPath ? <span className="break-all">· test {memory.testPath}</span> : null}
        {memory.checks > 0 ? (
          <span>
            · checked in {memory.checks} {memory.checks === 1 ? "review" : "reviews"}, {memory.alerts}{" "}
            {memory.alerts === 1 ? "alert" : "alerts"}
          </span>
        ) : null}
        <span className="ml-auto">{formatAgo(memory.createdAt, now)}</span>
      </p>
    </li>
  );
}

/** Pick the block that corrected the bug and say when it shows up. The server reads the code again when saving. */
function RecordDialog({
  correction,
  actions,
  onClose,
}: {
  correction: RegressionCorrection;
  actions: RegressionActions;
  onClose: () => void;
}) {
  const id = useId();
  const { inspect } = actions;
  const { reviewId, fixSha } = correction;
  const [detail, setDetail] = useState<CorrectionDetail | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [condition, setCondition] = useState("");
  const [testPath, setTestPath] = useState(NO_TEST);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let current = true;
    void inspect({ reviewId, fixSha }).then((result) => {
      if (!current) return;
      if (result.ok) setDetail(result.value);
      else setLoadError(result.error);
    });
    return () => {
      current = false;
    };
  }, [inspect, reviewId, fixSha]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const change = detail?.changes.find((c) => changeKey(c) === picked);
    if (saving) return;
    if (!change) {
      setError("Pick the block that corrected the bug.");
      return;
    }
    if (condition.trim().length < MIN_CONDITION) {
      setError("Describe when the bug shows up.");
      return;
    }
    setError(null);
    setSaving(true);
    const result = await actions.record({
      reviewId,
      fixSha,
      path: change.path,
      change: change.change,
      line: change.line,
      condition: condition.trim(),
      ...(testPath !== NO_TEST ? { testPath } : {}),
    });
    setSaving(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    toast.success("Regression recorded");
    onClose();
  };

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent className="max-h-[88svh] gap-0 overflow-y-auto p-0 sm:max-w-2xl">
        <form className="min-w-0" onSubmit={(e) => void submit(e)} noValidate>
          <DialogHeader className="border-b border-border px-5 py-4">
            <DialogTitle className="text-[15px] tracking-tight">Record a regression</DialogTitle>
            <DialogDescription className="text-[12.5px]">
              {prLabel(correction)} introduced the bug, and {correction.fixSha.slice(0, 7)} corrected it.
            </DialogDescription>
          </DialogHeader>

          {loadError ? (
            <p role="alert" className="px-5 py-8 text-center text-[12.5px] text-muted-foreground">
              {loadError}
            </p>
          ) : !detail ? (
            <output className="block px-5 py-8 text-center text-[12.5px] text-muted-foreground">
              Reading the correction from GitHub…
            </output>
          ) : detail.changes.length === 0 ? (
            <p className="px-5 py-8 text-center text-[12.5px] text-muted-foreground">
              This correction changed no implementation code that can be recorded.
            </p>
          ) : (
            <div className="flex flex-col gap-4 px-5 py-4">
              <fieldset className="m-0 min-w-0 border-0 p-0">
                <legend className="mb-1.5 p-0 text-[12px] font-medium">Which block corrected the bug?</legend>
                <div className="max-h-72 space-y-2 overflow-y-auto">
                  {detail.changes.map((change) => {
                    const key = changeKey(change);
                    return (
                      <label
                        key={key}
                        className={cn(
                          "block cursor-pointer rounded-lg border border-border p-2.5 transition-colors duration-150 has-focus-visible:ring-2 has-focus-visible:ring-ring/50",
                          picked === key ? "border-ember/50 bg-ember-soft" : "hover:bg-accent/60",
                        )}
                      >
                        <span className="mb-2 flex items-center gap-2 text-[12px]">
                          <input
                            type="radio"
                            name={`${id}-block`}
                            className="size-3.5 shrink-0 accent-[var(--ember)]"
                            checked={picked === key}
                            onChange={() => {
                              setError(null);
                              setPicked(key);
                            }}
                          />
                          <span className="min-w-0 truncate font-mono text-[11.5px]">
                            {change.path}:{lineRange(change)}
                          </span>
                          <span className="ml-auto shrink-0 text-muted-foreground">
                            {change.change === "added" ? "Protection added" : "Faulty code removed"}
                          </span>
                        </span>
                        <Block change={change.change} code={change.code} />
                      </label>
                    );
                  })}
                </div>
                {detail.total > detail.changes.length ? (
                  <p className="mt-1.5 text-[11.5px] text-muted-foreground">
                    Showing the first {detail.changes.length} of {detail.total} blocks.
                  </p>
                ) : null}
              </fieldset>

              <div className="flex flex-col gap-1.5">
                <Label htmlFor={`${id}-condition`} className="text-[12px]">
                  When does the bug show up?
                </Label>
                <Textarea
                  id={`${id}-condition`}
                  value={condition}
                  maxLength={MAX_CONDITION}
                  placeholder="Two webhooks for the same order arrive together and both charge the card."
                  className="text-[13px] md:text-[13px]"
                  onChange={(e) => {
                    setError(null);
                    setCondition(e.target.value);
                  }}
                />
              </div>

              {detail.tests.length > 0 ? (
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={`${id}-test`} className="text-[12px]">
                    Test that covers it
                  </Label>
                  <SearchableSelect
                    id={`${id}-test`}
                    value={testPath}
                    onValueChange={setTestPath}
                    options={[
                      { value: NO_TEST, label: "None" },
                      ...detail.tests.map((path) => ({ value: path, label: path, className: "font-mono text-[12px]" })),
                    ]}
                    searchLabel="Search tests…"
                    emptyText="No tests match."
                    className="h-8 w-full text-[12px]"
                  />
                </div>
              ) : null}
            </div>
          )}

          {error ? (
            <p role="alert" className="border-t border-border px-5 py-2.5 text-[12px] text-destructive">
              {error}
            </p>
          ) : null}

          <DialogFooter className="border-t border-border px-5 py-3">
            <Button type="button" variant="ghost" size="sm" className="pressable text-[13px]" onClick={onClose}>
              Cancel
            </Button>
            <Button
              type="submit"
              size="sm"
              className="pressable text-[13px]"
              disabled={saving || !detail?.changes.length}
            >
              {saving ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : null}
              Record regression
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
