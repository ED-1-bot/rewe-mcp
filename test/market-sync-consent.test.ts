import assert from "node:assert/strict";
import test from "node:test";
import { TtlCache } from "../src/cache.js";
import { ReweClient } from "../src/client.js";
import { MemoryTokenStore, setTokenStore } from "../src/token-store.js";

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

test("setSelectedMarket: account sync is opt-in and uses POST with customerZipCode", async () => {
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  const tokenStore = new MemoryTokenStore({
    access_token: "access",
    refresh_token: "refresh",
    expires_at: new Date(Date.now() + 3_600_000).toISOString(),
  });
  setTokenStore(tokenStore);

  const client = new ReweClient({
    cache: new TtlCache({ maxEntries: 10 }),
    marketConfig: { marketId: "840174", zipCode: "50667", serviceType: "PICKUP" },
    tokenStore,
    fetchFn: async (url, init) => {
      calls.push({ url, method: init.method || "GET", body: init.body });
      if (url.includes("/api/customer-market-selections")) {
        return jsonResponse({ data: { customerMarketSelection: { wwIdent: "831002" } } });
      }
      return jsonResponse({ data: { wwIdent: "831002", name: "REWE Test", zipCode: "50667", city: "Köln" } });
    },
  });

  try {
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
    assert.deepEqual(JSON.parse(sync!.body || "{}"), {
      customerZipCode: "50667",
      serviceType: "DELIVERY",
      wwIdent: "831002",
    });
  } finally {
    setTokenStore(null);
  }
});

test("setSelectedMarket: surfaces upstream sync errors when syncAccount=true", async () => {
  const tokenStore = new MemoryTokenStore({
    access_token: "access",
    refresh_token: "refresh",
    expires_at: new Date(Date.now() + 3_600_000).toISOString(),
  });
  setTokenStore(tokenStore);

  const client = new ReweClient({
    cache: new TtlCache({ maxEntries: 10 }),
    marketConfig: { marketId: "840174", zipCode: "50667", serviceType: "PICKUP" },
    tokenStore,
    fetchFn: async (url) => {
      if (url.includes("/api/customer-market-selections")) {
        return jsonResponse({ message: "market not selectable" }, 422);
      }
      return jsonResponse({ data: {} });
    },
  });

  try {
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
  } finally {
    setTokenStore(null);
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
