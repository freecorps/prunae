import { LoaderCircle } from "lucide-react";
import { useId, useState, type FormEvent, type ReactNode } from "react";
import { toast } from "sonner";
import type { RepositoryRow } from "@/components/reviews/types";
import { Button } from "@/components/ui/button";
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
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import {
  RULE_MAX_LENGTH,
  validateRule,
  type RuleErrors,
  type RuleInput,
  type RuleOutcome,
  type RuleRow,
} from "@/lib/use-rules-data";
import { cn } from "@/lib/utils";

export type RuleDialogMode = "create" | "edit" | "approve";

const COPY: Record<RuleDialogMode, { title: string; description: string; submit: string }> = {
  create: {
    title: "New rule",
    description: "A short instruction every review follows. Scope it to a path glob, or leave it repo-wide.",
    submit: "Create rule",
  },
  edit: { title: "Edit rule", description: "Changes apply to the next review.", submit: "Save rule" },
  approve: {
    title: "Review proposal",
    description: "Tighten the wording or scope before it starts steering reviews.",
    submit: "Approve rule",
  },
};

const ALL_REPOS = "__all__";

export interface RuleDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mode: RuleDialogMode;
  /** The rule being edited or approved. */
  rule?: RuleRow;
  defaultRepoId?: string;
  repositories: readonly RepositoryRow[];
  /** Resolves to the outcome; the dialog toasts failures and closes on success (the caller toasts success). */
  onSubmit: (input: RuleInput) => Promise<RuleOutcome>;
}

/** Create, edit or approve-with-edits a learned rule. Mount with a `key` per opening for fresh state. */
export function RuleDialog({ open, onOpenChange, mode, rule, defaultRepoId, repositories, onSubmit }: RuleDialogProps) {
  const id = useId();
  const copy = COPY[mode];
  const [text, setText] = useState(rule?.rule ?? "");
  const [pathGlob, setPathGlob] = useState(rule?.pathGlob ?? "");
  const [rationale, setRationale] = useState(rule?.rationale ?? "");
  const [repoId, setRepoId] = useState(rule?.repoId ?? defaultRepoId ?? ALL_REPOS);
  const [errors, setErrors] = useState<RuleErrors>({});
  const [saving, setSaving] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const found = validateRule({ rule: text, pathGlob });
    if (found.rule || found.pathGlob) {
      setErrors(found);
      document.getElementById(found.rule ? `${id}-rule` : `${id}-glob`)?.focus();
      toast.error("Check the highlighted fields", { description: found.rule ?? found.pathGlob });
      return;
    }
    setSaving(true);
    const result = await onSubmit({
      rule: text,
      ...(rationale.trim() ? { rationale } : {}),
      ...(pathGlob.trim() ? { pathGlob } : {}),
      ...(repoId !== ALL_REPOS ? { repoId } : {}),
    });
    setSaving(false);
    if (result.ok) onOpenChange(false);
    else toast.error("Couldn't save the rule", { description: result.error });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="gap-0 p-0 sm:max-w-lg">
        <form onSubmit={(e) => void submit(e)} noValidate>
          <DialogHeader className="border-b border-border px-5 py-4">
            <DialogTitle className="text-[15px] tracking-tight">{copy.title}</DialogTitle>
            <DialogDescription className="text-[12.5px]">{copy.description}</DialogDescription>
          </DialogHeader>
          <div className="space-y-4 px-5 py-4">
            <Field id={`${id}-rule`} label="Rule" error={errors.rule}>
              <Textarea
                id={`${id}-rule`}
                value={text}
                rows={3}
                maxLength={RULE_MAX_LENGTH + 50}
                placeholder="e.g. Flag SQL built by string concatenation in request handlers."
                onChange={(e) => {
                  setText(e.target.value);
                  setErrors((prev) => ({ ...prev, rule: undefined }));
                }}
                aria-invalid={errors.rule ? true : undefined}
                className="min-h-20 resize-none text-[13px]"
              />
              <span
                className={cn(
                  "self-end font-mono text-[11px] tabular-nums",
                  text.trim().length > RULE_MAX_LENGTH ? "text-destructive" : "text-muted-foreground",
                )}
              >
                {text.trim().length}/{RULE_MAX_LENGTH}
              </span>
            </Field>
            <div className={cn("grid gap-3", mode === "create" && "sm:grid-cols-2")}>
              <Field id={`${id}-glob`} label="Path glob" error={errors.pathGlob} hint="Blank applies repo-wide.">
                <Input
                  id={`${id}-glob`}
                  value={pathGlob}
                  placeholder="src/api/**"
                  spellCheck={false}
                  onChange={(e) => {
                    setPathGlob(e.target.value);
                    setErrors((prev) => ({ ...prev, pathGlob: undefined }));
                  }}
                  aria-invalid={errors.pathGlob ? true : undefined}
                  className="h-9 font-mono text-[12.5px]"
                />
              </Field>
              {mode === "create" ? (
                <div className="flex min-w-0 flex-col gap-1.5">
                  <Label htmlFor={`${id}-repo`} className="text-[12px] text-muted-foreground">
                    Repository
                  </Label>
                  <Select value={repoId} onValueChange={setRepoId}>
                    <SelectTrigger id={`${id}-repo`} className="h-9 w-full text-[12.5px]">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={ALL_REPOS} className="text-[12.5px]">
                        All repositories
                      </SelectItem>
                      {repositories.map((repo) => (
                        <SelectItem key={repo.id} value={repo.id} className="font-mono text-[12px]">
                          {repo.fullName}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              ) : null}
            </div>
            <Field id={`${id}-why`} label="Rationale" hint="Optional. Shown to reviewers next to the rule.">
              <Textarea
                id={`${id}-why`}
                value={rationale}
                rows={2}
                onChange={(e) => setRationale(e.target.value)}
                className="min-h-14 resize-none text-[13px]"
              />
            </Field>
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
              {copy.submit}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function Field({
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
