import { createHmac } from "node:crypto";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Sandbox, type Ctx } from "../src/sandbox.js";
import {
  NB,
  PG,
  fast,
  json,
  messageBody,
  payoutBody,
  receiver,
  sleep,
  startNorthBank,
  startPingly,
  tokenFor,
  waitFor,
  waitForLog,
} from "./helpers.js";

let bank: Awaited<ReturnType<typeof startNorthBank>>;
let pingly: Awaited<ReturnType<typeof startPingly>>;
let hooks: Awaited<ReturnType<typeof receiver>>;
let auth: { authorization: string };
const key = { "X-Api-Key": PG.apiKey };

beforeEach(async () => {
  hooks = await receiver();
  bank = await startNorthBank(hooks.url);
  pingly = await startPingly();
  auth = { authorization: `Bearer ${await tokenFor(bank.base)}` };
});
afterEach(async () => {
  await bank.close();
  await pingly.close();
  await hooks.close();
});

const arm = (base: string, fault: object) => fetch(`${base}/_sandbox/faults`, json(fault));
const createPayout = (body = payoutBody(), headers: Record<string, string> = {}) =>
  fetch(`${bank.base}/v1/payouts`, json(body, { ...auth, ...headers }));
const getJson = async (url: string, headers: Record<string, string> = {}) => (await fetch(url, { headers })).json();
const payoutCount = async (reference = "loan-1") =>
  (await getJson(`${bank.base}/v1/payouts?reference=${reference}`, auth)).data.length;

describe("logs", () => {
  it("records each partner request with the Idempotency-Key, status and created id", async () => {
    const payout = await (await createPayout(payoutBody(), { "Idempotency-Key": "k1" })).json();
    await createPayout(payoutBody(), { "Idempotency-Key": "k1" });
    const log = (await getJson(`${bank.base}/_sandbox/requests`)).data;
    expect(log.map((r: { path: string }) => r.path)).toEqual(["/oauth/token", "/v1/payouts", "/v1/payouts"]);
    expect(log[1]).toMatchObject({
      method: "POST",
      headers: { "idempotency-key": "k1" },
      body: { reference: "loan-1" },
      status: 202,
      created_id: payout.id,
    });
    expect(log[2]).toMatchObject({ status: 202, created_id: null }); // a replay creates nothing
  });

  it("records every callback with its attempts and response codes", async () => {
    await createPayout();
    const log = await waitForLog(bank.base, (l) => l.length === 2 && l.every((c) => c.state === "delivered"));
    expect(log[0]).toMatchObject({ target: hooks.url, forged: false, body: { type: "payout.processing" } });
    expect(log[0].attempts[0]).toMatchObject({ status: 200, headers: { "X-NorthBank-Signature": expect.any(String) } });
  });

  describe("afterResponse", () => {
    const sandbox = () => new Sandbox("northbank", fast, (code, message) => ({ code, message }));
    const ctxWith = (outgoing: EventEmitter) => ({ env: { outgoing } }) as unknown as Ctx;

    it("runs the work only once the response is closed", () => {
      const outgoing = new EventEmitter();
      let runs = 0;
      sandbox().afterResponse(ctxWith(outgoing), () => runs++);
      expect(runs).toBe(0);
      outgoing.emit("close");
      outgoing.emit("close");
      expect(runs).toBe(1);
    });

    it("still runs the work, once, when the caller already gave up", async () => {
      const outgoing = Object.assign(new EventEmitter(), { destroyed: true }); // close has already fired
      let runs = 0;
      sandbox().afterResponse(ctxWith(outgoing), () => runs++);
      expect(runs).toBe(0); // never inside the handler
      await waitFor(() => runs === 1, 500);
      outgoing.emit("close");
      expect(runs).toBe(1);
    });
  });
});

describe("faults", () => {
  it("lists, replaces and clears armed faults, and rejects unknown or foreign kinds", async () => {
    expect((await (await arm(bank.base, { kind: "latency", ms: 10 })).json()).kind).toBe("latency");
    await arm(bank.base, { kind: "latency", ms: 20 });
    const listed = (await getJson(`${bank.base}/_sandbox/faults`)).data;
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ kind: "latency", ms: 20 });
    expect((await arm(bank.base, { kind: "nope" })).status).toBe(422);
    expect((await arm(bank.base, { kind: "rate_limit" })).status).toBe(422); // Pingly only
    expect((await arm(pingly.base, { kind: "token_expire" })).status).toBe(422); // NorthBank only
    expect((await arm(bank.base, { kind: "outage" })).status).toBe(422); // duration_ms required
    expect((await fetch(`${bank.base}/_sandbox/faults`, { method: "DELETE" })).status).toBe(204);
    expect((await getJson(`${bank.base}/_sandbox/faults`)).data).toEqual([]);
  });

  it("outage 503: every call fails for the duration, nothing is created, then it recovers", async () => {
    await arm(bank.base, { kind: "outage", duration_ms: 200 });
    const res = await createPayout();
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: { code: "service_unavailable" } });
    expect((await fetch(`${bank.base}/health`)).status).toBe(200); // health is never faulted
    await sleep(220);
    expect((await createPayout()).status).toBe(202);
    expect(await payoutCount()).toBe(1);
  });

  it("outage hang: the call gets no answer and nothing is created", async () => {
    await arm(bank.base, { kind: "outage", duration_ms: 200, mode: "hang" });
    const started = Date.now();
    await expect(createPayout()).rejects.toThrow();
    expect(Date.now() - started).toBeGreaterThanOrEqual(190);
    expect(await payoutCount()).toBe(0);
  });

  it("error_rate: the same seed fails the same requests, and failed requests create nothing", async () => {
    const run = async () => {
      await fetch(`${bank.base}/_sandbox/reset`, { method: "POST" });
      await arm(bank.base, { kind: "error_rate", rate: 0.5, seed: 42 });
      const statuses: number[] = [];
      for (let i = 0; i < 12; i++) statuses.push((await fetch(`${bank.base}/oauth/token`, { method: "POST" })).status);
      return statuses;
    };
    const first = await run();
    expect(first).toContain(500);
    expect(first).toContain(400); // the ones that got through answer normally
    expect(await run()).toEqual(first);
  });

  it("latency: every call is delayed", async () => {
    await arm(bank.base, { kind: "latency", ms: 150 });
    const started = Date.now();
    expect((await createPayout()).status).toBe(202);
    expect(Date.now() - started).toBeGreaterThanOrEqual(145);
  });

  it("latency longer than the caller's timeout: the payout is still processed to its final state", async () => {
    await arm(bank.base, { kind: "latency", ms: 300 });
    const signal = AbortSignal.timeout(50);
    await expect(fetch(`${bank.base}/v1/payouts`, { ...json(payoutBody(), auth), signal })).rejects.toThrow();
    await waitFor(() => hooks.calls.length === 2, 2000);
    expect(hooks.calls.map((c) => c.body.type)).toEqual(["payout.processing", "payout.settled"]);
    expect((await getJson(`${bank.base}/v1/payouts?reference=loan-1`, auth)).data[0].status).toBe("SETTLED");
  });

  it("latency longer than the caller's timeout on Pingly: the message is still sent and receipted", async () => {
    await arm(pingly.base, { kind: "latency", ms: 300 });
    const signal = AbortSignal.timeout(50);
    await expect(fetch(`${pingly.base}/messages`, { ...json(messageBody(hooks.url), key), signal })).rejects.toThrow();
    const call = await waitFor(() => hooks.calls[0], 2000);
    expect(call.body).toMatchObject({ status: "delivered" });
  });

  it("drop_response: the payout is created and its webhooks sent, but the caller gets no answer", async () => {
    await arm(bank.base, { kind: "drop_response" });
    await expect(createPayout(payoutBody(), { "Idempotency-Key": "k1" })).rejects.toThrow();
    expect(await payoutCount()).toBe(1);
    const retry = await createPayout(payoutBody(), { "Idempotency-Key": "k1" }); // used up: answers again
    expect(retry.status).toBe(202);
    expect(await payoutCount()).toBe(1);
    const log = (await getJson(`${bank.base}/_sandbox/requests`)).data;
    expect(log[1]).toMatchObject({ status: null, created_id: expect.stringMatching(/^po_/) });
    await waitFor(() => hooks.calls.length === 2);
  });

  it("drop_response on Pingly: the message is sent and the caller gets no answer", async () => {
    await arm(pingly.base, { kind: "drop_response", count: 2 });
    await expect(fetch(`${pingly.base}/messages`, json(messageBody(hooks.url), key))).rejects.toThrow();
    await expect(fetch(`${pingly.base}/messages`, json(messageBody(hooks.url), key))).rejects.toThrow();
    expect((await fetch(`${pingly.base}/messages`, json(messageBody(hooks.url), key))).status).toBe(202);
    await waitFor(() => hooks.calls.length === 3);
  });

  it("callback_duplicate: every callback arrives the given number of times", async () => {
    await arm(bank.base, { kind: "callback_duplicate", copies: 3 });
    await createPayout();
    await waitFor(() => hooks.calls.length === 6);
    const ids = hooks.calls.map((c) => c.body.id);
    expect(new Set(ids).size).toBe(2);
  });

  it("callback_delay: callbacks leave later", async () => {
    await arm(pingly.base, { kind: "callback_delay", ms: 300 });
    const sent = Date.now();
    await fetch(`${pingly.base}/messages`, json(messageBody(hooks.url), key));
    const call = await waitFor(() => hooks.calls[0], 2000);
    expect(call.at - sent).toBeGreaterThanOrEqual(fast.receiptMs + 300 - 5);
  });

  it("callback_reorder: held callbacks arrive newest first", async () => {
    await arm(bank.base, { kind: "callback_reorder", window_ms: 300 });
    await createPayout();
    await waitFor(() => hooks.calls.length === 2, 2000);
    expect(hooks.calls.map((c) => c.body.type)).toEqual(["payout.settled", "payout.processing"]);
  });

  it("callback_drop: callbacks are recorded as dropped and never sent", async () => {
    await arm(bank.base, { kind: "callback_drop" });
    await createPayout();
    const log = await waitForLog(bank.base, (l) => l.length === 2);
    expect(log.map((c) => c.state)).toEqual(["dropped", "dropped"]);
    await sleep(100);
    expect(hooks.calls).toHaveLength(0);
    expect((await getJson(`${bank.base}/v1/payouts?reference=loan-1`, auth)).data[0].status).toBe("SETTLED");
  });

  it("callback_forged on NorthBank: one webhook, wrong signature, claims the opposite final state, no retry", async () => {
    await arm(bank.base, { kind: "callback_forged" });
    hooks.reply((call) => {
      const [, t, v1] = String(call.headers["x-northbank-signature"]).match(/^t=(\d+),v1=(\w+)$/)!;
      const valid = v1 === createHmac("sha256", NB.webhookSecret).update(`${t}.${call.raw}`).digest("hex");
      return valid ? 200 : 401;
    });
    await createPayout(payoutBody("100000002")); // really fails
    await waitFor(() => hooks.calls.length === 3);
    const forged = hooks.calls[0];
    expect(forged.body).toMatchObject({ type: "payout.settled", data: { payout: { status: "SETTLED" } } });
    const log = await waitForLog(bank.base, (l) => l.length === 3 && l.every((c) => c.state !== "scheduled"));
    expect(log[0]).toMatchObject({ forged: true, state: "failed" });
    expect(log[0].attempts.map((a: { status: number }) => a.status)).toEqual([401]);
    expect(log.slice(1).map((c) => c.state)).toEqual(["delivered", "delivered"]);
    expect((await getJson(`${bank.base}/_sandbox/faults`)).data).toEqual([]); // one shot
  });

  it("callback_forged on Pingly: one receipt with a wrong token claiming the opposite outcome", async () => {
    await arm(pingly.base, { kind: "callback_forged" });
    await fetch(`${pingly.base}/messages`, json(messageBody(hooks.url), key));
    await waitFor(() => hooks.calls.length === 2);
    expect(hooks.calls[0].headers.authorization).not.toBe(`Bearer ${PG.callbackToken}`);
    expect(hooks.calls[0].body).toMatchObject({ status: "undeliverable" });
    expect(hooks.calls[1].headers.authorization).toBe(`Bearer ${PG.callbackToken}`);
    expect(hooks.calls[1].body).toMatchObject({ status: "delivered" });
  });

  it("token_expire: every issued token stops working at once; a new token works", async () => {
    expect((await arm(bank.base, { kind: "token_expire" })).status).toBe(201);
    const res = await createPayout();
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: { code: "invalid_token" } });
    auth = { authorization: `Bearer ${await tokenFor(bank.base)}` };
    expect((await createPayout()).status).toBe(202);
  });

  it("rate_limit: the next POST /messages calls get 429 with the given Retry-After", async () => {
    await arm(pingly.base, { kind: "rate_limit", count: 2, retry_after_s: 3 });
    const send = () => fetch(`${pingly.base}/messages`, json(messageBody(hooks.url), key));
    const [a, b, c] = [await send(), await send(), await send()];
    expect([a.status, b.status, c.status]).toEqual([429, 429, 202]);
    expect(a.headers.get("retry-after")).toBe("3");
  });
});

describe("reset", () => {
  it("returns to a fresh start: no objects, logs, faults, tokens or pending callbacks", async () => {
    const payout = await (await createPayout(payoutBody(), { "Idempotency-Key": "k1" })).json();
    await arm(bank.base, { kind: "latency", ms: 10 });
    expect((await fetch(`${bank.base}/_sandbox/reset`, { method: "POST" })).status).toBe(204);
    expect((await getJson(`${bank.base}/_sandbox/faults`)).data).toEqual([]);
    expect((await getJson(`${bank.base}/_sandbox/callbacks`)).data).toEqual([]);
    expect((await getJson(`${bank.base}/_sandbox/requests`)).data).toEqual([]);
    expect((await createPayout()).status).toBe(401); // the old token is gone
    auth = { authorization: `Bearer ${await tokenFor(bank.base)}` };
    expect((await fetch(`${bank.base}/v1/payouts/${payout.id}`, { headers: auth })).status).toBe(404);
    const fresh = await (await createPayout(payoutBody(), { "Idempotency-Key": "k1" })).json();
    expect(fresh.id).not.toBe(payout.id); // the key is forgotten too
    await sleep(fast.finalMs + 100);
    expect(hooks.calls.every((c) => c.body.data.payout.id === fresh.id)).toBe(true);
  });

  it("stops a callback_reorder batch that is being sent: nothing from before the reset arrives after it", async () => {
    await arm(bank.base, { kind: "callback_reorder", window_ms: 200 });
    hooks.reply(() => ({ status: 200, delayMs: 150 }));
    await createPayout();
    await waitFor(() => hooks.calls.length === 1, 2000); // the batch is sending its first callback
    await fetch(`${bank.base}/_sandbox/reset`, { method: "POST" });
    await sleep(400);
    expect(hooks.calls).toHaveLength(1);
    expect((await getJson(`${bank.base}/_sandbox/callbacks`)).data).toEqual([]);
  });

  it("a call still waiting in latency when the sandbox is reset gets 503 and creates nothing", async () => {
    await arm(pingly.base, { kind: "latency", ms: 200 });
    const pending = fetch(`${pingly.base}/messages`, json(messageBody(hooks.url), key));
    await sleep(50);
    await fetch(`${pingly.base}/_sandbox/reset`, { method: "POST" });
    const res = await pending;
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ errors: [{ code: "service_unavailable" }] });
    await sleep(fast.receiptMs + 100);
    expect(hooks.calls).toHaveLength(0);
    expect((await getJson(`${pingly.base}/_sandbox/requests`)).data).toEqual([]);
  });
});
