import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { TtlCache } from "../src/cache.js";
import { ReweClient } from "../src/client.js";
import { ReweApiError } from "../src/errors.js";
import { resolveHttpConfigFromEnv, startHttpServer } from "../src/http.js";
import { createServer } from "../src/index.js";
import { getEbonPdf, resolveEbonSavePath } from "../src/services/receipts.js";

test("resolveEbonSavePath accepts plain file names and rejects traversal/absolute paths", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rewe-ebon-test-"));
  const prev = process.env.REWE_EBON_PDF_DIR;
  process.env.REWE_EBON_PDF_DIR = tmpDir;
  try {
    const resolved = resolveEbonSavePath("ebon-2026-01.pdf");
    assert.equal(resolved, path.join(tmpDir, "ebon-2026-01.pdf"));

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

test("getEbonPdf writes a new file and refuses to overwrite existing files", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rewe-ebon-write-"));
  const prev = process.env.REWE_EBON_PDF_DIR;
  process.env.REWE_EBON_PDF_DIR = tmpDir;
  try {
    const pdfBytes = Buffer.from("%PDF-1.4 test");
    const transport = {
      requestBinary: async () => pdfBytes,
    } as any;

    const first = await getEbonPdf(transport, "ebon-1", "receipt.pdf");
    assert.equal(first.savedTo, path.join(tmpDir, "receipt.pdf"));
    assert.equal(fs.readFileSync(path.join(tmpDir, "receipt.pdf")).toString(), "%PDF-1.4 test");

    await assert.rejects(
      () => getEbonPdf(transport, "ebon-1", "receipt.pdf"),
      (err: unknown) => err instanceof ReweApiError && err.code === "INVALID_INPUT"
    );

    await assert.rejects(
      () => getEbonPdf(transport, "ebon-1", "../escape.pdf"),
      (err: unknown) => err instanceof ReweApiError && err.code === "INVALID_INPUT"
    );
  } finally {
    if (prev === undefined) delete process.env.REWE_EBON_PDF_DIR;
    else process.env.REWE_EBON_PDF_DIR = prev;
    fs.rmSync(tmpDir, { recursive: true, force: true });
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
});

test("startHttpServer: default DNS rebinding protection allows loopback hosts and rejects foreign Host headers", async () => {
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
      hostHeader: string
    ): Promise<{ status: number; body: string }> =>
      new Promise((resolve, reject) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port: running.port,
            path: running.path,
            method: "POST",
            headers: {
              Host: hostHeader,
              "Content-Type": "application/json",
              Accept: "application/json, text/event-stream",
              Authorization: "Bearer tok",
              "Content-Length": Buffer.byteLength(initBody),
            },
          },
          (res) => {
            let body = "";
            res.on("data", (chunk) => (body += chunk.toString("utf-8")));
            res.on("end", () => resolve({ status: res.statusCode || 0, body }));
          }
        );
        req.on("error", reject);
        req.end(initBody);
      });

    const evil = await sendRaw("evil.example");
    assert.equal(evil.status, 403);

    const legit = await sendRaw(`127.0.0.1:${running.port}`);
    assert.equal(legit.status, 200);
  } finally {
    await running.close();
  }
});

test("resolveHttpConfigFromEnv defaults to DNS rebinding protection on and unauthenticated override off", () => {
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
  } finally {
    for (const [key, value] of backup.entries()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
