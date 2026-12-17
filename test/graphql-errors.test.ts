import assert from "node:assert/strict";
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

function makeClient(
  responses: Array<ReturnType<typeof jsonResponse>>,
  tokenStore?: MemoryTokenStore
) {
  let index = 0;
  const requests: Array<Record<string, string>> = [];
  const client = new ReweClient({
    cache: new TtlCache({ enabled: false }),
    marketConfig: { marketId: "840174", zipCode: "50667", serviceType: "PICKUP" },
    tokenStore:
      tokenStore ??
      new MemoryTokenStore({
        access_token: "access",
        refresh_token: "refresh",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      }),
    fetchFn: async (_url, init) => {
      requests.push(init.headers || {});
      const response = responses[Math.min(index, responses.length - 1)];
      index += 1;
      return response;
    },
  });
  return { client, requests };
}

test("GraphQL pathless error is surfaced when data has no usable values", async () => {
  const { client } = makeClient([
    jsonResponse({
      errors: [{ message: "Not Acceptable", extensions: { statusCode: 406 } }],
      data: {},
    }),
  ]);
  await assert.rejects(
    () => client.createOrGetBasket(),
    (err: any) => err?.status === 406 && /Not Acceptable/.test(err?.message)
  );
});

test("GraphQL pathless error is ignored when data carries usable values", async () => {
  const { client } = makeClient([
    jsonResponse({
      errors: [{ message: "timeslot unavailable" }],
      data: { basket: { id: "basket-1", version: 2 } },
    }),
  ]);
  const basket = await client.createOrGetBasket();
  assert.equal((basket as any).id, "basket-1");
});

test("GraphQL extensions.statusCode must be a plausible integer status", async () => {
  for (const badStatus of [406.5, 700, 99, "abc"]) {
    const { client } = makeClient([
      jsonResponse({
        errors: [
          {
            message: "Upstream failed",
            path: ["basket"],
            extensions: { statusCode: badStatus },
          },
        ],
        data: { basket: null },
      }),
    ]);
    await assert.rejects(
      () => client.createOrGetBasket(),
      (err: any) => err?.status === 502,
      `statusCode ${JSON.stringify(badStatus)} must fall back to 502`
    );
  }
});

test("GraphQL envelope 401 refreshes the token once and retries the request", async () => {
  const tokenStore = new MemoryTokenStore({
    access_token: "stale-token",
    refresh_token: "valid-refresh-token",
    expires_at: new Date(Date.now() + 600_000).toISOString(),
  });

  const originalFetch = globalThis.fetch;
  let refreshCalls = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("/protocol/openid-connect/token")) {
      refreshCalls += 1;
      return new Response(
        JSON.stringify({
          access_token: "fresh-token",
          refresh_token: "fresh-refresh",
          expires_in: 300,
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;

  try {
    let attempts = 0;
    const client = new ReweClient({
      cache: new TtlCache({ enabled: false }),
      marketConfig: { marketId: "840174", zipCode: "50667", serviceType: "PICKUP" },
      tokenStore,
      fetchFn: async (_url, init) => {
        attempts += 1;
        if (init.headers?.Authorization === "Bearer stale-token") {
          return jsonResponse({
            errors: [
              {
                message: "Unauthorized",
                path: ["basket"],
                extensions: { statusCode: 401 },
              },
            ],
            data: { basket: null },
          });
        }
        assert.equal(init.headers?.Authorization, "Bearer fresh-token");
        return jsonResponse({ data: { basket: { id: "basket-1", version: 1 } } });
      },
    });

    const basket = await client.createOrGetBasket();
    assert.equal((basket as any).id, "basket-1");
    assert.equal(attempts, 2);
    assert.equal(refreshCalls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
