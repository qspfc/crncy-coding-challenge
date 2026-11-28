import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NB, fast, json, payoutBody, receiver, sleep, startNorthBank, tokenFor, waitFor, waitForLog } from "./helpers.js";

let bank: Awaited<ReturnType<typeof startNorthBank>>;
let hooks: Awaited<ReturnType<typeof receiver>>;
let auth: { authorization: string };

beforeEach(async () => {
  hooks = await receiver();
  bank = await startNorthBank(hooks.url);
  auth = { authorization: `Bearer ${await tokenFor(bank.base)}` };
});
afterEach(async () => {
  await bank.close();
  await hooks.close();
});

const createPayout = (body: object, headers: Record<string, string> = {}) =>
  fetch(`${bank.base}/v1/payouts`, json(body, { ...auth, ...headers }));

describe("oauth", () => {
  it("issues a 300 second bearer token for client credentials in the body or in Basic auth", async () => {
    const body = await (
      await fetch(`${bank.base}/oauth/token`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          authorization: `Basic ${Buffer.from(`${NB.clientId}:${NB.clientSecret}`).toString("base64")}`,
        },
        body: "grant_type=client_credentials",
      })
    ).json();
    expect(body).toMatchObject({ token_type: "Bearer", expires_in: 300 });
    expect(typeof body.access_token).toBe("string");
  });

  it("rejects a wrong secret and a wrong grant type", async () => {
    const form = (b: string) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: b });
    const wrong = await fetch(`${bank.base}/oauth/token`, form(`grant_type=client_credentials&client_id=${NB.clientId}&client_secret=nope`));
    expect(wrong.status).toBe(401);
    expect(await wrong.json()).toMatchObject({ error: "invalid_client" });
    const grant = await fetch(`${bank.base}/oauth/token`, form("grant_type=password"));
    expect(grant.status).toBe(400);
  });

  it("answers 401 without a token or with an unknown one", async () => {
    expect((await fetch(`${bank.base}/v1/payouts`)).status).toBe(401);
    const res = await fetch(`${bank.base}/v1/payouts`, { headers: { authorization: "Bearer nope" } });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: { code: "invalid_token" } });
  });
});

describe("payouts", () => {
  it("creates a PENDING payout, reads it by id and lists it by reference", async () => {
    const res = await createPayout(payoutBody());
    expect(res.status).toBe(202);
    const payout = await res.json();
    expect(payout).toMatchObject({ status: "PENDING", reference: "loan-1", amount_minor: 125000, failure_reason: null });
    expect(await (await fetch(`${bank.base}/v1/payouts/${payout.id}`, { headers: auth })).json()).toMatchObject({ id: payout.id });
    const list = await (await fetch(`${bank.base}/v1/payouts?reference=loan-1`, { headers: auth })).json();
    expect(list.data.map((p: { id: string }) => p.id)).toEqual([payout.id]);
    expect((await (await fetch(`${bank.base}/v1/payouts?reference=other`, { headers: auth })).json()).data).toEqual([]);
    expect((await fetch(`${bank.base}/v1/payouts/po_missing`, { headers: auth })).status).toBe(404);
  });

  it("answers 422 with the invalid fields", async () => {
    const res = await createPayout({ reference: "", amount_minor: 1.5, currency: "bzd", beneficiary: {} });
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.error.code).toBe("validation_error");
    expect(body.error.details.map((d: { field: string }) => d.field)).toEqual([
      "reference",
      "amount_minor",
      "currency",
      "beneficiary.name",
      "beneficiary.account_number",
      "beneficiary.bank_code",
    ]);
    expect((await fetch(`${bank.base}/v1/payouts`, { method: "POST", headers: auth, body: "not json" })).status).toBe(422);
  });
});

describe("idempotency", () => {
  it("replays the first response for the same key and body, and creates one payout", async () => {
    const first = await (await createPayout(payoutBody(), { "Idempotency-Key": "k1" })).json();
    await sleep(fast.processingMs + 20); // the payout has moved on; the replay is still the first answer
    const again = await createPayout(payoutBody(), { "Idempotency-Key": "k1" });
    expect(again.status).toBe(202);
    expect(await again.json()).toEqual(first);
    const list = await (await fetch(`${bank.base}/v1/payouts?reference=loan-1`, { headers: auth })).json();
    expect(list.data).toHaveLength(1);
  });

  it("treats the same body with keys in another order as the same body", async () => {
    await createPayout(payoutBody(), { "Idempotency-Key": "k1" });
    const { beneficiary, ...rest } = payoutBody();
    const res = await createPayout({ beneficiary, ...rest }, { "Idempotency-Key": "k1" });
    expect(res.status).toBe(202);
  });

  it("answers 409 for the same key with a different body", async () => {
    await createPayout(payoutBody(), { "Idempotency-Key": "k1" });
    const res = await createPayout({ ...payoutBody(), amount_minor: 1 }, { "Idempotency-Key": "k1" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: "idempotency_key_reused" } });
  });

  it("creates a new payout for every request without a key", async () => {
    await createPayout(payoutBody());
    await createPayout(payoutBody());
    const list = await (await fetch(`${bank.base}/v1/payouts?reference=loan-1`, { headers: auth })).json();
    expect(list.data).toHaveLength(2);
  });

  it("creates one payout for five concurrent requests with the same key", async () => {
    const answers = await Promise.all([1, 2, 3, 4, 5].map(() => createPayout(payoutBody(), { "Idempotency-Key": "k1" })));
    const ids = new Set(await Promise.all(answers.map(async (r) => (await r.json()).id)));
    expect(ids.size).toBe(1);
  });
});

describe("webhooks", () => {
  const types = () => hooks.calls.map((c) => c.body.type);

  it.each([
    ["100000001", "payout.settled", null],
    ["100000002", "payout.failed", "INSUFFICIENT_FUNDS"],
    ["100000003", "payout.failed", "ACCOUNT_CLOSED"],
  ])("account ending %s ends with %s", async (account, type, reason) => {
    const payout = await (await createPayout(payoutBody(account))).json();
    await waitFor(() => hooks.calls.length === 2);
    expect(types()).toEqual(["payout.processing", type]);
    expect(hooks.calls[1].body.data.payout).toMatchObject({ id: payout.id, failure_reason: reason });
    const read = await (await fetch(`${bank.base}/v1/payouts/${payout.id}`, { headers: auth })).json();
    expect(read.status).toBe(type === "payout.settled" ? "SETTLED" : "FAILED");
  });

  it("settles account 0004 after the long delay", async () => {
    await createPayout(payoutBody("100000004"));
    await sleep(fast.finalMs + 50);
    expect(types()).toEqual(["payout.processing"]);
    await waitFor(() => hooks.calls.length === 2, 2000);
    expect(types()).toEqual(["payout.processing", "payout.settled"]);
  });

  it("signs the raw body: v1 = hex hmac-sha256(secret, t + '.' + body)", async () => {
    await createPayout(payoutBody());
    const call = await waitFor(() => hooks.calls[0]);
    expect(call.body).toMatchObject({ id: expect.stringMatching(/^evt_/), type: "payout.processing", created_at: expect.any(String) });
    const [, t, v1] = String(call.headers["x-northbank-signature"]).match(/^t=(\d+),v1=([0-9a-f]{64})$/)!;
    expect(v1).toBe(createHmac("sha256", NB.webhookSecret).update(`${t}.${call.raw}`).digest("hex"));
    expect(Math.abs(Date.now() / 1000 - Number(t))).toBeLessThan(5);
  });

  it("retries a non-2xx answer with backoff, then stops at the first 2xx", async () => {
    let failures = 2;
    hooks.reply((call) => (call.body.type === "payout.processing" && failures-- > 0 ? 500 : 200));
    await createPayout(payoutBody());
    const processing = () => hooks.calls.filter((x) => x.body.type === "payout.processing");
    await waitFor(() => processing().length === 3);
    const [a, b, c] = processing();
    expect(new Set([a, b, c].map((x) => x.raw)).size).toBe(1); // the same event, byte for byte
    expect(b.at - a.at).toBeGreaterThanOrEqual(fast.retryDelaysMs[0] - 5);
    expect(c.at - b.at).toBeGreaterThanOrEqual(fast.retryDelaysMs[1] - 5);
    const log = (await (await fetch(`${bank.base}/_sandbox/callbacks`)).json()).data;
    expect(log[0]).toMatchObject({ state: "delivered", target: hooks.url });
    expect(log[0].attempts.map((x: { status: number }) => x.status)).toEqual([500, 500, 200]);
  });

  it("counts an answer slower than the timeout as failed and gives up after the last retry", async () => {
    hooks.reply((call) => (call.body.type === "payout.processing" ? { status: 200, delayMs: fast.callbackTimeoutMs + 100 } : 200));
    await createPayout(payoutBody());
    const total = fast.retryDelaysMs.reduce((a, b) => a + b, 0) + 6 * fast.callbackTimeoutMs + 500;
    const final = await waitForLog(bank.base, (l) => l[0]?.state === "failed", total);
    expect(final[0].attempts).toHaveLength(1 + fast.retryDelaysMs.length);
    expect(final[0].attempts.every((x: { status: null; error: string }) => x.status === null && x.error === "timeout")).toBe(true);
  }, 10_000);
});
