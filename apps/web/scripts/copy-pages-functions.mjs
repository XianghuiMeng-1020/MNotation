// Wrangler 4.80 compiles Pages Functions from ./functions in the working directory, which is
// apps/web/functions when the deploy runs there. This copy keeps the same source inside dist/functions
// for inspection. It does not by itself attach the proxy: deploying apps/web/dist from the repository
// root still publishes a site whose /api is the SPA.
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = join(root, "functions");
const dest = join(root, "dist", "functions");
const marker = join(src, "api", "[[path]].ts");
if (!existsSync(marker)) {
  console.error("Pages function is missing:", marker);
  process.exit(1);
}
rmSync(dest, { recursive: true, force: true });
mkdirSync(join(root, "dist"), { recursive: true });
cpSync(src, dest, { recursive: true });
if (!existsSync(join(dest, "api", "[[path]].ts")) || !existsSync(join(dest, "api", "routing.ts"))) {
  console.error("Pages function copy failed");
  process.exit(1);
}
console.log("copied Pages functions into dist/functions");
