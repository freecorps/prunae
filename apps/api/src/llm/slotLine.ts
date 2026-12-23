/**
 * The line of calls waiting for an endpoint slot in this isolate.
 *
 * Every waiting call used to ask the shard on its own, four times a second: a busy endpoint with thirty calls in line
 * cost over a hundred mutations a second, all paid by the invocation that runs the review stages. Now only the head of
 * each line asks.
 *
 * The line is plain state that each caller reads on its own timer, never a promise shared between callers: calls of
 * several Worker invocations meet here, and one invocation can be killed at any moment. A promise it owned would never
 * settle and would hang the others; a ticket it owned just goes stale and is passed over.
 */

/** A ticket not looked at for this long belongs to an invocation that is gone. Live ones look at least twice a second. */
export const STALE_TICKET_MS = 5_000;
/** The head looks this often for a slot freed in this isolate; the ones behind it look less often, by their place. */
const TICK_MS = 50;
const MAX_TICK_MS = 500;

export interface SlotTicket {
  readonly key: string;
  readonly seq: number;
  seenAt: number;
}

interface Line {
  /** In order of arrival. */
  tickets: SlotTicket[];
  /** Slots freed in this isolate since the line formed. */
  freed: number;
}

export class SlotLine {
  readonly #lines = new Map<string, Line>();
  #seq = 0;

  /** Whether a live call is already waiting: a new one then goes behind it instead of asking first. */
  busy(key: string, now: number): boolean {
    return this.#lines.get(key)?.tickets.some((t) => now - t.seenAt < STALE_TICKET_MS) ?? false;
  }

  join(key: string, now: number): SlotTicket {
    const ticket = { key, seq: ++this.#seq, seenAt: now };
    const line = this.#lines.get(key);
    if (line) line.tickets.push(ticket);
    else this.#lines.set(key, { tickets: [ticket], freed: 0 });
    return ticket;
  }

  /** The ticket's place (0 is the head). Marks it as alive and drops the ones left by dead invocations. */
  place(ticket: SlotTicket, now: number): number {
    ticket.seenAt = now;
    const line = this.#lines.get(ticket.key) ?? { tickets: [], freed: 0 };
    this.#lines.set(ticket.key, line);
    // Passed over while its caller was held up: back to where it was.
    if (!line.tickets.includes(ticket)) line.tickets = [...line.tickets, ticket].sort((a, b) => a.seq - b.seq);
    line.tickets = line.tickets.filter((t) => now - t.seenAt < STALE_TICKET_MS);
    return line.tickets.indexOf(ticket);
  }

  leave(ticket: SlotTicket): void {
    const line = this.#lines.get(ticket.key);
    if (!line) return;
    line.tickets = line.tickets.filter((t) => t !== ticket);
    if (line.tickets.length === 0) this.#lines.delete(ticket.key);
  }

  /** A slot was given back here: the head asks at its next look instead of at the end of its backoff. */
  free(key: string): void {
    const line = this.#lines.get(key);
    if (line) line.freed++;
  }

  freed(key: string): number {
    return this.#lines.get(key)?.freed ?? 0;
  }

  /** How long a ticket at `place` sleeps before it looks again. */
  static tickMs(place: number): number {
    return Math.min(MAX_TICK_MS, TICK_MS * Math.max(1, place));
  }
}
