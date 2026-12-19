import assert from "node:assert/strict";
import test from "node:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { TtlCache } from "../src/cache.js";
import { ReweClient } from "../src/client.js";
import { createServer } from "../src/index.js";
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

const markets = Array.from({ length: 15 }, (_, i) => ({
  wwIdent: String(100000 + i),
  name: `REWE Markt ${i}`,
  city: "Köln",
  zipCode: "50667",
}));

const products = Array.from({ length: 11 }, (_, i) => ({
  productId: `p-${i}`,
  title: `Produkt ${i}`,
  listing: { listingId: `l-${i}`, currentRetailPrice: 100 + i },
}));

test("search tools bound their result lists", async () => {
  const reweClient = new ReweClient({
    cache: new TtlCache({ maxEntries: 50 }),
    tokenStore: new MemoryTokenStore({
      access_token: "test-access-token",
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
    }),
    marketConfig: { marketId: "840174", zipCode: "50667", serviceType: "PICKUP" },
    fetchFn: async (url) => {
      if (url.includes("/api/stationary-markets?search=")) {
        return jsonResponse({ data: { marketSearch: { markets } } });
      }
      if (url.includes("/api/products?")) {
        return jsonResponse({
          data: {
            products: {
              products,
              pagination: { currentPage: 1, objectsPerPage: 30, pageCount: 1, objectCount: 11 },
            },
          },
        });
      }
      return jsonResponse({ data: {} });
    },
  });

  const server = createServer(reweClient);
  const client = new Client({ name: "rewe-bounds-client", version: "0.1.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  const read = (res: any): any => JSON.parse(res.content[0].text as string);

  try {
    const byDefault = read(
      await client.callTool({ name: "rewe_search_markets", arguments: { query: "Köln" } })
    );
    assert.equal(byDefault.markets.length, 10);
    assert.equal(byDefault.count, 10);
    assert.equal(byDefault.totalCount, 15);

    const limited = read(
      await client.callTool({
        name: "rewe_search_markets",
        arguments: { query: "Köln", limit: 3 },
      })
    );
    assert.equal(limited.markets.length, 3);
    assert.equal(limited.totalCount, 15);

    const page = read(
      await client.callTool({
        name: "rewe_search_products",
        arguments: { query: "Hafer", objectsPerPage: 5, page: 2 },
      })
    );
    assert.equal(page.products.length, 5);
  } finally {
    await client.close();
    await server.close();
  }
});
