// Flat ESLint config. Deliberately minimal: catches real bugs (unused code, empty catch blocks, floating
// promises are left to review) without reformatting the existing codebase. Formatting is Prettier's job.
import js from "@eslint/js";
import globals from "globals";
import reactHooks from "eslint-plugin-react-hooks";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/node_modules/**",
      "dist-fallback/**",
      "engine/**",
      "macos/**",
      "**/*.tsbuildinfo",
      "connect/**",
      "tooling/**",
      "**/public/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    plugins: { "react-hooks": reactHooks },
    linterOptions: { reportUnusedDisableDirectives: "off" },
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
    rules: {
      // A silent `catch {}` must at least say why (comment) or log — see core/src/log.ts.
      "no-empty": ["error", { allowEmptyCatch: false }],
      "@typescript-eslint/no-unused-vars": [
        "warn",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrors: "none" },
      ],
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-empty-object-type": "off",
      "@typescript-eslint/no-unused-expressions": "off",
      "@typescript-eslint/no-require-imports": "off",
      "no-control-regex": "off",
      "no-useless-escape": "warn",
      "no-cond-assign": "off",
      "no-constant-condition": ["error", { checkLoops: false }],
      "react-hooks/exhaustive-deps": "warn",
      "prefer-const": "warn",
    },
  },
  {
    // A hook after an early return: React throws when the condition changes, and the page goes blank.
    files: ["{apps,packages}/**/*.{ts,tsx}"],
    rules: { "react-hooks/rules-of-hooks": "error" },
  },
);
