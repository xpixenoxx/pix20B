import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "**/node_modules/**",
      "**/dist/**",
      "**/.wrangler/**",
      "**/worker-configuration.d.ts",
      "**/*.config.mjs"
    ]
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/ban-ts-comment": [
        "error",
        {
          "ts-ignore": true,
          "ts-nocheck": true,
          "ts-expect-error": "allow-with-description"
        }
      ],
      "@typescript-eslint/no-unused-vars": [
        "error",
        { "argsIgnorePattern": "^_", "varsIgnorePattern": "^_" }
      ],
      "no-restricted-syntax": [
        "error",
        {
          "selector": "CallExpression[callee.property.name='prepare'] > TemplateLiteral[expressions.length>0]",
          "message": "Raw interpolated SQL template literals in D1 .prepare() are forbidden. Use parameterized '?' bindings or Drizzle query builders."
        },
        {
          "selector": "CallExpression[callee.property.name='exec'] > TemplateLiteral[expressions.length>0]",
          "message": "Raw interpolated SQL template literals in .exec() are forbidden. Use parameterized bindings."
        }
      ]
    }
  }
);
