import { ROUTERPLUS_MODEL } from "@freecorps/prunae-core";
import { makeFunctionReference } from "@freecorps/ember-client";
import { Brain, Check, Cog, ListFilter, LoaderCircle, Pencil, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { toast } from "sonner";
import { SearchableSelect } from "@/components/common/searchable-select";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useSession } from "@/lib/session";
import {
  OPENDESIGN_MULTIPLIERS,
  ROLE_META,
  type EndpointRow,
  type ModelRole,
  type MutationOutcome,
  type ProviderId,
  type ReasoningEffort,
  type RoleAssignment,
} from "@/lib/use-costs-data";
import { cn } from "@/lib/utils";

const NO_ENDPOINT = "__none__";
const HEAD = "h-9 text-[11px] font-medium tracking-wide uppercase";

const LIST_MODELS_REF = makeFunctionReference<
  "action",
  { endpointId: string },
  { models: string[]; source: "remote" | "fallback"; error?: string }
>("endpoints:listModels");

const FALLBACK_MODELS: Readonly<Record<ProviderId, readonly string[]>> = {
  routerplus: [ROUTERPLUS_MODEL],
  opendesign: [
    "deepseek-v4.1-flash",
    "deepseek-v4.1-flash-eco",
    "deepseek-v4.1-flash-1214",
    "deepseek-v4.1-flash-eco-1214",
  ],
  openai: ["gpt-5.2", "gpt-5.2-mini", "o4-mini"],
  anthropic: ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-4-5"],
  "cloudflare-gateway": ["openai/gpt-5.2", "anthropic/claude-sonnet-5-5"],
  "workers-ai": ["@cf/meta/llama-3.3-70b-instruct-fp8-fast"],
  "openai-compatible": [],
};

interface ModelCatalogState {
  loading: boolean;
  models: string[];
  source: "remote" | "fallback";
  error?: string;
}

const REASONING_OPTIONS: readonly { value: ReasoningEffort; label: string }[] = [
  { value: "auto", label: "auto (model preset)" },
  { value: "high", label: "thinking · high" },
  { value: "medium", label: "thinking · medium" },
  { value: "low", label: "thinking · low" },
  { value: "none", label: "off (none)" },
];

export interface ModelRolesProps {
  roles: readonly RoleAssignment[];
  endpoints: readonly EndpointRow[];
  onChange: (role: ModelRole, patch: Partial<Omit<RoleAssignment, "role">>) => Promise<MutationOutcome>;
  /** The stored roles are not known (loading, or the query failed): what is shown are defaults. */
  disabled?: boolean;
}

/**
 * Which endpoint and model each pipeline role runs on. Fetches live `/models` from each connected endpoint and lets
 * the user either pick from the list or switch into a custom model ID input.
 */
export function ModelRoles(props: ModelRolesProps) {
  const { session, client, activeOrg } = useSession();
  const live =
    session?.mode === "live" && client !== null && activeOrg !== null && !activeOrg.id.startsWith("personal_");
  const shard = live ? activeOrg.shard : null;
  return <ModelRolesTable key={shard} {...props} client={client} shard={shard} />;
}

function ModelRolesTable({
  roles,
  endpoints,
  onChange,
  disabled = false,
  client,
  shard,
}: ModelRolesProps & { client: ReturnType<typeof useSession>["client"]; shard: string | null }) {
  const [catalogByEndpoint, setCatalogByEndpoint] = useState<Record<string, ModelCatalogState>>({});

  const activeEndpointIds = useMemo(() => {
    const ids = new Set<string>();
    for (const r of roles) {
      if (r.endpointId && endpoints.some((e) => e.id === r.endpointId && e.enabled)) ids.add(r.endpointId);
    }
    return [...ids];
  }, [roles, endpoints]);

  const fetchModels = useCallback(
    async (endpointId: string, announce = false) => {
      if (!client || !shard) return;
      setCatalogByEndpoint((prev) => ({
        ...prev,
        [endpointId]: {
          loading: true,
          models: prev[endpointId]?.models ?? [],
          source: prev[endpointId]?.source ?? "fallback",
        },
      }));
      try {
        const res = await client.action(LIST_MODELS_REF, { endpointId }, { shard });
        setCatalogByEndpoint((prev) => ({
          ...prev,
          [endpointId]: {
            loading: false,
            models: res.models,
            source: res.source,
            ...(res.error ? { error: res.error } : {}),
          },
        }));
        if (announce) {
          if (res.models.length > 0) {
            toast.success(`Loaded ${res.models.length} models`);
          } else {
            toast.info("Using preset model list", { description: res.error ?? "Endpoint did not return any models." });
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : "Could not list models";
        setCatalogByEndpoint((prev) => ({
          ...prev,
          [endpointId]: { loading: false, models: prev[endpointId]?.models ?? [], source: "fallback", error: message },
        }));
        if (announce) toast.error("Could not list models", { description: message });
      }
    },
    [client, shard],
  );

  // Requests belong to this shard, even when roles change before the response arrives.
  const requestedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!shard) return;
    for (const id of activeEndpointIds) {
      if (requestedRef.current.has(id)) continue;
      requestedRef.current.add(id);
      void fetchModels(id);
    }
  }, [activeEndpointIds, fetchModels, shard]);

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
          {roles.map((assignment) => {
            const endpoint = endpoints.find((e) => e.id === assignment.endpointId);
            const catalog = assignment.endpointId ? catalogByEndpoint[assignment.endpointId] : undefined;
            return (
              <RoleRow
                key={assignment.role}
                assignment={assignment}
                endpoint={endpoint}
                endpoints={endpoints}
                catalog={catalog}
                disabled={disabled}
                canRefresh={Boolean(shard && endpoint?.enabled)}
                onRefresh={() => {
                  if (endpoint) void fetchModels(endpoint.id, true);
                }}
                onChange={onChange}
              />
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}

function RoleRow({
  assignment,
  endpoint,
  endpoints,
  catalog,
  disabled,
  canRefresh,
  onRefresh,
  onChange,
}: {
  assignment: RoleAssignment;
  endpoint: EndpointRow | undefined;
  endpoints: readonly EndpointRow[];
  catalog: ModelCatalogState | undefined;
  disabled: boolean;
  canRefresh: boolean;
  onRefresh: () => void;
  onChange: ModelRolesProps["onChange"];
}) {
  const meta = ROLE_META[assignment.role];
  const [model, setModel] = useState(assignment.model);
  const [syncedModel, setSyncedModel] = useState(assignment.model);
  const [customMode, setCustomMode] = useState(false);

  // Follow outside changes (another tab, defaults resolving) without clobbering an edit in progress.
  if (assignment.model !== syncedModel) {
    setSyncedModel(assignment.model);
    setModel(assignment.model);
  }

  const options = useMemo(() => {
    const merged = new Set<string>();
    for (const m of catalog?.models ?? []) merged.add(m);
    if (merged.size === 0 && endpoint) {
      for (const m of FALLBACK_MODELS[endpoint.provider] ?? []) merged.add(m);
    }
    if (assignment.model) merged.add(assignment.model);
    return [...merged];
  }, [assignment.model, catalog?.models, endpoint]);

  const multiplier = endpoint?.provider === "opendesign" ? OPENDESIGN_MULTIPLIERS[assignment.model] : undefined;

  const save = async (patch: Partial<Omit<RoleAssignment, "role">>, saved: string) => {
    const result = await onChange(assignment.role, patch);
    if (result.ok) toast.success(saved);
    else toast.error(`Couldn't update the ${meta.label} role`, { description: result.error });
  };

  const commitModel = () => {
    const next = model.trim();
    if (next === assignment.model) {
      setCustomMode(false);
      return;
    }
    if (next === "") {
      setModel(assignment.model);
      setCustomMode(false);
      return;
    }
    setCustomMode(false);
    void save({ model: next }, `${meta.label} now runs on ${next}`);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      commitModel();
    } else if (event.key === "Escape") {
      setModel(assignment.model);
      setCustomMode(false);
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
        <SearchableSelect
          value={assignment.endpointId ?? NO_ENDPOINT}
          onValueChange={(value) => {
            const target = endpoints.find((e) => e.id === value);
            void save(
              {
                endpointId: value === NO_ENDPOINT ? null : value,
                ...(target?.provider === "routerplus"
                  ? { model: ROUTERPLUS_MODEL }
                  : endpoint?.provider === "routerplus" && target
                    ? { model: FALLBACK_MODELS[target.provider][0] ?? "" }
                    : {}),
              },
              `${meta.label} routed to ${target?.name ?? "no endpoint"}`,
            );
          }}
          disabled={disabled}
          options={[
            { value: NO_ENDPOINT, label: "No endpoint", className: "text-[12.5px] text-muted-foreground" },
            ...endpoints.map((e) => ({
              value: e.id,
              label: e.name,
              disabled: !e.enabled,
              className: "text-[12.5px]",
            })),
          ]}
          searchLabel="Search endpoints…"
          emptyText="No endpoints match."
          placeholder="No endpoint"
          size="sm"
          className="h-8 w-48 text-[12.5px]"
          aria-label={`${meta.label} endpoint`}
        />
      </TableCell>
      <TableCell>
        <div className="flex items-center gap-1.5">
          {endpoint?.provider === "routerplus" ? (
            <>
              <div>
                <span className="font-mono text-[12px]" title={ROUTERPLUS_MODEL}>
                  DeepSeek V4.1 Flash 1214
                </span>
                {catalog?.error ? <p className="text-[11px] text-destructive">{catalog.error}</p> : null}
              </div>
              {canRefresh ? (
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  disabled={catalog?.loading}
                  aria-label={`Refresh models for ${meta.label}`}
                  onClick={onRefresh}
                >
                  <RefreshCw className="size-3.5" aria-hidden="true" />
                </Button>
              ) : null}
            </>
          ) : customMode || options.length === 0 ? (
            <>
              <Input
                // oxlint-disable-next-line jsx-a11y/no-autofocus -- the user just asked to type the id
                autoFocus={customMode}
                value={model}
                disabled={disabled}
                onChange={(e) => setModel(e.target.value)}
                onBlur={commitModel}
                onKeyDown={onKeyDown}
                spellCheck={false}
                placeholder="provider/model-id"
                aria-label={`${meta.label} model`}
                className="h-8 w-56 font-mono text-[12px]"
              />
              {options.length > 0 ? (
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  className="size-7 text-muted-foreground hover:text-foreground"
                  title="Pick from model list"
                  aria-label={`Pick ${meta.label} model from list`}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    commitModel();
                    setCustomMode(false);
                  }}
                >
                  {model.trim() !== assignment.model ? (
                    <Check className="size-3.5" aria-hidden="true" />
                  ) : (
                    <ListFilter className="size-3.5" aria-hidden="true" />
                  )}
                </Button>
              ) : null}
            </>
          ) : (
            <>
              <SearchableSelect
                value={assignment.model}
                onValueChange={(value) => void save({ model: value }, `${meta.label} now runs on ${value}`)}
                disabled={disabled}
                options={options.map((id) => ({ value: id, label: id, className: "font-mono text-[12px]" }))}
                searchLabel="Search models…"
                emptyText="No models match."
                placeholder="Select model"
                action={{
                  content: (
                    <>
                      <Pencil className="size-3" aria-hidden="true" />
                      Custom model ID…
                    </>
                  ),
                  onSelect: () => setCustomMode(true),
                }}
                size="sm"
                className="h-8 w-56 font-mono text-[12px]"
                contentClassName="w-80"
                aria-label={`${meta.label} model`}
              />
              {canRefresh ? (
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  className="size-7 text-muted-foreground hover:text-foreground"
                  title={
                    catalog?.source === "remote"
                      ? `Refresh models from ${endpoint?.name ?? "endpoint"} (${catalog.models.length} loaded)`
                      : `Load models from ${endpoint?.name ?? "endpoint"}`
                  }
                  aria-label={`Refresh models for ${meta.label}`}
                  disabled={catalog?.loading}
                  onClick={onRefresh}
                >
                  {catalog?.loading ? (
                    <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <RefreshCw className="size-3.5" aria-hidden="true" />
                  )}
                </Button>
              ) : null}
            </>
          )}
        </div>
      </TableCell>
      <TableCell>
        {assignment.role === "mechanical" ? (
          <code
            className="inline-flex h-5 items-center rounded border border-border bg-muted/60 px-1.5 font-mono text-[11px] whitespace-nowrap text-muted-foreground"
            title="Mechanical stages never think"
          >
            reasoning_effort: "none"
          </code>
        ) : (
          <Select
            value={assignment.reasoning}
            disabled={disabled}
            onValueChange={(value) => {
              const next = value as ReasoningEffort;
              void save({ reasoning: next }, `${meta.label} reasoning set to ${next === "none" ? "off" : next}`);
            }}
          >
            <SelectTrigger
              size="sm"
              className={cn(
                "h-7 w-auto min-w-40 gap-2 font-mono text-[11px] whitespace-nowrap",
                assignment.reasoning !== "none" && assignment.reasoning !== "auto"
                  ? "border-ember/35 bg-ember-soft text-foreground"
                  : "text-muted-foreground",
              )}
              aria-label={`${meta.label} reasoning`}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {REASONING_OPTIONS.map((opt) => (
                <SelectItem key={opt.value} value={opt.value} className="font-mono text-[11.5px]">
                  {opt.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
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
