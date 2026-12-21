import { Inbox, Plus } from "lucide-react";
import { AnimatePresence } from "motion/react";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { SearchableSelect } from "@/components/common/searchable-select";
import { SegmentedControl } from "@/components/common/segmented-control";
import { ProposalCard } from "@/components/rules/proposal-card";
import { RuleDialog, type RuleDialogMode } from "@/components/rules/rule-dialog";
import { RulesTable } from "@/components/rules/rules-table";
import { useNow } from "@/components/reviews/use-now";
import { Button } from "@/components/ui/button";
import { useListSearch } from "@/lib/list-search";
import { useReviewsData } from "@/lib/use-reviews-data";
import { useRulesData, type RuleInput, type RuleRow, type RuleSource, type RuleStatus } from "@/lib/use-rules-data";
import { ListSearch } from "@/components/common/list-search";
import { PageHeader } from "@/components/common/page-header";

type StatusFilter = "all" | RuleStatus;
type SourceFilter = "any" | RuleSource;

const STATUS_FILTERS: readonly { id: StatusFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "pending", label: "Pending proposals" },
  { id: "active", label: "Active" },
  { id: "disabled", label: "Disabled" },
];

const SOURCE_FILTERS: readonly { id: SourceFilter; label: string }[] = [
  { id: "any", label: "Any source" },
  { id: "manual", label: "manual" },
  { id: "feedback", label: "feedback" },
  { id: "peer-recall", label: "peer-recall" },
];

interface DialogState {
  open: boolean;
  key: number;
  mode: RuleDialogMode;
  rule?: RuleRow;
}

function excerpt(text: string, max = 72): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * Learned-rules governance: proposals from PR feedback and peer recall wait for a human (approve, edit, reject);
 * active rules show where they apply and how reviewers responded when they fired, and can be switched off.
 */
export function RulesView() {
  const data = useRulesData();
  const { repositories } = useReviewsData();
  const [status, setStatus] = useState<StatusFilter>("all");
  const [source, setSource] = useState<SourceFilter>("any");
  const [repository, setRepository] = useState("all");
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [overrides, setOverrides] = useState<Record<string, boolean>>({});
  const [dialog, setDialog] = useState<DialogState>({ open: false, key: 0, mode: "create" });
  const now = useNow(false);

  const search = useListSearch(data.rules, (rule) => `${rule.rule} ${rule.rationale ?? ""} ${rule.pathGlob ?? ""}`);
  const foundRules = search.visible;
  const sourceRules = useMemo(
    () => (source === "any" ? foundRules : foundRules.filter((rule) => rule.source === source)),
    [foundRules, source],
  );
  const repositoryCounts = useMemo(() => {
    const totals = new Map<string, number>();
    let total = 0;
    for (const rule of sourceRules) {
      if (status !== "all" && rule.status !== status) continue;
      const id = rule.repoId ?? "global";
      totals.set(id, (totals.get(id) ?? 0) + 1);
      total++;
    }
    return totals.set("all", total);
  }, [sourceRules, status]);
  const filteredRules = useMemo(
    () => (repository === "all" ? sourceRules : sourceRules.filter((rule) => (rule.repoId ?? "global") === repository)),
    [sourceRules, repository],
  );
  const counts = useMemo(() => {
    const result: Record<StatusFilter, number> = { all: filteredRules.length, pending: 0, active: 0, disabled: 0 };
    for (const rule of filteredRules) result[rule.status] += 1;
    return result;
  }, [filteredRules]);

  const pending = useMemo(
    () => filteredRules.filter((r) => r.status === "pending").sort((a, b) => b.createdAt - a.createdAt),
    [filteredRules],
  );
  const governed = useMemo(
    () =>
      filteredRules
        .filter((r) => r.status !== "pending" && (status === "all" || r.status === status))
        .sort(
          (a, b) =>
            Number(b.status === "active") - Number(a.status === "active") ||
            b.hitCount - a.hitCount ||
            b.updatedAt - a.updatedAt,
        ),
    [filteredRules, status],
  );

  const showPending = status === "all" || status === "pending";
  const showTable = status !== "pending";

  const withBusy = async (ruleId: string, run: () => Promise<void>) => {
    setBusy((prev) => ({ ...prev, [ruleId]: true }));
    await run();
    setBusy((prev) => {
      const rest = { ...prev };
      delete rest[ruleId];
      return rest;
    });
  };

  const approve = (rule: RuleRow) =>
    withBusy(rule.id, async () => {
      const result = await data.approve(rule.id);
      if (result.ok)
        toast.success("Rule approved", { description: `Active from the next review · ${excerpt(rule.rule)}` });
      else toast.error("Couldn't approve the rule", { description: result.error });
    });

  const reject = (rule: RuleRow) =>
    withBusy(rule.id, async () => {
      const result = await data.reject(rule.id);
      if (result.ok) toast("Proposal rejected", { description: excerpt(rule.rule) });
      else toast.error("Couldn't reject the proposal", { description: result.error });
    });

  const toggle = async (rule: RuleRow, active: boolean) => {
    setOverrides((prev) => ({ ...prev, [rule.id]: active }));
    const result = await data.setActive(rule.id, active);
    setOverrides((prev) => {
      const rest = { ...prev };
      delete rest[rule.id];
      return rest;
    });
    if (result.ok) {
      toast.success(active ? "Rule enabled" : "Rule disabled", {
        description: active ? "Reviews follow it again." : "Reviews ignore it until you switch it back on.",
      });
    } else {
      toast.error("Couldn't update the rule", { description: result.error });
    }
  };

  const openDialog = (mode: RuleDialogMode, rule?: RuleRow) =>
    setDialog((d) => ({ open: true, key: d.key + 1, mode, ...(rule ? { rule } : {}) }));

  const submitDialog = async (input: RuleInput) => {
    const { mode, rule } = dialog;
    if (mode === "approve" && rule) {
      const result = await data.approve(rule.id, input);
      if (result.ok) toast.success("Rule approved with edits", { description: excerpt(input.rule.trim()) });
      return result;
    }
    if (mode === "edit" && rule) {
      const result = await data.update(rule.id, input);
      if (result.ok) toast.success("Rule saved", { description: excerpt(input.rule.trim()) });
      return result;
    }
    const result = await data.create(input);
    if (result.ok) toast.success("Rule created", { description: excerpt(input.rule.trim()) });
    return result;
  };

  const tableEmpty =
    data.rules.length === 0
      ? data.mode === "live"
        ? "No rules yet. Write one, or let feedback on findings propose them."
        : "No rules in this workspace."
      : "No rules match these filters.";

  return (
    <div className="space-y-5">
      <PageHeader
        title="Rules"
        description="Learned and written review rules: approve proposals, scope them, and see how they perform."
        actions={
          <Button
            type="button"
            size="sm"
            className="pressable h-7 shrink-0 gap-1.5 px-2.5 text-[12.5px]"
            onClick={() => openDialog("create")}
          >
            <Plus className="size-3.5" aria-hidden="true" />
            New rule
          </Button>
        }
      />

      {data.error ? (
        <p
          role="alert"
          className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-[12.5px] text-muted-foreground"
        >
          Learned rules are unavailable: {data.error}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        {search.searchable ? (
          <ListSearch
            label="Search rules"
            value={search.query}
            onChange={search.setQuery}
            className="h-7 w-full sm:w-52"
          />
        ) : null}
        <SearchableSelect
          value={repository}
          onValueChange={setRepository}
          options={[
            { id: "all", fullName: "All repositories" },
            { id: "global", fullName: "Global rules only" },
            ...repositories,
          ].map(({ id, fullName }) => ({
            value: id,
            label: fullName,
            className: "text-[12.5px]",
            content: (
              <>
                <span className={id === "all" || id === "global" ? "truncate" : "truncate font-mono text-[12px]"}>
                  {fullName}
                </span>
                <span className="ml-auto shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
                  {repositoryCounts.get(id) ?? 0}
                </span>
              </>
            ),
          }))}
          searchLabel="Search repositories…"
          emptyText="No repositories match."
          size="sm"
          className="max-w-full px-2.5 text-[12.5px] data-[size=sm]:h-7 sm:max-w-60"
          contentClassName="w-80"
          aria-label="Filter rules by repository"
        />
        <SegmentedControl
          label="Filter rules by status"
          layoutId="rules-status-filter"
          value={status}
          onChange={setStatus}
          options={STATUS_FILTERS.map((f) => ({ ...f, count: counts[f.id] }))}
        />
        <span aria-hidden="true" className="mx-1 hidden h-4 w-px bg-border sm:block" />
        <SegmentedControl
          label="Filter rules by source"
          layoutId="rules-source-filter"
          value={source}
          onChange={setSource}
          options={SOURCE_FILTERS}
        />
      </div>

      {showPending ? (
        <section aria-label="Pending proposals" className="space-y-2.5">
          <h2 className="flex items-center gap-2 text-[13px] font-medium">
            Pending proposals
            <span className="font-mono text-[11px] text-muted-foreground tabular-nums">{pending.length}</span>
          </h2>
          {pending.length === 0 ? (
            <div className="flex items-center gap-2 rounded-xl border border-dashed border-border px-4 py-5 text-[12.5px] text-muted-foreground">
              <Inbox className="size-3.5" aria-hidden="true" />
              {search.searching
                ? "No proposals match this search."
                : "No proposals waiting. Feedback on findings and peer recall propose new rules here."}
            </div>
          ) : (
            <ul className="m-0 flex list-none flex-col gap-2 p-0">
              <AnimatePresence initial={false} mode="popLayout">
                {pending.map((rule) => (
                  <ProposalCard
                    key={rule.id}
                    rule={rule}
                    now={now}
                    busy={Boolean(busy[rule.id])}
                    onApprove={() => void approve(rule)}
                    onEdit={() => openDialog("approve", rule)}
                    onReject={() => void reject(rule)}
                  />
                ))}
              </AnimatePresence>
            </ul>
          )}
        </section>
      ) : null}

      {showTable ? (
        <section aria-label="Governed rules" className="space-y-2.5">
          {status === "all" ? <h2 className="text-[13px] font-medium">Rules</h2> : null}
          <RulesTable
            rules={governed}
            activeOverrides={overrides}
            emptyLabel={tableEmpty}
            loading={data.loading}
            onToggle={(rule, active) => void toggle(rule, active)}
            onEdit={(rule) => openDialog("edit", rule)}
          />
        </section>
      ) : null}

      <RuleDialog
        key={dialog.key}
        open={dialog.open}
        onOpenChange={(open) => setDialog((d) => ({ ...d, open }))}
        mode={dialog.mode}
        {...(dialog.rule ? { rule: dialog.rule } : {})}
        repositories={repositories}
        {...(dialog.mode === "create" && repository !== "all" && repository !== "global"
          ? { defaultRepoId: repository }
          : {})}
        onSubmit={submitDialog}
      />
    </div>
  );
}
