import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import { loadBrowserRuntime } from "../src/auth.js";

test("loadBrowserRuntime returns null and explains how to install when optional Playwright packages are missing", async () => {
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => errors.push(args.join(" "));
  try {
    const runtime = await loadBrowserRuntime(async () => {
      throw new Error("Cannot find module");
    });
    assert.equal(runtime, null);
  } finally {
    console.error = original;
  }
  assert.ok(
    errors.some((line) => line.includes("Optional Playwright packages are not installed")),
    "must log install guidance"
  );
  assert.ok(errors.some((line) => line.includes("npm install playwright")));
});

test("loadBrowserRuntime builds a runtime from playwright-extra and stealth plugin", async () => {
  const chromium = { use: () => {} };
  const runtime = await loadBrowserRuntime(async (specifier) => {
    if (specifier === "playwright-extra") return { chromium };
    if (specifier === "puppeteer-extra-plugin-stealth") return { default: () => "stealth" };
    throw new Error(`unexpected ${specifier}`);
  });
  assert.equal(runtime?.chromium, chromium);
  assert.equal(typeof runtime?.stealth, "function");
});

test("loadBrowserRuntime evaluates optional imports through a dynamic specifier", () => {
  const source = fs.readFileSync(
    path.resolve(import.meta.dirname, "../src/auth.ts"),
    "utf-8"
  );
  assert.equal(
    /import\(\s*["'](playwright|playwright-extra|puppeteer-extra-plugin-stealth)["']\s*\)/.test(
      source
    ),
    false,
    "literal imports break tsc when optional dependencies are omitted"
  );
});
