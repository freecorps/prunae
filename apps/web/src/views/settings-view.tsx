import { Check, Copy, ExternalLink, Github, LogOut, Moon, Sun } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { SegmentedControl } from "@/components/common/segmented-control";
import { Button } from "@/components/ui/button";
import { matchesSearch } from "@/lib/list-search";
import { useSession } from "@/lib/session";
import { anySettingMatches } from "@/lib/settings-search";
import { useTheme } from "@/lib/theme-context";
import { useReviewsData } from "@/lib/use-reviews-data";
import { GITHUB_APP_INSTALL_URL, VIEWS } from "@/lib/views";
import { cn } from "@/lib/utils";
import { ListSearch } from "@/components/common/list-search";
import { PageHeader } from "@/components/common/page-header";
import { OrgReviewDefaults } from "@/components/profile/review-profile-forms";
import { AutomationSettings } from "@/components/settings/automation-settings";
import { AUTOMATION_TOGGLES } from "@/components/settings/automation-toggles";
import { CodeIndexSettings } from "@/components/settings/code-index-settings";
import { DigestEmailSettings } from "@/components/settings/digest-email-settings";
import { LocalReviewTokens } from "@/components/settings/local-review-tokens";

/* -------------------------------------------------------------------------------------------------------------------
 * Cards
 * ----------------------------------------------------------------------------------------------------------------- */

const LEFT = ["github", "review", "tokens", "packages", "automation", "digest", "danger"] as const;
const RIGHT = ["appearance", "shortcuts"] as const;
type CardId = (typeof LEFT)[number] | (typeof RIGHT)[number];

/** Heading of every card, and the words inside it that the search also finds. */
function settingsCards(live: boolean): Record<CardId, { title: string; description?: string; keywords: string }> {
  return {
    github: { title: "GitHub App", keywords: "Prunae bot install manage repositories shard webhook URL" },
    review: {
      title: "Review defaults",
      description:
        "Org-wide review profile. Repositories override it in Repositories; .prunae.yaml on the PR base overrides both.",
      keywords: "",
    },
    tokens: {
      title: "Local review tokens",
      description:
        "To review changes before you push them. Local reviews must be on in the review profile. A token can only start local reviews and read yours, and expires in 90 days.",
      keywords: "CLI access create revoke",
    },
    packages: {
      title: "Package index",
      description:
        "Which repositories publish packages and which use them, read from their default branch on every push. A review warns in the dashboard when its pull request removes something another picked repository imports.",
      keywords: "cross-repo",
    },
    automation: {
      title: "Automatic reviews",
      description: "Apply to every repository of the organization.",
      keywords: AUTOMATION_TOGGLES.map((toggle) => `${toggle.label} ${toggle.hint}`).join(" "),
    },
    digest: {
      title: "Weekly digest",
      description:
        "Reviews, top findings and spend of the week, emailed to you on Mondays. Weeks without reviews are skipped. Only you are affected.",
      keywords: "email notifications",
    },
    danger: { title: "Danger zone", keywords: `uninstall GitHub App ${live ? "sign out log out" : "leave preview"}` },
    appearance: { title: "Appearance", keywords: "theme light dark mode" },
    shortcuts: { title: "Keyboard shortcuts", keywords: SHORTCUTS.map((row) => row.label).join(" ") },
  };
}

/* -------------------------------------------------------------------------------------------------------------------
 * View
 * ----------------------------------------------------------------------------------------------------------------- */

/** Workspace settings: the GitHub App, review defaults, appearance, keyboard shortcuts and the danger zone. */
export function SettingsView() {
  const { activeOrg, session, signOut } = useSession();
  const orgKey = activeOrg?.id ?? "none";
  return <SettingsContent key={orgKey} live={session?.mode === "live"} signOut={signOut} />;
}

function SettingsContent({ live, signOut }: { live: boolean; signOut: () => Promise<void> }) {
  const { activeOrg } = useSession();
  const { repositories } = useReviewsData();
  const { theme, setTheme } = useTheme();

  const installed = repositories.filter((r) => r.enabled);
  const autoReviewing = installed.filter((r) => r.autoReview).length;
  const webhookUrl = useMemo(
    () => `${typeof window === "undefined" ? "" : window.location.origin}/webhooks/github`,
    [],
  );

  const [search, setSearch] = useState("");
  const query = search.trim();
  const cards = settingsCards(live);
  const matches = (id: CardId) => {
    const { title, description = "", keywords } = cards[id];
    return matchesSearch(`${title} ${description} ${keywords}`, query);
  };
  const shown = (id: CardId) => matches(id) || (id === "review" && anySettingMatches(query));
  const card = (id: CardId) => {
    const { title, description } = cards[id];
    return { title, hidden: !shown(id), ...(description ? { description } : {}) };
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Settings"
        description={`${activeOrg?.name ?? "Workspace"} · GitHub App, review defaults and appearance.`}
      />

      <ListSearch label="Search settings" value={search} onChange={setSearch} className="w-full sm:max-w-72" />

      {[...LEFT, ...RIGHT].some(shown) ? null : (
        <output className="block py-10 text-center text-[13px] text-muted-foreground">
          No settings match this search.
        </output>
      )}

      {/* Cards that do not match are hidden, not unmounted: they may hold an unsaved draft or a token shown once. */}
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_320px]">
        <div hidden={!LEFT.some(shown)} className="flex min-w-0 flex-col gap-4">
          <Card {...card("github")} aside={<StatusPill ok={installed.length > 0} />}>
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
            {...card("review")}
            aside={<span className="font-mono text-[11px] text-muted-foreground">quiet · balanced · thorough</span>}
          >
            <OrgReviewDefaults search={matches("review") ? "" : query} />
          </Card>

          <Card {...card("tokens")}>
            <LocalReviewTokens />
          </Card>

          <Card {...card("packages")}>
            <CodeIndexSettings />
          </Card>

          <Card {...card("automation")}>
            <AutomationSettings />
          </Card>

          <Card {...card("digest")}>
            <DigestEmailSettings />
          </Card>

          <Card {...card("danger")} className="border-destructive/30">
            <ul className="m-0 list-none divide-y divide-border p-0">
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

        <div hidden={!RIGHT.some(shown)} className="flex flex-col gap-4">
          <Card {...card("appearance")}>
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
          <ShortcutsCard {...card("shortcuts")} />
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
  description,
  aside,
  hidden = false,
  className,
  children,
}: {
  title: string;
  description?: string;
  hidden?: boolean;
  aside?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section
      aria-label={title}
      hidden={hidden}
      className={cn("rounded-xl border border-border bg-card p-4", className)}
    >
      <header className="mb-3 flex items-start gap-2">
        <div className="min-w-0 space-y-0.5">
          <h2 className="text-[13px] font-medium">{title}</h2>
          {description ? <p className="text-[12px] text-muted-foreground">{description}</p> : null}
        </div>
        {aside ? <span className="ml-auto shrink-0 pt-px">{aside}</span> : null}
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

const SHORTCUTS: readonly { keys: string[]; label: string }[] = [
  { keys: [IS_MAC ? "⌘" : "Ctrl", "K"], label: "Command palette" },
  ...VIEWS.map((view) => ({ keys: ["G", view.shortcut], label: view.label })),
  { keys: ["["], label: "Toggle sidebar" },
  { keys: [IS_MAC ? "⌥" : "Alt", "1–9"], label: "Switch organization" },
  { keys: ["J", "K"], label: "Next / previous review" },
  { keys: ["←", "→"], label: "Switch filter" },
  { keys: ["Esc"], label: "Back to the list" },
];

function ShortcutsCard(props: { title: string; hidden: boolean }) {
  return (
    <Card {...props}>
      <dl className="m-0 space-y-1.5">
        {SHORTCUTS.map((row) => (
          <div key={row.label} className="flex items-center justify-between gap-3 text-[12.5px]">
            <dt className="text-muted-foreground">{row.label}</dt>
            <dd className="m-0 flex items-center gap-1">
              {row.keys.map((key) => (
                <kbd
                  key={key}
                  className="inline-flex h-5 min-w-5 items-center justify-center rounded border border-border bg-background px-1 font-mono text-[11px]"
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
