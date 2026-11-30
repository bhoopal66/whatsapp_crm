import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    rules: {
      // `for (const of of xs)` is valid TypeScript, so tsc and the tests
      // pass, but Turbopack's parser refuses it and the production build
      // fails (2026-11-28).
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "ForOfStatement > VariableDeclaration > VariableDeclarator > Identifier.id[name='of']",
          message:
            "Name the loop variable something other than `of`: the production bundler cannot parse `for (const of of …)`.",
        },
      ],
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Vendored minified opus-recorder encoder worker (served statically).
    "public/opus/**",
    // MediaPipe runtime, copied at prebuild (never committed).
    "public/meeting-effects/wasm/**",
    // The Copilot agent's build output (copilot/, never committed).
    "copilot/.output/**",
    "copilot/.eve/**",
  ]),
]);

export default eslintConfig;
