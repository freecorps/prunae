import { Brain, Cog } from "lucide-react";
import { useState, type KeyboardEvent } from "react";
import { toast } from "sonner";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import {
  OPENDESIGN_MULTIPLIERS,
  ROLE_META,
  type EndpointRow,
  type ModelRole,
  type RoleAssignment,
} from "@/lib/use-costs-data";
import { cn } from "@/lib/utils";

const NO_ENDPOINT = "__none__";
const HEAD = "h-9 text-[11px] font-medium tracking-wide uppercase";

export interface ModelRolesProps {
  roles: readonly RoleAssignment[];
  endpoints: readonly EndpointRow[];
  onChange: (role: ModelRole, patch: Partial<Omit<RoleAssignment, "role">>) => void;
}

/**
 * Which endpoint and model each pipeline role runs on. Judgement roles think; the mechanical role (walkthrough,
 * grouping, summaries) always runs with `reasoning_effort: "none"`, which is what keeps it cheap.
 */
export function ModelRoles({ roles, endpoints, onChange }: ModelRolesProps) {
  return (
    <div className="overflow-hidden rounded-xl border border-border bg-card">
      <Table className="text-[13px]" aria-label="Model roles">
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead className={cn(HEAD, "pl-4")}>Role</TableHead>
            <TableHead className={HEAD}>Endpoint</TableHead>
            <TableHead className={HEAD}>Model</TableHead>
            <TableHead className={HEAD}>Reasoning</TableHead>
            <TableHead className={cn(HEAD, "pr-4 text-right")}>Credits</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {roles.map((assignment) => (
            <RoleRow key={assignment.role} assignment={assignment} endpoints={endpoints} onChange={onChange} />
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

function RoleRow({
  assignment,
  endpoints,
  onChange,
}: {
  assignment: RoleAssignment;
  endpoints: readonly EndpointRow[];
  onChange: ModelRolesProps["onChange"];
}) {
  const meta = ROLE_META[assignment.role];
  const [model, setModel] = useState(assignment.model);
  const [syncedModel, setSyncedModel] = useState(assignment.model);
  // Follow outside changes (another tab, defaults resolving) without clobbering an edit in progress.
  if (assignment.model !== syncedModel) {
    setSyncedModel(assignment.model);
    setModel(assignment.model);
  }

  const endpoint = endpoints.find((e) => e.id === assignment.endpointId);
  const multiplier = endpoint?.provider === "opendesign" ? OPENDESIGN_MULTIPLIERS[assignment.model] : undefined;

  const commitModel = () => {
    const next = model.trim();
    if (next === assignment.model) return;
    if (next === "") {
      setModel(assignment.model);
      return;
    }
    onChange(assignment.role, { model: next });
    toast.success(`${meta.label} now runs on ${next}`);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      commitModel();
    } else if (event.key === "Escape") {
      setModel(assignment.model);
    }
  };

  return (
    <TableRow data-role={assignment.role}>
      <TableCell className="pl-4">
        <div className="flex items-center gap-2">
          {assignment.reasoning === "none" ? (
            <Cog className="size-3.5 text-muted-foreground" aria-hidden="true" />
          ) : (
            <Brain className="size-3.5 text-muted-foreground" aria-hidden="true" />
          )}
          <span className="font-medium">{meta.label}</span>
        </div>
        <p className="mt-0.5 pl-5.5 text-[11.5px] text-muted-foreground">{meta.description}</p>
      </TableCell>
      <TableCell>
        <Select
          value={assignment.endpointId ?? NO_ENDPOINT}
          onValueChange={(value) => {
            onChange(assignment.role, { endpointId: value === NO_ENDPOINT ? null : value });
            const target = endpoints.find((e) => e.id === value);
            toast.success(`${meta.label} routed to ${target?.name ?? "no endpoint"}`);
          }}
        >
          <SelectTrigger size="sm" className="h-8 w-48 text-[12.5px]" aria-label={`${meta.label} endpoint`}>
            <SelectValue placeholder="No endpoint" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={NO_ENDPOINT} className="text-[12.5px] text-muted-foreground">
              No endpoint
            </SelectItem>
            {endpoints.map((e) => (
              <SelectItem key={e.id} value={e.id} className="text-[12.5px]" disabled={!e.enabled}>
                {e.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </TableCell>
      <TableCell>
        <Input
          value={model}
          onChange={(e) => setModel(e.target.value)}
          onBlur={commitModel}
          onKeyDown={onKeyDown}
          spellCheck={false}
          aria-label={`${meta.label} model`}
          className="h-8 w-56 font-mono text-[12px]"
        />
      </TableCell>
      <TableCell>
        {assignment.reasoning === "none" ? (
          <code
            className="inline-flex h-5 items-center rounded border border-border bg-muted/60 px-1.5 font-mono text-[10.5px] whitespace-nowrap text-muted-foreground"
            title="Mechanical stages never think"
          >
            reasoning_effort: "none"
          </code>
        ) : (
          <span className="inline-flex h-5 items-center gap-1 rounded border border-ember/30 bg-ember-soft px-1.5 font-mono text-[10.5px] whitespace-nowrap">
            thinking · {assignment.reasoning}
          </span>
        )}
      </TableCell>
      <TableCell className="pr-4 text-right font-mono text-[12px] tabular-nums">
        {multiplier !== undefined ? (
          `${multiplier.toFixed(2)}×`
        ) : (
          <span className="text-muted-foreground">{endpoint?.provider === "opendesign" ? "1.00×" : "—"}</span>
        )}
      </TableCell>
    </TableRow>
  );
}
