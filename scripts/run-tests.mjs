// Bundles every test/**/*.test.ts with esbuild, then runs them under the
// built-in Node test runner. Also (re)builds the MCP server bundle so the
// end-to-end MCP test can spawn it.
import esbuild from "esbuild";
import { readdirSync, statSync, mkdirSync } from "node:fs";
import { join, basename } from "node:path";
import { spawnSync } from "node:child_process";

function findTests(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      out.push(...findTests(full));
    } else if (name.endsWith(".test.ts")) {
      out.push(full);
    }
  }
  return out;
}

const entries = findTests("test");
if (entries.length === 0) {
  console.error("No tests found under test/");
  process.exit(1);
}

mkdirSync("dist/test", { recursive: true });

// The e2e MCP test spawns this bundle.
await esbuild.build({
  entryPoints: ["src/mcp/server.ts"],
  outfile: "dist/mcp-server.js",
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node18",
  logLevel: "warning",
});

await esbuild.build({
  entryPoints: entries,
  outdir: "dist/test",
  outbase: "test",
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node18",
  sourcemap: true,
  outExtension: { ".js": ".cjs" },
  external: ["vscode"],
  logLevel: "warning",
});

const bundled = entries.map((e) =>
  join("dist/test", basename(e).replace(/\.ts$/, ".cjs")),
);
const res = spawnSync(process.execPath, ["--test", ...bundled], {
  stdio: "inherit",
});
process.exit(res.status ?? 1);
