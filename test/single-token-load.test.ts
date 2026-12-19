import assert from "node:assert/strict";
import test from "node:test";
import { TtlCache } from "../src/cache.js";
import { ReweClient } from "../src/client.js";
import { MemoryTokenStore } from "../src/token-store.js";

class CountingTokenStore extends MemoryTokenStore {
  loads = 0;

  override load() {
    this.loads += 1;
    return super.load();
  }
}

function jsonResponse(payload: unknown) {
  const body = JSON.stringify(payload);
  return {
    ok: true,
    status: 200,
    buffer: async () => Buffer.from(body, "utf-8"),
    text: async () => body,
    json: async () => payload,
  };
}

test("cached requests resolve the token store once per call", async () => {
  const tokenStore = new CountingTokenStore({
    access_token: "test-access-token",
    expires_at: new Date(Date.now() + 3600_000).toISOString(),
  });

  let apiCalls = 0;
  const client = new ReweClient({
    cache: new TtlCache({ maxEntries: 50 }),
    tokenStore,
    marketConfig: { marketId: "840174", zipCode: "50667", serviceType: "PICKUP" },
    fetchFn: async () => {
      apiCalls += 1;
      return jsonResponse({ data: { items: [] } });
    },
  });

  const first = await client.request("/api/ebons", { host: "mobile", authMode: "required" });
  assert.equal(tokenStore.loads, 1, "one token-store read per cached request");
  assert.equal(apiCalls, 1);

  const second = await client.request("/api/ebons", { host: "mobile", authMode: "required" });
  assert.equal(tokenStore.loads, 2, "a cache hit still resolves the auth scope once");
  assert.equal(apiCalls, 1, "second call served from cache");
  assert.deepEqual(second, first);
});
