/** The Prunae API for reviews of local changes. The token goes in one header and into no message. */
import { setTimeout as sleep } from "node:timers/promises";
import { LOCAL_REVIEW_STATUSES, type LocalReviewResult, type LocalReviewStatus } from "@freecorps/prunae-core";
import { CliError } from "./errors.ts";

const REQUEST_MS = 60_000;
/** Unanswered status checks in a row before giving up. */
const MAX_MISSES = 5;

export interface ReviewState {
  id: string;
  status: LocalReviewStatus;
  phase?: string;
  error?: string;
  result?: LocalReviewResult;
}

export function serverOrigin(value: string | undefined): string {
  let url: URL;
  try {
    url = new URL(value || "https://prunae.dev");
  } catch {
    throw new CliError("usage", "PRUNAE_URL is not a valid address.");
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) throw new CliError("usage", "PRUNAE_URL must use https.");
  return url.origin;
}

export function readToken(value: string | undefined): string {
  if (!value) throw new CliError("no_token", "Set PRUNAE_TOKEN to an access token from Settings > Local review tokens.");
  if (!/^prl_[A-Za-z0-9_-]{43}$/.test(value.trim())) throw new CliError("no_token", "PRUNAE_TOKEN is not a Prunae access token.");
  return value.trim();
}

export class LocalReviewApi {
  readonly #url: string;
  readonly #token: string;

  constructor(origin: string, repository: string, token: string) {
    this.#url = `${origin}/local-reviews/${repository.split("/").map(encodeURIComponent).join("/")}`;
    this.#token = token;
  }

  async #request(method: string, path: string, options: { body?: unknown; signal?: AbortSignal } = {}): Promise<{ status: number; body: any }> {
    const { body, signal } = options;
    const timeout = AbortSignal.timeout(REQUEST_MS);
    let response: Response;
    let text: string;
    try {
      response = await fetch(this.#url + path, {
        method,
        // A redirect would take the diff and the token somewhere else.
        redirect: "error",
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
        headers: { authorization: `Token ${this.#token}`, accept: "application/json", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      text = await response.text();
    } catch {
      throw new CliError("network", "Prunae could not be reached.");
    }
    let parsed: any = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      // Handled by the caller: no field is there.
    }
    if (response.ok && parsed && typeof parsed === "object") return { status: response.status, body: parsed };
    if (response.status >= 500 || response.ok) throw new CliError("server_unavailable", "Prunae did not answer correctly. Try again later.");
    const wait = Number(response.headers.get("retry-after"));
    const message = typeof parsed?.message === "string" ? parsed.message : `Prunae refused the request (${response.status}).`;
    throw new CliError(typeof parsed?.error === "string" ? parsed.error : `http_${response.status}`,
      response.status === 429 && wait > 0 ? `${message} Wait about ${Math.ceil(wait / 60)} min.` : message);
  }

  async submit(baseSha: string, diff: string): Promise<string> {
    const { body } = await this.#request("POST", "", { body: { baseSha, diff } });
    if (typeof body.id !== "string") throw new CliError("server_unavailable", "Prunae did not answer correctly. Try again later.");
    return body.id;
  }

  async cancel(id: string): Promise<void> {
    await this.#request("DELETE", `/${encodeURIComponent(id)}`);
  }

  /** Follows a review until it ends. Rejects as soon as `signal` aborts. */
  async follow(id: string, options: { intervalMs: number; limitMs: number; signal: AbortSignal; onState: (state: ReviewState) => void }): Promise<ReviewState> {
    const until = Date.now() + options.limitMs;
    let misses = 0;
    while (Date.now() < until) {
      options.signal.throwIfAborted();
      try {
        const state = (await this.#request("GET", `/${encodeURIComponent(id)}`, { signal: options.signal })).body as ReviewState;
        // Not an answer of the API, whoever sent it: ask again.
        if (!LOCAL_REVIEW_STATUSES.includes(state.status)) throw new CliError("server_unavailable", "Prunae did not answer correctly. Try again later.");
        misses = 0;
        if (!["receiving", "queued", "running"].includes(state.status)) return state;
        options.onState(state);
      } catch (error) {
        const passing = error instanceof CliError && (error.code === "network" || error.code === "server_unavailable");
        if (!passing || ++misses >= MAX_MISSES) throw error;
      }
      await sleep(options.intervalMs, undefined, { signal: options.signal });
    }
    throw new CliError("timed_out", "The review took too long.");
  }
}
