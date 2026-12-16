import { Pencil } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ruleKeepRate, type RuleRow } from "@/lib/use-rules-data";
import { cn } from "@/lib/utils";
import { PathGlobChip, RuleText, SourceBadge } from "./rule-badges";

const HEAD = "h-9 text-[11px] font-medium tracking-wide uppercase";

export interface RulesTableProps {
  rules: readonly RuleRow[];
  /** Optimistic `active` positions keyed by rule id. */
  activeOverrides: Readonly<Record<string, boolean>>;
  emptyLabel: string;
  loading?: boolean;
  onToggle: (rule: RuleRow, active: boolean) => void;
  onEdit: (rule: RuleRow) => void;
}

/**
 * Governed rules: what each says, where it applies, where it came from, and how reviewers responded when it fired
 * (`hits` kept vs `dismissed`, with the keep rate as a hairline meter).
 */
export function RulesTable({ rules, activeOverrides, emptyLabel, loading = false, onToggle, onEdit }: RulesTableProps) {
  return (
    <div className="overflow-hidden rounded-xl border border-border bg-card">
      <Table className="text-[13px]" aria-label="Rules">
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead className={cn(HEAD, "pl-4")}>Rule</TableHead>
            <TableHead className={HEAD}>Source</TableHead>
            <TableHead className={cn(HEAD, "text-right")}>Hits</TableHead>
            <TableHead className={cn(HEAD, "text-right")}>Dismissed</TableHead>
            <TableHead className={HEAD}>Kept</TableHead>
            <TableHead className={HEAD}>Active</TableHead>
            <TableHead className="h-9 pr-4">
              <span className="sr-only">Actions</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {loading ? (
            <TableRow className="hover:bg-transparent">
              <TableCell colSpan={7} className="py-8 text-center text-muted-foreground">
                Loading rules…
              </TableCell>
            </TableRow>
          ) : rules.length === 0 ? (
            <TableRow className="hover:bg-transparent">
              <TableCell colSpan={7} className="py-10 text-center whitespace-normal text-muted-foreground">
                {emptyLabel}
              </TableCell>
            </TableRow>
          ) : (
            rules.map((rule) => {
              const active = activeOverrides[rule.id] ?? rule.status === "active";
              const keep = ruleKeepRate(rule);
              return (
                <TableRow key={rule.id} data-rule-id={rule.id} className={cn(!active && "text-muted-foreground")}>
                  <TableCell className="max-w-[460px] pl-4 whitespace-normal">
                    <p className={cn("leading-snug", active && "text-foreground")}>
                      <RuleText text={rule.rule} />
                    </p>
                    <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-1.5">
                      <PathGlobChip glob={rule.pathGlob} />
                      {rule.repoFullName ? (
                        <span className="font-mono text-[11px] text-muted-foreground">{rule.repoFullName}</span>
                      ) : null}
                    </div>
                  </TableCell>
                  <TableCell>
                    <SourceBadge source={rule.source} />
                  </TableCell>
                  <TableCell className="text-right font-mono text-[12px] tabular-nums" data-stat="hits">
                    {rule.hitCount}
                  </TableCell>
                  <TableCell className="text-right font-mono text-[12px] tabular-nums" data-stat="dismissed">
                    {rule.dismissCount}
                  </TableCell>
                  <TableCell>
                    <KeepRate ratio={keep} />
                  </TableCell>
                  <TableCell>
                    <Switch
                      size="sm"
                      checked={active}
                      aria-label={`Active: ${rule.rule}`}
                      onCheckedChange={(checked) => onToggle(rule, checked)}
                    />
                  </TableCell>
                  <TableCell className="pr-4 text-right">
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      className="pressable size-7 text-muted-foreground hover:text-foreground"
                      aria-label={`Edit rule: ${rule.rule}`}
                      onClick={() => onEdit(rule)}
                    >
                      <Pencil className="size-3.5" aria-hidden="true" />
                    </Button>
                  </TableCell>
                </TableRow>
              );
            })
          )}
        </TableBody>
      </Table>
    </div>
  );
}

function KeepRate({ ratio }: { ratio: number | null }) {
  if (ratio === null) return <span className="font-mono text-[11px] text-muted-foreground">no signal</span>;
  return (
    <span className="inline-flex items-center gap-2">
      <span aria-hidden="true" className="relative h-1 w-10 overflow-hidden rounded-full bg-muted">
        <span
          className="absolute inset-0 origin-left rounded-full bg-foreground/60"
          style={{ transform: `scaleX(${ratio})` }}
        />
      </span>
      <span className="font-mono text-[11px] text-muted-foreground tabular-nums">{Math.round(ratio * 100)}%</span>
    </span>
  );
}
