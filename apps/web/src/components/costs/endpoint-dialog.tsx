import { routerPlusPlan } from "@freecorps/prunae-core";
import { CalendarDays, KeyRound, LoaderCircle } from "lucide-react";
import { motion } from "motion/react";
import { useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { toast } from "sonner";
import { SearchableSelect } from "@/components/common/searchable-select";
import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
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
import { Switch } from "@/components/ui/switch";
import { PILL_SPRING } from "@/lib/motion";
import {
  defaultHeadroomSlots,
  OPENDESIGN_PLANS,
  providerPlans,
  PROVIDER_PRESETS,
  providerPreset,
  validateBaseUrl,
  validateSecretRef,
  type EndpointInput,
  type EndpointRow,
  type MutationOutcome,
  type PlanId,
  type ProviderId,
} from "@/lib/use-costs-data";
import { cn } from "@/lib/utils";

const MAX_CONCURRENCY = 1000;
const NO_FALLBACK = "none";

interface Draft {
  useForReviews?: boolean;
  provider: ProviderId;
  name: string;
  plan: PlanId;
  /** `YYYY-MM-DD` (UTC) or "". */
  planStartedAt: string;
  baseUrl: string;
  secretRef: string;
  maxConcurrency: string;
  headroomSlots: string;
  enabled: boolean;
  /** Endpoint id, or "" for none. */
  fallbackEndpointId: string;
}

type Field = "name" | "baseUrl" | "secretRef" | "maxConcurrency" | "headroomSlots" | "planStartedAt";
type Errors = Partial<Record<Field, string>>;

function autoName(provider: ProviderId, plan: PlanId): string {
  const preset = providerPreset(provider);
  const selected = providerPlans(provider).find((p) => p.id === plan);
  return selected ? `${preset.label} · ${selected.label}` : preset.label;
}

function toDateInput(ms: number | undefined): string {
  return ms === undefined ? "" : new Date(ms).toISOString().slice(0, 10);
}

function initialDraft(endpoint: EndpointRow | undefined): Draft {
  if (endpoint) {
    return {
      provider: endpoint.provider,
      name: endpoint.name,
      plan: providerPlans(endpoint.provider).find((p) => p.id === endpoint.planId)?.id ?? "go",
      planStartedAt: toDateInput(endpoint.planStartedAt),
      baseUrl: endpoint.baseUrl,
      // The stored reference never reaches the browser: blank keeps it.
      secretRef: "",
      maxConcurrency: String(endpoint.maxConcurrency),
      headroomSlots: String(endpoint.headroomSlots),
      enabled: endpoint.enabled,
      fallbackEndpointId: endpoint.fallbackEndpointId ?? "",
    };
  }
  const plan = OPENDESIGN_PLANS[0];
  return {
    provider: "opendesign",
    name: autoName("opendesign", "go"),
    plan: "go",
    planStartedAt: "",
    baseUrl: providerPreset("opendesign").baseUrl,
    secretRef: providerPreset("opendesign").secretRef,
    maxConcurrency: String(plan?.concurrency ?? 10),
    headroomSlots: String(defaultHeadroomSlots(plan?.concurrency ?? 10)),
    enabled: true,
    fallbackEndpointId: "",
  };
}

/** Checks the draft the way the API will, before any mutation runs. */
function validateDraft(draft: Draft, editing: boolean, now: number): { errors: Errors; input?: EndpointInput } {
  const errors: Errors = {};
  const name = draft.name.trim();
  if (name === "" || name.length > 80) errors.name = "Name the endpoint (1–80 characters).";

  const baseUrlError = validateBaseUrl(draft.baseUrl);
  if (baseUrlError) errors.baseUrl = baseUrlError;

  const secretBlank = draft.secretRef.trim() === "";
  if (!(editing && secretBlank)) {
    const secretError = validateSecretRef(draft.secretRef, { allowEmpty: draft.provider === "openai-compatible" });
    if (secretError) errors.secretRef = secretError;
  }

  const pass = routerPlusPlan(draft.plan);
  const max = Number(draft.maxConcurrency);
  if (pass && max > pass.concurrency) errors.maxConcurrency = `This plan allows up to ${pass.concurrency} slots.`;
  if (!Number.isInteger(max) || max < 1 || max > MAX_CONCURRENCY) {
    errors.maxConcurrency = `Use a whole number from 1 to ${MAX_CONCURRENCY}.`;
  }
  const headroom = Number(draft.headroomSlots);
  if (
    draft.headroomSlots.trim() === "" ||
    !Number.isInteger(headroom) ||
    headroom < 0 ||
    (Number.isInteger(max) && headroom >= max)
  ) {
    errors.headroomSlots = "Keep at least one slot for reviews (0 to cap − 1).";
  }

  let planStartedAt: number | undefined;
  if (providerPlans(draft.provider).length && draft.planStartedAt !== "") {
    planStartedAt = Date.parse(`${draft.planStartedAt}T00:00:00Z`);
    if (!Number.isFinite(planStartedAt)) errors.planStartedAt = "Pick the day your plan started.";
    else if (planStartedAt > now) errors.planStartedAt = "The plan start can't be in the future.";
  }

  if (Object.keys(errors).length > 0) return { errors };
  return {
    errors,
    input: {
      name,
      provider: draft.provider,
      ...(secretBlank && editing ? {} : { secretRef: draft.secretRef.trim() }),
      baseUrl: draft.baseUrl.trim(),
      ...(providerPlans(draft.provider).length ? { planId: draft.plan } : {}),
      ...(pass && !editing && draft.useForReviews && draft.enabled ? { useForReviews: true } : {}),
      ...(planStartedAt !== undefined && Number.isFinite(planStartedAt) ? { planStartedAt } : {}),
      maxConcurrency: max,
      headroomSlots: headroom,
      enabled: draft.enabled,
      ...(draft.fallbackEndpointId !== "" ? { fallbackEndpointId: draft.fallbackEndpointId } : {}),
    },
  };
}

export interface EndpointDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The endpoint being edited; absent to add one. */
  endpoint?: EndpointRow;
  /** Every configured endpoint, for the fallback choice (the edited one is left out). */
  endpoints?: readonly EndpointRow[];
  onSubmit: (input: EndpointInput) => Promise<MutationOutcome>;
}

/** Add or edit an LLM endpoint. Mount it with a `key` per endpoint so each opening starts from fresh state. */
export function EndpointDialog({ open, onOpenChange, endpoint, endpoints = [], onSubmit }: EndpointDialogProps) {
  const id = useId();
  const editing = endpoint !== undefined;
  const [draft, setDraft] = useState<Draft>(() => initialDraft(endpoint));
  const [errors, setErrors] = useState<Errors>({});
  const [saving, setSaving] = useState(false);
  // Fields the user typed into stop following the presets.
  const touched = useRef<Set<"name" | "headroomSlots">>(new Set(editing ? ["name"] : []));
  const formRef = useRef<HTMLFormElement>(null);

  const update = (patch: Partial<Draft>) => {
    setDraft((d) => ({ ...d, ...patch }));
    setErrors((prev) => {
      const next = { ...prev };
      for (const key of Object.keys(patch)) delete next[key as Field];
      return next;
    });
  };

  const withCap = (cap: number): Partial<Draft> => ({
    maxConcurrency: String(cap),
    ...(touched.current.has("headroomSlots") ? {} : { headroomSlots: String(defaultHeadroomSlots(cap)) }),
  });

  const chooseProvider = (provider: ProviderId) => {
    const preset = providerPreset(provider);
    if (draft.provider === provider) return;
    const first = providerPlans(provider)[0];
    const plan = first?.id ?? "go";
    const cap = first?.concurrency ?? preset.defaultConcurrency;
    update({
      provider,
      baseUrl: preset.baseUrl,
      plan,
      planStartedAt: "",
      secretRef: preset.secretRef,
      useForReviews: false,
      ...(touched.current.has("name") ? {} : { name: autoName(provider, plan) }),
      ...withCap(cap),
    });
  };

  const choosePlan = (plan: PlanId) => {
    update({
      plan,
      ...(touched.current.has("name") ? {} : { name: autoName(draft.provider, plan) }),
      ...withCap(providerPlans(draft.provider).find((p) => p.id === plan)?.concurrency ?? 10),
    });
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const { errors: found, input } = validateDraft(draft, editing, Date.now());
    if (!input) {
      setErrors(found);
      const first = Object.keys(found)[0];
      formRef.current?.querySelector<HTMLElement>(`[data-field="${first}"]`)?.focus();
      toast.error("Check the highlighted fields", { description: Object.values(found)[0] });
      return;
    }
    setSaving(true);
    const result = await onSubmit(input);
    setSaving(false);
    if (result.ok) {
      toast.success(editing ? `Saved ${input.name}` : `Added ${input.name}`, {
        description: `${input.maxConcurrency - input.headroomSlots} review slots, ${input.headroomSlots} reserved for chat.`,
      });
      onOpenChange(false);
    } else {
      toast.error(editing ? "Couldn't save the endpoint" : "Couldn't add the endpoint", { description: result.error });
    }
  };

  const plans = providerPlans(draft.provider);
  const pass = routerPlusPlan(draft.plan);
  const cap = Number(draft.maxConcurrency);
  const headroom = Number(draft.headroomSlots);
  const lanesValid = Number.isInteger(cap) && Number.isInteger(headroom) && headroom >= 0 && headroom < cap;
  const fallbackChoices = endpoints.filter((e) => e.id !== endpoint?.id);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[88svh] gap-0 overflow-y-auto p-0 sm:max-w-xl">
        <form ref={formRef} onSubmit={(e) => void submit(e)} noValidate>
          <DialogHeader className="border-b border-border px-5 py-4">
            <DialogTitle className="text-[15px] tracking-tight">
              {editing ? "Edit endpoint" : "Add endpoint"}
            </DialogTitle>
            <DialogDescription className="text-[12.5px]">
              Prunae calls your own endpoint. The key stays in a Worker secret; Prunae only stores its name.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-5 px-5 py-4">
            <fieldset>
              <legend className="mb-2 text-[12px] font-medium text-muted-foreground">Provider</legend>
              <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
                {PROVIDER_PRESETS.filter(
                  (preset) => !endpoint || (preset.id === "routerplus") === (endpoint.provider === "routerplus"),
                ).map((preset) => {
                  const selected = preset.id === draft.provider;
                  return (
                    <ChoiceCard
                      key={preset.id}
                      name={`${id}-provider`}
                      checked={selected}
                      onSelect={() => chooseProvider(preset.id)}
                      label={preset.label}
                      className={cn(
                        "flex flex-col items-start gap-0.5 rounded-lg border px-2.5 py-2",
                        selected ? "border-ember/50 bg-ember-soft" : "border-border hover:border-foreground/20",
                      )}
                    >
                      <span className="text-[12.5px] font-medium">{preset.label}</span>
                      <span className="text-[11px] leading-snug text-muted-foreground">{preset.hint}</span>
                    </ChoiceCard>
                  );
                })}
              </div>
              {editing ? (
                <p className="mt-2 text-[12px] text-muted-foreground">
                  Add a separate endpoint to switch to or from RouterPlus and keep billing history separate.
                </p>
              ) : null}
            </fieldset>

            {plans.length ? (
              <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_160px]">
                <fieldset>
                  <legend className="mb-2 text-[12px] font-medium text-muted-foreground">Plan</legend>
                  <div className={cn("grid gap-1", pass ? "grid-cols-3" : "grid-cols-4")}>
                    {plans.map((plan) => {
                      const selected = plan.id === draft.plan;
                      return (
                        <ChoiceCard
                          key={plan.id}
                          name={`${id}-plan`}
                          checked={selected}
                          onSelect={() => choosePlan(plan.id)}
                          label={plan.label}
                          className="flex flex-col items-center rounded-md border border-border py-1.5"
                        >
                          {selected ? (
                            <motion.span
                              layoutId={`${id}-plan-indicator`}
                              aria-hidden="true"
                              className="absolute -inset-px rounded-md border border-ember bg-ember-soft"
                              transition={PILL_SPRING}
                            />
                          ) : null}
                          <span className="relative text-[12.5px] font-medium">{plan.label}</span>
                          <span className="relative font-mono text-[11px] text-muted-foreground tabular-nums">
                            {plan.concurrency} slots
                          </span>
                        </ChoiceCard>
                      );
                    })}
                  </div>
                </fieldset>
                <FormField id={`${id}-start`} label="Plan started" error={errors.planStartedAt}>
                  <PlanStartPicker
                    id={`${id}-start`}
                    value={draft.planStartedAt}
                    invalid={Boolean(errors.planStartedAt)}
                    onChange={(value) => update({ planStartedAt: value })}
                  />
                </FormField>
              </div>
            ) : null}

            {pass ? (
              <div className="space-y-2 text-[12px] text-muted-foreground">
                <p className="font-mono tabular-nums">
                  ${pass.price}/mo · ${pass.monthlyUsd} usage · {pass.rpm} RPM · {pass.tpm / 1_000_000}M TPM
                </p>
                <p>
                  DeepSeek V4.1 Flash 1214 only. Enter your subscription date to track renewals. RouterPlus can draw on
                  prepaid credit when the allowance runs out.
                </p>
                {!editing && draft.enabled ? (
                  <Label className="flex items-center gap-2 text-[12.5px] text-foreground">
                    <Switch
                      checked={draft.useForReviews ?? false}
                      onCheckedChange={(useForReviews) => update({ useForReviews })}
                    />
                    Use for organization reviews and verification
                  </Label>
                ) : null}
              </div>
            ) : null}

            <div className="grid gap-3 sm:grid-cols-2">
              <FormField id={`${id}-name`} label="Name" error={errors.name}>
                <Input
                  id={`${id}-name`}
                  data-field="name"
                  value={draft.name}
                  onChange={(e) => {
                    touched.current.add("name");
                    update({ name: e.target.value });
                  }}
                  aria-invalid={errors.name ? true : undefined}
                  className="h-9 text-[13px]"
                />
              </FormField>
              <FormField
                id={`${id}-secret`}
                label="Secret name"
                error={errors.secretRef}
                hint={
                  editing && endpoint?.hasSecretRef
                    ? `Current: ${endpoint.secretRefHint}. Leave blank to keep it.`
                    : pass
                      ? "Store your API key in Cloudflare Worker secrets under this name."
                      : "Worker env var holding the key: *_API_KEY, *_KEY or *_TOKEN."
                }
              >
                <div className="relative">
                  <KeyRound
                    className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <Input
                    id={`${id}-secret`}
                    data-field="secretRef"
                    value={draft.secretRef}
                    placeholder={providerPreset(draft.provider).secretRef}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(e) => {
                      update({ secretRef: e.target.value });
                    }}
                    aria-invalid={errors.secretRef ? true : undefined}
                    className="h-9 pl-8 font-mono text-[12.5px]"
                  />
                </div>
              </FormField>
            </div>

            <FormField id={`${id}-base`} label="Base URL" error={errors.baseUrl}>
              <Input
                id={`${id}-base`}
                data-field="baseUrl"
                readOnly={Boolean(pass)}
                value={draft.baseUrl}
                placeholder="https://llm.example.com/v1"
                spellCheck={false}
                onChange={(e) => update({ baseUrl: e.target.value })}
                aria-invalid={errors.baseUrl ? true : undefined}
                className="h-9 font-mono text-[12.5px]"
              />
            </FormField>

            <div className="grid gap-3 sm:grid-cols-[1fr_1fr_auto]">
              <FormField id={`${id}-cap`} label="Concurrency cap" error={errors.maxConcurrency}>
                <Input
                  id={`${id}-cap`}
                  data-field="maxConcurrency"
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={pass?.concurrency ?? MAX_CONCURRENCY}
                  value={draft.maxConcurrency}
                  onChange={(e) => update({ maxConcurrency: e.target.value })}
                  aria-invalid={errors.maxConcurrency ? true : undefined}
                  className="h-9 font-mono text-[12.5px] tabular-nums"
                />
              </FormField>
              <FormField id={`${id}-headroom`} label="Chat headroom" error={errors.headroomSlots}>
                <Input
                  id={`${id}-headroom`}
                  data-field="headroomSlots"
                  type="number"
                  inputMode="numeric"
                  min={0}
                  value={draft.headroomSlots}
                  onChange={(e) => {
                    touched.current.add("headroomSlots");
                    update({ headroomSlots: e.target.value });
                  }}
                  aria-invalid={errors.headroomSlots ? true : undefined}
                  className="h-9 font-mono text-[12.5px] tabular-nums"
                />
              </FormField>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={`${id}-enabled`} className="text-[12px] text-muted-foreground">
                  Enabled
                </Label>
                <div className="flex h-9 items-center">
                  <Switch
                    id={`${id}-enabled`}
                    checked={draft.enabled}
                    onCheckedChange={(enabled) => update({ enabled })}
                  />
                </div>
              </div>
            </div>
            <p className="text-[12px] text-muted-foreground" aria-live="polite" data-testid="lane-preview">
              {lanesValid ? (
                <>
                  <span className="font-mono text-foreground tabular-nums">{cap - headroom}</span> review slots ·{" "}
                  <span className="font-mono text-foreground tabular-nums">{headroom}</span> reserved for{" "}
                  <span className="font-mono">@prunae</span> chat
                </>
              ) : (
                "Set a cap and headroom to see how slots split."
              )}
            </p>

            <FormField
              id={`${id}-fallback`}
              label="Fallback endpoint"
              hint={
                fallbackChoices.find((e) => e.id === draft.fallbackEndpointId)?.enabled === false
                  ? "That endpoint is disabled, so Prunae skips it until you enable it again."
                  : "Used when quota runs out. RouterPlus uses its Pass model. Other endpoints must support the requested model."
              }
            >
              <SearchableSelect
                id={`${id}-fallback`}
                value={draft.fallbackEndpointId === "" ? NO_FALLBACK : draft.fallbackEndpointId}
                onValueChange={(value) => update({ fallbackEndpointId: value === NO_FALLBACK ? "" : value })}
                options={[
                  { value: NO_FALLBACK, label: "None", className: "text-[12.5px] text-muted-foreground" },
                  ...fallbackChoices.map((e) => ({
                    value: e.id,
                    label: e.name,
                    disabled: !e.enabled,
                    className: "text-[12.5px]",
                  })),
                ]}
                searchLabel="Search endpoints…"
                emptyText="No endpoints match."
                placeholder="None"
                size="sm"
                className="h-9 w-full text-[12.5px]"
                aria-label="Fallback endpoint"
              />
            </FormField>
          </div>

          <DialogFooter className="border-t border-border px-5 py-3">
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
              {editing ? "Save endpoint" : "Add endpoint"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function FormField({
  id,
  label,
  error,
  hint,
  children,
}: {
  id: string;
  label: string;
  error?: string | undefined;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <Label htmlFor={id} className="text-[12px] text-muted-foreground">
        {label}
      </Label>
      {children}
      {error ? (
        <p role="alert" className="text-[11.5px] leading-snug text-destructive">
          {error}
        </p>
      ) : hint ? (
        <p className="text-[11.5px] leading-snug text-muted-foreground">{hint}</p>
      ) : null}
    </div>
  );
}

/** A selectable card backed by a native (visually hidden) radio: arrow keys, focus and forms work for free. */
function ChoiceCard({
  name,
  checked,
  onSelect,
  label,
  className,
  children,
}: {
  name: string;
  checked: boolean;
  onSelect: () => void;
  label: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <label
      className={cn(
        "pressable relative cursor-pointer text-left transition-colors duration-150 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring/50",
        className,
      )}
    >
      <input type="radio" name={name} checked={checked} onChange={onSelect} aria-label={label} className="sr-only" />
      {children}
    </label>
  );
}

/** `YYYY-MM-DD` (UTC day) ↔ a local `Date` at that calendar day, so the picker never shifts a day across zones. */
function parseDay(value: string): Date | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return undefined;
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
}

function formatDay(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

const DAY_LABEL = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric" });

/** Plan start day: a button showing the chosen day that opens a calendar (no native date input chrome). */
function PlanStartPicker({
  id,
  value,
  invalid,
  onChange,
}: {
  id: string;
  value: string;
  invalid: boolean;
  onChange: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [today] = useState(() => new Date());
  const selected = parseDay(value);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          id={id}
          type="button"
          variant="outline"
          data-field="planStartedAt"
          aria-invalid={invalid ? true : undefined}
          className={cn(
            "h-9 w-full justify-start gap-2 px-3 text-[13px] font-normal",
            !selected && "text-muted-foreground",
          )}
        >
          <CalendarDays className="size-3.5 text-muted-foreground" aria-hidden="true" />
          {selected ? DAY_LABEL.format(selected) : "Pick a day"}
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-auto p-0" align="start">
        <Calendar
          mode="single"
          selected={selected}
          defaultMonth={selected}
          disabled={{ after: today }}
          onSelect={(date) => {
            onChange(date ? formatDay(date) : "");
            setOpen(false);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}
