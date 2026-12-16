import { Check, Copy, ExternalLink, Github, LogOut, Moon, RotateCcw, Sun } from "lucide-react";
import { useCallback, useMemo, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { SegmentedControl } from "@/components/costs/segmented-control";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { useSession } from "@/lib/session";
import { useTheme } from "@/lib/theme-context";
import { useReviewsData } from "@/lib/use-reviews-data";
import { GITHUB_APP_INSTALL_URL, VIEWS } from "@/lib/views";
import { cn } from "@/lib/utils";
import { ViewHeader } from "./placeholder-view";

/* -------------------------------------------------------------------------------------------------------------------
 * Workspace defaults (kept per org in this browser until the API stores org settings)
 * ----------------------------------------------------------------------------------------------------------------- */

const SETTINGS_STORAGE_PREFIX = "prunae-workspace-settings:";
const BUDGETS = [120, 300, 600, 900] as const;
type Budget = (typeof BUDGETS)[number];

interface WorkspaceDefaults {
  budgetSeconds: Budget;
  autoReviewNewRepos: boolean;
  reviewDrafts: boolean;
  incrementalFollowUps: boolean;
  summaryComment: boolean;
}

const DEFAULTS: WorkspaceDefaults = {
  budgetSeconds: 300,
  autoReviewNewRepos: true,
  reviewDrafts: false,
  incrementalFollowUps: true,
  summaryComment: true,
};

function readDefaults(orgKey: string): WorkspaceDefaults {
  try {
    const raw = globalThis.localStorage?.getItem(SETTINGS_STORAGE_PREFIX + orgKey);
    if (!raw) return DEFAULTS;
    const parsed = JSON.parse(raw) as Partial<WorkspaceDefaults>;
    return {
      budgetSeconds: BUDGETS.includes(parsed.budgetSeconds as Budget)
        ? (parsed.budgetSeconds as Budget)
        : DEFAULTS.budgetSeconds,
      autoReviewNewRepos: parsed.autoReviewNewRepos ?? DEFAULTS.autoReviewNewRepos,
      reviewDrafts: parsed.reviewDrafts ?? DEFAULTS.reviewDrafts,
      incrementalFollowUps: parsed.incrementalFollowUps ?? DEFAULTS.incrementalFollowUps,
      summaryComment: parsed.summaryComment ?? DEFAULTS.summaryComment,
    };
  } catch {
    return DEFAULTS;
  }
}

function writeDefaults(orgKey: string, value: WorkspaceDefaults | null): void {
  try {
    if (value) globalThis.localStorage?.setItem(SETTINGS_STORAGE_PREFIX + orgKey, JSON.stringify(value));
    else globalThis.localStorage?.removeItem(SETTINGS_STORAGE_PREFIX + orgKey);
  } catch {
    // Storage can be unavailable (private mode): the defaults still apply for this session.
  }
}

const TOGGLES: readonly { key: Exclude<keyof WorkspaceDefaults, "budgetSeconds">; label: string; hint: string }[] = [
  {
    key: "autoReviewNewRepos",
    label: "Auto-review new repositories",
    hint: "Repositories the GitHub App gains access to start with auto-review on.",
  },
  {
    key: "reviewDrafts",
    label: "Review draft pull requests",
    hint: "Off: drafts wait until they are marked ready for review.",
  },
  {
    key: "incrementalFollowUps",
    label: "Incremental follow-up reviews",
    hint: "New pushes review only the commits since the last reviewed SHA.",
  },
  {
    key: "summaryComment",
    label: "Post a summary comment",
    hint: "A walkthrough and verdict on the pull request alongside inline findings.",
  },
];

/* -------------------------------------------------------------------------------------------------------------------
 * View
 * ----------------------------------------------------------------------------------------------------------------- */

/** Workspace settings: the GitHub App, review defaults, appearance, keyboard shortcuts and the danger zone. */
export function SettingsView() {
  const { activeOrg, session, signOut } = useSession();
  const orgKey = activeOrg?.id ?? "none";
  return <SettingsContent key={orgKey} orgKey={orgKey} live={session?.mode === "live"} signOut={signOut} />;
}

function SettingsContent({ orgKey, live, signOut }: { orgKey: string; live: boolean; signOut: () => Promise<void> }) {
  const { activeOrg } = useSession();
  const { repositories } = useReviewsData();
  const { theme, setTheme } = useTheme();
  const [defaults, setDefaults] = useState<WorkspaceDefaults>(() => readDefaults(orgKey));

  const save = useCallback(
    (patch: Partial<WorkspaceDefaults>) => {
      setDefaults((prev) => {
        const next = { ...prev, ...patch };
        writeDefaults(orgKey, next);
        return next;
      });
    },
    [orgKey],
  );

  const installed = repositories.filter((r) => r.enabled);
  const autoReviewing = installed.filter((r) => r.autoReview).length;
  const webhookUrl = useMemo(
    () => `${typeof window === "undefined" ? "" : window.location.origin}/webhooks/github`,
    [],
  );

  return (
    <div className="space-y-6">
      <ViewHeader
        title="Settings"
        description={`${activeOrg?.name ?? "Workspace"} · GitHub App, review defaults and appearance.`}
      />

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_320px]">
        <div className="flex min-w-0 flex-col gap-4">
          <Card title="GitHub App" aside={<StatusPill ok={installed.length > 0} />}>
            <div className="flex items-start gap-3">
              <span className="inline-flex size-9 shrink-0 items-center justify-center rounded-lg border border-border bg-background">
                <Github className="size-4" aria-hidden="true" />
              </span>
              <div className="min-w-0 flex-1">
                <p className="text-[13px] font-medium">
                  Prunae <span className="font-mono text-[12px] font-normal text-muted-foreground">@prunae</span>
                </p>
                <p className="text-[12.5px] text-muted-foreground">
                  Comments as <span className="font-mono text-foreground">prunae[bot]</span>. Mention{" "}
                  <span className="font-mono text-foreground">@prunae</span> on any pull request to review on demand.
                </p>
              </div>
              <Button asChild size="sm" variant="outline" className="pressable h-7 shrink-0 gap-1.5 px-2 text-[12px]">
                <a href={GITHUB_APP_INSTALL_URL} target="_blank" rel="noreferrer">
                  {installed.length > 0 ? "Manage" : "Install"}
                  <ExternalLink className="size-3" aria-hidden="true" />
                </a>
              </Button>
            </div>
            <dl className="mt-4 grid grid-cols-3 gap-px overflow-hidden rounded-lg border border-border bg-border">
              <Stat label="Repositories" value={installed.length} />
              <Stat label="Auto-review" value={autoReviewing} />
              <Stat label="Shard" value={activeOrg?.shard ?? "—"} mono />
            </dl>
            <WebhookUrl url={webhookUrl} />
          </Card>

          <Card
            title="Review defaults"
            aside={<span className="text-[11px] text-muted-foreground">Saved in this browser</span>}
          >
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-4">
              <div>
                <p className="text-[13px]">Review time budget</p>
                <p className="text-[12px] text-muted-foreground">
                  Wall-clock budget per review: parts get 70%, critique ends by 90%.
                </p>
              </div>
              <SegmentedControl
                label="Default review budget"
                variant="track"
                layoutId="settings-budget"
                value={String(defaults.budgetSeconds)}
                onChange={(value) => save({ budgetSeconds: Number(value) as Budget })}
                options={BUDGETS.map((b) => ({
                  id: String(b),
                  label: <span className="font-mono tabular-nums">{b}s</span>,
                  name: `${b} seconds`,
                }))}
              />
            </div>
            <ul className="m-0 list-none divide-y divide-border p-0">
              {TOGGLES.map((toggle) => (
                <li key={toggle.key} className="flex items-center justify-between gap-4 py-3 last:pb-0">
                  <div className="min-w-0">
                    <p className="text-[13px]" id={`setting-${toggle.key}`}>
                      {toggle.label}
                    </p>
                    <p className="text-[12px] text-muted-foreground">{toggle.hint}</p>
                  </div>
                  <Switch
                    checked={defaults[toggle.key]}
                    aria-labelledby={`setting-${toggle.key}`}
                    onCheckedChange={(checked) => save({ [toggle.key]: checked })}
                  />
                </li>
              ))}
            </ul>
          </Card>

          <Card title="Danger zone" className="border-destructive/30">
            <ul className="m-0 list-none divide-y divide-border p-0">
              <DangerRow
                title="Reset review defaults"
                hint="Restores the 300s budget and default review behavior for this workspace."
                action={
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="pressable h-7 gap-1.5 px-2 text-[12px]"
                    onClick={() => {
                      writeDefaults(orgKey, null);
                      setDefaults(DEFAULTS);
                      toast.success("Review defaults reset");
                    }}
                  >
                    <RotateCcw className="size-3" aria-hidden="true" />
                    Reset
                  </Button>
                }
              />
              <DangerRow
                title="Uninstall the GitHub App"
                hint="Prunae stops receiving webhooks; reviews, findings and rules stay on this workspace's shard."
                action={
                  <Button
                    asChild
                    size="sm"
                    variant="outline"
                    className="pressable h-7 gap-1.5 px-2 text-[12px] text-destructive hover:text-destructive"
                  >
                    <a href="https://github.com/settings/installations" target="_blank" rel="noreferrer">
                      Uninstall
                      <ExternalLink className="size-3" aria-hidden="true" />
                    </a>
                  </Button>
                }
              />
              <DangerRow
                title={live ? "Sign out" : "Leave preview"}
                hint={live ? "Ends this browser's session." : "Closes the preview workspace."}
                action={
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="pressable h-7 gap-1.5 px-2 text-[12px]"
                    onClick={() => void signOut()}
                  >
                    <LogOut className="size-3" aria-hidden="true" />
                    {live ? "Sign out" : "Leave"}
                  </Button>
                }
              />
            </ul>
          </Card>
        </div>

        <div className="flex flex-col gap-4">
          <Card title="Appearance">
            <SegmentedControl
              label="Theme"
              variant="track"
              layoutId="settings-theme"
              value={theme}
              onChange={setTheme}
              className="w-fit"
              options={[
                { id: "light", label: "Light", icon: <Sun aria-hidden="true" /> },
                { id: "dark", label: "Dark", icon: <Moon aria-hidden="true" /> },
              ]}
            />
            <p className="mt-2 text-[12px] text-muted-foreground">Dark-first. Saved in this browser.</p>
          </Card>
          <ShortcutsCard />
        </div>
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------------------------------------------------
 * Pieces
 * ----------------------------------------------------------------------------------------------------------------- */

function Card({
  title,
  aside,
  className,
  children,
}: {
  title: string;
  aside?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section aria-label={title} className={cn("rounded-xl border border-border bg-card p-4", className)}>
      <header className="mb-3 flex items-center gap-2">
        <h2 className="text-[13px] font-medium">{title}</h2>
        {aside ? <span className="ml-auto">{aside}</span> : null}
      </header>
      {children}
    </section>
  );
}

function StatusPill({ ok }: { ok: boolean }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-[11.5px] text-muted-foreground">
      <span aria-hidden="true" className={cn("size-1.5 rounded-full", ok ? "bg-success" : "bg-muted-foreground/50")} />
      {ok ? "Connected" : "Not installed"}
    </span>
  );
}

function Stat({ label, value, mono = false }: { label: string; value: ReactNode; mono?: boolean }) {
  return (
    <div className="min-w-0 bg-card px-3 py-2">
      <dt className="text-[11px] text-muted-foreground">{label}</dt>
      <dd className={cn("truncate font-mono tabular-nums", mono ? "text-[12px] leading-[22px]" : "text-[15px]")}>
        {value}
      </dd>
    </div>
  );
}

function WebhookUrl({ url }: { url: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      toast.error("Couldn't copy the webhook URL");
    }
  };
  return (
    <div className="mt-3 flex items-center gap-2">
      <span className="shrink-0 text-[12px] text-muted-foreground">Webhook URL</span>
      <code className="min-w-0 flex-1 truncate rounded-md border border-border bg-muted/40 px-2 py-1 font-mono text-[11.5px]">
        {url}
      </code>
      <Button
        type="button"
        size="icon-sm"
        variant="ghost"
        className="pressable size-7 shrink-0 text-muted-foreground hover:text-foreground"
        aria-label={copied ? "Webhook URL copied" : "Copy webhook URL"}
        onClick={() => void copy()}
      >
        {copied ? <Check className="size-3.5 text-success" aria-hidden="true" /> : <Copy className="size-3.5" />}
      </Button>
    </div>
  );
}

function DangerRow({ title, hint, action }: { title: string; hint: string; action: ReactNode }) {
  return (
    <li className="flex items-center justify-between gap-4 py-3 first:pt-0 last:pb-0">
      <div className="min-w-0">
        <p className="text-[13px]">{title}</p>
        <p className="text-[12px] text-muted-foreground">{hint}</p>
      </div>
      {action}
    </li>
  );
}

const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

function ShortcutsCard() {
  const rows: { keys: string[]; label: string }[] = [
    { keys: [IS_MAC ? "⌘" : "Ctrl", "K"], label: "Command palette" },
    ...VIEWS.map((view) => ({ keys: ["G", view.shortcut], label: view.label })),
    { keys: ["["], label: "Toggle sidebar" },
    { keys: [IS_MAC ? "⌥" : "Alt", "1–9"], label: "Switch organization" },
    { keys: ["J", "K"], label: "Next / previous review" },
    { keys: ["←", "→"], label: "Switch filter" },
    { keys: ["Esc"], label: "Back to the list" },
  ];
  return (
    <Card title="Keyboard shortcuts">
      <dl className="m-0 space-y-1.5">
        {rows.map((row) => (
          <div key={row.label} className="flex items-center justify-between gap-3 text-[12.5px]">
            <dt className="text-muted-foreground">{row.label}</dt>
            <dd className="m-0 flex items-center gap-1">
              {row.keys.map((key) => (
                <kbd
                  key={key}
                  className="inline-flex h-5 min-w-5 items-center justify-center rounded border border-border bg-background px-1 font-mono text-[10.5px]"
                >
                  {key}
                </kbd>
              ))}
            </dd>
          </div>
        ))}
      </dl>
    </Card>
  );
}
