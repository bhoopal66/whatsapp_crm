import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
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
