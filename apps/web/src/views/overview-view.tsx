import { makeFunctionReference } from "@freecorps/ember-client";
import { Settings2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { PageHeader } from "@/components/common/page-header";
import { planById, providerById, PROVIDERS } from "@/components/onboarding/llm-presets";
import { OnboardingWizard, type OnboardingResult } from "@/components/onboarding/onboarding-wizard";
import type { OnboardingRepo } from "@/components/onboarding/preview-repos";
import { KpiStrip } from "@/components/overview/kpi-strip";
import { attentionReviews } from "@/components/overview/attention";
import { LiveCard, NeedsAttention, SpendCard } from "@/components/overview/overview-cards";
import { OverviewPulseProvider } from "@/components/overview/overview-pulse-provider";
import { SetupBanner, type SetupStepState } from "@/components/overview/setup-banner";
import { isRunning } from "@/components/reviews/format";
import { useNow } from "@/components/reviews/use-now";
import { Button } from "@/components/ui/button";
import { useSession } from "@/lib/session";
import { allowanceGauges, defaultHeadroomSlots, providerPlans, useCostsData } from "@/lib/use-costs-data";
import { useOverviewPulse } from "@/lib/use-overview-pulse";
import { useReviewsData } from "@/lib/use-reviews-data";
import { useRulesData } from "@/lib/use-rules-data";
import { readHashParam } from "@/lib/views";

const LINK_INSTALLATION_REF = makeFunctionReference<
  "action",
  { githubInstallationId: number; githubAccessToken?: string; organizationId?: string },
  { orgShardKey: string; accountLogin: string; repositoriesSynced: number }
>("installations:linkToActiveOrg");

function readInstallationIdFromUrl(): number | null {
  if (typeof window === "undefined") return null;
  const raw = new URLSearchParams(window.location.search).get("installation_id");
  if (!raw) return null;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function clearInstallationIdFromUrl(): void {
  if (typeof window === "undefined") return;
  const url = new URL(window.location.href);
  if (!url.searchParams.has("installation_id")) return;
  url.searchParams.delete("installation_id");
  url.searchParams.delete("setup_action");
  window.history.replaceState(null, "", url.pathname + url.search + url.hash);
}

type SetupPreference = "skipped" | "dismissed" | null;

function setupPreferenceKey(orgKey: string): string {
  return `prunae-setup:${orgKey}`;
}

function readSetupPreference(orgKey: string): SetupPreference {
  try {
    const value = window.localStorage.getItem(setupPreferenceKey(orgKey));
    return value === "skipped" || value === "dismissed" ? value : null;
  } catch {
    return null;
  }
}

function storeSetupPreference(orgKey: string, value: Exclude<SetupPreference, null>): void {
  try {
    window.localStorage.setItem(setupPreferenceKey(orgKey), value);
  } catch {
    // Private mode: the choice lasts for this page only.
  }
}

/**
 * Overview: the org's last 7 days (KPIs against the week before, what needs attention, what runs now, spend) once
 * the workspace has data; the setup checklist before that. Live shard data when signed in, preview data otherwise.
 */
export function OverviewView() {
  const { activeOrg } = useSession();
  return (
    <OverviewPulseProvider>
      {/* Keyed by org: setup preferences and the pinned checklist belong to one org. */}
      <OverviewContent key={activeOrg?.id ?? "none"} />
    </OverviewPulseProvider>
  );
}

function OverviewContent() {
  const { activeOrg, session, client, githubAccessToken, runInOrg } = useSession();
  const reviewsData = useReviewsData();
  const costsData = useCostsData();
  const { rules } = useRulesData();
  const pulseState = useOverviewPulse();
  const preview = session?.mode !== "live";
  const orgKey = activeOrg?.id ?? "none";
  const linkedRef = useRef<number | null>(null);
  // Kept open while the checklist saves (creating the endpoint can complete setup before the repositories save).
  const [pinned, setPinned] = useState(() => readHashParam("setup") === "1");
  const [preference, setPreference] = useState<SetupPreference>(() => readSetupPreference(orgKey));
  const installed = useMemo(() => reviewsData.repositories.filter((r) => r.enabled), [reviewsData.repositories]);
  const running = useMemo(
    () => reviewsData.reviews.filter((r) => isRunning(r.status)).sort((a, b) => a.startedAt - b.startedAt),
    [reviewsData.reviews],
  );
  const now = useNow(true, running.length > 0 ? 1000 : 30_000);

  const linkInstallation = useCallback(async (): Promise<boolean> => {
    if (preview) return true;
    const installationId = readInstallationIdFromUrl();
    if (installationId !== null && client && activeOrg) {
      try {
        const organizationId = activeOrg.id;
        // Without a token (email-only accounts) the server refuses and says how to continue.
        const token = await githubAccessToken?.();
        const res = await runInOrg(organizationId, () =>
          client.action(LINK_INSTALLATION_REF, {
            githubInstallationId: installationId,
            organizationId,
            ...(token ? { githubAccessToken: token } : {}),
          }),
        );
        clearInstallationIdFromUrl();
        toast.success(`Connected @${res.accountLogin}`, {
          description:
            res.repositoriesSynced > 0
              ? `Synced ${res.repositoriesSynced} ${res.repositoriesSynced === 1 ? "repository" : "repositories"}.`
              : "GitHub App linked to this organization.",
        });
        return true;
      } catch (error) {
        const message = error instanceof Error ? error.message : "Could not link GitHub App installation.";
        toast.error("GitHub App link failed", { description: message });
        return false;
      }
    }
    return installed.length > 0;
  }, [activeOrg, client, githubAccessToken, preview, installed.length, runInOrg]);

  // If GitHub redirected back here with `?installation_id=...`, bind it to the active org automatically.
  useEffect(() => {
    if (preview || !client || !activeOrg || activeOrg.id.startsWith("personal_")) return;
    const installationId = readInstallationIdFromUrl();
    if (installationId === null || linkedRef.current === installationId) return;
    linkedRef.current = installationId;
    void linkInstallation();
  }, [activeOrg, client, linkInstallation, preview]);

  const onboardingRepos = useMemo<OnboardingRepo[] | undefined>(() => {
    if (preview) return undefined;
    return installed.map((repo) => ({
      id: repo.id,
      fullName: repo.fullName,
      language: repo.defaultBranch,
      autoReview: repo.autoReview,
    }));
  }, [preview, installed]);

  /** What reviews run on now, when Setup offers its provider. */
  const currentEndpoint = useMemo(() => {
    const review = costsData.roles.find((role) => role.role === "review");
    const row = costsData.endpoints.find((e) => e.id === review?.endpointId && e.enabled);
    const provider = PROVIDERS.find((p) => p.id === row?.provider);
    if (preview || !review || !row || !provider) return undefined;
    const plans = providerPlans(provider.id);
    const plan = (plans.find((p) => p.id === row.planId) ?? plans[0])?.id ?? "go";
    return { id: row.id, provider: provider.id, plan, model: review.model, baseUrl: row.baseUrl };
  }, [preview, costsData.endpoints, costsData.roles]);
  /** The chosen default model still has to be saved: a try stopped after its endpoint was created. */
  const modelUnsaved = useRef(false);

  const handleComplete = useCallback(
    async ({ endpoint, planPicked, repositories }: OnboardingResult): Promise<boolean> => {
      if (preview) {
        toast.success(
          repositories.length > 0
            ? `Auto-review enabled on ${repositories.length} ${repositories.length === 1 ? "repository" : "repositories"}`
            : "Setup complete",
        );
        return true;
      }

      if (costsData.loading || costsData.endpointsUnavailable || costsData.rolesStatus !== "ready") {
        toast.error("Could not verify existing LLM endpoints. Try again before saving.");
        return false;
      }
      const preset = providerById(endpoint.provider);
      const plan =
        endpoint.provider === "opendesign" || endpoint.provider === "routerplus" ? planById(endpoint.plan) : undefined;
      const maxConcurrency = plan?.concurrency ?? 8;
      const matches = (existing: { provider: string; baseUrl: string }) =>
        existing.provider === endpoint.provider && existing.baseUrl === endpoint.baseUrl;
      const existing =
        currentEndpoint && matches(currentEndpoint)
          ? currentEndpoint
          : costsData.endpoints.find((e) => e.enabled && matches(e));
      const unchanged =
        existing === currentEndpoint &&
        currentEndpoint?.model === endpoint.model &&
        (endpoint.provider !== "routerplus" || currentEndpoint.plan === endpoint.plan);
      // Reviews on a provider Setup does not offer keep running there: the form could not start from their endpoint.
      const assignModel =
        endpoint.provider !== "routerplus" &&
        (modelUnsaved.current ||
          (!unchanged && (currentEndpoint !== undefined || !costsData.endpoints.some((e) => e.enabled))));
      let endpointId = existing?.id;

      if (!existing || (endpoint.provider === "routerplus" && !unchanged)) {
        const name = plan ? `${preset.label} · ${plan.label}` : preset.label;
        const result = await costsData.createEndpoint({
          name,
          provider: endpoint.provider,
          baseUrl: endpoint.baseUrl,
          secretRef: endpoint.secretRef ?? preset.defaultSecretRef,
          ...(plan ? { planId: plan.id } : {}),
          ...(endpoint.provider === "routerplus"
            ? { reusePass: true, useForReviews: endpoint.useForReviews ?? true }
            : {}),
          maxConcurrency,
          headroomSlots: defaultHeadroomSlots(maxConcurrency),
          enabled: true,
        });
        if (!result.ok) {
          toast.error("Could not save LLM endpoint", { description: result.error });
          return false;
        }
        endpointId = result.endpointId;
      } else if (plan && planPicked) {
        const saved = costsData.endpoints.find((e) => e.id === existing.id);
        if (saved && saved.planId !== plan.id) {
          // A name that Setup made from the old plan follows the new one, unless another endpoint has it.
          const nameFor = (label: string) => `${preset.label} · ${label}`;
          const oldPlan = providerPlans(endpoint.provider).find((p) => p.id === saved.planId);
          const rename =
            oldPlan !== undefined &&
            saved.name === nameFor(oldPlan.label) &&
            !costsData.endpoints.some((e) => e.name === nameFor(plan.label));
          const moved = await costsData.setEndpointPlan(saved.id, plan.id, rename ? nameFor(plan.label) : undefined);
          if (!moved.ok) {
            toast.error("Could not change the plan", { description: moved.error });
            return false;
          }
        }
      }
      if (assignModel && endpointId !== undefined) {
        modelUnsaved.current = true;
        const saved = await costsData.setDefaultModel({ id: endpointId, provider: endpoint.provider }, endpoint.model);
        if (!saved.ok) {
          toast.error("Could not save the default model", { description: saved.error });
          return false;
        }
        modelUnsaved.current = false;
      }

      const selected = new Set(repositories);
      const updates = installed
        .filter((repo) => repo.autoReview !== selected.has(repo.fullName))
        .map((repo) => ({ repoId: repo.id, autoReview: selected.has(repo.fullName) }));
      if (updates.length && !(await reviewsData.updateReviewSettings(updates).catch(() => false))) {
        toast.error("Couldn’t confirm auto-review settings. Check your selection and try again.");
        return false;
      }

      toast.success(
        repositories.length > 0
          ? `Saved endpoint and enabled auto-review on ${repositories.length} ${repositories.length === 1 ? "repository" : "repositories"}`
          : "LLM endpoint saved to workspace",
      );
      return true;
    },
    [costsData, currentEndpoint, installed, preview, reviewsData],
  );

  const steps: SetupStepState[] = [
    { id: "github", label: "Install the GitHub App", done: installed.length > 0 },
    { id: "llm", label: "Connect an LLM", done: costsData.endpoints.some((e) => e.enabled) },
    { id: "repos", label: "Enable auto-review", done: installed.some((r) => r.autoReview) },
  ];
  const setupDone = steps.every((s) => s.done);
  const hasData = reviewsData.reviews.length > 0;
  const setupReady =
    !reviewsData.reviewsLoading && !reviewsData.error && !costsData.loading && !costsData.endpointsUnavailable;
  // The form starts from what is saved, so it opens once that arrived, and then stays.
  const [formReady, setFormReady] = useState(false);
  if (!formReady && !reviewsData.loading && !costsData.loading && costsData.rolesStatus !== "loading") {
    setFormReady(true);
  }
  const showChecklist = pinned || (setupReady && !setupDone && !hasData && preference === null);

  const remember = (value: Exclude<SetupPreference, null>) => {
    storeSetupPreference(orgKey, value);
    setPreference(value);
  };

  if (showChecklist && !formReady) {
    return (
      <div className="pt-2 pb-8 sm:pt-6" aria-busy="true">
        <h1 className="sr-only">Overview</h1>
        <p className="text-center text-[13px] text-muted-foreground">Loading setup…</p>
      </div>
    );
  }

  if (showChecklist) {
    return (
      <div className="pt-2 pb-8 sm:pt-6">
        <h1 className="sr-only">Overview</h1>
        <OnboardingWizard
          key={orgKey}
          mode={session?.mode ?? "preview"}
          alreadyInstalled={!preview && installed.length > 0}
          {...(onboardingRepos !== undefined ? { repositories: onboardingRepos } : {})}
          {...(currentEndpoint
            ? {
                initialEndpoint: {
                  provider: currentEndpoint.provider,
                  plan: currentEndpoint.plan,
                  model: currentEndpoint.model,
                  baseUrl: currentEndpoint.baseUrl,
                },
              }
            : {})}
          verifyInstallation={linkInstallation}
          onComplete={async (result) => {
            setPinned(true);
            const ok = await handleComplete(result);
            if (ok) setPinned(false);
            return ok;
          }}
          onSkip={() => {
            setPinned(false);
            remember("skipped");
          }}
        />
      </div>
    );
  }

  const reviewEndpoint = costsData.roles.find((role) => role.role === "review")?.endpointId;
  const planned = costsData.endpoints.filter((e) => e.enabled && e.planId !== undefined);
  const planEndpoint = planned.find((e) => e.id === reviewEndpoint) ?? planned[0];
  const planGauge =
    planEndpoint && costsData.usageStatus === "ready"
      ? allowanceGauges(planEndpoint, costsData.usage[planEndpoint.id])[0]
      : undefined;
  const reviewsUnknown = reviewsData.error
    ? `Reviews could not be loaded: ${reviewsData.error}`
    : reviewsData.reviewsLoading
      ? "Loading reviews…"
      : null;
  const pulse = pulseState.pulse;
  const pendingRules = rules.filter((r) => r.status === "pending").length;

  return (
    <div className="space-y-5">
      <PageHeader
        title="Overview"
        description={`${activeOrg?.name ?? "Your organization"} · last 7 days against the 7 before`}
        {...(setupDone
          ? {
              actions: (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="pressable h-7 gap-1.5 text-[12px] text-muted-foreground"
                  onClick={() => setPinned(true)}
                >
                  <Settings2 className="size-3.5" aria-hidden="true" />
                  Setup
                </Button>
              ),
            }
          : {})}
      />
      {costsData.endpointsUnavailable ? (
        <output className="block text-[12px] text-muted-foreground">
          Could not load LLM endpoints. Refresh the page to check setup again.
        </output>
      ) : null}
      {setupReady && !setupDone && preference !== "dismissed" ? (
        <SetupBanner steps={steps} onContinue={() => setPinned(true)} onDismiss={() => remember("dismissed")} />
      ) : null}
      {pulseState.status === "error" && !preview ? (
        <p className="text-[12px] text-muted-foreground">Activity unavailable: {pulseState.error}</p>
      ) : null}
      <KpiStrip
        pulse={pulse}
        allowance={planGauge}
        allowanceKnown={!costsData.loading && !costsData.endpointsUnavailable && (!planEndpoint || !!planGauge)}
        now={now}
        loading={pulseState.status === "loading"}
      />
      <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,1fr)_340px]">
        <NeedsAttention
          reviews={attentionReviews(reviewsData.reviews, now)}
          pendingRules={pendingRules}
          now={now}
          unknown={reviewsUnknown}
        />
        <div className="grid items-start gap-4 md:grid-cols-2 xl:grid-cols-1">
          <LiveCard reviews={running} now={now} unknown={reviewsUnknown} />
          <SpendCard pulse={pulse} />
        </div>
      </div>
    </div>
  );
}
