// Lets plain Node load the app's TypeScript: maps "@/x" to src/x.ts and "./x" to ./x.ts.
import { existsSync, readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
registerHooks({
  resolve(spec, ctx, next) {
    if (spec === "next/server") return next("next/server.js", ctx);
    if (spec.startsWith("@/")) {
      const file = new URL(`../src/${spec.slice(2)}.ts`, import.meta.url);
      return next(existsSync(file) ? file.href : new URL(`../src/${spec.slice(2)}/index.ts`, import.meta.url).href, ctx);
    }
    if (/^\.\.?\/[\w/-]+$/.test(spec) && /^(?!.*\/node_modules\/).*\/src\//.test(ctx.parentURL)) {
      return next(`${spec}.ts`, ctx);
    }
    return next(spec, ctx);
  },
  // Plain stripping cannot load classes with parameter properties.
  load(url, ctx, next) {
    if (!url.endsWith(".ts") || !url.includes("/src/") || url.includes("/node_modules/")) return next(url, ctx);
    const source = stripTypeScriptTypes(readFileSync(new URL(url), "utf8"), { mode: "transform" });
    return { format: "module", source, shortCircuit: true };
  },
});
