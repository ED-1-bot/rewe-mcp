import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { TtlCache } from "../src/cache.js";
import { ReweClient } from "../src/client.js";
import { MemoryTokenStore } from "../src/token-store.js";

function jsonResponse(payload: unknown, status = 200) {
  const body = JSON.stringify(payload);
  return {
    ok: status >= 200 && status < 300,
    status,
    buffer: async () => Buffer.from(body, "utf-8"),
    text: async () => body,
    json: async () => payload,
  };
}

function freshTokenStore() {
  return new MemoryTokenStore({
    access_token: "access",
    refresh_token: "refresh",
    expires_at: new Date(Date.now() + 3_600_000).toISOString(),
  });
}

test("setSelectedMarket: account sync is opt-in, uses the client token store, and POSTs customerZipCode", async () => {
  const calls: Array<{
    url: string;
    method: string;
    body?: string;
    headers?: Record<string, string>;
  }> = [];
  const client = new ReweClient({
    cache: new TtlCache({ maxEntries: 10 }),
    marketConfig: { marketId: "840174", zipCode: "50667", serviceType: "PICKUP" },
    tokenStore: freshTokenStore(),
    fetchFn: async (url, init) => {
      calls.push({
        url,
        method: init.method || "GET",
        body: init.body,
        headers: init.headers,
      });
      if (url.includes("/api/customer-market-selections")) {
        return jsonResponse({ data: { customerMarketSelection: { wwIdent: "831002" } } });
      }
      return jsonResponse({
        data: { wwIdent: "831002", name: "REWE Test", zipCode: "50667", city: "Köln" },
      });
    },
  });

  await client.setSelectedMarket({
    marketId: "831002",
    zipCode: "50667",
    marketName: "REWE Test",
    city: "Köln",
  });
  assert.equal(
    calls.some((c) => c.url.includes("/api/customer-market-selections")),
    false,
    "default must not touch the account market selection"
  );

  calls.length = 0;
  await client.setSelectedMarket({
    marketId: "831002",
    zipCode: "50667",
    serviceType: "DELIVERY",
    marketName: "REWE Test",
    city: "Köln",
    syncAccount: true,
  });
  const sync = calls.find((c) => c.url.includes("/api/customer-market-selections"));
  assert.ok(sync, "syncAccount=true must call the account market selection endpoint");
  assert.equal(sync!.method, "POST");
  assert.equal(sync!.headers?.Authorization, "Bearer access");
  assert.deepEqual(JSON.parse(sync!.body || "{}"), {
    customerZipCode: "50667",
    serviceType: "DELIVERY",
    wwIdent: "831002",
  });
});

test("setSelectedMarket: syncAccount=true without any session rejects AUTH_REQUIRED", async () => {
  const calls: string[] = [];
  const client = new ReweClient({
    cache: new TtlCache({ maxEntries: 10 }),
    marketConfig: { marketId: "840174", zipCode: "50667", serviceType: "PICKUP" },
    tokenStore: new MemoryTokenStore(null),
    fetchFn: async (url) => {
      calls.push(url);
      return jsonResponse({ data: {} });
    },
  });

  await assert.rejects(
    () =>
      client.setSelectedMarket({
        marketId: "831002",
        zipCode: "50667",
        marketName: "REWE Test",
        city: "Köln",
        syncAccount: true,
      }),
    (err: any) =>
      err?.code === "AUTH_REQUIRED" ||
      err?.name === "ReweAuthError" ||
      /No REWE session found/.test(err?.message || "")
  );
  assert.equal(
    calls.some((url) => url.includes("/api/customer-market-selections")),
    false
  );
});

test("setSelectedMarket: surfaces upstream sync errors and rolls back the local selection", async () => {
  const client = new ReweClient({
    cache: new TtlCache({ maxEntries: 10 }),
    marketConfig: { marketId: "840174", zipCode: "50667", serviceType: "PICKUP" },
    tokenStore: freshTokenStore(),
    fetchFn: async (url) => {
      if (url.includes("/api/customer-market-selections")) {
        return jsonResponse({ message: "market not selectable" }, 422);
      }
      return jsonResponse({ data: {} });
    },
  });

  await assert.rejects(
    () =>
      client.setSelectedMarket({
        marketId: "831002",
        zipCode: "50667",
        marketName: "REWE Test",
        city: "Köln",
        syncAccount: true,
      }),
    /market not selectable/
  );
  assert.equal(
    client.getSelectedMarket().marketId,
    "840174",
    "local selection must be restored when the account sync fails"
  );
});

test("setSelectedMarket: syncAccount=true requires a known zipCode instead of reusing the old market zip", async () => {
  const calls: string[] = [];
  const client = new ReweClient({
    cache: new TtlCache({ maxEntries: 10 }),
    marketConfig: { marketId: "840174", zipCode: "50667", serviceType: "PICKUP" },
    tokenStore: freshTokenStore(),
    fetchFn: async (url) => {
      calls.push(url);
      return jsonResponse({ data: {} });
    },
  });

  await assert.rejects(
    () =>
      client.setSelectedMarket({
        marketId: "831002",
        marketName: "REWE Test",
        city: "Köln",
        syncAccount: true,
      }),
    (err: any) => err?.code === "INVALID_INPUT"
  );
  assert.equal(
    calls.some((url) => url.includes("/api/customer-market-selections")),
    false
  );
});

test("setSelectedMarket: a local store write failure prevents the account sync POST", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rewe-store-fail-"));
  const blocker = path.join(tmpDir, "blocker");
  fs.writeFileSync(blocker, "not a directory");
  const prevStoreFile = process.env.REWE_STORE_FILE;
  process.env.REWE_STORE_FILE = path.join(blocker, "store.json");

  const calls: string[] = [];
  try {
    const client = new ReweClient({
      cache: new TtlCache({ maxEntries: 10 }),
      tokenStore: freshTokenStore(),
      fetchFn: async (url) => {
        calls.push(url);
        return jsonResponse({ data: {} });
      },
    });

    await assert.rejects(() =>
      client.setSelectedMarket({
        marketId: "831002",
        zipCode: "50667",
        serviceType: "PICKUP",
        marketName: "REWE Test",
        city: "Köln",
        syncAccount: true,
      })
    );
    assert.equal(
      calls.some((url) => url.includes("/api/customer-market-selections")),
      false,
      "account must not be mutated when the local selection cannot be persisted"
    );
  } finally {
    if (prevStoreFile === undefined) delete process.env.REWE_STORE_FILE;
    else process.env.REWE_STORE_FILE = prevStoreFile;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("rd-user-consent defaults to conversionOptimization 0 and can be opted in via REWE_USER_CONSENT", async () => {
  const seen: Array<Record<string, string>> = [];
  const makeClient = () =>
    new ReweClient({
      cache: new TtlCache({ maxEntries: 10 }),
      marketConfig: { marketId: "840174", zipCode: "50667", serviceType: "PICKUP" },
      fetchFn: async (_url, init) => {
        seen.push(init.headers || {});
        return jsonResponse({ data: { marketSearch: { markets: [] } } });
      },
    });

  const prev = process.env.REWE_USER_CONSENT;
  try {
    delete process.env.REWE_USER_CONSENT;
    await makeClient().searchMarkets("Köln");
    assert.deepEqual(JSON.parse(seen[0]["rd-user-consent"]), { conversionOptimization: 0 });

    process.env.REWE_USER_CONSENT = "1";
    await makeClient().searchMarkets("Köln");
    assert.deepEqual(JSON.parse(seen[1]["rd-user-consent"]), { conversionOptimization: 1 });

    process.env.REWE_USER_CONSENT = "yes-please";
    await makeClient().searchMarkets("Köln");
    assert.deepEqual(JSON.parse(seen[2]["rd-user-consent"]), { conversionOptimization: 0 });
  } finally {
    if (prev === undefined) delete process.env.REWE_USER_CONSENT;
    else process.env.REWE_USER_CONSENT = prev;
  }
});
