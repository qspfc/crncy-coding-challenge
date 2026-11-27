// Pingly: API-key auth, messages, delivery receipts authenticated with a bearer token.
import { Hono } from "hono";
import { Sandbox, now, randomId, type Ctx, type Env, type Timing } from "./sandbox.js";

export type PinglyConfig = {
  apiKey: string;
  callbackToken: string;
};

type Message = {
  message_id: string;
  to: string;
  channel: string;
  template: string;
  variables: Record<string, string>;
  callback_url: string;
  status: "queued" | "delivered" | "undeliverable";
  reason: string | null;
  created_at: string;
  updated_at: string;
};

const RATE_LIMIT_PER_SECOND = 10;
const CHANNELS = ["sms", "whatsapp"];
const TEMPLATES = ["loan_disbursed", "loan_disbursement_failed"];
// Pingly's error body is deliberately not NorthBank's.
const error = (code: string, detail: string, details?: { field: string; detail: string }[]) => ({
  errors: details?.map((d) => ({ code, ...d })) ?? [{ code, detail }],
});

export function pingly(cfg: PinglyConfig, timing: Timing) {
  const messages = new Map<string, Message>();
  let window = { second: 0, count: 0 };

  const sandbox = new Sandbox("pingly", timing, (code, detail) => error(code, detail));
  sandbox.onReset(() => {
    messages.clear();
    window = { second: 0, count: 0 };
  });

  const app = new Hono<Env>();
  app.use(sandbox.middleware);
  app.get("/health", (c) => c.json({ status: "ok" }));
  app.route("/_sandbox", sandbox.routes());

  // Matches /messages and /messages/:id. Rate limiting counts authenticated calls only.
  app.use("/messages/*", async (c, next) => {
    if (c.req.header("x-api-key") !== cfg.apiKey) return c.json(error("unauthorized", "Missing or invalid X-Api-Key"), 401);
    const forced = c.req.method === "POST" ? sandbox.take("rate_limit") : undefined;
    if (forced) return tooMany(c, forced.retry_after_s as number);
    const second = Math.floor(Date.now() / 1000);
    if (window.second !== second) window = { second, count: 0 };
    if (++window.count > RATE_LIMIT_PER_SECOND) return tooMany(c, 1);
    await next();
  });

  function tooMany(c: Ctx, retryAfter: number) {
    c.header("Retry-After", String(retryAfter));
    return c.json(error("rate_limited", `Too many requests, retry after ${retryAfter} s`), 429);
  }

  app.post("/messages", (c) => {
    let body: unknown;
    try {
      body = JSON.parse(c.get("rawBody"));
    } catch {
      return c.json(error("invalid_body", "Body must be valid JSON"), 422);
    }
    const problems = validate(body);
    if (problems.length) return c.json(error("invalid_field", "", problems), 422);
    const input = body as Pick<Message, "to" | "channel" | "template" | "variables" | "callback_url">;

    const created = now();
    const message: Message = {
      message_id: randomId("msg"),
      to: input.to,
      channel: input.channel,
      template: input.template,
      variables: input.variables,
      callback_url: input.callback_url,
      status: "queued",
      reason: null,
      created_at: created,
      updated_at: created,
    };
    messages.set(message.message_id, message);
    c.set("createdId", message.message_id);
    sandbox.afterResponse(c, () => deliver(message));
    if (sandbox.take("drop_response")) return sandbox.drop(c);
    return c.json({ message_id: message.message_id, status: "queued" }, 202);
  });

  app.get("/messages/:id", (c) => {
    const message = messages.get(c.req.param("id"));
    return message ? c.json(message) : c.json(error("not_found", "No message with this id"), 404);
  });

  // A number ending in 9999 is unreachable; every other number gets the message.
  function deliver(message: Message) {
    const unreachable = message.to.endsWith("9999");
    if (sandbox.take("callback_forged")) {
      sandbox.forge(
        message.callback_url,
        receipt(message.message_id, unreachable ? "delivered" : "undeliverable", unreachable ? null : "NUMBER_UNREACHABLE"),
        () => ({ Authorization: "Bearer not-the-callback-token" }),
      );
    }
    sandbox.schedule(timing.receiptMs, () => {
      message.status = unreachable ? "undeliverable" : "delivered";
      message.reason = unreachable ? "NUMBER_UNREACHABLE" : null;
      message.updated_at = now();
      sandbox.emit(message.callback_url, receipt(message.message_id, message.status, message.reason), () => ({
        Authorization: `Bearer ${cfg.callbackToken}`,
      }));
    });
  }

  return { app, sandbox };
}

function receipt(messageId: string, status: string, reason: string | null) {
  return { message_id: messageId, status, ...(reason ? { reason } : {}), occurred_at: now() };
}

function validate(body: unknown): { field: string; detail: string }[] {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return [{ field: "", detail: "must be a JSON object" }];
  const b = body as Record<string, unknown>;
  const problems: { field: string; detail: string }[] = [];
  if (typeof b.to !== "string" || !/^\+[1-9]\d{6,14}$/.test(b.to)) problems.push({ field: "to", detail: "E.164 phone number, such as +5016100001" });
  if (!CHANNELS.includes(b.channel as string)) problems.push({ field: "channel", detail: `one of ${CHANNELS.join(", ")}` });
  if (!TEMPLATES.includes(b.template as string)) problems.push({ field: "template", detail: `one of ${TEMPLATES.join(", ")}` });
  const vars = b.variables;
  if (typeof vars !== "object" || vars === null || Array.isArray(vars) || Object.values(vars).some((v) => typeof v !== "string")) {
    problems.push({ field: "variables", detail: "object whose values are strings" });
  }
  if (typeof b.callback_url !== "string" || !/^https?:\/\/\S+$/.test(b.callback_url)) problems.push({ field: "callback_url", detail: "http or https URL" });
  return problems;
}
