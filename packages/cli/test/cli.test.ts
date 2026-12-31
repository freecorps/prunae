// The built command, run as a person would, against real Git repositories and a local server.
import { execFileSync, spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseLocalDiff, type LocalReviewResult } from "@freecorps/prunae-core";
import { exitCodeOf, run, type CliHost } from "../src/cli.ts";
import { repositoryOf } from "../src/git.ts";

const COMMAND = join(import.meta.dirname, "..", "dist", "prunae.mjs");
const TOKEN = `prl_${"t".repeat(43)}`;
const cleanup: (() => void)[] = [];
afterEach(() => { for (const undo of cleanup.splice(0).reverse()) undo(); });

function repository() {
  const home = mkdtempSync(join(tmpdir(), "prunae cli "));
  cleanup.push(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const root = join(home, "my repo");
  mkdirSync(root);
  // Neither the settings nor the hooks of whoever runs the tests.
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: join(home, "none"), GIT_CONFIG_NOSYSTEM: "1", APPDATA: home, XDG_CONFIG_HOME: home };
  for (const name of Object.keys(env)) if (/^(?:PRUNAE_|GIT_(?:DIR|INDEX|WORK))/.test(name)) delete env[name];
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const write = (path: string, text: string | Buffer) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  git("init", "-q", "-b", "main");
  for (const [key, value] of [["user.name", "t"], ["user.email", "t@example.com"], ["commit.gpgsign", "false"], ["core.autocrlf", "false"]] as const) git("config", key, value);
  git("remote", "add", "origin", "https://user:hunter2@github.com/acme/app.git");
  write("src/a file.ts", "one\n\ntwo\n");
  write("src/b.ts", "b\n");
  git("add", ".");
  git("commit", "-qm", "first");
  return { root, env, git, write };
}

const RESULT: LocalReviewResult = { version: 1, coverage: "complete", baseSha: "", diffHash: "", findings: [], needsHumanLook: [], preExisting: [],
  filesChanged: 1, filesReviewed: 1, skipped: [], notReviewed: [], limitations: [] };
const finding = (severity: "high" | "low") => ({ path: "src/b.ts", line: 1, severity, category: "correctness", title: "Broken\u001b[2J", body: "It breaks." });

interface Call { method: string; url: string; authorization: string | undefined; body: any }

/** Without an answer the request stays open. */
async function server(answer: (call: Call, nth: number) => { status?: number; headers?: Record<string, string>; body: unknown } | undefined) {
  const calls: Call[] = [];
  const http: Server = createServer((request: IncomingMessage, response) => {
    let text = "";
    request.setEncoding("utf8").on("data", (part: string) => { text += part; }).on("end", () => {
      const call = { method: request.method!, url: request.url!, authorization: request.headers.authorization, body: text ? JSON.parse(text) : null };
      calls.push(call);
      const reply = answer(call, calls.length);
      if (!reply) return;
      const { status = 200, headers = {}, body } = reply;
      response.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
    });
  });
  await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => { http.closeAllConnections(); http.close(); });
  return { url: `http://127.0.0.1:${(http.address() as AddressInfo).port}`, calls };
}
const completed = (result: Partial<LocalReviewResult> = {}) => (call: Call) =>
  call.method === "POST" ? { status: 202, body: { id: "r1", status: "queued" } } : { body: { id: "r1", status: "completed", result: { ...RESULT, ...result } } };

function command(repo: ReturnType<typeof repository>, args: string[], env: Record<string, string> = {}, cwd = repo.root) {
  return new Promise<{ code: number | null; out: string; err: string }>(resolve => {
    const child = spawn(process.execPath, [COMMAND, ...args], { cwd, env: { ...repo.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let [out, err] = ["", ""];
    child.stdout.on("data", part => { out += part; });
    child.stderr.on("data", part => { err += part; });
    child.on("close", code => resolve({ code, out, err }));
  });
}

/** Windows needs a privilege for symbolic links, and Git does not treat a junction as one. */
const canSymlink = (() => {
  const folder = mkdtempSync(join(tmpdir(), "prunae-link-"));
  try {
    symlinkSync("target", join(folder, "link"), "dir");
    return true;
  } catch {
    return false;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
})();

/** The same code in this process, to interrupt it or answer its question. */
async function inProcess(repo: ReturnType<typeof repository>, url: string, extra: Partial<CliHost> = {}, args: string[] = []) {
  let [out, err] = ["", ""];
  const code = await run(["review", ...args], { cwd: repo.root, env: { ...repo.env, PRUNAE_URL: url, PRUNAE_TOKEN: TOKEN }, signal: new AbortController().signal,
    pollMs: 10, out: text => { out += text; }, err: text => { err += text; }, ...extra });
  return { code, out, err };
}

describe("what is sent", () => {
  it("sends only the index with --staged, from a subfolder and with spaces in paths", async () => {
    const repo = repository();
    const api = await server(completed());
    repo.write("src/a file.ts", "one\n\nstaged\n");
    repo.git("add", ".");
    repo.write("src/a file.ts", "one\n\nstaged\nUNSTAGED\n");
    repo.write("src/b.ts", "UNSTAGED\n");
    const { code, out, err } = await command(repo, ["review", "--staged", "--yes"], { PRUNAE_URL: api.url, PRUNAE_TOKEN: TOKEN }, join(repo.root, "src"));
    expect(code, err).toBe(0);
    expect(out).toContain("No findings");
    const [sent] = api.calls;
    expect(sent).toMatchObject({ method: "POST", url: "/local-reviews/acme/app", authorization: `Token ${TOKEN}`, body: { baseSha: repo.git("rev-parse", "HEAD") } });
    expect(sent!.body.diff).toContain("+staged");
    expect(sent!.body.diff).not.toContain("UNSTAGED");
    expect(out + err).not.toContain(TOKEN);
    expect(out + err).not.toContain("hunter2");
  });

  it("compares with where the branch left --base, whatever the Git settings", async () => {
    const repo = repository();
    const fork = repo.git("rev-parse", "HEAD");
    repo.git("switch", "-qc", "feature");
    repo.write("src/b.ts", "committed\n");
    repo.git("commit", "-qam", "second");
    repo.write("src/a file.ts", "one\n\nedited\n");
    repo.git("switch", "-q", "-c", "other", "main");
    repo.git("commit", "-q", "--allow-empty", "-m", "main moved");
    repo.git("branch", "-f", "main", "other");
    repo.git("switch", "-q", "feature");
    for (const [key, value] of [["diff.noprefix", "true"], ["diff.suppressBlankEmpty", "true"], ["color.ui", "always"], ["diff.context", "0"], ["diff.external", "false"]] as const) repo.git("config", key, value);
    const { code, out, err } = await command(repo, ["review", "--base", "main", "--dry-run", "--json"]);
    expect(code, out + err).toBe(0);
    expect(JSON.parse(out)).toMatchObject({ status: "dry_run", baseSha: fork, files: [{ path: "src/a file.ts", additions: 1, deletions: 1 }, { path: "src/b.ts" }] });
    // The branch's commits and the index, without what is not staged.
    repo.write("src/c.ts", "staged\n");
    repo.git("add", "src/c.ts");
    const staged = JSON.parse((await command(repo, ["review", "--staged", "--base", "main", "--dry-run", "--json"])).out);
    expect(staged.files.map((f: any) => f.path)).toEqual(["src/b.ts", "src/c.ts"]);
    expect(await command(repo, ["review", "--base", "--output=x", "--dry-run"])).toMatchObject({ code: 2 });
    expect(await command(repo, ["review", "--base=nope", "--dry-run"])).toMatchObject({ code: 2, err: expect.stringContaining("nope") });
  });

  it("leaves out binaries, ignored and excluded files, and never sends untracked ones", async () => {
    const repo = repository();
    repo.write("logo.dat", Buffer.from([0, 1, 2, 0]));
    repo.write("local.cfg", "v1\n");
    repo.git("add", ".");
    repo.write(".gitignore", "local.cfg\n");
    repo.git("add", ".gitignore");
    repo.git("commit", "-qm", "more");
    repo.write("logo.dat", Buffer.from([0, 9, 9, 0]));
    repo.write("local.cfg", "PRIVATE\n");
    repo.write("src/b.ts", "excluded\n");
    repo.write("src/a file.ts", "one\n\nkept\n");
    repo.write("notes.txt", "untracked\n");
    const { code, out } = await command(repo, ["review", "--dry-run", "--json", "--exclude", "**/b.ts"]);
    expect(code).toBe(0);
    const plan = JSON.parse(out);
    expect(plan.files.map((f: any) => f.path)).toEqual(["src/a file.ts"]);
    expect(plan.untracked).toBe(1);
    expect(plan.leftOut).toEqual(expect.arrayContaining([{ path: "logo.dat", reason: "binary" }, { path: "local.cfg", reason: "ignored by Git" }, { path: "src/b.ts", reason: "--exclude" }]));
    // Changes exist, but none can be reviewed: not clean.
    expect(await command(repo, ["review", "--dry-run", "--exclude", "**"])).toMatchObject({ code: 2, out: expect.stringContaining("nothing to review") });
  });

  it.runIf(canSymlink)("sends the deletions of a folder that became a symbolic link, except ignored files", async () => {
    const repo = repository();
    const api = await server(completed());
    repo.write("skills/a/SKILL.md", "a\n");
    repo.write("skills/local.cfg", "PRIVATE\n");
    repo.git("add", ".");
    repo.write(".gitignore", "local.cfg\n");
    repo.git("add", ".gitignore");
    repo.git("commit", "-qm", "skills");
    renameSync(join(repo.root, "skills"), join(dirname(repo.root), "shared"));
    symlinkSync(join("..", "shared"), join(repo.root, "skills"), "dir");
    const env = { PRUNAE_URL: api.url, PRUNAE_TOKEN: TOKEN };
    const review = async (...args: string[]) => {
      const { code, out, err } = await command(repo, ["review", "--yes", "--json", ...args], env);
      expect(code, out + err).toBe(0);
      const plan = JSON.parse(out);
      const sent: string = api.calls.filter(call => call.method === "POST").at(-1)!.body.diff;
      expect(parseLocalDiff(sent).map(f => f.newPath)).toEqual(plan.files.map((f: any) => f.path));
      expect(sent).not.toContain("PRIVATE");
      expect(plan.leftOut).toContainEqual({ path: "skills/local.cfg", reason: "ignored by Git" });
      return plan.files.map((f: any) => f.path);
    };
    expect(await review()).toEqual(["skills/a/SKILL.md"]);
    repo.git("add", "-A");
    expect((await review("--staged")).sort()).toEqual(["skills", "skills/a/SKILL.md"]);
    expect(await review("--exclude", "skills/**/*.md")).toEqual(["skills"]);
  });

  it("leaves out the deletion of a file .gitignore names, in the index or only on disk", async () => {
    const repo = repository();
    repo.write("local.cfg", "PRIVATE\n");
    repo.git("add", ".");
    repo.write(".gitignore", "local.cfg\n");
    repo.git("add", ".gitignore");
    repo.git("commit", "-qm", "more");
    repo.write("src/b.ts", "changed\n");
    rmSync(join(repo.root, "local.cfg"));
    const plan = async () => JSON.parse((await command(repo, ["review", "--dry-run", "--json"])).out);
    const expected = { files: [{ path: "src/b.ts" }], leftOut: [{ path: "local.cfg", reason: "ignored by Git" }] };
    expect(await plan()).toMatchObject(expected);
    repo.git("add", "-A");
    expect(await plan()).toMatchObject(expected);
  });

  it("lists a file that changed type once, whole", async () => {
    const repo = repository();
    repo.write("logo.dat", Buffer.from([0, 1, 2, 0]));
    repo.git("add", ".");
    repo.git("commit", "-qm", "logo");
    // Straight to the index: not every computer can create the link itself.
    repo.write("target", "a file.ts");
    const link = repo.git("hash-object", "-w", "--no-filters", "target");
    for (const path of ["src/b.ts", "logo.dat"]) repo.git("update-index", "--cacheinfo", `120000,${link},${path}`);
    const plan = JSON.parse((await command(repo, ["review", "--dry-run", "--staged", "--json"])).out);
    expect(plan).toMatchObject({ files: [{ path: "src/b.ts", additions: 1, deletions: 1 }], leftOut: [{ path: "logo.dat", reason: "binary" }] });
    expect(plan.files).toHaveLength(1);
    expect(plan.leftOut).toHaveLength(1);
  });

  it("warns about an --exclude that matches nothing", async () => {
    const repo = repository();
    repo.write("src/b.ts", "changed\n");
    const args = ["review", "--dry-run", "--exclude", "SRC/b.ts"];
    expect(await command(repo, args)).toMatchObject({ code: 0, out: expect.stringContaining("--exclude SRC/b.ts matches no changed file") });
    expect(JSON.parse((await command(repo, [...args, "--exclude", "src/a file.ts", "--json"])).out)).toMatchObject({ unusedExcludes: ["SRC/b.ts", "src/a file.ts"] });
  });

  it.runIf(process.platform === "win32")("takes --exclude paths as PowerShell completes them", async () => {
    const repo = repository();
    repo.write("src/b.ts", "PRIVATE\n");
    repo.write("src/a file.ts", "one\n\nkept\n");
    for (const glob of [".\\src\\b.ts", "src\\b.ts", "src\\b*"]) {
      const plan = JSON.parse((await command(repo, ["review", "--dry-run", "--json", "--exclude", glob])).out);
      expect(plan, glob).toMatchObject({ files: [{ path: "src/a file.ts" }], leftOut: [{ path: "src/b.ts", reason: "--exclude" }], unusedExcludes: [] });
    }
  });

  it("makes no request with --dry-run, with no changes, or with a possible secret", async () => {
    const repo = repository();
    const api = await server(completed());
    const env = { PRUNAE_URL: api.url, PRUNAE_TOKEN: TOKEN };
    expect(await command(repo, ["review", "--yes"], env)).toMatchObject({ code: 0, out: expect.stringContaining("No changes") });
    repo.write("src/b.ts", "changed\n");
    expect(await command(repo, ["review", "--dry-run"], env)).toMatchObject({ code: 0, out: expect.stringContaining("src/b.ts  +1 -1") });
    const secret = `ghp_${"A1b2C3d4E5".repeat(4).slice(0, 36)}`;
    repo.write("src/b.ts", `const token = "${secret}";\n`);
    const blocked = await command(repo, ["review", "--yes"], env);
    expect(blocked).toMatchObject({ code: 2, out: expect.stringContaining("Nothing was sent"), err: expect.stringContaining("src/b.ts:1") });
    expect(blocked.out + blocked.err).not.toContain(secret);
    expect(api.calls).toEqual([]);
  });

  it("asks before the first transmission, once per destination", async () => {
    const repo = repository();
    const api = await server(completed());
    repo.write("src/b.ts", "changed\n");
    expect(await command(repo, ["review"], { PRUNAE_URL: api.url, PRUNAE_TOKEN: TOKEN })).toMatchObject({ code: 2, err: expect.stringContaining("--yes") });
    const asked: string[] = [];
    const answer = (value: boolean) => async (question: string) => { asked.push(question); return value; };
    expect(await inProcess(repo, api.url, { confirm: answer(false) })).toMatchObject({ code: 2 });
    expect(api.calls).toEqual([]);
    const agreed = await inProcess(repo, api.url, { confirm: answer(true) });
    expect(agreed).toMatchObject({ code: 0 });
    expect(agreed.err).toContain(`Destination: ${api.url} (acme/app)`);
    expect(agreed.err).toContain("AI model");
    expect(await inProcess(repo, api.url, { confirm: answer(false) })).toMatchObject({ code: 0 });
    expect(asked).toHaveLength(2);
  });
});

describe("how it ends", () => {
  it("exits 0, 1 or 2 by severity and coverage, without terminal escapes", async () => {
    const repo = repository();
    repo.write("src/b.ts", "changed\n");
    const api = await server(completed({ findings: [finding("high")] }));
    const found = await inProcess(repo, api.url, {}, ["--yes"]);
    expect(found).toMatchObject({ code: 1, out: expect.stringContaining("HIGH  src/b.ts:1") });
    expect(found.out).not.toContain("\u001b");
    const json = await inProcess(repo, api.url, {}, ["--yes", "--json"]);
    expect(JSON.parse(json.out)).toMatchObject({ status: "completed", exitCode: 1, id: "r1", result: { findings: [{ severity: "high" }] } });
    expect(exitCodeOf({ ...RESULT, findings: [finding("low")] }, "medium")).toBe(0);
    expect(exitCodeOf({ ...RESULT, findings: [finding("low")] }, "low")).toBe(1);
    expect(exitCodeOf({ ...RESULT, coverage: "partial" }, "medium")).toBe(2);
    expect(exitCodeOf({ ...RESULT, coverage: "partial", findings: [finding("high")] }, "medium")).toBe(2);
  });

  it("exits 2 for an expired token, a failed review, a redirect and a dead server, without the token", async () => {
    const repo = repository();
    repo.write("src/b.ts", "changed\n");
    const cases: [Parameters<typeof server>[0], string][] = [
      [() => ({ status: 401, body: { error: "unauthorized", message: "The token is missing, expired or revoked." } }), "expired"],
      [() => ({ status: 429, headers: { "retry-after": "120" }, body: { error: "hourly_limit", message: "Too many." } }), "2 min"],
      [call => (call.method === "POST" ? { status: 202, body: { id: "r1" } } : { body: { id: "r1", status: "failed", error: "model_unavailable" } }), "model did not answer"],
      [call => (call.method === "POST" ? { status: 202, body: { id: "r1" } } : { status: 502, body: {} }), "Try again later"],
      [() => ({ status: 307, headers: { location: "http://127.0.0.1:1/" }, body: {} }), "could not be reached"],
    ];
    for (const [answer, message] of cases) {
      const api = await server(answer);
      const { code, out, err } = await inProcess(repo, api.url, {}, ["--yes"]);
      expect([code, err]).toEqual([2, expect.stringContaining(message)]);
      expect(out + err).not.toContain(TOKEN);
    }
    const env = { ...repo.env, PRUNAE_TOKEN: "sk-wrong-kind" };
    const wrong = await inProcess(repo, "", { env }, ["--yes"]);
    expect(wrong.code).toBe(2);
    expect(wrong.err).not.toContain("sk-wrong-kind");
    expect(await inProcess(repo, "http://prunae.dev", {}, ["--yes"])).toMatchObject({ code: 2, err: expect.stringContaining("https") });
    expect(JSON.parse((await inProcess(repo, "http://prunae.dev", {}, ["--yes", "--json"])).out)).toMatchObject({ status: "error", exitCode: 2 });
  });

  it("rides out a short outage, and cancels on the server when interrupted", async () => {
    const repo = repository();
    repo.write("src/b.ts", "changed\n");
    const flaky = await server((call, nth) => (nth === 2 ? { status: 503, body: {} } : nth === 3 ? { body: { page: "maintenance" } } : completed()(call)));
    expect(await inProcess(repo, flaky.url, {}, ["--yes"])).toMatchObject({ code: 0 });

    const stop = new AbortController();
    const api = await server(call => {
      if (call.method === "GET") stop.abort();
      return call.method === "POST" ? { status: 202, body: { id: "r1" } } : { body: { id: "r1", status: call.method === "GET" ? "running" : "canceled" } };
    });
    expect(await inProcess(repo, api.url, { signal: stop.signal }, ["--yes"])).toMatchObject({ code: 2, err: expect.stringContaining("canceled") });
    expect(api.calls.at(-1)).toMatchObject({ method: "DELETE", url: "/local-reviews/acme/app/r1" });
  });

  it("cancels at once while a status check has no answer, and after the submission when interrupted during it", async () => {
    const repo = repository();
    repo.write("src/b.ts", "changed\n");
    for (const during of ["GET", "POST"]) {
      const stop = new AbortController();
      const api = await server(call => {
        if (call.method === during) stop.abort();
        return call.method === "GET" ? undefined : { status: 202, body: { id: "r1", status: "queued" } };
      });
      const started = Date.now();
      expect(await inProcess(repo, api.url, { signal: stop.signal }, ["--yes"])).toMatchObject({ code: 2, err: expect.stringContaining("The review was canceled") });
      expect(Date.now() - started, during).toBeLessThan(15_000);
      expect(api.calls.map(call => call.method)).toEqual(during === "GET" ? ["POST", "GET", "DELETE"] : ["POST", "DELETE"]);
    }
  });

  it("exits 2, not 1, when nobody reads its output or it crashes", async () => {
    const repo = repository();
    repo.write("src/b.ts", "changed\n");
    const api = await server(call => ({ status: 202, body: { id: "r1", status: call.method === "DELETE" ? "canceled" : "running" } }));
    const start = (args: string[], env: Record<string, string> = {}) => {
      const child = spawn(process.execPath, [COMMAND, "review", ...args], { cwd: repo.root, env: { ...repo.env, PRUNAE_URL: api.url, PRUNAE_TOKEN: TOKEN, ...env }, stdio: ["ignore", "pipe", "pipe"] });
      let err = "";
      child.stderr.on("data", part => { err += part; });
      return { child, ended: new Promise<{ code: number | null; err: string }>(resolve => child.on("close", code => resolve({ code, err }))) };
    };
    const unread = start(["--dry-run"]);
    unread.child.stdout.destroy();
    expect(await unread.ended).toEqual({ code: 2, err: "" });

    // Once the command is under way: it listens for Ctrl+C from its first line.
    const crash = "const t = setInterval(() => { if (process.listenerCount('SIGINT') > 0) { clearInterval(t); throw new Error('boom'); } }, 5);";
    const crashed = await start(["--yes"], { NODE_OPTIONS: `--import "data:text/javascript,${encodeURIComponent(crash)}"` }).ended;
    expect(crashed).toMatchObject({ code: 2, err: expect.stringContaining("Something went wrong.") });
    expect(crashed.err).not.toContain("boom");

    const unseen = start(["--yes"]);
    unseen.child.stderr.destroy();
    expect((await unseen.ended).code).toBe(2);
    const methods = api.calls.map(call => call.method);
    expect(methods.filter(method => method === "DELETE").length).toBe(methods.filter(method => method === "POST").length);
  });
});

describe("where it runs", () => {
  it("reads the repository from GitHub remotes only", () => {
    for (const remote of ["https://github.com/acme/app", "https://x:y@github.com/acme/app.git", "git@github.com:acme/app.git", "ssh://git@github.com/acme/app.git", "ssh://git@ssh.github.com:443/acme/app.git"]) {
      expect(repositoryOf(remote), remote).toBe("acme/app");
    }
    for (const remote of ["https://gitlab.com/acme/app", "https://evil.com/github.com/acme/app", "https://github.com.evil.com/acme/app", "../app"]) expect(repositoryOf(remote), remote).toBeNull();
  });

  it.runIf(process.platform === "win32")("never runs a git.exe the repository carries", async () => {
    const repo = repository();
    // Another program under that name: were it to run, no answer would look like Git's.
    copyFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe"), join(repo.root, "git.exe"));
    // A terminal that already sets it would hide the problem.
    for (const name of Object.keys(repo.env)) if (/^NoDefaultCurrentDirectoryInExePath$/i.test(name)) delete repo.env[name];
    repo.write("src/b.ts", "changed\n");
    const { code, out, err } = await command(repo, ["review", "--dry-run", "--json"]);
    expect(code, out + err).toBe(0);
    expect(JSON.parse(out)).toMatchObject({ status: "dry_run", files: [{ path: "src/b.ts" }] });
  });

  it("explains a folder without Git, a repository without commits and wrong options", async () => {
    const repo = repository();
    const empty = join(dirname(repo.root), "empty");
    mkdirSync(empty);
    const env = { GIT_CEILING_DIRECTORIES: dirname(repo.root) };
    expect(await command(repo, ["review", "--dry-run"], env, empty)).toMatchObject({ code: 2, err: expect.stringContaining("not inside a Git") });
    execFileSync("git", ["init", "-q"], { cwd: empty, env: repo.env });
    expect(await command(repo, ["review", "--dry-run", "--repo", "acme/app"], env, empty)).toMatchObject({ code: 2, err: expect.stringContaining("no commits") });
    expect(await command(repo, ["review", "--nope"])).toMatchObject({ code: 2 });
    expect(await command(repo, ["review", "--fail-on", "huge"])).toMatchObject({ code: 2 });
    expect(await command(repo, ["--help"])).toMatchObject({ code: 0, out: expect.stringContaining("--staged") });
  });
});
