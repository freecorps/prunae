/** `* text`, `*text more` and a closing star-slash continue a block comment; `*items() {` and `*ptr = x` are code. */
const star = String.raw`\*+(?:[\s/@]|$|\w+\s+\w)`;
/** JSX wraps comments in braces. `#![attr]` is Rust, any other `#!` is a shebang. `#region` is only a label. */
const slash = String.raw`//|\{?/\*|${star}|#!(?!\[)|#(?:end)?region(?:\s+\w|\s*$)`;
const markup = String.raw`<!--|-->`;

/** File extension or bare file name, to what a trimmed comment line starts with. First match wins. */
const languages: [name: RegExp, comment: RegExp][] = [
  [/[./](?:[cm]?[jt]sx?|json[c5]?|c|cc|cpp|cxx|h|hh|hpp|cs|java|kts?|go|rs|swift|scala|dart|groovy|gradle|proto|prisma|zig|sol|css|scss|less)$/i,
    RegExp(`^(?:${slash})`)],
  [/[./](?:x?html?|xml|svg|vue|svelte|astro)$/i, RegExp(`^(?:${markup}|${slash})`)],
  [/[./](?:sql|lua|hs|elm|purs)$/i, RegExp(String.raw`^(?:--|\{-|-\}|#!|/\*|${star})`)],
  [/[./](?:py|pyi|rb|rake|sh|bash|zsh|fish|ya?ml|toml|pl|pm|r|jl|exs?|nix|cmake|graphql|gql|ps1|psm1|mk|dockerfile|makefile|gemfile|rakefile)$/i,
    /^(?:#|<#)/],
];
/** Unlisted files: anything that opens a comment in some common language. */
const unknown = RegExp(String.raw`^(?:${markup}|//|\{?/\*|\*|#|--|\{[-#]|\(\*|<%(?:#|--)|@\*|;|%|'[^']*$)`);

const blocks: [open: RegExp, close: string][] = [
  [/^\{?\/\*/, "*/"], [/^<!--/, "-->"], [/^--\[\[/, "]]"], [/^\{-/, "-}"], [/^<#/, "#>"],
];

/**
 * Whether a line is a comment in the language of `path`. `before` holds the lines visible above it, so prose inside an
 * open block comment is caught too. Code sharing a line with a leading comment counts as a comment.
 */
export function isCommentLine(path: string, line: string, before: readonly string[] = []): boolean {
  const comment = languages.find(([name]) => name.test(`/${path}`))?.[1] ?? unknown;
  if (comment.test(line.trim())) return true;
  const above = before.map(text => text.trim());
  return blocks.some(([open, close]) => {
    const start = above.findLastIndex(text => open.test(text) && comment.test(text));
    return start >= 0 && !above.slice(start).some(text => text.includes(close));
  });
}
