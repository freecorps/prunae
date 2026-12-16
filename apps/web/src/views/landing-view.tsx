import {
  ArrowRight,
  Check,
  CheckCircle2,
  Copy,
  Cpu,
  FlaskConical,
  Gauge,
  Github,
  Layers,
  Moon,
  Server,
  ShieldCheck,
  Sun,
  Terminal,
} from "lucide-react";
import { motion } from "motion/react";
import { useEffect, useRef, useState, type ComponentType } from "react";
import { PrunaeMark } from "@/components/brand/prunae-mark";
import { Button } from "@/components/ui/button";
import { EASE_OUT } from "@/lib/motion";
import { useSession } from "@/lib/session";
import { useTheme } from "@/lib/theme-context";

const GITHUB_REPO_URL = "https://github.com/freecorps/prunae";
const GITHUB_APP_INSTALL_URL = "https://github.com/apps/prunae/installations/new";
const CLONE_CMD = "git clone https://github.com/freecorps/prunae.git";

interface PipelineStage {
  step: string;
  label: string;
  detail: string;
}

const PIPELINE_STAGES: readonly PipelineStage[] = [
  { step: "01", label: "Prepare", detail: "Deterministic diff, rules & budget" },
  { step: "02", label: "Review parts", detail: "Parallel chunks + Turn-1 lookups" },
  { step: "03", label: "Self-critique", detail: "Adversarial evidence gate" },
  { step: "04", label: "Publish", detail: "Grouped comments & Check Run" },
];

interface Capability {
  icon: ComponentType<{ className?: string; "aria-hidden"?: boolean }>;
  title: string;
  description: string;
}

const CAPABILITIES: readonly Capability[] = [
  {
    icon: Layers,
    title: "Staged, never silent",
    description:
      "Splits large pull requests into parallel parts under a strict wall-clock budget and always finishes with a verdict or explicit partial coverage.",
  },
  {
    icon: ShieldCheck,
    title: "Adversarial self-critique",
    description:
      "Every drafted finding is verified against surrounding code and lookup evidence before posting. Speculative nitpicks are dropped before they reach GitHub.",
  },
  {
    icon: Gauge,
    title: "Zero-cost guardrails",
    description:
      "Hard caps on diff size, token budgets, and rolling 5-hour / 7-day allowances prevent runaway LLM bills before a review step is ever queued.",
  },
  {
    icon: Cpu,
    title: "Workpool & chat headroom",
    description:
      "Dedicated concurrency lanes reserve slots for @prunae thread replies so interactive PR questions stay responsive during bursty review queues.",
  },
  {
    icon: FlaskConical,
    title: "Quality Lab & learned rules",
    description:
      "Measure accepted vs. dismissed precision, run paired A/B backtests against real R2 fixtures, and turn recurring misses into repository rules.",
  },
  {
    icon: Server,
    title: "Edge-native & self-hostable",
    description:
      "Built on Cloudflare Workers, SQLite Durable Objects, R2, and Ember. Self-hosted builds skip this landing page by default and boot straight to sign-in.",
  },
];

export interface LandingViewProps {
  onSignIn: () => void;
}

/**
 * Opt-in marketing landing page for the hosted prunae.dev deployment (`VITE_ENABLE_LANDING=true`).
 * Lazy-loaded from `App.tsx` so self-hosted builds ship directly to sign-in without loading this chunk.
 */
export function LandingView({ onSignIn }: LandingViewProps) {
  const { theme, toggleTheme } = useTheme();
  const { previewAvailable, signIn } = useSession();
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const copyCloneCommand = () => {
    const clipboard = navigator.clipboard;
    if (!clipboard?.writeText) return;
    void clipboard
      .writeText(CLONE_CMD)
      .then(() => {
        setCopied(true);
        if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => {
          copyTimerRef.current = null;
          setCopied(false);
        }, 1800);
      })
      .catch(() => {
        setCopied(false);
      });
  };

  return (
    <div className="min-h-svh bg-background text-foreground selection:bg-ember/20">
      <header className="sticky top-0 z-30 border-b border-border/80 bg-background/85 backdrop-blur-md">
        <div className="mx-auto flex h-14 max-w-5xl items-center justify-between gap-4 px-4 sm:px-6">
          <div className="flex items-center gap-2.5">
            <PrunaeMark size="sm" />
            <span className="text-[14px] font-semibold tracking-tight">Prunae</span>
            <span className="hidden rounded border border-border bg-card px-1.5 py-0.5 font-mono text-[10.5px] text-muted-foreground sm:inline-block">
              MIT
            </span>
          </div>

          <nav
            aria-label="Landing navigation"
            className="hidden items-center gap-6 text-[13px] text-muted-foreground md:flex"
          >
            <a href="#pipeline" className="transition-colors duration-150 hover:text-foreground">
              Pipeline
            </a>
            <a href="#capabilities" className="transition-colors duration-150 hover:text-foreground">
              Capabilities
            </a>
            <a href="#self-host" className="transition-colors duration-150 hover:text-foreground">
              Self-host
            </a>
            <a
              href={GITHUB_REPO_URL}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 transition-colors duration-150 hover:text-foreground"
            >
              <Github className="size-3.5" aria-hidden={true} />
              GitHub
            </a>
          </nav>

          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              onClick={toggleTheme}
              aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
              className="text-muted-foreground hover:text-foreground"
            >
              {theme === "dark" ? <Sun className="size-4" /> : <Moon className="size-4" />}
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={onSignIn} className="pressable text-[13px]">
              Sign in
            </Button>
            <Button asChild size="sm" className="pressable text-[13px]">
              <a href={GITHUB_APP_INSTALL_URL} target="_blank" rel="noreferrer">
                Install @prunae
              </a>
            </Button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-5xl px-4 sm:px-6">
        <section className="pt-16 pb-14 sm:pt-24 sm:pb-20">
          <motion.div
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.28, ease: EASE_OUT }}
            className="max-w-2xl"
          >
            <div className="mb-6 inline-flex items-center gap-2 rounded-full border border-border bg-card px-3 py-1 text-[12px] text-muted-foreground">
              <span className="size-1.5 rounded-full bg-ember" aria-hidden={true} />
              Open-source PR reviewer on Cloudflare Workers &amp; Ember
            </div>

            <h1 className="text-3xl font-semibold tracking-tight text-foreground sm:text-5xl sm:leading-[1.08]">
              Evidence-based code review.
              <span className="block text-muted-foreground">Zero noise on every pull request.</span>
            </h1>

            <p className="mt-5 max-w-xl text-[15px] leading-relaxed text-muted-foreground sm:text-[16px]">
              Prunae reviews pull requests in bounded stages, verifies every finding through an adversarial critique
              gate, and posts only concrete, diff-grounded comments—with full cost observability and one-command
              self-hosting.
            </p>

            <div className="mt-8 flex flex-wrap items-center gap-3">
              <Button asChild size="lg" className="pressable h-10 px-4 text-[13.5px]">
                <a href={GITHUB_APP_INSTALL_URL} target="_blank" rel="noreferrer">
                  <Github className="size-4" aria-hidden={true} />
                  Install @prunae on GitHub
                </a>
              </Button>
              <Button
                type="button"
                variant="outline"
                size="lg"
                onClick={onSignIn}
                className="pressable h-10 px-4 text-[13.5px]"
              >
                Sign in to dashboard
                <ArrowRight className="size-3.5" aria-hidden={true} />
              </Button>
              {previewAvailable ? (
                <button
                  type="button"
                  onClick={signIn.preview}
                  className="inline-flex h-10 items-center gap-1 px-2 text-[13px] text-muted-foreground transition-colors duration-150 hover:text-foreground"
                >
                  Explore preview
                  <ArrowRight className="size-3.5" aria-hidden={true} />
                </button>
              ) : null}
            </div>

            <div className="mt-7 inline-flex max-w-full items-center gap-2 rounded-lg border border-border bg-card px-3 py-2 font-mono text-[12px] text-muted-foreground">
              <Terminal className="size-3.5 shrink-0 text-ember" aria-hidden={true} />
              <code className="truncate text-foreground">{CLONE_CMD}</code>
              <button
                type="button"
                onClick={copyCloneCommand}
                aria-label="Copy clone command"
                className="ml-1 inline-flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                {copied ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
              </button>
            </div>
          </motion.div>

          <motion.div
            id="pipeline"
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.32, delay: 0.06, ease: EASE_OUT }}
            className="mt-14 scroll-mt-20 rounded-xl border border-border bg-card shadow-[0_1px_0_0_oklch(1_0_0/4%)_inset]"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3 text-[12px]">
              <div className="flex items-center gap-2 font-mono text-muted-foreground">
                <span className="size-2 rounded-full bg-success" aria-hidden={true} />
                <span className="text-foreground">freecorps/prunae</span>
                <span>·</span>
                <span>PR #42</span>
                <span>·</span>
                <span className="tabular-nums">38.4s</span>
                <span>·</span>
                <span className="tabular-nums">0.14 cr</span>
              </div>
              <span className="inline-flex items-center gap-1.5 rounded-full border border-success/30 bg-success/10 px-2.5 py-0.5 font-mono text-[11px] font-medium text-success">
                <CheckCircle2 className="size-3" aria-hidden={true} />1 proven · 2 dismissed by critique
              </span>
            </div>

            <div className="grid gap-px bg-border sm:grid-cols-4">
              {PIPELINE_STAGES.map((stage) => (
                <div key={stage.step} className="bg-card p-4">
                  <div className="flex items-center justify-between">
                    <span className="font-mono text-[11px] text-ember">{stage.step}</span>
                    <span className="size-1.5 rounded-full bg-success" aria-hidden={true} />
                  </div>
                  <p className="mt-2 text-[13px] font-medium text-foreground">{stage.label}</p>
                  <p className="mt-0.5 text-[12px] leading-snug text-muted-foreground">{stage.detail}</p>
                </div>
              ))}
            </div>

            <div className="border-t border-border bg-background/50 p-4 sm:p-5">
              <div className="rounded-lg border border-border bg-card p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="rounded bg-ember-soft px-1.5 py-0.5 font-mono text-[10.5px] font-medium tracking-wide text-ember uppercase">
                      proven · high
                    </span>
                    <span className="font-mono text-[12px] text-muted-foreground">
                      apps/api/ember/reviewPipeline.ts:142
                    </span>
                  </div>
                  <span className="font-mono text-[11px] text-muted-foreground tabular-nums">confidence 0.94</span>
                </div>
                <p className="mt-2.5 text-[13.5px] font-medium text-foreground">
                  Fallback to provider default model when repository override is unset
                </p>
                <p className="mt-1 text-[12.5px] leading-relaxed text-muted-foreground">
                  Repositories synced directly from GitHub have{" "}
                  <code className="font-mono text-foreground">reviewModel: undefined</code>. Without a provider default
                  fallback, the first webhook triggers{" "}
                  <code className="font-mono text-foreground">no_review_model</code> before any review part starts.
                </p>
              </div>
            </div>
          </motion.div>
        </section>

        <section id="capabilities" className="scroll-mt-20 border-t border-border py-16 sm:py-20">
          <div className="max-w-xl">
            <p className="font-mono text-[11.5px] tracking-wider text-ember uppercase">Architecture</p>
            <h2 className="mt-2 text-2xl font-semibold tracking-tight sm:text-3xl">
              Built for precision, not comment volume.
            </h2>
            <p className="mt-2.5 text-[14px] leading-relaxed text-muted-foreground">
              Every stage is observable, budgeted, and stored on your organization&apos;s isolated SQLite shard.
            </p>
          </div>

          <div className="mt-10 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {CAPABILITIES.map((item) => {
              const Icon = item.icon;
              return (
                <div
                  key={item.title}
                  className="rounded-xl border border-border bg-card p-5 transition-colors duration-150 hover:border-foreground/20"
                >
                  <div className="flex size-8 items-center justify-center rounded-lg border border-border bg-background text-ember">
                    <Icon className="size-4" aria-hidden={true} />
                  </div>
                  <h3 className="mt-4 text-[14px] font-semibold tracking-tight text-foreground">{item.title}</h3>
                  <p className="mt-1.5 text-[13px] leading-relaxed text-muted-foreground">{item.description}</p>
                </div>
              );
            })}
          </div>
        </section>

        <section id="self-host" className="scroll-mt-20 border-t border-border py-16 sm:py-20">
          <div className="grid gap-6 lg:grid-cols-2">
            <div className="rounded-xl border border-border bg-card p-6">
              <p className="font-mono text-[11px] tracking-wider text-ember uppercase">Self-hosted · MIT</p>
              <h2 className="mt-2 text-xl font-semibold tracking-tight">Clone it and go straight to sign-in.</h2>
              <p className="mt-2.5 text-[13.5px] leading-relaxed text-muted-foreground">
                When you clone or fork Prunae for your own team, the marketing landing page stays disabled by default (
                <code className="font-mono text-foreground">VITE_ENABLE_LANDING</code> is opt-in only). Your deployment
                opens directly to authentication and your organization workspace.
              </p>
              <div className="mt-5 flex flex-wrap items-center gap-2.5">
                <Button asChild variant="outline" size="sm" className="pressable text-[13px]">
                  <a href={GITHUB_REPO_URL} target="_blank" rel="noreferrer">
                    <Github className="size-3.5" aria-hidden={true} />
                    View source on GitHub
                  </a>
                </Button>
                <Button type="button" variant="ghost" size="sm" onClick={onSignIn} className="pressable text-[13px]">
                  Sign in here
                  <ArrowRight className="size-3.5" aria-hidden={true} />
                </Button>
              </div>
            </div>

            <div className="rounded-xl border border-border bg-card p-6 font-mono text-[12px]">
              <p className="text-[11px] tracking-wider text-muted-foreground uppercase">Deploy on Cloudflare Workers</p>
              <div className="mt-4 space-y-2.5 rounded-lg border border-border bg-background p-4 leading-relaxed">
                <p className="text-muted-foreground"># 1. Install dependencies</p>
                <p className="text-foreground">bun install</p>
                <p className="pt-1 text-muted-foreground"># 2. Deploy the Ember API Worker + Durable Objects</p>
                <p className="text-foreground">cd apps/api &amp;&amp; bunx ember deploy --env prod</p>
                <p className="pt-1 text-muted-foreground"># 3. Build self-hosted UI (no landing page)</p>
                <p className="text-foreground">cd apps/web &amp;&amp; bun run build</p>
              </div>
            </div>
          </div>
        </section>
      </main>

      <footer className="border-t border-border">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-4 px-4 py-8 text-[12.5px] text-muted-foreground sm:px-6">
          <div className="flex items-center gap-2">
            <PrunaeMark size="sm" />
            <span>Prunae · Open-source under MIT</span>
          </div>
          <div className="flex items-center gap-5">
            <a href={GITHUB_REPO_URL} target="_blank" rel="noreferrer" className="hover:text-foreground">
              GitHub
            </a>
            <a href={GITHUB_APP_INSTALL_URL} target="_blank" rel="noreferrer" className="hover:text-foreground">
              Install App
            </a>
            <button type="button" onClick={onSignIn} className="hover:text-foreground">
              Sign in
            </button>
          </div>
        </div>
      </footer>
    </div>
  );
}
