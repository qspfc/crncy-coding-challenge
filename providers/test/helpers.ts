import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import type { Hono } from "hono";
import { northbank } from "../src/northbank.js";
import { pingly } from "../src/pingly.js";
import type { Env, Timing } from "../src/sandbox.js";

// Same shape as the real timeline, about twenty times faster.
export const fast: Timing = {
  processingMs: 50,
  finalMs: 150,
  slowFinalMs: 600,
  receiptMs: 80,
  retryDelaysMs: [40, 80, 160, 320, 640],
  callbackTimeoutMs: 300,
};

export type Call = { at: number; headers: IncomingHttpHeaders; raw: string; body: any };

/** A callback receiver. `reply` decides the status (and an optional delay) of each call. */
export async function receiver() {
  const calls: Call[] = [];
  let reply: (call: Call, n: number) => number | { status: number; delayMs: number } = () => 200;
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const call = { at: Date.now(), headers: req.headers, raw, body: JSON.parse(raw) };
      calls.push(call);
      const r = reply(call, calls.length);
      const { status, delayMs } = typeof r === "number" ? { status: r, delayMs: 0 } : r;
      setTimeout(() => res.writeHead(status).end(), delayMs);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/callbacks`;
  return {
    url,
    calls,
    reply: (fn: typeof reply) => (reply = fn),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function listen(app: Hono<Env>) {
  const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

export const NB = { clientId: "test-client", clientSecret: "test-secret", webhookSecret: "test-webhook-secret" };
export const PG = { apiKey: "test-api-key", callbackToken: "test-callback-token" };

export async function startNorthBank(webhookUrl: string) {
  const { app } = northbank({ ...NB, webhookUrl }, fast);
  return listen(app);
}

export async function startPingly() {
  const { app } = pingly(PG, fast);
  return listen(app);
}

export async function tokenFor(base: string) {
  const res = await fetch(`${base}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: `grant_type=client_credentials&client_id=${NB.clientId}&client_secret=${NB.clientSecret}`,
  });
  return ((await res.json()) as { access_token: string }).access_token;
}

export function payoutBody(account = "100000001", reference = "loan-1") {
  return {
    reference,
    amount_minor: 125000,
    currency: "BZD",
    beneficiary: { name: "Ana Example", account_number: account, bank_code: "NBZ" },
  };
}

export function messageBody(callbackUrl: string, to = "+5016100001", loanId = "loan-1") {
  return { to, channel: "sms", template: "loan_disbursed", variables: { loan_id: loanId, name: "Ana" }, callback_url: callbackUrl };
}

export const json = (body: unknown, headers: Record<string, string> = {}) => ({
  method: "POST",
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
});

export async function waitFor<T>(check: () => T | undefined | false, timeoutMs = 3000): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > until) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls a partner's callback log until check passes. */
export async function waitForLog(base: string, check: (log: any[]) => boolean, timeoutMs = 3000) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const log = ((await (await fetch(`${base}/_sandbox/callbacks`)).json()) as { data: any[] }).data;
    if (check(log)) return log;
    if (Date.now() > until) throw new Error("callback log never matched");
    await sleep(25);
  }
}
