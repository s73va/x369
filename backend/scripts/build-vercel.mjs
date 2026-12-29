// Builds the agent wallet as one Vercel function (Build Output API v3).
import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { build } from "esbuild";

const out = process.argv[2] ?? ".vercel/output";
const fn = `${out}/functions/index.func`;
await rm(out, { recursive: true, force: true });
await mkdir(fn, { recursive: true });
await build({
  entryPoints: ["src/agents/vercel.ts"],
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  outfile: `${fn}/index.mjs`,
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
});
await cp("public", `${fn}/public`, { recursive: true });
await writeFile(
  `${fn}/.vc-config.json`,
  JSON.stringify({ runtime: "nodejs22.x", handler: "index.mjs", launcherType: "Nodejs", regions: ["lhr1"], maxDuration: 30 }),
);
await writeFile(`${out}/config.json`, JSON.stringify({ version: 3, routes: [{ src: "/.*", dest: "/index" }] }));
