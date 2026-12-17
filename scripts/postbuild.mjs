import * as fs from "node:fs";
import * as path from "node:path";

if (process.platform !== "win32") {
  for (const file of ["dist/index.js", "dist/cli.js"]) {
    const target = path.resolve(file);
    if (fs.existsSync(target)) {
      fs.chmodSync(target, 0o755);
    }
  }
}
