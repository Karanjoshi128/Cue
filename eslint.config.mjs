import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    // Server code logs through src/lib/log.ts. "use client" files may use console.
    files: ["src/**/*.{ts,tsx}"],
    ignores: ["src/lib/log.ts", "src/instrumentation.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: 'Program:not(:has(> ExpressionStatement[directive="use client"])) MemberExpression[object.name="console"]',
          message: "Use log from @/lib/log in server code.",
        },
      ],
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    ".next-parity-*/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Separate Remotion project for promo videos.
    "cue-video/**",
  ]),
]);

export default eslintConfig;
