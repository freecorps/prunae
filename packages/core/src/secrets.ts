/**
 * Deterministic secret-leak scanner over a parsed diff.
 *
 * Runs before any LLM call, in well under a millisecond per file: only lines the PR *adds* are inspected, against a
 * short list of credential shapes that are unambiguous on their own (provider prefixes, PEM private-key headers,
 * connection strings with an embedded password). Anything that reads as a placeholder (`EXAMPLE`, `DUMMY`, `xxxx`,
 * `000000`, `<REDACTED>`, `${VAR}`…) and fixture / sample files are ignored, so a hit is a real leak.
 *
 * A hit becomes a `critical` · `security` finding pre-graded `proven`. The secret is never echoed: titles and bodies
 * carry only its public prefix followed by a fixed mask (`ghp_****...****`).
 */
import { isTestPath } from "./symbols.ts";
import type { CritiqueGrade, DiffFile, Severity } from "./types.ts";

export const SECRET_RULE_IDS = [
  "aws_access_key",
  "github_token",
  "llm_api_key",
  "stripe_live_key",
  "slack_token",
  "private_key",
  "database_url",
  "aws_secret_key",
  "prunae_token",
  "password",
] as const;
export type SecretRuleId = (typeof SECRET_RULE_IDS)[number];

export interface SecretFinding {
  ruleId: SecretRuleId;
  path: string;
  /** Head-side line of the added line. */
  line: number;
  severity: Extract<Severity, "critical">;
  category: "security";
  confidence: number;
  critiqueGrade: Extract<CritiqueGrade, "proven">;
  title: string;
  body: string;
  /** The matched value, masked (prefix + `****...****`). Never the raw secret. */
  masked: string;
}

export interface SecretScanOptions {
  /** Also scan test, fixture and sample files (default false: their keys are almost always fakes). */
  includeTestFiles?: boolean;
  /** Stop after this many findings (default 50). */
  maxFindings?: number;
  /** Ignore added lines longer than this (minified bundles; default 4 000 characters). */
  maxLineLength?: number;
  /**
   * Skip a line that reads as a fake anywhere, such as in a comment (default true). With false only the matched value
   * is judged: for text about to leave a machine, a real key next to the word "example" is still a leak.
   */
  skipPlaceholderLines?: boolean;
  /**
   * Also report literal passwords (`password: "…"`), outside test and sample files (default false). They have no shape
   * of their own, so a hit is a reason not to send the text, not a proven leak.
   */
  passwords?: boolean;
}

interface SecretRule {
  id: SecretRuleId;
  label: string;
  pattern: RegExp;
  /** Characters of the match that are public (the provider prefix) and may be shown. */
  visiblePrefix: (match: RegExpExecArray) => string;
  /** The part of the match that must not look like a placeholder. */
  secretPart: (match: RegExpExecArray) => string;
  /** Custom mask (connection strings keep their scheme, user and host). */
  mask?: (match: RegExpExecArray) => string;
  /** Extra veto on a match. */
  reject?: (match: RegExpExecArray, path: string) => boolean;
}

const MASK = "****...****";

const prefixOf = (re: RegExp) => (m: RegExpExecArray) => re.exec(m[0])?.[0] ?? "";

const LOCAL_HOSTS = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[?::1\]?|host\.docker\.internal|db|database|postgres|mysql|redis|mongo|mongodb)(?::\d+)?$/i;

const PLACEHOLDER_PASSWORDS = /^(?:password|passwd|pass|pwd|secret|changeme|change_me|admin|root|postgres|mysql|redis|test|testing|example|dummy|sample|user|username|guest|default|\*+|x+|\.+|-+)$/i;

/** Files whose unquoted values are text. In code, `password = newPassword2` names a variable. */
const CONFIG_FILE = /(?:^|\/)\.env(?:\.[^/]*)?$|\.(?:env|ya?ml|properties|ini|toml|conf|cfg)$/i;

/** Upper case, lower case, digits, symbols: three of them read as a password, not as a word, a slug or a path. */
function looksLikePassword(value: string): boolean {
  return [/[a-z]/, /[A-Z]/, /\d/, /[^\w\s./:-]/].filter((kind) => kind.test(value)).length >= 3 && !/passw|secret|change/i.test(value);
}

const RULES: readonly SecretRule[] = [
  {
    id: "aws_access_key",
    label: "AWS access key ID",
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    visiblePrefix: (m) => m[0].slice(0, 4),
    secretPart: (m) => m[0].slice(4),
  },
  {
    id: "github_token",
    label: "GitHub token",
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{30,255}|github_pat_[A-Za-z0-9_]{40,255})\b/g,
    visiblePrefix: prefixOf(/^(?:gh[pousr]_|github_pat_)/),
    secretPart: (m) => m[0].replace(/^(?:gh[pousr]_|github_pat_)/, ""),
  },
  {
    id: "llm_api_key",
    label: "LLM provider API key",
    pattern: /\bsk-(?:proj|ant|amr|svcacct|admin)-[A-Za-z0-9_-]{24,}/g,
    visiblePrefix: prefixOf(/^sk-(?:proj|ant|amr|svcacct|admin)-/),
    secretPart: (m) => m[0].replace(/^sk-(?:proj|ant|amr|svcacct|admin)-/, ""),
  },
  {
    id: "stripe_live_key",
    label: "Stripe live secret key",
    pattern: /\b(?:sk|rk)_live_[A-Za-z0-9]{20,}\b/g,
    visiblePrefix: prefixOf(/^(?:sk|rk)_live_/),
    secretPart: (m) => m[0].replace(/^(?:sk|rk)_live_/, ""),
  },
  {
    id: "slack_token",
    label: "Slack token",
    pattern: /\bxox[baprs]-\d{6,}-[A-Za-z0-9-]{8,}/g,
    visiblePrefix: prefixOf(/^xox[baprs]-/),
    secretPart: (m) => m[0].replace(/^xox[baprs]-/, ""),
  },
  {
    id: "private_key",
    label: "private key",
    pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY(?: BLOCK)?-----/g,
    visiblePrefix: (m) => m[0],
    secretPart: () => "",
    mask: (m) => m[0],
  },
  {
    id: "database_url",
    label: "database URL with an embedded password",
    pattern: /\b(postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|mssql|sqlserver):\/\/([^:\s/@'"`]*):([^@\s'"`]+)@([^\s/'"`?#]+)/g,
    visiblePrefix: (m) => `${m[1] ?? ""}://${m[2] ?? ""}:`,
    secretPart: (m) => m[3] ?? "",
    mask: (m) => `${m[1] ?? ""}://${m[2] ?? ""}:****@${m[4] ?? ""}`,
    reject: (m) => {
      const password = m[3] ?? "";
      const host = m[4] ?? "";
      if (password.length < 4) return true;
      // Templated: ${DB_PASSWORD}, {{pass}}, <password>, %s. URL encoding (%40) is not.
      if (/[${}<>[\]]|%(?![0-9A-Fa-f]{2})/.test(password)) return true;
      if (PLACEHOLDER_PASSWORDS.test(password)) return true;
      return LOCAL_HOSTS.test(host);
    },
  },
  {
    // No prefix of its own: the name next to it says what it is.
    id: "aws_secret_key",
    label: "AWS secret access key",
    pattern: /(?:aws[_-]?secret(?:[_-]?access)?|secret[_-]?access)[_-]?key["'`]?\s*(?::\s*string\s*)?[:=]\s*["'`]?([A-Za-z0-9/+]{40})(?![A-Za-z0-9/+=])/gi,
    visiblePrefix: () => "",
    secretPart: (m) => m[1] ?? "",
  },
  {
    id: "prunae_token",
    label: "Prunae access token",
    pattern: /\bprl_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g,
    visiblePrefix: () => "prl_",
    secretPart: (m) => m[0].slice(4),
  },
  {
    id: "password",
    label: "password",
    pattern: /(?:password|passwd|pwd)["'`]?\s*(?::\s*string\s*)?[:=]\s*(?:"([^"\s]{8,128})"|'([^'\s]{8,128})'|([^\s"'`#]{8,128})\s*(?:#.*)?$)/gi,
    visiblePrefix: () => "",
    secretPart: (m) => m[1] ?? m[2] ?? m[3] ?? "",
    reject: (m, path) => {
      const value = m[1] ?? m[2] ?? m[3] ?? "";
      if (m[3] !== undefined && !CONFIG_FILE.test(path)) return true;
      return /^\.{0,2}\/|\$\{|\$\(|\{\{|^<.*>$|^\$\w+$/.test(value) || !looksLikePassword(value);
    },
  },
];

/** Markers that make a whole line (or a matched value) read as a fake. */
const PLACEHOLDER_LINE = /example|dummy|fake|placeholder|sample|mock|TEST_|whsec_test_|sk_test_|pk_test_|<redacted>|\[redacted\]|redacted|your[-_]?(?:api[-_]?)?(?:key|token|secret)|changeme|xxxx|000000/i;
const PLACEHOLDER_VALUE = /example|dummy|fake|placeholder|sample|test|xxxx|0000000|redacted|abcdefgh|12345678/i;

function looksLikePlaceholder(secret: string): boolean {
  if (secret === "") return false;
  if (PLACEHOLDER_VALUE.test(secret)) return true;
  if (/(.)\1{5,}/.test(secret)) return true; // aaaaaa, ******, 000000
  // A real key body is high-entropy: a handful of distinct characters is a fake.
  return secret.length >= 12 && new Set(secret).size < 8;
}

const TEMPLATE_NAME = /\.(?:example|sample|template|tmpl|dist)(?:\.\w+)?$/i;

/** Whether a file name says it is a template (`.env.example`), whatever folder it is in. */
export function isTemplatePath(path: string): boolean {
  return TEMPLATE_NAME.test(path);
}

const FIXTURE_PATH = /(?:^|\/)(?:__fixtures__|fixtures?|testdata|test-data|__mocks__|mocks?|examples?|samples?)(?:\/|$)|\.(?:example|sample|template|tmpl|dist)(?:\.[\w]+)?$|(?:^|\/)\.env\.(?:example|sample|template|dist)$/i;

/** Whether a path is a test, fixture or sample file the scanner skips by default. */
export function isSecretScanExempt(path: string): boolean {
  return isTestPath(path) || FIXTURE_PATH.test(path);
}

/** `ghp_****...****`: the public prefix, then a fixed mask. Never any character of the secret itself. */
export function maskSecret(prefix: string): string {
  return `${prefix}${MASK}`;
}

function findingFor(rule: SecretRule, path: string, line: number, masked: string): SecretFinding {
  const where = rule.id === "private_key" ? "A private key block" : `A ${rule.label} (${"`"}${masked}${"`"})`;
  return {
    ruleId: rule.id,
    path,
    line,
    severity: "critical",
    category: "security",
    confidence: 0.99,
    critiqueGrade: "proven",
    title: `Hard-coded ${rule.label} committed in the diff`,
    body: [
      `${where} is added on this line. Anyone with read access to the repository or its history can use it.`,
      "Revoke and rotate the credential now (removing the line does not un-leak it: it stays in the git history), then load it from a secret store or environment variable instead.",
    ].join(" "),
    masked,
  };
}

/**
 * Scans the added lines of a diff for leaked credentials. Deleted and context lines, binary files and (by default)
 * test / fixture / sample files are ignored. One finding per rule per line, in diff order.
 */
export function scanDiffForSecrets(files: readonly DiffFile[], options: SecretScanOptions = {}): SecretFinding[] {
  const max = Math.max(1, options.maxFindings ?? 50);
  const maxLineLength = Math.max(1, options.maxLineLength ?? 4_000);
  const skipLines = options.skipPlaceholderLines ?? true;
  const out: SecretFinding[] = [];
  for (const file of files) {
    if (file.isBinary || file.status === "deleted") continue;
    const path = file.newPath;
    if (!options.includeTestFiles && isSecretScanExempt(path)) continue;
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.kind !== "add" || line.newLine === null) continue;
        const text = line.content;
        if (text.length > maxLineLength || text.trim() === "") continue;
        if (skipLines && PLACEHOLDER_LINE.test(text)) continue;
        for (const rule of RULES) {
          if (rule.id === "password" && !(options.passwords && !isSecretScanExempt(path))) continue;
          rule.pattern.lastIndex = 0;
          for (let m = rule.pattern.exec(text); m !== null; m = rule.pattern.exec(text)) {
            if (rule.reject?.(m, path)) continue;
            const secret = rule.secretPart(m);
            if (looksLikePlaceholder(secret) || PLACEHOLDER_LINE.test(secret)) continue;
            const masked = rule.mask ? rule.mask(m) : maskSecret(rule.visiblePrefix(m));
            out.push(findingFor(rule, path, line.newLine, masked));
            break; // one finding per rule per line
          }
          rule.pattern.lastIndex = 0;
          if (out.length >= max) return out;
        }
      }
    }
  }
  return out;
}
