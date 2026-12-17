import assert from "node:assert/strict";
import * as http from "node:http";
import test from "node:test";
import {
  buildCurlConfig,
  curlRequestOnce,
  parseRedirectCode,
  parseRedirectParams,
  verifyRedirectState,
} from "../src/auth.js";
import { ReweAuthError } from "../src/token-store.js";

test("parseRedirectParams returns code and state from deep links and console lines", () => {
  assert.deepEqual(
    parseRedirectParams("de.rewe.app://redirect?code=abc123&state=st-9"),
    { code: "abc123", state: "st-9" }
  );
  assert.deepEqual(
    parseRedirectParams(
      "Failed to launch 'de.rewe.app://redirect?session_state=x&code=my-code&state=st-1' because the scheme does not have a registered handler."
    ),
    { code: "my-code", state: "st-1" }
  );
  assert.deepEqual(parseRedirectParams("code=raw-code&state=st-7"), {
    code: "raw-code",
    state: "st-7",
  });
  assert.equal(parseRedirectCode("de.rewe.app://redirect?code=abc123&state=st-9"), "abc123");
  assert.deepEqual(parseRedirectParams("plain-code"), { code: "plain-code" });
  assert.deepEqual(parseRedirectParams("code=c&state=st%2D9"), { code: "c", state: "st-9" });
  assert.deepEqual(parseRedirectParams("#code=c&state=st-1"), { code: "c", state: "st-1" });
  assert.deepEqual(parseRedirectParams("de.rewe.app://redirect?code=c#state=st-2"), {
    code: "c",
    state: "st-2",
  });
});

test("verifyRedirectState matches URL-encoded state values", () => {
  assert.doesNotThrow(() =>
    verifyRedirectState("code=c&state=st%2D9", { state: "st-9" })
  );
});

test("verifyRedirectState accepts matching state and rejects mismatched state", () => {
  assert.doesNotThrow(() =>
    verifyRedirectState("de.rewe.app://redirect?code=c&state=expected", { state: "expected" })
  );
  assert.throws(
    () =>
      verifyRedirectState("de.rewe.app://redirect?code=c&state=attacker", {
        state: "expected",
      }),
    (err: unknown) =>
      err instanceof ReweAuthError &&
      err.code === "STATE_MISMATCH" &&
      /state parameter/i.test(err.message)
  );
  const warnCalls: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => warnCalls.push(args.join(" "));
  try {
    assert.doesNotThrow(() => verifyRedirectState("code=only-code", { state: "expected" }));
  } finally {
    console.error = originalError;
  }
  assert.ok(warnCalls.some((line) => line.includes("state")));
});

test("buildCurlConfig serializes headers, body and cert paths for stdin", () => {
  const config = buildCurlConfig(
    {
      Authorization: 'Bearer tok"en\\1',
      "Content-Type": "application/json",
    },
    '{"quantity":2}',
    { certFile: "/tmp/dir/cert.pem", keyFile: "/tmp/dir/key.pem" }
  );
  assert.match(config, /header = "Authorization: Bearer tok\\"en\\\\1"/);
  assert.match(config, /header = "Content-Type: application\/json"/);
  assert.match(config, /data-raw = "\{\\"quantity\\":2\}"/);
  assert.match(config, /cert = "\/tmp\/dir\/cert\.pem"/);
  assert.match(config, /key = "\/tmp\/dir\/key\.pem"/);
  assert.ok(!config.includes("\n\n"));
});

test("curlRequestOnce sends headers and body via config stdin, not argv", async () => {
  let seenAuth: string | undefined;
  let seenBody = "";
  const server = http.createServer((req, res) => {
    seenAuth = req.headers.authorization;
    req.on("data", (c) => (seenBody += c.toString("utf-8")));
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: { ok: true } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  try {
    const resp = await curlRequestOnce(
      `http://127.0.0.1:${port}/api/baskets`,
      "POST",
      {
        Authorization: "Bearer super-secret-token",
        "Content-Type": "application/json",
      },
      '{"includeTimeslot":true}',
      null
    );
    assert.equal(resp.status, 200);
    assert.equal(seenAuth, "Bearer super-secret-token");
    assert.equal(seenBody, '{"includeTimeslot":true}');
    const json = await resp.json();
    assert.deepEqual(json, { data: { ok: true } });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
