import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PG, json, messageBody, receiver, startPingly, waitFor } from "./helpers.js";

let pingly: Awaited<ReturnType<typeof startPingly>>;
let hooks: Awaited<ReturnType<typeof receiver>>;
const key = { "X-Api-Key": PG.apiKey };

beforeEach(async () => {
  hooks = await receiver();
  pingly = await startPingly();
});
afterEach(async () => {
  await pingly.close();
  await hooks.close();
});

const send = (body: object) => fetch(`${pingly.base}/messages`, json(body, key));

describe("messages", () => {
  it("answers 401 without the API key", async () => {
    const res = await fetch(`${pingly.base}/messages`, json(messageBody(hooks.url)));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ errors: [{ code: "unauthorized", detail: "Missing or invalid X-Api-Key" }] });
    expect((await fetch(`${pingly.base}/messages/msg_x`)).status).toBe(401);
  });

  it("queues a message and reads it back", async () => {
    const res = await send(messageBody(hooks.url));
    expect(res.status).toBe(202);
    const queued = await res.json();
    expect(queued).toEqual({ message_id: expect.stringMatching(/^msg_/), status: "queued" });
    const read = await (await fetch(`${pingly.base}/messages/${queued.message_id}`, { headers: key })).json();
    expect(read).toMatchObject({ status: "queued", template: "loan_disbursed", variables: { loan_id: "loan-1" } });
    expect((await fetch(`${pingly.base}/messages/msg_missing`, { headers: key })).status).toBe(404);
  });

  it("answers 422 with one error per invalid field, in its own error shape", async () => {
    const res = await send({ to: "123", channel: "fax", template: "hello", variables: { n: 1 }, callback_url: "nope" });
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.errors.map((e: { field: string }) => e.field)).toEqual(["to", "channel", "template", "variables", "callback_url"]);
    expect(body.errors[0]).toMatchObject({ code: "invalid_field", field: "to" });
  });

  it("has no idempotency: two identical requests send two messages", async () => {
    const a = await (await send(messageBody(hooks.url))).json();
    const b = await (await send(messageBody(hooks.url))).json();
    expect(a.message_id).not.toBe(b.message_id);
    await waitFor(() => hooks.calls.length === 2);
  });
});

describe("delivery receipts", () => {
  it("posts delivered to the callback_url with the bearer token", async () => {
    const { message_id } = await (await send(messageBody(hooks.url))).json();
    const call = await waitFor(() => hooks.calls[0]);
    expect(call.headers.authorization).toBe(`Bearer ${PG.callbackToken}`);
    expect(call.body).toEqual({ message_id, status: "delivered", occurred_at: expect.any(String) });
    const read = await (await fetch(`${pingly.base}/messages/${message_id}`, { headers: key })).json();
    expect(read.status).toBe("delivered");
  });

  it("reports a number ending in 9999 as undeliverable with a reason", async () => {
    await send(messageBody(hooks.url, "+5016109999"));
    const call = await waitFor(() => hooks.calls[0]);
    expect(call.body).toMatchObject({ status: "undeliverable", reason: "NUMBER_UNREACHABLE" });
  });

  it("retries a receipt answered with a non-2xx", async () => {
    hooks.reply((_, n) => (n === 1 ? 503 : 204));
    await send(messageBody(hooks.url));
    await waitFor(() => hooks.calls.length === 2);
    expect(hooks.calls[0].raw).toBe(hooks.calls[1].raw);
  });
});

describe("rate limit", () => {
  it("answers 429 with Retry-After past 10 requests in one second", async () => {
    // Start at the beginning of a second so all eleven land in the same window.
    await new Promise((resolve) => setTimeout(resolve, 1000 - (Date.now() % 1000)));
    const answers = await Promise.all(
      Array.from({ length: 11 }, () => fetch(`${pingly.base}/messages/msg_x`, { headers: key })),
    );
    const limited = answers.filter((r) => r.status === 429);
    expect(limited).toHaveLength(1);
    expect(limited[0].headers.get("retry-after")).toBe("1");
    expect(await limited[0].json()).toMatchObject({ errors: [{ code: "rate_limited" }] });
  });
});
