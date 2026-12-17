import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { TtlCache } from "../src/cache.js";
import { ReweClient } from "../src/client.js";
import { ReweApiError } from "../src/errors.js";
import {
  defaultAllowedHosts,
  isLoopbackHost,
  resolveHttpConfigFromEnv,
  startHttpServer,
} from "../src/http.js";
import { createServer } from "../src/index.js";
import { getEbonPdf, getEbonPdfDir, resolveEbonSavePath } from "../src/services/receipts.js";

test("resolveEbonSavePath accepts plain file names and rejects traversal/absolute paths", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rewe-ebon-test-"));
  const prev = process.env.REWE_EBON_PDF_DIR;
  process.env.REWE_EBON_PDF_DIR = tmpDir;
  try {
    assert.equal(
      resolveEbonSavePath("ebon-2026-01.pdf"),
      path.join(tmpDir, "ebon-2026-01.pdf")
    );
    assert.equal(resolveEbonSavePath("Müller.pdf"), path.join(tmpDir, "Müller.pdf"));

    const rejected = [
      "../outside.pdf",
      "..",
      ".",
      "/etc/passwd",
      "subdir/file.pdf",
      "C:\\temp\\file.pdf",
      "",
      "  ",
      ".hidden",
      "file\0.pdf",
      "trailing.",
      "CON",
      "nul.pdf",
    ];
    for (const input of rejected) {
      assert.throws(
        () => resolveEbonSavePath(input),
        (err: unknown) => err instanceof ReweApiError && err.code === "INVALID_INPUT",
        `expected ${JSON.stringify(input)} to be rejected`
      );
    }
  } finally {
    if (prev === undefined) delete process.env.REWE_EBON_PDF_DIR;
    else process.env.REWE_EBON_PDF_DIR = prev;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("getEbonPdfDir expands ~ in REWE_EBON_PDF_DIR", () => {
  const prev = process.env.REWE_EBON_PDF_DIR;
  process.env.REWE_EBON_PDF_DIR = "~/rewe-ebons";
  try {
    assert.equal(getEbonPdfDir(), path.join(os.homedir(), "rewe-ebons"));
  } finally {
    if (prev === undefined) delete process.env.REWE_EBON_PDF_DIR;
    else process.env.REWE_EBON_PDF_DIR = prev;
  }
});

test("getEbonPdf writes a new file, refuses overwrite, and validates savePath before fetching", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rewe-ebon-write-"));
  const prev = process.env.REWE_EBON_PDF_DIR;
  process.env.REWE_EBON_PDF_DIR = tmpDir;
  try {
    const pdfBytes = Buffer.from("%PDF-1.4 test");
    let binaryCalls = 0;
    const transport = {
      requestBinary: async () => {
        binaryCalls += 1;
        return pdfBytes;
      },
    } as any;

    const first = await getEbonPdf(transport, "ebon-1", "receipt.pdf");
    assert.equal(first.savedTo, path.join(tmpDir, "receipt.pdf"));
    assert.equal(fs.readFileSync(path.join(tmpDir, "receipt.pdf")).toString(), "%PDF-1.4 test");

    await assert.rejects(
      () => getEbonPdf(transport, "ebon-1", "receipt.pdf"),
      (err: unknown) => err instanceof ReweApiError && err.code === "INVALID_INPUT"
    );

    const callsBefore = binaryCalls;
    await assert.rejects(
      () => getEbonPdf(transport, "ebon-1", "../escape.pdf"),
      (err: unknown) => err instanceof ReweApiError && err.code === "INVALID_INPUT"
    );
    await assert.rejects(
      () => getEbonPdf(transport, "ebon-1", "   "),
      (err: unknown) => err instanceof ReweApiError && err.code === "INVALID_INPUT"
    );
    assert.equal(
      binaryCalls,
      callsBefore,
      "invalid savePath must fail before the PDF request is made"
    );
  } finally {
    if (prev === undefined) delete process.env.REWE_EBON_PDF_DIR;
    else process.env.REWE_EBON_PDF_DIR = prev;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("defaultAllowedHosts brackets IPv6 bind hosts and skips wildcard hosts", () => {
  const v6 = defaultAllowedHosts("fd00::1", 3000);
  assert.ok(v6.includes("[fd00::1]"));
  assert.ok(v6.includes("[fd00::1]:3000"));
  assert.ok(!v6.some((h) => h === "fd00::1:3000"));

  const wildcard = defaultAllowedHosts("::", 3000);
  assert.ok(!wildcard.some((h) => h.startsWith(":::") || h === "::"));

  const loopback = defaultAllowedHosts("localhost", 8080);
  assert.ok(loopback.includes("localhost"));
  assert.ok(loopback.includes("localhost:8080"));
  assert.ok(loopback.includes("127.0.0.1:8080"));
  assert.ok(loopback.includes("[::1]:8080"));
});

test("isLoopbackHost recognizes IPv4 loopback range, IPv4-mapped and case-insensitive localhost", () => {
  for (const host of ["127.0.0.1", "127.0.0.2", "127.1.2.3", "::1", "[::1]", "localhost", "LOCALHOST", "::ffff:127.0.0.1"]) {
    assert.equal(isLoopbackHost(host), true, `${host} must be loopback`);
  }
  for (const host of ["0.0.0.0", "192.168.1.10", "example.com", "127.0.0.999"]) {
    assert.equal(isLoopbackHost(host), false, `${host} must not be loopback`);
  }
});

test("startHttpServer refuses non-loopback unauthenticated start and allows explicit override", async () => {
  const sharedClient = new ReweClient({
    cache: new TtlCache({ maxEntries: 10 }),
    marketConfig: { marketId: "840174", zipCode: "50667", serviceType: "PICKUP" },
    fetchFn: async () => ({
      ok: true,
      status: 200,
      buffer: async () => Buffer.from("{}"),
      text: async () => "{}",
      json: async () => ({}),
    }),
  });

  await assert.rejects(
    () =>
      startHttpServer({
        host: "0.0.0.0",
        port: 0,
        client: sharedClient,
        createServer: (c) => createServer(c),
        log: () => {},
        enableDnsRebindingProtection: undefined,
      }),
    /refusing to start HTTP transport on non-loopback host/
  );

  const running = await startHttpServer({
    host: "0.0.0.0",
    port: 0,
    client: sharedClient,
    createServer: (c) => createServer(c),
    log: () => {},
    allowUnauthenticated: true,
  });
  try {
    assert.ok(running.port > 0);
  } finally {
    await running.close();
  }
});

test("startHttpServer: DNS rebinding protection rejects foreign Host headers on every route", async () => {
  const sharedClient = new ReweClient({
    cache: new TtlCache({ maxEntries: 10 }),
    marketConfig: { marketId: "840174", zipCode: "50667", serviceType: "PICKUP" },
    fetchFn: async () => ({
      ok: true,
      status: 200,
      buffer: async () => Buffer.from("{}"),
      text: async () => "{}",
      json: async () => ({}),
    }),
  });

  const running = await startHttpServer({
    host: "127.0.0.1",
    port: 0,
    client: sharedClient,
    createServer: (c) => createServer(c),
    log: () => {},
    authToken: "tok",
  });

  try {
    const initBody = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "0.1.0" },
      },
    });

    const sendRaw = (
      requestPath: string,
      hostHeader: string,
      body?: string
    ): Promise<{ status: number; body: string }> =>
      new Promise((resolve, reject) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port: running.port,
            path: requestPath,
            method: body ? "POST" : "GET",
            headers: {
              Host: hostHeader,
              ...(body
                ? {
                    "Content-Type": "application/json",
                    Accept: "application/json, text/event-stream",
                    Authorization: "Bearer tok",
                    "Content-Length": Buffer.byteLength(body),
                  }
                : {}),
            },
          },
          (res) => {
            let responseBody = "";
            res.on("data", (chunk) => (responseBody += chunk.toString("utf-8")));
            res.on("end", () => resolve({ status: res.statusCode || 0, body: responseBody }));
          }
        );
        req.on("error", reject);
        req.end(body);
      });

    const evilMcp = await sendRaw(running.path, "evil.example", initBody);
    assert.equal(evilMcp.status, 403);

    const evilHealth = await sendRaw("/healthz", "evil.example");
    assert.equal(evilHealth.status, 403, "/healthz must reject foreign Host headers too");
    assert.ok(!evilHealth.body.includes("streamable-http"));

    const legitMcp = await sendRaw(running.path, `127.0.0.1:${running.port}`, initBody);
    assert.equal(legitMcp.status, 200);

    const legitHealth = await sendRaw("/healthz", `127.0.0.1:${running.port}`);
    assert.equal(legitHealth.status, 200);
  } finally {
    await running.close();
  }
});

test("startHttpServer: an empty allowedHosts array falls back to derived loopback hosts", async () => {
  const sharedClient = new ReweClient({
    cache: new TtlCache({ maxEntries: 10 }),
    marketConfig: { marketId: "840174", zipCode: "50667", serviceType: "PICKUP" },
    fetchFn: async () => ({
      ok: true,
      status: 200,
      buffer: async () => Buffer.from("{}"),
      text: async () => "{}",
      json: async () => ({}),
    }),
  });

  const running = await startHttpServer({
    host: "127.0.0.1",
    port: 0,
    client: sharedClient,
    createServer: (c) => createServer(c),
    log: () => {},
    allowedHosts: [],
  });

  try {
    const legit = await fetch(running.healthUrl);
    assert.equal(legit.status, 200);

    const evil = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: running.port,
          path: "/healthz",
          method: "GET",
          headers: { Host: "evil.example" },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode || 0));
        }
      );
      req.on("error", reject);
      req.end();
    });
    assert.equal(evil, 403);
  } finally {
    await running.close();
  }
});

test("resolveHttpConfigFromEnv defaults to DNS rebinding protection on and parses boolean spellings", () => {
  const keys = [
    "MCP_HTTP_ALLOWED_HOSTS",
    "MCP_HTTP_ALLOWED_ORIGINS",
    "MCP_HTTP_DNS_REBINDING_PROTECTION",
    "MCP_HTTP_ALLOW_UNAUTHENTICATED",
  ] as const;
  const backup = new Map<string, string | undefined>();
  for (const key of keys) backup.set(key, process.env[key]);
  for (const key of keys) delete process.env[key];

  try {
    const defaults = resolveHttpConfigFromEnv();
    assert.equal(defaults.enableDnsRebindingProtection, true);
    assert.equal(defaults.allowUnauthenticated, false);

    process.env.MCP_HTTP_DNS_REBINDING_PROTECTION = "false";
    process.env.MCP_HTTP_ALLOW_UNAUTHENTICATED = "true";
    const overridden = resolveHttpConfigFromEnv();
    assert.equal(overridden.enableDnsRebindingProtection, false);
    assert.equal(overridden.allowUnauthenticated, true);

    process.env.MCP_HTTP_DNS_REBINDING_PROTECTION = "OFF";
    process.env.MCP_HTTP_ALLOW_UNAUTHENTICATED = "1";
    const alternate = resolveHttpConfigFromEnv();
    assert.equal(alternate.enableDnsRebindingProtection, false);
    assert.equal(alternate.allowUnauthenticated, true);
  } finally {
    for (const [key, value] of backup.entries()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
