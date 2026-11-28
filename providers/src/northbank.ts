// NorthBank: OAuth client credentials, payouts, signed webhooks.
import { createHmac, randomBytes } from "node:crypto";
import { Hono } from "hono";
import { Sandbox, now, randomId, type Env, type Timing } from "./sandbox.js";

export type NorthBankConfig = {
  clientId: string;
  clientSecret: string;
  webhookSecret: string;
  webhookUrl: string;
};

type Status = "PENDING" | "PROCESSING" | "SETTLED" | "FAILED";
type Payout = {
  id: string;
  reference: string;
  amount_minor: number;
  currency: string;
  beneficiary: { name: string; account_number: string; bank_code: string };
  status: Status;
  failure_reason: string | null;
  created_at: string;
  updated_at: string;
};

const TOKEN_TTL_S = 300;
const error = (code: string, message: string, details?: unknown) => ({ error: { code, message, ...(details ? { details } : {}) } });

export function signature(secret: string, raw: string, t = Math.floor(Date.now() / 1000)) {
  const v1 = createHmac("sha256", secret).update(`${t}.${raw}`).digest("hex");
  return `t=${t},v1=${v1}`;
}

export function northbank(cfg: NorthBankConfig, timing: Timing) {
  const tokens = new Map<string, number>(); // token -> expiry (ms)
  const payouts = new Map<string, Payout>();
  const idempotency = new Map<string, { body: string; response: Payout }>();

  const sandbox = new Sandbox("northbank", timing, error, () => {
    for (const token of tokens.keys()) tokens.set(token, 0);
  });
  sandbox.onReset(() => {
    tokens.clear();
    payouts.clear();
    idempotency.clear();
  });

  const app = new Hono<Env>();
  app.use(sandbox.middleware);
  app.get("/health", (c) => c.json({ status: "ok" }));
  app.route("/_sandbox", sandbox.routes());

  app.post("/oauth/token", (c) => {
    const form = new URLSearchParams(c.get("rawBody"));
    const basic = c.req.header("authorization")?.match(/^Basic (.+)$/)?.[1];
    const [id, secret] = basic
      ? Buffer.from(basic, "base64").toString().split(":")
      : [form.get("client_id"), form.get("client_secret")];
    if (form.get("grant_type") !== "client_credentials") {
      return c.json({ error: "unsupported_grant_type", error_description: "grant_type must be client_credentials" }, 400);
    }
    if (id !== cfg.clientId || secret !== cfg.clientSecret) {
      return c.json({ error: "invalid_client", error_description: "Unknown client or wrong secret" }, 401);
    }
    const token = randomBytes(24).toString("hex");
    tokens.set(token, Date.now() + TOKEN_TTL_S * 1000);
    return c.json({ access_token: token, token_type: "Bearer", expires_in: TOKEN_TTL_S });
  });

  app.use("/v1/*", async (c, next) => {
    const token = c.req.header("authorization")?.match(/^Bearer (.+)$/)?.[1];
    const expiry = token ? tokens.get(token) : undefined;
    if (!expiry || expiry <= Date.now()) {
      return c.json(error("invalid_token", "The access token is missing, unknown or expired"), 401);
    }
    await next();
  });

  app.post("/v1/payouts", (c) => {
    let body: unknown;
    try {
      body = JSON.parse(c.get("rawBody"));
    } catch {
      return c.json(error("validation_error", "Body must be valid JSON"), 422);
    }
    const problems = validate(body);
    if (problems.length) return c.json(error("validation_error", "The payout request is invalid", problems), 422);
    const input = body as Pick<Payout, "reference" | "amount_minor" | "currency" | "beneficiary">;

    const key = c.req.header("idempotency-key");
    const canonical = JSON.stringify(sortKeys(input));
    const previous = key ? idempotency.get(key) : undefined;
    if (previous && previous.body !== canonical) {
      return c.json(error("idempotency_key_reused", "This Idempotency-Key was already used with a different body"), 409);
    }
    if (previous) {
      if (sandbox.take("drop_response")) return sandbox.drop(c);
      return c.json(previous.response, 202);
    }

    const created = now();
    const payout: Payout = {
      id: randomId("po"),
      reference: input.reference,
      amount_minor: input.amount_minor,
      currency: input.currency,
      beneficiary: { name: input.beneficiary.name, account_number: input.beneficiary.account_number, bank_code: input.beneficiary.bank_code },
      status: "PENDING",
      failure_reason: null,
      created_at: created,
      updated_at: created,
    };
    payouts.set(payout.id, payout);
    if (key) idempotency.set(key, { body: canonical, response: structuredClone(payout) });
    c.set("createdId", payout.id);
    sandbox.afterResponse(c, () => advance(payout));
    if (sandbox.take("drop_response")) return sandbox.drop(c);
    return c.json(payout, 202);
  });

  app.get("/v1/payouts/:id", (c) => {
    const payout = payouts.get(c.req.param("id"));
    return payout ? c.json(payout) : c.json(error("not_found", "No payout with this id"), 404);
  });

  app.get("/v1/payouts", (c) => {
    const reference = c.req.query("reference");
    return c.json({ data: [...payouts.values()].filter((p) => reference === undefined || p.reference === reference) });
  });

  // PENDING -> PROCESSING -> SETTLED or FAILED, decided by the last four digits of the account.
  function advance(payout: Payout) {
    const suffix = payout.beneficiary.account_number.slice(-4);
    const failure = suffix === "0002" ? "INSUFFICIENT_FUNDS" : suffix === "0003" ? "ACCOUNT_CLOSED" : null;
    if (sandbox.take("callback_forged")) {
      const claimed = failure
        ? { ...payout, status: "SETTLED", failure_reason: null }
        : { ...payout, status: "FAILED", failure_reason: "ACCOUNT_CLOSED" };
      const type = failure ? "payout.settled" : "payout.failed";
      sandbox.forge(cfg.webhookUrl, event(type, claimed), (raw) => ({
        "X-NorthBank-Signature": signature("not-the-signing-secret", raw),
      }));
    }
    sandbox.schedule(timing.processingMs, () => transition(payout, "PROCESSING", null));
    sandbox.schedule(suffix === "0004" ? timing.slowFinalMs : timing.finalMs, () =>
      transition(payout, failure ? "FAILED" : "SETTLED", failure),
    );
  }

  function transition(payout: Payout, status: Status, failure: string | null) {
    payout.status = status;
    payout.failure_reason = failure;
    payout.updated_at = now();
    const type = { PROCESSING: "payout.processing", SETTLED: "payout.settled", FAILED: "payout.failed" }[status as Exclude<Status, "PENDING">];
    sandbox.emit(cfg.webhookUrl, event(type, structuredClone(payout)), (raw) => ({
      "X-NorthBank-Signature": signature(cfg.webhookSecret, raw),
    }));
  }

  return { app, sandbox };
}

function event(type: string, payout: object) {
  return { id: randomId("evt"), type, created_at: now(), data: { payout } };
}

function validate(body: unknown): { field: string; issue: string }[] {
  const b = (body ?? {}) as Record<string, any>;
  const problems: { field: string; issue: string }[] = [];
  const text = (v: unknown) => typeof v === "string" && v.trim().length > 0;
  if (typeof body !== "object" || body === null || Array.isArray(body)) return [{ field: "", issue: "must be a JSON object" }];
  if (!text(b.reference) || b.reference.length > 64) problems.push({ field: "reference", issue: "required, 1 to 64 characters" });
  if (!Number.isInteger(b.amount_minor) || b.amount_minor <= 0) problems.push({ field: "amount_minor", issue: "required, positive integer in minor units" });
  if (typeof b.currency !== "string" || !/^[A-Z]{3}$/.test(b.currency)) problems.push({ field: "currency", issue: "required, ISO 4217 code such as BZD" });
  for (const f of ["name", "account_number", "bank_code"]) {
    if (!text(b.beneficiary?.[f])) problems.push({ field: `beneficiary.${f}`, issue: "required, non-empty string" });
  }
  return problems;
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((k) => [k, sortKeys((value as Record<string, unknown>)[k])]));
  }
  return value;
}
