import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    const source = specifier.startsWith("@/")
      ? new URL(`../src/${specifier.slice(2)}.ts`, import.meta.url).href
      : specifier;
    try {
      return nextResolve(source, context);
    } catch (error) {
      if (error.code !== "ERR_MODULE_NOT_FOUND" || !source.startsWith(".")) throw error;
      return nextResolve(`${source}.ts`, context);
    }
  },
});
