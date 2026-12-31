import { KeyRound, Pencil, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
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
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatUsd, type EndpointRow, type EndpointUsage, type MutationOutcome } from "@/lib/use-costs-data";
import { cn } from "@/lib/utils";

export interface EndpointsTableProps {
  endpoints: readonly EndpointRow[];
  usage: Readonly<Record<string, EndpointUsage>>;
  /** False while the usage is not loaded: the spend then shows as a dash. */
  usageKnown?: boolean;
  loading: boolean;
  emptyLabel: string;
  onEdit: (endpoint: EndpointRow) => void;
  onToggle: (endpointId: string, enabled: boolean) => Promise<MutationOutcome>;
  onRemove: (endpointId: string) => Promise<MutationOutcome>;
  /** Clears a spent-quota mark; without it the mark is shown read-only. */
  onClearExhausted?: (endpointId: string) => Promise<MutationOutcome>;
  /** Clock for the spent-quota mark (tests). */
  now?: number;
}

function clockTime(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

const HEAD = "h-9 text-[11px] font-medium tracking-wide uppercase";

/** Configured LLM endpoints: provider, plan, masked secret, lane split, 7-day spend, on/off, edit and remove. */
export function EndpointsTable({
  endpoints,
  usage,
  usageKnown = true,
  loading,
  emptyLabel,
  onEdit,
  onToggle,
  onRemove,
  onClearExhausted,
  now: fixedNow,
}: EndpointsTableProps) {
  // A minute clock, so a spent-quota mark disappears once it expires.
  const [clock, setClock] = useState(() => Date.now());
  useEffect(() => {
    if (fixedNow !== undefined) return;
    const timer = setInterval(() => setClock(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [fixedNow]);
  const now = fixedNow ?? clock;
  const byId = new Map(endpoints.map((e) => [e.id, e]));
  // Optimistic switch positions until the source of truth catches up (or the call fails and they roll back).
  const [overrides, setOverrides] = useState<Record<string, boolean>>({});
  const [removing, setRemoving] = useState<EndpointRow | null>(null);

  const toggle = async (endpoint: EndpointRow, enabled: boolean) => {
    setOverrides((prev) => ({ ...prev, [endpoint.id]: enabled }));
    const result = await onToggle(endpoint.id, enabled);
    setOverrides((prev) => {
      const rest = { ...prev };
      delete rest[endpoint.id];
      return rest;
    });
    if (result.ok) toast.success(`${endpoint.name} ${enabled ? "enabled" : "disabled"}`);
    else toast.error(`Couldn't update ${endpoint.name}`, { description: result.error });
  };

  const clearExhausted = async (endpoint: EndpointRow) => {
    if (!onClearExhausted) return;
    const result = await onClearExhausted(endpoint.id);
    if (result.ok) toast.success(`${endpoint.name} is back in use`);
    else toast.error(`Couldn't update ${endpoint.name}`, { description: result.error });
  };

  const confirmRemove = async () => {
    if (!removing) return;
    const target = removing;
    setRemoving(null);
    const result = await onRemove(target.id);
    if (result.ok) {
      toast.success(`Removed ${target.name}`, { description: "Repositories using it fall back to the default." });
    } else {
      toast.error(`Couldn't remove ${target.name}`, { description: result.error });
    }
  };

  return (
    <div className="overflow-hidden rounded-xl border border-border bg-card">
      <Table className="text-[13px]" aria-label="LLM endpoints">
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead className={cn(HEAD, "pl-4")}>Endpoint</TableHead>
            <TableHead className={HEAD}>Plan</TableHead>
            <TableHead className={HEAD}>Secret</TableHead>
            <TableHead className={cn(HEAD, "text-right")}>Review / chat</TableHead>
            <TableHead className={cn(HEAD, "text-right")}>7d spend</TableHead>
            <TableHead className={HEAD}>Enabled</TableHead>
            <TableHead className="h-9 pr-4">
              <span className="sr-only">Actions</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {loading ? (
            <TableRow className="hover:bg-transparent">
              <TableCell colSpan={7} className="py-8 text-center text-muted-foreground">
                Loading endpoints…
              </TableCell>
            </TableRow>
          ) : endpoints.length === 0 ? (
            <TableRow className="hover:bg-transparent">
              <TableCell colSpan={7} className="py-10 text-center text-muted-foreground">
                {emptyLabel}
              </TableCell>
            </TableRow>
          ) : (
            endpoints.map((endpoint) => {
              const enabled = overrides[endpoint.id] ?? endpoint.enabled;
              const spentUntil =
                endpoint.exhaustedUntil !== undefined && endpoint.exhaustedUntil > now
                  ? endpoint.exhaustedUntil
                  : undefined;
              const fallback =
                endpoint.fallbackEndpointId !== undefined ? byId.get(endpoint.fallbackEndpointId) : undefined;
              return (
                <TableRow key={endpoint.id} className={cn(!enabled && "text-muted-foreground")}>
                  <TableCell className="max-w-[320px] pl-4">
                    <div className="flex items-center gap-2">
                      <span
                        aria-hidden="true"
                        className={cn(
                          "size-1.5 shrink-0 rounded-full",
                          enabled ? "bg-success" : "bg-muted-foreground/40",
                        )}
                      />
                      <span className={cn("truncate font-medium", enabled && "text-foreground")}>{endpoint.name}</span>
                      <span className="shrink-0 text-[11.5px] text-muted-foreground">{endpoint.providerLabel}</span>
                    </div>
                    <p className="mt-0.5 truncate pl-3.5 font-mono text-[11px] text-muted-foreground">
                      {endpoint.baseUrl}
                    </p>
                    {fallback ? (
                      <p className="mt-0.5 truncate pl-3.5 text-[11.5px] text-muted-foreground">
                        Falls back to <span className="text-foreground">{fallback.name}</span>
                      </p>
                    ) : null}
                    {spentUntil !== undefined ? (
                      <p className="mt-1 flex items-center gap-2 pl-3.5 text-[11.5px]" data-testid="quota-spent">
                        <span className="text-amber-700 dark:text-amber-300">
                          Quota spent until {clockTime(spentUntil)}
                        </span>
                        {onClearExhausted ? (
                          <button
                            type="button"
                            className="pressable text-muted-foreground underline underline-offset-2 hover:text-foreground"
                            onClick={() => void clearExhausted(endpoint)}
                          >
                            Use it now
                          </button>
                        ) : null}
                      </p>
                    ) : null}
                  </TableCell>
                  <TableCell>
                    {endpoint.planLabel ? (
                      <Tag tone="ember">{endpoint.planLabel}</Tag>
                    ) : (
                      <span className="text-[12px] text-muted-foreground">—</span>
                    )}
                  </TableCell>
                  <TableCell>
                    {endpoint.hasSecretRef ? (
                      <span className="inline-flex items-center gap-1 font-mono text-[11.5px] text-muted-foreground">
                        <KeyRound className="size-3" aria-hidden="true" />
                        {endpoint.secretRefHint}
                      </span>
                    ) : (
                      <span className="text-[12px] text-muted-foreground">keyless</span>
                    )}
                  </TableCell>
                  <TableCell className="text-right font-mono text-[12px] tabular-nums">
                    {endpoint.lanes.review}
                    <span className="text-muted-foreground"> / </span>
                    <span className="text-ember">{endpoint.lanes.chat - endpoint.lanes.review}</span>
                  </TableCell>
                  <TableCell className="text-right font-mono text-[12px] tabular-nums">
                    {usageKnown ? formatUsd(usage[endpoint.id]?.sevenDay.estimatedUsd ?? 0) : "—"}
                  </TableCell>
                  <TableCell>
                    <Switch
                      size="sm"
                      checked={enabled}
                      aria-label={`Enable ${endpoint.name}`}
                      onCheckedChange={(checked) => void toggle(endpoint, checked)}
                    />
                  </TableCell>
                  <TableCell className="pr-4 text-right whitespace-nowrap">
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      className="pressable size-7 text-muted-foreground hover:text-foreground"
                      aria-label={`Edit ${endpoint.name}`}
                      onClick={() => onEdit(endpoint)}
                    >
                      <Pencil className="size-3.5" aria-hidden="true" />
                    </Button>
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      className="pressable size-7 text-muted-foreground hover:text-destructive"
                      aria-label={`Remove ${endpoint.name}`}
                      onClick={() => setRemoving(endpoint)}
                    >
                      <Trash2 className="size-3.5" aria-hidden="true" />
                    </Button>
                  </TableCell>
                </TableRow>
              );
            })
          )}
        </TableBody>
      </Table>

      <Dialog open={removing !== null} onOpenChange={(open) => (open ? null : setRemoving(null))}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle className="text-[15px]">Remove {removing?.name}?</DialogTitle>
            <DialogDescription className="text-[12.5px]">
              Repositories routed to it fall back to the default endpoint. Its usage history stays in the ledger.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="ghost" size="sm" className="pressable" onClick={() => setRemoving(null)}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              className="pressable"
              onClick={() => void confirmRemove()}
            >
              Remove endpoint
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
