import { Activity, Gauge, GitPullRequest, ShieldCheck } from "lucide-react";
import { motion } from "motion/react";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { OnboardingWizard } from "@/components/onboarding/onboarding-wizard";
import { useSession } from "@/lib/session";
import { EASE_IN_OUT } from "@/lib/motion";
import { cn } from "@/lib/utils";
import { ViewHeader } from "./placeholder-view";

/** Overview: first-run setup next to the org's pulse (preview numbers until #23/#24 wire live queries). */
export function OverviewView() {
  const { activeOrg, session, backend } = useSession();
  const preview = session?.mode !== "live";

  return (
    <div className="space-y-6">
      <ViewHeader
        title="Overview"
        description={`${activeOrg?.name ?? "Your organization"} · reviews, allowance and setup at a glance`}
      />
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_300px]">
        <OnboardingWizard
          key={activeOrg?.id ?? "none"}
          mode={session?.mode ?? "preview"}
          onComplete={({ repositories }) =>
            toast.success(
              repositories.length > 0
                ? `Auto-review enabled on ${repositories.length} ${repositories.length === 1 ? "repository" : "repositories"}`
                : "Setup complete",
            )
          }
        />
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
              <span className="font-mono text-xl tabular-nums">{preview ? "38%" : "—"}</span>
              <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                {preview ? "resets in 2h 14m" : "awaiting first call"}
              </span>
            </div>
            <Meter value={preview ? 0.38 : 0} />
          </StatusCard>

          <StatusCard icon={<GitPullRequest />} title="Last 7 days" aside={<PreviewTag show={preview} />}>
            <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
              <Stat label="Reviews" value={preview ? "42" : "—"} />
              <Stat label="Findings" value={preview ? "117" : "—"} />
              <Stat label="Median time" value={preview ? "2m 14s" : "—"} />
              <Stat label="Spend" value={preview ? "$3.81" : "—"} />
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
