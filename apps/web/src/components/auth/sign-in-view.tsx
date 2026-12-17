import { ArrowLeft, ArrowRight, Github, LoaderCircle } from "lucide-react";
import { motion } from "motion/react";
import { useEffect, useId, useState, type FormEvent, type ReactNode } from "react";
import { PrunaeMark } from "@/components/brand/prunae-mark";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useSession } from "@/lib/session";
import { EASE_OUT } from "@/lib/motion";
import { cn } from "@/lib/utils";

type Mode = "sign-in" | "sign-up";
type Field = "name" | "email" | "password";
type Pending = "email" | "github" | null;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_PASSWORD = 8;

function validate(mode: Mode, values: Record<Field, string>): Partial<Record<Field, string>> {
  const errors: Partial<Record<Field, string>> = {};
  if (mode === "sign-up" && !values.name.trim()) errors.name = "Enter your name.";
  if (!values.email.trim()) errors.email = "Enter your email.";
  else if (!EMAIL_RE.test(values.email.trim())) errors.email = "That doesn't look like an email address.";
  if (!values.password) errors.password = "Enter your password.";
  else if (mode === "sign-up" && values.password.length < MIN_PASSWORD)
    errors.password = `Use at least ${MIN_PASSWORD} characters.`;
  return errors;
}

/**
 * Centered sign-in card: GitHub OAuth first (most Prunae users arrive from GitHub), email/password below, inline
 * validation after the first submit or blur, and a quiet way into the local preview when no API is attached.
 */
export interface SignInViewProps {
  /** Optional back action shown when the hosted landing page is enabled. */
  onBack?: () => void;
}

function readOAuthCallbackError(): string | null {
  if (typeof window === "undefined") return null;
  const searchParams = new URLSearchParams(window.location.search);
  const hashQuery = window.location.hash.includes("?")
    ? window.location.hash.slice(window.location.hash.indexOf("?") + 1)
    : "";
  const hashParams = new URLSearchParams(hashQuery);
  const code = (searchParams.get("error") ?? hashParams.get("error"))?.trim();
  if (!code) return null;
  const description = (searchParams.get("error_description") ?? hashParams.get("error_description"))?.trim();
  if (description) return description;
  if (code === "signup_restricted") {
    return "Sign-up is currently limited to members of authorized GitHub organizations.";
  }
  if (code === "signup_disabled") {
    return "New registrations are currently disabled.";
  }
  return `Sign-in could not be completed (${code}).`;
}

export function SignInView({ onBack }: SignInViewProps = {}) {
  const { signIn, signUp, backend, previewAvailable } = useSession();
  const [mode, setMode] = useState<Mode>("sign-in");
  const [values, setValues] = useState<Record<Field, string>>({ name: "", email: "", password: "" });
  const [touched, setTouched] = useState<Partial<Record<Field, boolean>>>({});
  const [submitted, setSubmitted] = useState(false);
  const [pending, setPending] = useState<Pending>(null);
  const [formError, setFormError] = useState<string | null>(() => readOAuthCallbackError());
  const id = useId();

  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    if (!params.has("error") && !params.has("error_description")) return;
    params.delete("error");
    params.delete("error_description");
    const nextSearch = params.toString();
    const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ""}${window.location.hash}`;
    window.history.replaceState(null, "", nextUrl);
  }, []);

  const errors = validate(mode, values);
  const visibleError = (field: Field) => (submitted || touched[field] ? errors[field] : undefined);

  const update = (field: Field) => (event: { target: { value: string } }) => {
    setValues((prev) => ({ ...prev, [field]: event.target.value }));
    setFormError(null);
  };

  const onSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSubmitted(true);
    if (Object.keys(errors).length > 0 || pending) return;
    setPending("email");
    setFormError(null);
    const input = { email: values.email.trim(), password: values.password };
    const result =
      mode === "sign-in" ? await signIn.email(input) : await signUp.email({ ...input, name: values.name.trim() });
    if (!result.ok) {
      setFormError(result.error);
      setPending(null);
    }
  };

  const onGithub = async () => {
    if (pending) return;
    setPending("github");
    setFormError(null);
    const result = await signIn.github();
    if (!result.ok) {
      setFormError(result.error);
      setPending(null);
    }
  };

  const switchMode = () => {
    setMode((m) => (m === "sign-in" ? "sign-up" : "sign-in"));
    setSubmitted(false);
    setTouched({});
    setFormError(null);
  };

  const fieldProps = (field: Field) => {
    const error = visibleError(field);
    return {
      id: `${id}-${field}`,
      name: field,
      value: values[field],
      onChange: update(field),
      onBlur: () => setTouched((prev) => ({ ...prev, [field]: true })),
      "aria-invalid": error ? true : undefined,
      "aria-describedby": error ? `${id}-${field}-error` : undefined,
      disabled: pending !== null,
      className: "h-9 bg-background/60 text-[13px]",
    };
  };

  return (
    <div className="flex min-h-svh items-center justify-center bg-background px-4 py-12">
      <motion.div
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.24, ease: EASE_OUT }}
        className="w-full max-w-[360px]"
      >
        {onBack ? (
          <div className="mb-5 flex justify-center">
            <button
              type="button"
              onClick={onBack}
              className="group inline-flex items-center gap-1.5 text-[12.5px] text-muted-foreground outline-none transition-colors duration-150 hover:text-foreground focus-visible:text-foreground"
            >
              <ArrowLeft
                className="size-3.5 transition-transform duration-150 ease-out-strong group-hover:-translate-x-0.5"
                aria-hidden="true"
              />
              Back to prunae.dev
            </button>
          </div>
        ) : null}
        <div className="mb-7 flex flex-col items-center gap-4 text-center">
          <PrunaeMark size="lg" />
          <div className="space-y-1">
            <h1 className="text-lg font-semibold tracking-tight">
              {mode === "sign-in" ? "Sign in to Prunae" : "Create your Prunae account"}
            </h1>
            <p className="text-[13px] text-muted-foreground">Evidence-based reviews for every pull request.</p>
          </div>
        </div>

        <div className="rounded-xl border border-border bg-card p-5 shadow-[0_1px_0_0_oklch(1_0_0/4%)_inset]">
          <Button
            type="button"
            variant="outline"
            className="pressable h-9 w-full text-[13px]"
            onClick={() => void onGithub()}
            disabled={pending !== null}
          >
            {pending === "github" ? <LoaderCircle className="animate-spin" /> : <Github />}
            Continue with GitHub
          </Button>

          <div className="my-4 flex items-center gap-3 text-[11px] tracking-wide text-muted-foreground uppercase">
            <span className="h-px flex-1 bg-border" />
            or
            <span className="h-px flex-1 bg-border" />
          </div>

          <form noValidate onSubmit={(event) => void onSubmit(event)} className="flex flex-col gap-3.5">
            {mode === "sign-up" ? (
              <FormField label="Name" htmlFor={`${id}-name`} error={visibleError("name")} errorId={`${id}-name-error`}>
                <Input {...fieldProps("name")} autoComplete="name" placeholder="Ada Lovelace" />
              </FormField>
            ) : null}
            <FormField
              label="Email"
              htmlFor={`${id}-email`}
              error={visibleError("email")}
              errorId={`${id}-email-error`}
            >
              <Input {...fieldProps("email")} type="email" autoComplete="email" placeholder="you@company.com" />
            </FormField>
            <FormField
              label="Password"
              htmlFor={`${id}-password`}
              error={visibleError("password")}
              errorId={`${id}-password-error`}
            >
              <Input
                {...fieldProps("password")}
                type="password"
                autoComplete={mode === "sign-in" ? "current-password" : "new-password"}
                placeholder={mode === "sign-up" ? `At least ${MIN_PASSWORD} characters` : "Your password"}
              />
            </FormField>

            <div aria-live="polite" className="empty:hidden">
              {formError ? (
                <p
                  role="alert"
                  className="rounded-md border border-destructive/30 bg-destructive/8 px-3 py-2 text-[12.5px] leading-snug text-destructive"
                >
                  {formError}
                </p>
              ) : null}
            </div>

            <Button type="submit" className="pressable mt-1 h-9 w-full text-[13px]" disabled={pending !== null}>
              {pending === "email" ? (
                <>
                  <LoaderCircle className="animate-spin" />
                  {mode === "sign-in" ? "Signing in…" : "Creating account…"}
                </>
              ) : mode === "sign-in" ? (
                "Sign in"
              ) : (
                "Create account"
              )}
            </Button>
          </form>
        </div>

        <p className="mt-5 text-center text-[13px] text-muted-foreground">
          {mode === "sign-in" ? "New to Prunae?" : "Already have an account?"}{" "}
          <button
            type="button"
            onClick={switchMode}
            className="font-medium text-foreground underline-offset-4 outline-none hover:underline focus-visible:underline"
          >
            {mode === "sign-in" ? "Create an account" : "Sign in"}
          </button>
        </p>

        {previewAvailable ? (
          <div className="mt-8 flex flex-col items-center gap-2 border-t border-dashed border-border pt-5 text-center">
            {backend === "offline" ? (
              <p className="font-mono text-[11px] text-muted-foreground">
                <span className="mr-1.5 inline-block size-1.5 rounded-full bg-ember align-middle" aria-hidden="true" />
                No API attached
              </p>
            ) : null}
            <button
              type="button"
              onClick={signIn.preview}
              className="group inline-flex items-center gap-1 text-[13px] text-muted-foreground outline-none transition-colors duration-150 hover:text-foreground focus-visible:text-foreground"
            >
              Explore the preview workspace
              <ArrowRight
                className="size-3.5 transition-transform duration-150 ease-out-strong group-hover:translate-x-0.5"
                aria-hidden="true"
              />
            </button>
          </div>
        ) : null}
      </motion.div>
    </div>
  );
}

function FormField({
  label,
  htmlFor,
  error,
  errorId,
  children,
}: {
  label: string;
  htmlFor: string;
  error: string | undefined;
  errorId: string;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={htmlFor} className="text-[12.5px] font-medium text-muted-foreground">
        {label}
      </Label>
      {children}
      {error ? (
        <p id={errorId} className={cn("text-[12px] leading-snug text-destructive")}>
          {error}
        </p>
      ) : null}
    </div>
  );
}
