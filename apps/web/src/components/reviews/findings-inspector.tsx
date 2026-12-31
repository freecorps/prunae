import { ChevronRight, ExternalLink, ThumbsDown, ThumbsUp } from "lucide-react";
import { lazy, Suspense, useEffect, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { InlineCode } from "@/components/common/inline-code";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { useReviewsData } from "@/lib/use-reviews-data";
import { cn } from "@/lib/utils";
import {
  dropExplanation,
  findingLocation,
  githubCommentUrl,
  groupFindings,
  languageOf,
  noFindingsLabel,
  SEVERITY_LABEL,
  type FindingGroup,
} from "./format";
import { GradeBadge, SeverityMark } from "./review-badges";
import type { CodeSnippet, FindingFeedback, FindingRow, ReviewDetail } from "./types";

const HighlightedCode = lazy(() => import("./highlighted-code"));

/** The code a finding points at. Live findings read it from the archived diff when their card opens. */
function FindingCode({ finding }: { finding: FindingRow }) {
  const { loadSnippet } = useReviewsData();
  const [snippet, setSnippet] = useState<CodeSnippet | "failed" | null>(finding.snippet ?? null);

  useEffect(() => {
    if (finding.snippet) return;
    let current = true;
    const language = languageOf(finding.path);
    loadSnippet(finding.id).then(
      (loaded) => current && setSnippet(loaded && { ...loaded, ...(language ? { language } : {}) }),
      () => current && setSnippet("failed"),
    );
    return () => {
      current = false;
    };
    // Once per opened card: the archived diff never changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [finding.id]);

  if (snippet === "failed") return <p className="text-[12px] text-muted-foreground">The code could not be loaded.</p>;
  if (!snippet) return null;
  return (
    <Snippet label={`${finding.path} · L${snippet.startLine}`}>
      {snippet.language ? (
        <Suspense fallback={<PlainCode code={snippet.code} />}>
          <HighlightedCode code={snippet.code} language={snippet.language} />
        </Suspense>
      ) : (
        <PlainCode code={snippet.code} />
      )}
    </Snippet>
  );
}

export interface FindingsInspectorProps {
  detail: ReviewDetail;
  onFeedback: (findingId: string, feedback: FindingFeedback) => Promise<boolean>;
}

/** Findings grouped by severity, one issue per row (its other locations folded under "Also at"). */
export function FindingsInspector({ detail, onFeedback }: FindingsInspectorProps) {
  const visible: FindingRow[] = [];
  const userDismissed: FindingRow[] = [];
  const dropped: FindingRow[] = [];
  for (const finding of detail.findings) {
    if (finding.critiqueGrade === "dismissed") dropped.push(finding);
    else if (finding.status !== "dismissed") visible.push(finding);
    else if (
      finding.feedback === "dismiss" ||
      finding.publication !== undefined ||
      finding.githubCommentId !== undefined
    )
      userDismissed.push(finding);
    else dropped.push(finding);
  }
  const sections = groupFindings(visible);
  const dismissed = groupFindings(userDismissed).flatMap((section) => section.groups);
  const [given, setGiven] = useState<Record<string, FindingFeedback>>({});
  // The vote on an issue sits on one of its locations, not always the one shown.
  const voteOf = ({ primary, also }: FindingGroup) =>
    given[primary.id] ?? [primary, ...also].find((f) => f.feedback)?.feedback;

  const send = async (finding: FindingRow, feedback: FindingFeedback) => {
    setGiven((prev) => ({ ...prev, [finding.id]: feedback }));
    const ok = await onFeedback(finding.id, feedback);
    if (!ok) {
      setGiven((prev) => {
        const next = { ...prev };
        delete next[finding.id];
        return next;
      });
      toast.error("Couldn't save feedback", { description: "The Prunae API did not accept it. Try again shortly." });
      return;
    }
    if (feedback === "helpful") {
      toast.success("Marked helpful", { description: `Similar ${finding.category} findings will rank higher.` });
    } else {
      toast("Finding dismissed", { description: "Prunae learns from dismissals for this repository." });
    }
  };

  if (sections.length === 0 && !dismissed.length && !dropped.length) {
    return (
      <p className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-[12.5px] text-muted-foreground">
        {noFindingsLabel(detail)}
      </p>
    );
  }

  return (
    <div className="space-y-4">
      {sections.map((section) => (
        <section key={section.severity} aria-label={`${SEVERITY_LABEL[section.severity]} findings`}>
          <h3 className="mb-2 flex items-center gap-2 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
            <SeverityMark severity={section.severity} />
            {SEVERITY_LABEL[section.severity]}
            <span className="font-mono tabular-nums">{section.groups.length}</span>
          </h3>
          <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border">
            {section.groups.map((group) => (
              <li key={group.primary.id}>
                <FindingItem
                  group={group}
                  detail={detail}
                  given={voteOf(group)}
                  onFeedback={(feedback) => void send(group.primary, feedback)}
                />
              </li>
            ))}
          </ul>
        </section>
      ))}
      {dismissed.length > 0 ? (
        <section aria-label="Dismissed findings">
          <h3 className="mb-3 text-base font-semibold">
            Dismissed findings{" "}
            <span className="ml-1 rounded bg-muted px-1.5 font-mono text-xs">{dismissed.length}</span>
          </h3>
          <ul className="divide-y overflow-hidden rounded-lg border bg-muted/20">
            {dismissed.map((group) => (
              <li key={group.primary.id}>
                <FindingItem
                  group={group}
                  detail={detail}
                  given={voteOf(group)}
                  onFeedback={(feedback) => void send(group.primary, feedback)}
                />
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {dropped.length > 0 ? <DroppedDrafts drafts={dropped} /> : null}
    </div>
  );
}

/** Drafts the verifier dropped, folded away: they never reached the PR, but a wrong drop must be possible to spot. */
function DroppedDrafts({ drafts }: { drafts: readonly FindingRow[] }) {
  return (
    <Collapsible className="group/dropped">
      <CollapsibleTrigger className="-mx-1.5 flex min-h-8 items-center gap-1.5 rounded px-1.5 font-mono text-[11px] text-muted-foreground tabular-nums outline-none transition-colors duration-100 hover:text-foreground focus-visible:bg-accent/60">
        <ChevronRight
          aria-hidden="true"
          className="size-3.5 shrink-0 transition-transform duration-150 ease-[var(--ease-out-strong)] group-data-[state=open]/dropped:rotate-90 motion-reduce:transition-none"
        />
        {drafts.length} {drafts.length === 1 ? "draft" : "drafts"}{" "}
        {drafts.every((f) => f.critiqueGrade === "dismissed") ? "dropped by the verifier" : "withheld from publication"}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <ul aria-label="Dropped drafts" className="mt-2 divide-y overflow-hidden rounded-lg border bg-muted/20">
          {drafts.map((draft) => {
            const { label, reason, lines } =
              draft.critiqueGrade === "dismissed"
                ? dropExplanation(draft)
                : { label: "Filtered before publication", lines: [], reason: undefined };
            return (
              <li key={draft.id} className="space-y-2 px-3 py-3 wrap-anywhere">
                <div>
                  <p className="text-sm leading-snug font-medium">
                    <InlineCode text={draft.title} />
                  </p>
                  <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[11px] text-muted-foreground">
                    <span>{findingLocation(draft)}</span>
                    <span>{draft.category}</span>
                    <span className="inline-flex items-center gap-1">
                      <SeverityMark severity={draft.severity} />
                      {SEVERITY_LABEL[draft.severity]}
                    </span>
                  </p>
                </div>
                <p className="text-[12.5px] leading-relaxed text-muted-foreground">
                  <InlineCode text={draft.body} />
                </p>
                <p className="text-[12.5px] leading-relaxed">
                  <span className="font-medium">{label}</span>
                  {reason ? (
                    <>
                      {": "}
                      <InlineCode text={reason} />
                    </>
                  ) : null}
                </p>
                {lines.length > 0 ? (
                  <p className="font-mono text-[11px] text-muted-foreground">Decided by {lines.join(", ")}</p>
                ) : null}
              </li>
            );
          })}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  );
}

function FindingItem({
  group,
  detail,
  given,
  onFeedback,
}: {
  group: FindingGroup;
  detail: ReviewDetail;
  given: FindingFeedback | undefined;
  onFeedback: (feedback: FindingFeedback) => void;
}) {
  const { primary: finding, also } = group;
  const dismissed = finding.status === "dismissed" || given === "dismiss";

  return (
    <Collapsible className="group/finding">
      <CollapsibleTrigger
        aria-label={`${finding.title} — ${findingLocation(finding)}`}
        className="grid w-full grid-cols-[auto_minmax(0,1fr)] items-start gap-x-2.5 gap-y-2 px-3 py-4 @2xl:grid-cols-[auto_minmax(0,1fr)_auto] text-left outline-none transition-colors duration-100 hover:bg-accent/50 focus-visible:bg-accent/60"
      >
        <ChevronRight
          aria-hidden="true"
          className="mt-0.5 size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 ease-[var(--ease-out-strong)] group-data-[state=open]/finding:rotate-90 motion-reduce:transition-none"
        />
        <span className="min-w-0 flex-1">
          <span className="block text-sm leading-snug font-medium wrap-anywhere">
            <InlineCode text={finding.title} />
          </span>
          <span className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[11px] text-muted-foreground">
            <span className="truncate">{findingLocation(finding)}</span>
            {also.length > 0 ? <span>+{also.length} more</span> : null}
            <span>{finding.category}</span>
          </span>
        </span>
        <span className="col-start-2 flex flex-wrap items-center gap-1.5 @2xl:col-start-3">
          {finding.status === "dismissed" ? (
            <span className="inline-flex items-center gap-1 text-xs">
              <SeverityMark severity={finding.severity} />
              {SEVERITY_LABEL[finding.severity]}
            </span>
          ) : dismissed ? (
            <span className="text-[11px] text-muted-foreground">Dismissed</span>
          ) : null}
          {finding.critiqueGrade ? <GradeBadge grade={finding.critiqueGrade} /> : null}
        </span>
      </CollapsibleTrigger>

      <CollapsibleContent className="data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:duration-150 motion-reduce:animate-none">
        <div className="space-y-3 border-t border-border bg-muted/20 px-3 py-3 pl-9">
          <p className="text-[12.5px] leading-relaxed whitespace-pre-line text-foreground/90">
            <InlineCode text={finding.body} />
          </p>

          <FindingCode finding={finding} />

          {finding.suggestion ? (
            <Snippet label="Suggested change" accent>
              <Suspense fallback={<PlainCode code={finding.suggestion} />}>
                <HighlightedCode
                  code={finding.suggestion}
                  language={finding.snippet?.language ?? languageOf(finding.path) ?? "typescript"}
                  onCopy={() => toast.success("Suggestion copied")}
                />
              </Suspense>
            </Snippet>
          ) : null}

          {also.length > 0 ? (
            <div>
              <p className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">Also at</p>
              <ul className="mt-1 space-y-0.5 font-mono text-[11.5px]">
                {also.map((other) => (
                  <li key={other.id} className="flex items-center gap-2">
                    <span className="truncate">{findingLocation(other)}</span>
                    {other.githubCommentId ? (
                      <a
                        href={githubCommentUrl(detail.review, other.githubCommentId)}
                        target="_blank"
                        rel="noreferrer"
                        className="text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                      >
                        comment
                      </a>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            {finding.githubCommentId ? (
              <a
                href={githubCommentUrl(detail.review, finding.githubCommentId)}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-[12px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
              >
                <ExternalLink className="size-3" aria-hidden="true" />
                View on GitHub
              </a>
            ) : (
              <span className="text-[12px] text-muted-foreground">
                {finding.publication === "summary"
                  ? "In review summary"
                  : finding.publication === "inline"
                    ? "Inline comment"
                    : finding.status === "posted" || finding.status === "resolved" || finding.publication
                      ? "Posted"
                      : "Not posted"}
              </span>
            )}
            <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
              confidence {Math.round(finding.confidence * 100)}%
            </span>
            {finding.status === "dismissed" && given === "dismiss" ? (
              <Button type="button" size="sm" variant="ghost" onClick={() => onFeedback("helpful")}>
                Mark helpful
              </Button>
            ) : dismissed ? null : (
              <span className="ml-auto flex items-center gap-1">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={given === "helpful"}
                  className="pressable h-7 gap-1.5 px-2 text-[12px]"
                  onClick={() => onFeedback("helpful")}
                >
                  <ThumbsUp className="size-3.5" aria-hidden="true" />
                  Helpful
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="pressable h-7 gap-1.5 px-2 text-[12px] text-muted-foreground"
                  onClick={() => onFeedback("dismiss")}
                >
                  <ThumbsDown className="size-3.5" aria-hidden="true" />
                  Dismiss
                </Button>
              </span>
            )}
          </div>
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

function Snippet({ label, accent = false, children }: { label: string; accent?: boolean; children: ReactNode }) {
  return (
    <figure
      className={cn("overflow-hidden rounded-md border bg-background", accent ? "border-success/35" : "border-border")}
    >
      <figcaption
        className={cn(
          "border-b px-2.5 py-1 font-mono text-[11px]",
          accent ? "border-success/25 text-success" : "border-border text-muted-foreground",
        )}
      >
        {label}
      </figcaption>
      {children}
    </figure>
  );
}

/** Unhighlighted stand-in while the highlighter loads: same box, so nothing shifts when colors arrive. */
function PlainCode({ code }: { code: string }) {
  return (
    <pre className="overflow-auto p-3 font-mono text-[12px] leading-relaxed text-foreground">
      <code>{code}</code>
    </pre>
  );
}
