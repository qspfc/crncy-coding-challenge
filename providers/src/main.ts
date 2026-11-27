import { serve } from "@hono/node-server";
import { northbank } from "./northbank.js";
import { pingly } from "./pingly.js";
import { defaultTiming } from "./sandbox.js";

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`Missing environment variable ${name}`);
    process.exit(1);
  }
  return value;
}

const provider = process.env.PROVIDER;
let app;
let port;
if (provider === "northbank") {
  port = 8081;
  app = northbank(
    {
      clientId: required("NORTHBANK_CLIENT_ID"),
      clientSecret: required("NORTHBANK_CLIENT_SECRET"),
      webhookSecret: required("NORTHBANK_WEBHOOK_SECRET"),
      webhookUrl: required("NORTHBANK_WEBHOOK_URL"),
    },
    defaultTiming,
  ).app;
} else if (provider === "pingly") {
  port = 8082;
  app = pingly({ apiKey: required("PINGLY_API_KEY"), callbackToken: required("PINGLY_CALLBACK_TOKEN") }, defaultTiming).app;
} else {
  console.error("PROVIDER must be northbank or pingly");
  process.exit(1);
}

serve({ fetch: app.fetch, port }, () => console.log(`${provider} sandbox listening on port ${port}`));
