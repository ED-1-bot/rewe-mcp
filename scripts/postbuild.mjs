import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform !== "win32") {
  const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  for (const file of ["dist/index.js", "dist/cli.js"]) {
    const target = path.join(packageRoot, file);
    if (fs.existsSync(target)) {
      fs.chmodSync(target, 0o755);
    }
  }
}
