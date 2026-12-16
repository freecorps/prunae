import { makeFunctionReference } from "@freecorps/ember-client";
import { Activity, CheckCircle2, Cpu, Gauge, GitPullRequest, Settings2, ShieldCheck } from "lucide-react";
import { motion } from "motion/react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { planById, providerById } from "@/components/onboarding/llm-presets";
import { OnboardingWizard, type OnboardingResult } from "@/components/onboarding/onboarding-wizard";
import type { OnboardingRepo } from "@/components/onboarding/preview-repos";
import { useNow } from "@/components/reviews/use-now";
import { Button } from "@/components/ui/button";
import { EASE_IN_OUT } from "@/lib/motion";
import { useSession } from "@/lib/session";
import {
  allowanceGauges,
  defaultHeadroomSlots,
  formatPercent,
  formatResetIn,
  formatUsd,
  useCostsData,
} from "@/lib/use-costs-data";
import { useReviewsData } from "@/lib/use-reviews-data";
import { cn } from "@/lib/utils";
import { ViewHeader } from "./placeholder-view";

const LINK_INSTALLATION_REF = makeFunctionReference<
  "action",
  { githubInstallationId: number },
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

/** Overview: first-run setup next to the org's pulse (live shard data when signed in, preview numbers otherwise). */
export function OverviewView() {
  const { activeOrg, session, backend, client } = useSession();
  const reviewsData = useReviewsData();
  const costsData = useCostsData();
  const preview = session?.mode !== "live";
  const now = useNow(!preview, 60_000);
  const linkedRef = useRef<number | null>(null);
  const [showWizard, setShowWizard] = useState(false);
  const installed = useMemo(() => reviewsData.repositories.filter((r) => r.enabled), [reviewsData.repositories]);
  const isConfigured = !preview && installed.length > 0 && costsData.endpoints.some((e) => e.enabled);

  const linkInstallation = useCallback(async (): Promise<boolean> => {
    if (preview) return true;
    const installationId = readInstallationIdFromUrl();
    if (installationId !== null && client) {
      try {
        const res = await client.action(LINK_INSTALLATION_REF, { githubInstallationId: installationId });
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
  }, [client, preview, installed.length]);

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
      openPulls: reviewsData.reviews.filter((r) => r.repoId === repo.id).length,
    }));
  }, [preview, installed, reviewsData.reviews]);

  const handleComplete = useCallback(
    async ({ endpoint, repositories }: OnboardingResult): Promise<boolean> => {
      if (preview) {
        toast.success(
          repositories.length > 0
            ? `Auto-review enabled on ${repositories.length} ${repositories.length === 1 ? "repository" : "repositories"}`
            : "Setup complete",
        );
        return true;
      }

      const preset = providerById(endpoint.provider);
      const plan = endpoint.provider === "opendesign" ? planById(endpoint.plan) : undefined;
      const maxConcurrency = plan?.concurrency ?? 8;
      const alreadyExists = costsData.endpoints.some(
        (existing) => existing.provider === endpoint.provider && existing.baseUrl === endpoint.baseUrl,
      );

      if (!alreadyExists) {
        const name = plan ? `${preset.label} · ${plan.label}` : preset.label;
        const result = await costsData.createEndpoint({
          name,
          provider: endpoint.provider,
          baseUrl: endpoint.baseUrl,
          secretRef: endpoint.secretRef ?? preset.defaultSecretRef,
          ...(plan ? { planId: plan.id } : {}),
          maxConcurrency,
          headroomSlots: defaultHeadroomSlots(maxConcurrency),
          enabled: true,
        });
        if (!result.ok) {
          toast.error("Could not save LLM endpoint", { description: result.error });
          return false;
        }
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
    [costsData, installed, preview, reviewsData],
  );

  // Live pulse metrics for the right-hand column.
  const openDesignEndpoint = costsData.endpoints.find((e) => e.provider === "opendesign" && e.planId !== undefined);
  const fiveHourGauge = openDesignEndpoint
    ? allowanceGauges(openDesignEndpoint, costsData.usage[openDesignEndpoint.id])[0]
    : undefined;
  const totalFindings = reviewsData.reviews.reduce((sum, r) => sum + r.findingsPosted, 0);
  const totalUsd = reviewsData.reviews.reduce((sum, r) => sum + r.estimatedUsd, 0);

  return (
    <div className="space-y-6">
      <ViewHeader
        title="Overview"
        description={`${activeOrg?.name ?? "Your organization"} · reviews, allowance and setup at a glance`}
      />
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_300px]">
        {isConfigured && !showWizard ? (
          <WorkspaceReadyCard
            orgName={activeOrg?.name ?? "Your organization"}
            repoCount={installed.length}
            autoReviewCount={installed.filter((r) => r.autoReview).length}
            endpoints={costsData.endpoints.filter((e) => e.enabled).map((e) => e.name)}
            reviewCount={reviewsData.reviews.length}
            onOpenWizard={() => setShowWizard(true)}
          />
        ) : (
          <OnboardingWizard
            key={activeOrg?.id ?? "none"}
            mode={session?.mode ?? "preview"}
            alreadyInstalled={!preview && installed.length > 0}
            {...(onboardingRepos !== undefined ? { repositories: onboardingRepos } : {})}
            verifyInstallation={linkInstallation}
            onComplete={async (result) => {
              // Endpoint creation can mark the workspace ready before the repository save finishes.
              setShowWizard(true);
              const ok = await handleComplete(result);
              if (ok) setShowWizard(false);
              return ok;
            }}
          />
        )}
        <div className="flex flex-col gap-4">
          <StatusCard
            icon={<Activity />}
            title="Review pipeline"
            aside={<Dot tone={backend === "online" ? "success" : "ember"} />}
          >
            <p className="text-[13px]">{backend === "online" ? "Connected to the Prunae API" : "Preview workspace"}</p>
            <p className="mt-0.5 font-mono text-[11px] text-muted-foreground">
              {activeOrg ? activeOrg.shard : "no shard"}
            </p>
          </StatusCard>

          <StatusCard icon={<Gauge />} title="Allowance · 5h window" aside={<PreviewTag show={preview} />}>
            <div className="flex items-baseline justify-between">
              <span className="font-mono text-xl tabular-nums">
                {preview ? "38%" : fiveHourGauge ? formatPercent(fiveHourGauge.ratio) : "—"}
              </span>
              <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                {preview
                  ? "resets in 2h 14m"
                  : fiveHourGauge?.resetsAt !== undefined
                    ? formatResetIn(fiveHourGauge.resetsAt, now)
                    : openDesignEndpoint
                      ? "Rolling 5 hours"
                      : "awaiting endpoint"}
              </span>
            </div>
            <Meter value={preview ? 0.38 : (fiveHourGauge?.ratio ?? 0)} />
          </StatusCard>

          <StatusCard icon={<GitPullRequest />} title="Last 7 days" aside={<PreviewTag show={preview} />}>
            <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
              <Stat label="Reviews" value={preview ? "42" : String(reviewsData.reviews.length)} />
              <Stat label="Findings" value={preview ? "117" : String(totalFindings)} />
              <Stat
                label="Endpoints"
                value={preview ? "3" : String(costsData.endpoints.filter((e) => e.enabled).length)}
              />
              <Stat label="Spend" value={preview ? "$3.81" : formatUsd(totalUsd)} />
            </dl>
          </StatusCard>

          <StatusCard icon={<ShieldCheck />} title="Precision" aside={<PreviewTag show={preview} />}>
            <p className="text-[13px] text-muted-foreground">
              <span className="font-mono text-foreground tabular-nums">{preview ? "91%" : "—"}</span> of findings
              accepted or fixed
            </p>
          </StatusCard>
        </div>
      </div>
    </div>
  );
}

function StatusCard({
  icon,
  title,
  aside,
  children,
}: {
  icon: ReactNode;
  title: string;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="rounded-xl border border-border bg-card p-4" aria-label={title}>
      <header className="mb-3 flex items-center gap-2 text-[12px] text-muted-foreground [&_svg]:size-3.5">
        {icon}
        <h2 className="font-medium">{title}</h2>
        <span className="ml-auto">{aside}</span>
      </header>
      {children}
    </section>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-[11px] text-muted-foreground">{label}</dt>
      <dd className="font-mono text-[15px] tabular-nums">{value}</dd>
    </div>
  );
}

function Meter({ value }: { value: number }) {
  return (
    <div className="relative mt-2.5 h-1 overflow-hidden rounded-full bg-muted" aria-hidden="true">
      <motion.div
        className="absolute inset-0 origin-left rounded-full bg-ember"
        initial={{ scaleX: 0 }}
        animate={{ scaleX: value }}
        transition={{ duration: 0.5, ease: EASE_IN_OUT, delay: 0.1 }}
      />
    </div>
  );
}

function Dot({ tone }: { tone: "success" | "ember" }) {
  return (
    <span
      aria-hidden="true"
      className={cn("inline-block size-1.5 rounded-full", tone === "success" ? "bg-success" : "bg-ember")}
    />
  );
}

function PreviewTag({ show }: { show: boolean }) {
  if (!show) return null;
  return <span className="font-mono text-[10px] tracking-wide text-muted-foreground/70 uppercase">Preview</span>;
}

function WorkspaceReadyCard({
  orgName,
  repoCount,
  autoReviewCount,
  endpoints,
  reviewCount,
  onOpenWizard,
}: {
  orgName: string;
  repoCount: number;
  autoReviewCount: number;
  endpoints: string[];
  reviewCount: number;
  onOpenWizard: () => void;
}) {
  return (
    <section
      aria-label="Workspace ready"
      className="overflow-hidden rounded-xl border border-border bg-card text-card-foreground"
    >
      <header className="flex items-center justify-between gap-3 border-b border-border px-5 py-4">
        <div className="flex items-center gap-2.5">
          <CheckCircle2 className="size-4 text-success" aria-hidden="true" />
          <h2 className="text-[14px] font-semibold tracking-tight">Prunae is active on {orgName}</h2>
        </div>
        <span className="inline-flex items-center gap-1.5 rounded-full border border-success/30 bg-success/10 px-2 py-0.5 font-mono text-[11px] text-success">
          <span className="size-1.5 rounded-full bg-success" aria-hidden="true" />
          Ready to review
        </span>
      </header>
      <div className="space-y-4 p-5">
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="rounded-lg border border-border bg-background/40 p-3.5">
            <p className="text-[11.5px] text-muted-foreground">GitHub App (@prunae)</p>
            <p className="mt-1 font-mono text-[14px] tabular-nums">
              {repoCount} {repoCount === 1 ? "repository" : "repositories"}
            </p>
            <p className="mt-0.5 text-[12px] text-muted-foreground">{autoReviewCount} with auto-review enabled</p>
          </div>
          <div className="rounded-lg border border-border bg-background/40 p-3.5">
            <p className="flex items-center gap-1.5 text-[11.5px] text-muted-foreground">
              <Cpu className="size-3" aria-hidden="true" />
              LLM endpoint
            </p>
            <p className="mt-1 truncate text-[13.5px] font-medium">{endpoints[0] ?? "Configured"}</p>
            <p className="mt-0.5 text-[12px] text-muted-foreground">
              {endpoints.length} enabled · ready for PRs &amp; @prunae chat
            </p>
          </div>
        </div>
        <p className="text-[13px] leading-relaxed text-muted-foreground">
          {reviewCount > 0
            ? `${reviewCount} ${reviewCount === 1 ? "review" : "reviews"} recorded on this workspace. Open Reviews to inspect findings and stage timelines.`
            : "Open a pull request on any enabled repository — or comment @prunae review on an existing PR — to run your first review."}
        </p>
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="pressable text-[12.5px]"
            onClick={() => (window.location.hash = "#/repositories")}
          >
            Manage repositories
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="pressable text-[12.5px]"
            onClick={() => (window.location.hash = "#/costs")}
          >
            Models &amp; reasoning
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="pressable ml-auto gap-1.5 text-[12px] text-muted-foreground"
            onClick={onOpenWizard}
          >
            <Settings2 className="size-3.5" aria-hidden="true" />
            Setup wizard
          </Button>
        </div>
      </div>
    </section>
  );
}
