// Lets plain Node load the app's TypeScript: maps "@/x" to src/x.ts.
import { registerHooks } from "node:module";
registerHooks({
  resolve(spec, ctx, next) {
    if (spec.startsWith("@/")) {
      return next(new URL(`../src/${spec.slice(2)}.ts`, import.meta.url).href, ctx);
    }
    return next(spec, ctx);
  },
});
