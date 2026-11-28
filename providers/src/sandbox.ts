// What both partners share: the request and callback logs, callback delivery with retries, the
// sandbox faults and the /_sandbox routes. Each partner adds its own API on top (northbank.ts, pingly.ts).
import { Hono, type Context, type MiddlewareHandler } from "hono";
import type { HttpBindings } from "@hono/node-server";

export type Env = {
  Bindings: HttpBindings;
  Variables: { rawBody: string; createdId?: string; dropped?: boolean };
};
export type Ctx = Context<Env>;
export type Provider = "northbank" | "pingly";
export type ErrorBody = (code: string, message: string) => object;

export type Timing = {
  processingMs: number; // payout moves to PROCESSING
  finalMs: number; // payout reaches its final state
  slowFinalMs: number; // final state for test account 0004
  receiptMs: number; // Pingly delivery receipt
  retryDelaysMs: number[]; // wait before each callback retry; one retry per entry
  callbackTimeoutMs: number; // a callback answered slower than this counts as failed
};

export const defaultTiming: Timing = {
  processingMs: 1_000,
  finalMs: 3_000,
  slowFinalMs: 20_000,
  receiptMs: 2_000,
  retryDelaysMs: [1_000, 2_000, 4_000, 8_000, 16_000],
  callbackTimeoutMs: 5_000,
};

// ---- faults ---------------------------------------------------------------------------------

type Check = (v: unknown) => unknown; // returns the accepted value, or throws a message
const int = (min: number, fallback?: number): Check => (v) => {
  if (v === undefined && fallback !== undefined) return fallback;
  if (Number.isInteger(v) && (v as number) >= min) return v;
  throw `must be an integer >= ${min}`;
};
const rate: Check = (v) => {
  if (typeof v === "number" && v > 0 && v <= 1) return v;
  throw "must be a number in (0, 1]";
};
const oneOf = (values: string[]): Check => (v) => {
  if (v === undefined) return values[0];
  if (values.includes(v as string)) return v;
  throw `must be one of ${values.join(", ")}`;
};

const FAULTS: Record<string, { only?: Provider; params: Record<string, Check> }> = {
  outage: { params: { duration_ms: int(1), mode: oneOf(["503", "hang"]) } },
  error_rate: { params: { rate, seed: int(0, 1) } },
  latency: { params: { ms: int(1) } },
  drop_response: { params: { count: int(1, 1) } },
  callback_duplicate: { params: { copies: int(2, 2) } },
  callback_delay: { params: { ms: int(1) } },
  callback_reorder: { params: { window_ms: int(1, 5_000) } },
  callback_drop: { params: {} },
  callback_forged: { params: {} },
  token_expire: { only: "northbank", params: {} },
  rate_limit: { only: "pingly", params: { count: int(1, 1), retry_after_s: int(1, 2) } },
};

export type Fault = { id: string; kind: string; armed_at: string; [param: string]: unknown };

// Small seeded PRNG (mulberry32): the same seed gives the same sequence of errors.
function seeded(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---- logs -----------------------------------------------------------------------------------

type RequestEntry = {
  id: number;
  at: string;
  method: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
  status: number | null; // null: no answer was sent (dropped response, hanging outage)
  created_id: string | null; // the payout or message this request created
};

type Attempt = {
  at: string;
  status: number | null; // null: no HTTP answer (refused, timed out)
  error?: string;
  duration_ms: number;
  headers: Record<string, string>; // the authentication header sent
};

type CallbackRecord = {
  id: number;
  target: string;
  body: object;
  forged: boolean;
  state: "scheduled" | "held" | "retrying" | "delivered" | "failed" | "dropped";
  attempts: Attempt[];
};

type Sign = (raw: string) => Record<string, string>;
const LOGGED_HEADERS = ["idempotency-key", "authorization", "x-api-key", "content-type"];

export class Sandbox {
  private requests: RequestEntry[] = [];
  private callbacks: CallbackRecord[] = [];
  private faults = new Map<string, Fault>();
  private rng = () => 1;
  private held: { rec: CallbackRecord; sign: Sign }[] = [];
  private timers = new Set<NodeJS.Timeout>();
  private generation = 0; // bumped on reset so work from before the reset does nothing
  private resetHooks: (() => void)[] = [];
  private nextId = 1;

  constructor(
    readonly provider: Provider,
    readonly timing: Timing,
    private readonly error: ErrorBody,
    private readonly expireTokens: () => void = () => {},
  ) {}

  onReset(hook: () => void) {
    this.resetHooks.push(hook);
  }

  reset() {
    this.generation++;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.requests = [];
    this.callbacks = [];
    this.faults.clear();
    this.held = [];
    this.nextId = 1;
    for (const hook of this.resetHooks) hook();
  }

  /** Runs fn after ms, unless the sandbox is reset first. */
  schedule(ms: number, fn: () => void) {
    const generation = this.generation;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (generation === this.generation) fn();
    }, ms);
    this.timers.add(timer);
  }

  /** Runs fn once the HTTP response of this request has been sent (or the connection closed). */
  afterResponse(c: Ctx, fn: () => void) {
    const generation = this.generation;
    const run = () => {
      if (generation === this.generation) fn();
    };
    // The caller already gave up (e.g. while the latency fault held the call): close has fired.
    if (c.env.outgoing.destroyed) setImmediate(run);
    else c.env.outgoing.once("close", run);
  }

  /** Closes the connection without an answer. The caller has already processed the request. */
  drop(c: Ctx) {
    c.set("dropped", true);
    c.env.incoming.socket.destroy();
    return c.body(null, 500); // never reaches the client
  }

  /** The armed fault of this kind, if any. Count-based faults are used up by take(). */
  active(kind: string): Fault | undefined {
    const fault = this.faults.get(kind);
    if (kind === "outage" && fault && Date.now() >= Date.parse(fault.armed_at) + (fault.duration_ms as number)) {
      this.faults.delete(kind);
      return undefined;
    }
    return fault;
  }

  /** Uses one shot of a fault: one of its `count`, or the whole fault when it has no count. */
  take(kind: string): Fault | undefined {
    const fault = this.faults.get(kind);
    if (!fault) return undefined;
    if (typeof fault.count === "number" && fault.count > 1) fault.count--;
    else this.faults.delete(kind);
    return fault;
  }

  // ---- callbacks ----

  /** Queues a callback, applying the armed callback faults. */
  emit(target: string, body: object, sign: Sign) {
    if (this.active("callback_drop")) {
      this.callbacks.push({ id: this.nextId++, target, body, forged: false, state: "dropped", attempts: [] });
      return;
    }
    const copies = (this.active("callback_duplicate")?.copies as number | undefined) ?? 1;
    for (let i = 0; i < copies; i++) {
      const rec: CallbackRecord = { id: this.nextId++, target, body, forged: false, state: "scheduled", attempts: [] };
      this.callbacks.push(rec);
      const reorder = this.active("callback_reorder");
      if (reorder) this.hold(rec, sign, reorder.window_ms as number);
      else this.schedule((this.active("callback_delay")?.ms as number | undefined) ?? 0, () => this.attempt(rec, sign, 0));
    }
  }

  /** Sends one callback, once, with no retry: used by callback_forged. */
  forge(target: string, body: object, sign: Sign) {
    const rec: CallbackRecord = { id: this.nextId++, target, body, forged: true, state: "scheduled", attempts: [] };
    this.callbacks.push(rec);
    this.schedule(0, () => this.attempt(rec, sign, 0));
  }

  // Held callbacks are sent newest first, one after the other, when the window closes.
  private hold(rec: CallbackRecord, sign: Sign, windowMs: number) {
    rec.state = "held";
    this.held.push({ rec, sign });
    if (this.held.length > 1) return;
    const generation = this.generation;
    this.schedule(windowMs, async () => {
      const batch = this.held.reverse();
      this.held = [];
      for (const { rec, sign } of batch) {
        if (generation !== this.generation) break; // reset while the batch was being sent
        await this.attempt(rec, sign, 0);
      }
    });
  }

  private async attempt(rec: CallbackRecord, sign: Sign, n: number) {
    const generation = this.generation;
    const raw = JSON.stringify(rec.body);
    const auth = sign(raw);
    const started = Date.now();
    let status: number | null = null;
    let error: string | undefined;
    try {
      const res = await fetch(rec.target, {
        method: "POST",
        headers: { "content-type": "application/json", ...auth },
        body: raw,
        signal: AbortSignal.timeout(this.timing.callbackTimeoutMs),
      });
      status = res.status;
      await res.body?.cancel();
    } catch (e) {
      const err = e as Error & { cause?: { code?: string } };
      error = err.name === "TimeoutError" ? "timeout" : (err.cause?.code ?? err.message);
    }
    if (generation !== this.generation) return;
    rec.attempts.push({ at: new Date(started).toISOString(), status, error, duration_ms: Date.now() - started, headers: auth });
    if (status !== null && status >= 200 && status < 300) rec.state = "delivered";
    else if (!rec.forged && n < this.timing.retryDelaysMs.length) {
      rec.state = "retrying";
      this.schedule(this.timing.retryDelaysMs[n], () => this.attempt(rec, sign, n + 1));
    } else rec.state = "failed";
  }

  // ---- request log and request faults ----

  /** Logs every partner API call and applies outage, latency and error_rate before the handler. */
  middleware: MiddlewareHandler<Env> = async (c, next) => {
    const path = new URL(c.req.url).pathname;
    if (path === "/health" || path.startsWith("/_sandbox")) return next();
    const generation = this.generation;

    const raw = await c.req.text();
    c.set("rawBody", raw);
    const entry: RequestEntry = {
      id: this.requests.length + 1,
      at: new Date().toISOString(),
      method: c.req.method,
      path: path + new URL(c.req.url).search,
      headers: Object.fromEntries(LOGGED_HEADERS.flatMap((h) => (c.req.header(h) ? [[h, c.req.header(h)!]] : []))),
      body: parseForLog(raw, c.req.header("content-type")),
      status: null,
      created_id: null,
    };
    this.requests.push(entry);

    let res = await this.requestFaults(c);
    if (!res && generation !== this.generation) {
      // Reset while the call waited (latency): it must not create anything in the fresh state.
      return c.json(this.error("service_unavailable", "The service is temporarily unavailable"), 503);
    }
    if (!res) {
      await next();
      res = c.res;
    }
    entry.status = c.get("dropped") ? null : res.status;
    entry.created_id = c.get("createdId") ?? null;
    return res;
  };

  private async requestFaults(c: Ctx): Promise<Response | undefined> {
    const outage = this.active("outage");
    if (outage) {
      if (outage.mode === "hang") {
        await sleep(Date.parse(outage.armed_at) + (outage.duration_ms as number) - Date.now());
        return this.drop(c);
      }
      return c.json(this.error("service_unavailable", "The service is temporarily unavailable"), 503);
    }
    const latency = this.active("latency");
    if (latency) await sleep(latency.ms as number);
    const errorRate = this.active("error_rate");
    if (errorRate && this.rng() < (errorRate.rate as number)) {
      return c.json(this.error("internal_error", "Something went wrong on our side"), 500);
    }
    return undefined;
  }

  // ---- /_sandbox routes ----

  routes() {
    const r = new Hono<Env>();
    r.get("/requests", (c) => c.json({ data: this.requests }));
    r.get("/callbacks", (c) => c.json({ data: this.callbacks }));
    r.post("/reset", (c) => {
      this.reset();
      return c.body(null, 204);
    });
    r.get("/faults", (c) => c.json({ data: [...this.faults.values()].filter((f) => this.active(f.kind)) }));
    r.delete("/faults", (c) => {
      this.faults.clear();
      return c.body(null, 204);
    });
    r.post("/faults", async (c) => {
      let input: Record<string, unknown>;
      try {
        input = await c.req.json();
      } catch {
        return c.json(this.error("validation_error", "Body must be a JSON object"), 422);
      }
      const spec = FAULTS[input?.kind as string];
      if (!spec || (spec.only && spec.only !== this.provider)) {
        const kinds = Object.keys(FAULTS).filter((k) => !FAULTS[k].only || FAULTS[k].only === this.provider);
        return c.json(this.error("validation_error", `kind must be one of ${kinds.join(", ")}`), 422);
      }
      const fault: Fault = { id: `flt_${crypto.randomUUID().slice(0, 8)}`, kind: input.kind as string, armed_at: new Date().toISOString() };
      for (const [name, check] of Object.entries(spec.params)) {
        try {
          fault[name] = check(input[name]);
        } catch (message) {
          return c.json(this.error("validation_error", `${name} ${message}`), 422);
        }
      }
      if (fault.kind === "token_expire") {
        this.expireTokens(); // takes effect at once; nothing stays armed
        return c.json(fault, 201);
      }
      if (fault.kind === "error_rate") this.rng = seeded(fault.seed as number);
      this.faults.set(fault.kind, fault); // one fault per kind: arming again replaces it
      return c.json(fault, 201);
    });
    return r;
  }
}

function parseForLog(raw: string, contentType = ""): unknown {
  if (!raw) return null;
  if (contentType.includes("application/x-www-form-urlencoded")) return Object.fromEntries(new URLSearchParams(raw));
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

export const randomId = (prefix: string) => `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;

export const now = () => new Date().toISOString();
