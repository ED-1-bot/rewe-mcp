import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import { getAppVersion, getMobileUserAgent } from "../src/auth.js";
import { isContainerDataDirEnabled } from "../src/token-store.js";

test("getAppVersion and getMobileUserAgent read REWE_APP_VERSION at call time", () => {
  const prevVersion = process.env.REWE_APP_VERSION;
  const prevAgent = process.env.REWE_USER_AGENT;
  try {
    delete process.env.REWE_APP_VERSION;
    delete process.env.REWE_USER_AGENT;
    assert.equal(getAppVersion(), "5.19.0");
    assert.match(getMobileUserAgent(), /REWE-Mobile-Client\/5\.19\.0\.55137 Android\/14/);

    process.env.REWE_APP_VERSION = "9.9.9";
    assert.equal(getAppVersion(), "9.9.9");
    assert.match(getMobileUserAgent(), /REWE-Mobile-Client\/9\.9\.9\.55137/);

    process.env.REWE_USER_AGENT = "CustomAgent/1.0";
    assert.equal(getMobileUserAgent(), "CustomAgent/1.0");
  } finally {
    if (prevVersion === undefined) delete process.env.REWE_APP_VERSION;
    else process.env.REWE_APP_VERSION = prevVersion;
    if (prevAgent === undefined) delete process.env.REWE_USER_AGENT;
    else process.env.REWE_USER_AGENT = prevAgent;
  }
});

test("container /data lookups are enabled only on Linux", () => {
  const original = process.platform;
  try {
    for (const platform of ["win32", "darwin"]) {
      Object.defineProperty(process, "platform", { value: platform, configurable: true });
      assert.equal(isContainerDataDirEnabled(), false, `${platform} must not probe /data`);
    }
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    assert.equal(isContainerDataDirEnabled(), fs.existsSync("/data"));
  } finally {
    Object.defineProperty(process, "platform", { value: original, configurable: true });
  }
});

test("published package includes the postbuild script referenced by npm run build", () => {
  const pkg = JSON.parse(
    fs.readFileSync(path.resolve(import.meta.dirname, "../package.json"), "utf-8")
  );
  assert.ok(Array.isArray(pkg.files) && pkg.files.includes("scripts"));
  assert.match(pkg.scripts.build, /scripts\/postbuild\.mjs/);
  assert.ok(fs.existsSync(path.resolve(import.meta.dirname, "../scripts/postbuild.mjs")));
});
