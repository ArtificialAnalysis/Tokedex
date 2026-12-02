// Gateway source uses NodeNext's emitted .js specifiers. Keep Node's normal
// resolution, package exports and module identities, falling back only when a
// relative .js file is absent and its TypeScript source is present.
import { statSync } from "node:fs";
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    try { return nextResolve(specifier, context); }
    catch (error) {
      if (error.code !== "ERR_MODULE_NOT_FOUND" || !context.parentURL?.startsWith("file:") || !/^(?:\.\/|\.\.\/).+\.js$/u.test(specifier)) throw error;
      const source = new URL(`${specifier.slice(0, -3)}.ts`, context.parentURL);
      if (!statSync(source, { throwIfNoEntry: false })?.isFile()) throw error;
      return nextResolve(source.href, context);
    }
  },
});
