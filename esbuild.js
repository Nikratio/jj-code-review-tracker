const esbuild = require("esbuild");
const fs = require("node:fs");

const production = process.argv.includes("--production");
const watch = process.argv.includes("--watch");
const test = process.argv.includes("--test");

/** @type {import("esbuild").BuildOptions} */
const common = {
  bundle: true,
  format: "cjs",
  platform: "node",
  target: "node20",
  logLevel: "info",
};

/** @type {import("esbuild").BuildOptions} */
const extension = {
  ...common,
  entryPoints: ["src/extension.ts"],
  outfile: "dist/extension.js",
  external: ["vscode"],
  minify: production,
  sourcemap: !production,
};

/** @type {import("esbuild").BuildOptions} */
const unitTests = {
  ...common,
  entryPoints: ["src/test/unit/*.test.ts"],
  outdir: "out/test/unit",
  packages: "external",
  sourcemap: "inline",
};

async function main() {
  if (watch) {
    const context = await esbuild.context(extension);
    await context.watch();
  } else if (test) {
    // Bundles of deleted test files would otherwise still run.
    fs.rmSync(unitTests.outdir, { recursive: true, force: true });
    await esbuild.build(unitTests);
  } else {
    await esbuild.build(extension);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
