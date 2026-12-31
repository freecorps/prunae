import {
  ArrowRight,
  Check,
  CircleCheck,
  ExternalLink,
  Github,
  KeyRound,
  LoaderCircle,
  PlugZap,
  RotateCcw,
} from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useId, useMemo, useState, type ReactNode } from "react";
import { ListSearch } from "@/components/common/list-search";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import type { AuthMode } from "@/lib/session";
import { useListSearch } from "@/lib/list-search";
import { EASE_IN_OUT, EASE_OUT, PILL_SPRING } from "@/lib/motion";
import { defaultHeadroomSlots, PASS_PLANS, validateSecretRef } from "@/lib/use-costs-data";
import { cn } from "@/lib/utils";
import { GITHUB_APP_INSTALL_URL } from "@/lib/views";
import {
  formatMultiplier,
  OPENDESIGN_MODELS,
  OPENDESIGN_PLANS,
  PROVIDERS,
  planById,
  providerById,
  type PlanOption,
  type ProviderId,
} from "./llm-presets";
import { PREVIEW_REPOS, type OnboardingRepo } from "./preview-repos";

/* -------------------------------------------------------------------------------------------------------------------
 * Types & defaults
 * ----------------------------------------------------------------------------------------------------------------- */

export type InstallStatus = "not-installed" | "waiting" | "verifying" | "installed";
export type ConnectionStatus = "idle" | "testing" | "ok" | "error";

export interface LlmEndpointDraft {
  provider: ProviderId;
  plan: PlanOption["id"];
  model: string;
  baseUrl: string;
  apiKey: string;
  useForReviews?: boolean;
}

export interface ConnectionResult {
  ok: boolean;
  latencyMs?: number;
  message?: string;
}

export interface OnboardingResult {
  endpoint: Omit<LlmEndpointDraft, "apiKey"> & { secretRef?: string };
  /** The user picked the plan here. Otherwise it is only the form's starting value, which may differ from the saved one. */
  planPicked?: boolean;
  repositories: string[];
}

export interface OnboardingWizardProps {
  mode?: AuthMode;
  repositories?: readonly OnboardingRepo[];
  /** The endpoint and model reviews already run on, when Setup is opened again. */
  initialEndpoint?: Pick<LlmEndpointDraft, "provider" | "plan" | "model" | "baseUrl">;
  /** True when the active org already has the GitHub App installed (e.g. synced repos). */
  alreadyInstalled?: boolean;
  /** Checks whether the GitHub App is installed for the active org. */
  verifyInstallation?: () => Promise<boolean>;
  /** Sends a tiny completion to the endpoint. */
  testConnection?: (endpoint: LlmEndpointDraft) => Promise<ConnectionResult>;
  onComplete?: (result: OnboardingResult) => void | Promise<boolean | void>;
  /** Shows a "Skip setup" link under the checklist. */
  onSkip?: () => void;
  className?: string;
}

const STEPS = [
  { id: "github", title: "Install GitHub App", pending: "Grant @prunae access to the repositories it should review." },
  { id: "llm", title: "Connect an LLM", pending: "Pick the endpoint and model Prunae calls on your behalf." },
  { id: "repos", title: "Enable auto-review", pending: "Choose which repositories get a review on every push." },
] as const;

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function defaultVerify(mode: AuthMode): () => Promise<boolean> {
  return async () => {
    if (mode === "preview") {
      await wait(450);
      return true;
    }
    // GitHub redirects back to the app's setup URL with `installation_id` once the app is installed.
    return typeof window !== "undefined" && new URLSearchParams(window.location.search).has("installation_id");
  };
}

function defaultTest(mode: AuthMode): (endpoint: LlmEndpointDraft) => Promise<ConnectionResult> {
  return async () => {
    if (mode === "preview") {
      await wait(520);
      return { ok: true, latencyMs: 184 };
    }
    return { ok: true, message: "Saved. The API verifies the key on its first call." };
  };
}

/* -------------------------------------------------------------------------------------------------------------------
 * Checklist
 * ----------------------------------------------------------------------------------------------------------------- */

/**
 * First-run checklist: install the GitHub App, connect an LLM endpoint, pick repositories. One vertical list: steps
 * already passed collapse to a summary line with Edit, the current one expands inline, later ones stay dimmed. The
 * progress rail fills with `scaleX` and the expanding body fades in (both compositor-only).
 */
export function OnboardingWizard({
  mode = "preview",
  repositories,
  initialEndpoint,
  alreadyInstalled = false,
  verifyInstallation,
  testConnection,
  onComplete,
  onSkip,
  className,
}: OnboardingWizardProps) {
  // An org that already has the app installed starts on the LLM step, with GitHub collapsed as done.
  const [step, setStep] = useState(alreadyInstalled ? 1 : 0);
  const [passed, setPassed] = useState<readonly boolean[]>(() =>
    STEPS.map((_, index) => alreadyInstalled && index === 0),
  );
  const [done, setDone] = useState(false);
  const [saving, setSaving] = useState(false);
  const [install, setInstall] = useState<InstallStatus>(alreadyInstalled ? "installed" : "not-installed");
  const effectiveInstall: InstallStatus = alreadyInstalled ? "installed" : install;
  const [installHint, setInstallHint] = useState<string | null>(null);
  const [endpoint, setEndpoint] = useState<LlmEndpointDraft>(() => ({
    provider: "opendesign",
    plan: "plus",
    model: providerById("opendesign").defaultModel,
    baseUrl: providerById("opendesign").baseUrl,
    ...initialEndpoint,
    apiKey: mode === "live" ? providerById(initialEndpoint?.provider ?? "opendesign").defaultSecretRef : "",
  }));
  const [planPicked, setPlanPicked] = useState(false);
  const [connection, setConnection] = useState<{ status: ConnectionStatus; result?: ConnectionResult }>({
    status: "idle",
  });
  const repos = useMemo(() => repositories ?? (mode === "preview" ? PREVIEW_REPOS : []), [repositories, mode]);
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  // Starts from the saved settings. The first two repositories are only a suggestion while none has auto-review.
  const enabled = useMemo<Record<string, boolean>>(() => {
    const saved = repos.filter((r) => r.autoReview);
    const initial = saved.length > 0 ? saved : repos.slice(0, 2);
    return { ...Object.fromEntries(initial.map((r) => [r.id, true])), ...toggled };
  }, [repos, toggled]);

  const verify = verifyInstallation ?? defaultVerify(mode);
  const test = testConnection ?? defaultTest(mode);

  /** Marks the current step passed and opens the next one still open (or the next in order). */
  const advance = () => {
    const next = passed.map((value, index) => value || index === step);
    setPassed(next);
    const open = next.findIndex((value, index) => !value && index > step);
    const fallback = next.findIndex((value) => !value);
    setStep(open >= 0 ? open : fallback >= 0 ? fallback : Math.min(step + 1, STEPS.length - 1));
  };

  const onInstall = () => {
    window.open(GITHUB_APP_INSTALL_URL, "_blank", "noopener,noreferrer");
    setInstall("waiting");
    setInstallHint(null);
  };

  const onVerify = async () => {
    setInstall("verifying");
    setInstallHint(null);
    const installed = await verify().catch(() => false);
    setInstall(installed ? "installed" : "waiting");
    if (!installed) setInstallHint("Not detected yet. Finish the install on GitHub, then check again.");
  };

  const updateEndpoint = (patch: Partial<LlmEndpointDraft>) => {
    setEndpoint((prev) => ({ ...prev, ...patch }));
    setConnection({ status: "idle" });
  };

  const selectProvider = (provider: ProviderId) => {
    const preset = providerById(provider);
    // RouterPlus has its own plans: switching to or from it starts over on a default one.
    if ((provider === "routerplus") !== (endpoint.provider === "routerplus")) setPlanPicked(false);
    updateEndpoint({
      provider,
      ...(provider === "routerplus" && endpoint.provider !== "routerplus"
        ? { plan: "pass" as const }
        : endpoint.provider === "routerplus" && provider !== "routerplus"
          ? { plan: "go" as const }
          : {}),
      model: preset.defaultModel,
      baseUrl: preset.baseUrl,
      ...(mode === "live" ? { apiKey: preset.defaultSecretRef } : {}),
    });
  };

  const onTest = async () => {
    setConnection({ status: "testing" });
    const result = await test(endpoint).catch((): ConnectionResult => ({ ok: false, message: "Connection failed." }));
    setConnection({ status: result.ok ? "ok" : "error", result });
  };

  const enabledCount = repos.filter((r) => enabled[r.id]).length;

  const finish = async () => {
    const { apiKey, useForReviews, ...publicEndpoint } = endpoint;
    const routing = endpoint.provider === "routerplus" ? { useForReviews: useForReviews ?? true } : {};
    const payload: OnboardingResult = {
      endpoint: mode === "live" ? { ...publicEndpoint, ...routing, secretRef: apiKey.trim() } : publicEndpoint,
      ...(planPicked ? { planPicked } : {}),
      repositories: repos.filter((r) => enabled[r.id]).map((r) => r.fullName),
    };
    setSaving(true);
    try {
      const ok = await onComplete?.(payload);
      if (ok === false) return;
      setPassed(STEPS.map(() => true));
      setDone(true);
    } finally {
      setSaving(false);
    }
  };

  const restart = () => {
    setDone(false);
    setPassed(STEPS.map((_, index) => effectiveInstall === "installed" && index === 0));
    setStep(effectiveInstall === "installed" ? 1 : 0);
  };

  const secretError = mode === "live" ? validateSecretRef(endpoint.apiKey.trim()) : null;
  const canContinue =
    step === 0
      ? effectiveInstall === "installed"
      : step === 1
        ? mode === "live"
          ? secretError === null
          : endpoint.apiKey.trim().length > 0
        : true;
  // Skipping the GitHub step moves past it without completing it: it stays out of the count until the app is in.
  const isSkipped = (index: number) => index === 0 && passed[0] === true && effectiveInstall !== "installed";
  const completeCount = done ? STEPS.length : passed.filter((value, index) => value && !isSkipped(index)).length;
  const preset = providerById(endpoint.provider);
  const summaries = [
    effectiveInstall === "installed" ? "@prunae installed on GitHub" : "Skipped · install it later",
    endpoint.provider === "opendesign" || endpoint.provider === "routerplus"
      ? `${preset.label} · ${planById(endpoint.plan).label} · ${endpoint.model}`
      : `${preset.label} · ${endpoint.model}`,
    `${enabledCount} of ${repos.length} ${repos.length === 1 ? "repository" : "repositories"}`,
  ];

  const body = (index: number) =>
    index === 0 ? (
      <GithubStep status={effectiveInstall} hint={installHint} onInstall={onInstall} onVerify={() => void onVerify()} />
    ) : index === 1 ? (
      <LlmStep
        mode={mode}
        secretError={secretError}
        endpoint={endpoint}
        connection={connection}
        onProvider={selectProvider}
        onChange={(patch) => {
          if (patch.plan !== undefined) setPlanPicked(true);
          updateEndpoint(patch);
        }}
        onTest={() => void onTest()}
      />
    ) : (
      <ReposStep
        repos={repos}
        enabled={enabled}
        onToggle={(id, value) => setToggled((prev) => ({ ...prev, [id]: value }))}
        onToggleAll={(ids, value) =>
          setToggled((prev) => ({ ...prev, ...Object.fromEntries(ids.map((repoId) => [repoId, value])) }))
        }
      />
    );

  return (
    <section aria-labelledby="onboarding-title" className={cn("mx-auto w-full max-w-[640px]", className)}>
      <header className="mb-4 flex items-end justify-between gap-4 px-1">
        <div className="space-y-1">
          <h2 id="onboarding-title" className="text-[15px] font-semibold tracking-tight">
            Set up Prunae
          </h2>
          <p className="text-[12px] text-muted-foreground">
            Three steps, about five minutes. You can change any of it later.
          </p>
        </div>
        <span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
          {completeCount}/{STEPS.length} complete
        </span>
      </header>
      <div className="relative mb-3 h-0.5 overflow-hidden rounded-full bg-border" aria-hidden="true">
        <motion.div
          className="absolute inset-0 origin-left rounded-full bg-ember"
          initial={false}
          animate={{ scaleX: completeCount / STEPS.length }}
          transition={{ duration: 0.3, ease: EASE_IN_OUT }}
        />
      </div>

      <ol
        aria-label="Setup steps"
        className="overflow-hidden rounded-xl border border-border bg-card text-card-foreground"
      >
        {STEPS.map((s, index) => {
          const current = !done && index === step;
          const skipped = !done && !current && isSkipped(index);
          const complete = done || (passed[index] === true && !current && !skipped);
          return (
            <li
              key={s.id}
              aria-current={current ? "step" : undefined}
              className={cn("border-border not-last:border-b", !current && !complete && !skipped && "opacity-55")}
            >
              {current ? (
                <div className="flex gap-3 p-4 sm:p-5">
                  <StepDot index={index} complete={false} current />
                  <motion.div
                    key={s.id}
                    initial={{ opacity: 0, y: 4 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.2, ease: EASE_OUT }}
                    className="min-w-0 flex-1"
                  >
                    {body(index)}
                    <div className="mt-5 flex flex-wrap items-center justify-end gap-2">
                      {index === 0 && effectiveInstall !== "installed" ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="pressable text-[13px] text-muted-foreground"
                          onClick={advance}
                        >
                          Skip for now
                        </Button>
                      ) : null}
                      {index < STEPS.length - 1 ? (
                        <Button
                          type="button"
                          size="sm"
                          className="pressable text-[13px] disabled:bg-muted disabled:text-muted-foreground disabled:opacity-100"
                          onClick={advance}
                          disabled={!canContinue}
                        >
                          Continue
                          <ArrowRight />
                        </Button>
                      ) : (
                        <Button
                          type="button"
                          size="sm"
                          className="pressable text-[13px]"
                          disabled={saving}
                          onClick={() => void finish()}
                        >
                          {saving ? <LoaderCircle className="animate-spin" /> : null}
                          {enabledCount > 0
                            ? `Enable auto-review on ${enabledCount} ${enabledCount === 1 ? "repository" : "repositories"}`
                            : "Finish setup"}
                        </Button>
                      )}
                    </div>
                  </motion.div>
                </div>
              ) : (
                <div className="flex min-h-12 items-center gap-3 px-4 py-2.5 sm:px-5">
                  <StepDot index={index} complete={complete} current={false} />
                  <div className="min-w-0 flex-1 sm:flex sm:items-baseline sm:gap-3">
                    <p className="shrink-0 text-[13px] font-medium">{s.title}</p>
                    <p className="truncate text-[12px] text-muted-foreground">
                      {complete || skipped ? summaries[index] : s.pending}
                    </p>
                  </div>
                  {(complete || skipped) && !done ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={`${skipped ? "Resume" : "Edit"} ${s.title}`}
                      className="pressable h-7 shrink-0 px-2 text-[12px] text-muted-foreground"
                      onClick={() => setStep(index)}
                    >
                      {skipped ? "Resume" : "Edit"}
                    </Button>
                  ) : null}
                </div>
              )}
            </li>
          );
        })}
      </ol>

      {done ? <DoneStep count={enabledCount} onRestart={restart} /> : null}

      {onSkip && !done ? (
        <div className="mt-4 text-center">
          <button
            type="button"
            onClick={onSkip}
            className="rounded-sm text-[12px] text-muted-foreground underline-offset-4 outline-none transition-colors duration-150 hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            Skip setup
          </button>
        </div>
      ) : null}
    </section>
  );
}

/* -------------------------------------------------------------------------------------------------------------------
 * Pieces
 * ----------------------------------------------------------------------------------------------------------------- */

function StepDot({ index, complete, current }: { index: number; complete: boolean; current: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "relative mt-px inline-flex size-[18px] shrink-0 items-center justify-center rounded-full border font-mono text-[10px] tabular-nums transition-colors duration-200",
        complete
          ? "border-ember bg-ember text-background"
          : current
            ? "border-ember text-ember"
            : "border-border text-muted-foreground",
      )}
    >
      <AnimatePresence initial={false} mode="popLayout">
        {complete ? (
          <motion.span
            key="check"
            initial={{ opacity: 0, scale: 0.6 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.6 }}
            transition={{ type: "spring", duration: 0.3, bounce: 0.2 }}
            className="inline-flex"
          >
            <Check className="size-3" strokeWidth={3} />
          </motion.span>
        ) : (
          <motion.span key="n" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
            {index + 1}
          </motion.span>
        )}
      </AnimatePresence>
    </span>
  );
}

function StepHeading({ title, description }: { title: string; description: ReactNode }) {
  return (
    <div className="mb-4 space-y-1">
      <h3 className="text-[14px] leading-[18px] font-semibold tracking-tight">{title}</h3>
      <p className="max-w-prose text-[13px] leading-relaxed text-muted-foreground">{description}</p>
    </div>
  );
}

const INSTALL_BADGE: Record<InstallStatus, { label: string; tone: "muted" | "ember" | "success" }> = {
  "not-installed": { label: "Not installed", tone: "muted" },
  waiting: { label: "Waiting for GitHub", tone: "ember" },
  verifying: { label: "Checking…", tone: "ember" },
  installed: { label: "Installed", tone: "success" },
};

function StatusBadge({ status }: { status: InstallStatus }) {
  const { label, tone } = INSTALL_BADGE[status];
  return (
    <output
      aria-label={`GitHub App status: ${label}`}
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 font-mono text-[11px] whitespace-nowrap",
        tone === "muted" && "border-border text-muted-foreground",
        tone === "ember" && "border-ember/30 bg-ember-soft text-ember",
        tone === "success" && "border-success/30 bg-success/10 text-success",
      )}
    >
      <span className="relative inline-flex size-1.5" aria-hidden="true">
        {tone === "ember" ? (
          <span className="absolute inset-0 animate-ping rounded-full bg-ember opacity-60 motion-reduce:animate-none" />
        ) : null}
        <span
          className={cn(
            "relative size-1.5 rounded-full",
            tone === "muted" && "bg-muted-foreground/60",
            tone === "ember" && "bg-ember",
            tone === "success" && "bg-success",
          )}
        />
      </span>
      {label}
    </output>
  );
}

function GithubStep({
  status,
  hint,
  onInstall,
  onVerify,
}: {
  status: InstallStatus;
  hint: string | null;
  onInstall: () => void;
  onVerify: () => void;
}) {
  return (
    <div>
      <StepHeading
        title="Install the @prunae GitHub App"
        description="Prunae reviews pull requests only on the repositories you grant on GitHub. You can change access at any time."
      />
      <div className="flex items-center gap-3 rounded-lg border border-border bg-background/40 p-3">
        <span className="inline-flex size-9 items-center justify-center rounded-md border border-border bg-card">
          <Github className="size-4" aria-hidden="true" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="font-mono text-[13px]">@prunae</p>
          <p className="truncate text-[12px] text-muted-foreground">Pull requests · Contents (read) · Checks</p>
        </div>
        <StatusBadge status={status} />
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant={status === "installed" ? "outline" : "default"}
          className="pressable text-[13px]"
          onClick={onInstall}
        >
          <Github />
          {status === "installed" ? "Manage on GitHub" : "Install on GitHub"}
          <ExternalLink className="opacity-60" />
        </Button>
        {status === "waiting" || status === "verifying" ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="pressable text-[13px]"
            onClick={onVerify}
            disabled={status === "verifying"}
          >
            {status === "verifying" ? <LoaderCircle className="animate-spin" /> : null}
            Verify installation
          </Button>
        ) : null}
      </div>
      {hint ? <p className="mt-3 text-[12px] text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

function LlmStep({
  mode,
  secretError,
  endpoint,
  connection,
  onProvider,
  onChange,
  onTest,
}: {
  mode: AuthMode;
  secretError: string | null;
  endpoint: LlmEndpointDraft;
  connection: { status: ConnectionStatus; result?: ConnectionResult };
  onProvider: (provider: ProviderId) => void;
  onChange: (patch: Partial<LlmEndpointDraft>) => void;
  onTest: () => void;
}) {
  const id = useId();
  const isOpenDesign = endpoint.provider === "opendesign";
  const isPass = endpoint.provider === "routerplus";
  const plan = planById(endpoint.plan);
  const preset = providerById(endpoint.provider);
  const isLive = mode === "live";

  return (
    <div>
      <StepHeading
        title="Connect an LLM endpoint"
        description="Prunae calls your own endpoint. Keys are encrypted at rest and never leave your org's shard."
      />

      <fieldset>
        <legend className="sr-only">Provider</legend>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {PROVIDERS.map((provider) => {
            const selected = provider.id === endpoint.provider;
            return (
              <RadioCard
                key={provider.id}
                name={`${id}-provider`}
                checked={selected}
                onSelect={() => onProvider(provider.id)}
                label={provider.label}
                className={cn(
                  "flex flex-col items-start gap-0.5 rounded-lg border px-3 py-2.5",
                  selected ? "border-ember/50 bg-ember-soft" : "border-border hover:border-foreground/20",
                )}
              >
                <span className="flex w-full items-center gap-2 text-[13px] font-medium">
                  {provider.label}
                  {provider.recommended ? (
                    <span className="rounded border border-ember/30 px-1 font-mono text-[10px] font-normal text-ember">
                      Recommended
                    </span>
                  ) : null}
                </span>
                <span className="text-[12px] text-muted-foreground">{provider.hint}</span>
              </RadioCard>
            );
          })}
        </div>
      </fieldset>

      {isOpenDesign || isPass ? (
        <div className="mt-5 space-y-4">
          <fieldset>
            <legend className="mb-2 text-[12.5px] font-medium text-muted-foreground">{preset.label} plan</legend>
            <div className={cn("grid gap-1.5", isPass ? "grid-cols-3" : "grid-cols-4")}>
              {(isPass ? PASS_PLANS : OPENDESIGN_PLANS).map((option) => {
                const selected = option.id === endpoint.plan;
                return (
                  <RadioCard
                    key={option.id}
                    name={`${id}-plan`}
                    checked={selected}
                    onSelect={() => onChange({ plan: option.id })}
                    label={`${option.label} plan, ${option.concurrency} concurrent calls`}
                    className="flex flex-col items-center rounded-md border border-border py-2"
                  >
                    {selected ? (
                      <motion.span
                        layoutId="provider-plan"
                        aria-hidden="true"
                        className="absolute -inset-px rounded-md border border-ember bg-ember-soft"
                        transition={PILL_SPRING}
                      />
                    ) : null}
                    <span className="relative text-[13px] font-medium">{option.label}</span>
                    <span className="relative font-mono text-[11px] text-muted-foreground tabular-nums">
                      {option.concurrency} slots
                    </span>
                  </RadioCard>
                );
              })}
            </div>
            <p className="mt-2 text-[12px] text-muted-foreground" data-testid="plan-summary">
              {isPass ? (
                <>
                  DeepSeek V4.1 Flash 1214 · {plan.concurrency - defaultHeadroomSlots(plan.concurrency)} review slots ·{" "}
                  {defaultHeadroomSlots(plan.concurrency)} reserved for chat
                </>
              ) : (
                <>
                  Up to <span className="font-mono text-foreground tabular-nums">{plan.concurrency}</span> parallel
                  review calls on {plan.label}; 2 slots stay reserved for <span className="font-mono">@prunae</span>{" "}
                  chat.
                </>
              )}
            </p>
          </fieldset>

          {isPass && isLive ? (
            <Label className="flex items-center gap-2 text-[12.5px]">
              <Switch
                checked={endpoint.useForReviews ?? true}
                onCheckedChange={(useForReviews) => onChange({ useForReviews })}
              />
              Use for organization reviews and verification
            </Label>
          ) : null}
          {isOpenDesign ? (
            <fieldset>
              <legend className="mb-2 text-[12.5px] font-medium text-muted-foreground">Default model</legend>
              <div className="flex flex-col gap-1.5">
                {OPENDESIGN_MODELS.map((model) => {
                  const selected = model.id === endpoint.model;
                  return (
                    <RadioCard
                      key={model.id}
                      name={`${id}-model`}
                      checked={selected}
                      onSelect={() => onChange({ model: model.id })}
                      label={`${model.id}, ${formatMultiplier(model.multiplier)} credits`}
                      className={cn(
                        "flex items-center gap-3 rounded-md border px-3 py-2",
                        selected ? "border-ember/50 bg-ember-soft" : "border-border hover:border-foreground/20",
                      )}
                    >
                      <span className="font-mono text-[12.5px]">{model.id}</span>
                      <span className="hidden text-[12px] text-muted-foreground sm:inline">{model.note}</span>
                      <span className="ml-auto font-mono text-[12px] text-ember tabular-nums">
                        {formatMultiplier(model.multiplier)}
                      </span>
                    </RadioCard>
                  );
                })}
              </div>
              <p className="mt-2 text-[12px] text-muted-foreground">
                <span className="font-mono">deepseek-v4.1-flash-eco</span> bills at{" "}
                <span className="font-mono text-foreground tabular-nums">0.27×</span> credits, so the same allowance
                runs ~3.7× more mechanical passes.
              </p>
            </fieldset>
          ) : null}
        </div>
      ) : (
        <div className="mt-5 grid gap-3 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5 sm:col-span-2">
            <Label htmlFor={`${id}-base`} className="text-[12.5px] text-muted-foreground">
              Base URL
            </Label>
            <Input
              id={`${id}-base`}
              value={endpoint.baseUrl}
              onChange={(e) => onChange({ baseUrl: e.target.value })}
              className="h-9 font-mono text-[12.5px]"
              spellCheck={false}
            />
          </div>
          <div className="flex flex-col gap-1.5 sm:col-span-2">
            <Label htmlFor={`${id}-model`} className="text-[12.5px] text-muted-foreground">
              Model
            </Label>
            <Input
              id={`${id}-model`}
              value={endpoint.model}
              onChange={(e) => onChange({ model: e.target.value })}
              className="h-9 font-mono text-[12.5px]"
              spellCheck={false}
            />
          </div>
        </div>
      )}

      <div className="mt-5 flex flex-col gap-1.5">
        <Label htmlFor={`${id}-key`} className="text-[12.5px] text-muted-foreground">
          {isLive ? "Worker secret name" : "API key"}
        </Label>
        <div className="flex gap-2">
          <div className="relative flex-1">
            <KeyRound
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
            <Input
              id={`${id}-key`}
              type={isLive ? "text" : "password"}
              autoComplete="off"
              spellCheck={false}
              placeholder={isLive ? preset.defaultSecretRef : isOpenDesign ? "od-…" : "sk-…"}
              value={endpoint.apiKey}
              onChange={(e) => onChange({ apiKey: e.target.value })}
              className="h-9 pl-8 font-mono text-[12.5px]"
            />
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="pressable h-9 text-[13px]"
            onClick={onTest}
            disabled={
              isLive
                ? secretError !== null || connection.status === "testing"
                : !endpoint.apiKey.trim() || connection.status === "testing"
            }
          >
            {connection.status === "testing" ? <LoaderCircle className="animate-spin" /> : <PlugZap />}
            Test connection
          </Button>
        </div>
        {isLive ? (
          <p className={cn("text-[11.5px]", secretError ? "text-destructive" : "text-muted-foreground")}>
            {secretError ??
              `References the Cloudflare Worker secret (e.g. ${preset.defaultSecretRef}). Never paste raw API keys here.`}
          </p>
        ) : null}
        <div aria-live="polite" className="min-h-[18px] text-[12px]">
          {connection.status === "ok" ? (
            <span className="inline-flex items-center gap-1.5 text-success">
              <CircleCheck className="size-3.5" aria-hidden="true" />
              Connected
              {connection.result?.latencyMs !== undefined ? (
                <span className="font-mono text-muted-foreground tabular-nums">· {connection.result.latencyMs} ms</span>
              ) : null}
              {connection.result?.message ? (
                <span className="text-muted-foreground">· {connection.result.message}</span>
              ) : null}
            </span>
          ) : connection.status === "error" ? (
            <span className="text-destructive">{connection.result?.message ?? "Connection failed."}</span>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/** A selectable card backed by a native (visually hidden) radio: arrow keys, focus and forms work for free. */
function RadioCard({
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

function ReposStep({
  repos,
  enabled,
  onToggle,
  onToggleAll,
}: {
  repos: readonly OnboardingRepo[];
  enabled: Record<string, boolean>;
  onToggle: (id: string, value: boolean) => void;
  onToggleAll: (ids: readonly string[], value: boolean) => void;
}) {
  // "Enable all" acts on what the search shows.
  const search = useListSearch(repos, (r) => `${r.fullName} ${r.language}`);
  const allOn = search.visible.length > 0 && search.visible.every((r) => enabled[r.id]);
  return (
    <div>
      <StepHeading
        title="Enable auto-review"
        description="Prunae reviews every new pull request and push on these repositories. Mention @prunae anywhere else to review on demand."
      />
      {repos.length === 0 ? (
        <p className="rounded-lg border border-dashed border-border px-4 py-8 text-center text-[13px] text-muted-foreground">
          Repositories appear here once the GitHub App is installed.
        </p>
      ) : (
        <div className="overflow-hidden rounded-lg border border-border">
          <div className="flex items-center justify-between border-b border-border bg-muted/40 px-3 py-2">
            <span className="text-[12px] text-muted-foreground">
              <span className="font-mono text-foreground tabular-nums">
                {repos.filter((r) => enabled[r.id]).length}
              </span>{" "}
              of <span className="font-mono tabular-nums">{repos.length}</span> enabled
            </span>
            <button
              type="button"
              onClick={() =>
                onToggleAll(
                  search.visible.map((r) => r.id),
                  !allOn,
                )
              }
              className="text-[12px] text-muted-foreground outline-none transition-colors duration-150 hover:text-foreground focus-visible:text-foreground"
            >
              {allOn ? "Disable all" : "Enable all"}
            </button>
          </div>
          {search.searchable ? (
            <ListSearch label="Search repositories" value={search.query} onChange={search.setQuery} className="m-2" />
          ) : null}
          {search.visible.length === 0 ? (
            <p className="px-3 py-6 text-center text-[12.5px] text-muted-foreground">
              No repositories match this search.
            </p>
          ) : null}
          <ul className="max-h-80 divide-y divide-border overflow-y-auto">
            {search.visible.map((repo) => {
              const switchId = `repo-${repo.id}`;
              return (
                <li key={repo.id} className="flex items-center gap-3 px-3 py-2.5">
                  <label htmlFor={switchId} className="min-w-0 flex-1 cursor-pointer">
                    <span className="block truncate font-mono text-[12.5px]">{repo.fullName}</span>
                    <span className="block text-[12px] text-muted-foreground">
                      {repo.language}
                      {repo.openPulls !== undefined ? (
                        <>
                          {" "}
                          · <span className="tabular-nums">{repo.openPulls}</span> open pull{" "}
                          {repo.openPulls === 1 ? "request" : "requests"}
                        </>
                      ) : null}
                    </span>
                  </label>
                  <Switch
                    id={switchId}
                    checked={Boolean(enabled[repo.id])}
                    onCheckedChange={(value) => onToggle(repo.id, value)}
                    aria-label={`Auto-review ${repo.fullName}`}
                    className="data-[state=checked]:bg-ember"
                  />
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}

function DoneStep({ count, onRestart }: { count: number; onRestart: () => void }) {
  return (
    <div className="mt-6 flex flex-col items-center justify-center gap-3 text-center">
      <motion.span
        initial={{ opacity: 0, scale: 0.85 }}
        animate={{ opacity: 1, scale: 1 }}
        transition={{ type: "spring", duration: 0.45, bounce: 0.25, delay: 0.05 }}
        className="inline-flex size-11 items-center justify-center rounded-full border border-success/30 bg-success/10 text-success"
      >
        <Check className="size-5" strokeWidth={2.5} aria-hidden="true" />
      </motion.span>
      <div className="space-y-1">
        <h3 className="text-[15px] font-semibold tracking-tight">You're all set</h3>
        <p className="text-[13px] text-muted-foreground">
          {count > 0 ? (
            <>
              Prunae now reviews pull requests on <span className="font-mono tabular-nums">{count}</span>{" "}
              {count === 1 ? "repository" : "repositories"}.
            </>
          ) : (
            "Mention @prunae on any pull request to request a review."
          )}
        </p>
      </div>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="pressable text-[13px] text-muted-foreground"
        onClick={onRestart}
      >
        <RotateCcw />
        Review setup
      </Button>
    </div>
  );
}
