// Lets plain Node load the app's TypeScript: maps "@/x" to src/x.ts and "./x" to ./x.ts.
import { registerHooks } from "node:module";
registerHooks({
  resolve(spec, ctx, next) {
    if (spec.startsWith("@/")) {
      return next(new URL(`../src/${spec.slice(2)}.ts`, import.meta.url).href, ctx);
    }
    if (/^\.\.?\/[\w/-]+$/.test(spec) && /^(?!.*\/node_modules\/).*\/src\//.test(ctx.parentURL)) {
      return next(`${spec}.ts`, ctx);
    }
    return next(spec, ctx);
  },
});
