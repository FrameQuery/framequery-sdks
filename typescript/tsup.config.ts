import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm", "cjs"],
  dts: true,
  clean: true,
  sourcemap: true,
  target: "es2022",
  splitting: false,
  // Keep `node:fs` etc. as written: Deno and Bun need the prefix, and the imports are dynamic
  // (only file-path uploads load them), so browser and edge bundles never pull them in.
  removeNodeProtocol: false,
});
