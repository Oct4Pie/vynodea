import js from "@eslint/js";
import globals from "globals";
import importX from "eslint-plugin-import-x";
import jsxA11y from "eslint-plugin-jsx-a11y";
import nPluginModule from "eslint-plugin-n";
import noUnsanitized from "eslint-plugin-no-unsanitized";
import promise from "eslint-plugin-promise";
import react from "eslint-plugin-react";
import reactHooks from "eslint-plugin-react-hooks";
import regexp from "eslint-plugin-regexp";
import security from "eslint-plugin-security";
import sonarjs from "eslint-plugin-sonarjs";
import tseslint from "typescript-eslint";

const nPlugin = nPluginModule.default ?? nPluginModule;
const tsFiles = ["**/*.ts", "**/*.tsx"];
const browserFiles = ["apps/web/src/**/*.{ts,tsx}", "apps/control-plane/src/frontend/**/*.{ts,tsx}"];
const reactFiles = ["apps/web/src/**/*.{ts,tsx}", "apps/control-plane/src/frontend/**/*.{ts,tsx}"];
const browserFilesAll = ["apps/web/src/**/*.{ts,tsx}", "apps/control-plane/src/frontend/**/*.{ts,tsx}"];
const apiClientFiles = [...browserFilesAll, "apps/cli/src/**/*.ts", "apps/server/src/admin/cloudGithub.ts"];
const routeStringMessage = "Use the typed API client or contract path builder instead of a hand-written route.";
const restrictedRouteSyntax = [
  { selector: "CallExpression[callee.name='fetch'] > Literal.arguments:first-child[value=/^\\//]", message: routeStringMessage },
  { selector: "CallExpression[callee.name='fetch'] > TemplateLiteral.arguments:first-child > TemplateElement:first-child[value.raw=/^\\//]", message: routeStringMessage },
  { selector: "Literal[value=/^\\/(api|oauth|auth)\\//]", message: routeStringMessage },
  { selector: "TemplateElement[value.raw=/(^|[^\\w])\\/(api|oauth)\\//]", message: routeStringMessage },
  { selector: "AssignmentExpression[left.property.name='href'] > Literal.right[value=/^\\//]", message: routeStringMessage },
  { selector: "CallExpression[callee.name='apiJson'][typeArguments]", message: "Let apiJson infer the response type from the route." }
];
const nodeFiles = [
  "apps/cli/src/**/*.ts",
  "apps/server/src/**/*.ts",
  "apps/control-plane/src/server/**/*.ts",
  "scripts/**/*.mjs",
  "tests/**/*.mjs"
];
const workerFiles = ["apps/control-plane/src/worker.ts", "apps/control-plane/src/worker/**/*.ts"];
const warnRules = (rules) => Object.fromEntries(Object.keys(rules).map((ruleName) => [ruleName, "warn"]));
const typedTypeScriptConfigs = tseslint.configs.recommendedTypeChecked.map((config) => ({
  ...config,
  files: tsFiles,
  languageOptions: {
    ...config.languageOptions,
    parserOptions: {
      ...config.languageOptions?.parserOptions,
      projectService: {
        allowDefaultProject: ["apps/control-plane/drizzle.config.ts"]
      },
      tsconfigRootDir: import.meta.dirname
    }
  }
}));

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/node_modules/**",
      ".claude/**",
      "apps/server/web/**",
      ".runtime/**",
      ".cloudflared/**",
      "coverage/**",
      "templates/**/starter/**",
      "apps/server/templates/**"
    ]
  },
  {
    files: ["**/*.{js,mjs,cjs}"],
    ...js.configs.recommended,
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: {
        ...globals.node
      }
    },
    rules: {
      ...js.configs.recommended.rules,
      "no-control-regex": "off",
      "no-unused-vars": "warn"
    }
  },
  ...typedTypeScriptConfigs,
  {
    files: tsFiles,
    plugins: {
      "import-x": importX,
      promise,
      regexp,
      security,
      sonarjs
    },
    rules: {
      ...importX.configs["flat/recommended"].rules,
      ...importX.configs["flat/typescript"].rules,
      ...promise.configs["flat/recommended"].rules,
      ...warnRules(regexp.configs["flat/recommended"].rules),
      "@typescript-eslint/no-explicit-any": "warn",
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": ["error", { checksVoidReturn: false }],
      "@typescript-eslint/no-base-to-string": "warn",
      "@typescript-eslint/no-redundant-type-constituents": "warn",
      "@typescript-eslint/no-unnecessary-type-assertion": "error",
      "@typescript-eslint/no-unsafe-argument": "off",
      "@typescript-eslint/no-unsafe-assignment": "off",
      "@typescript-eslint/no-unsafe-call": "off",
      "@typescript-eslint/no-unsafe-member-access": "off",
      "@typescript-eslint/no-unsafe-return": "off",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrors: "none" }],
      "@typescript-eslint/prefer-promise-reject-errors": "warn",
      "@typescript-eslint/require-await": "off",
      "@typescript-eslint/restrict-template-expressions": ["warn", { allowBoolean: true, allowNumber: true }],
      "@typescript-eslint/unbound-method": "warn",
      "import-x/no-unresolved": "off",
      "promise/always-return": "warn",
      "sonarjs/no-duplicated-branches": "warn",
      "sonarjs/no-identical-conditions": "warn",
      "sonarjs/no-identical-expressions": "warn",
      "sonarjs/no-inverted-boolean-check": "warn",
      "sonarjs/no-redundant-boolean": "warn",
      "sonarjs/no-use-of-empty-return-value": "warn"
    }
  },
  {
    files: browserFiles,
    languageOptions: {
      globals: {
        ...globals.browser
      }
    },
    plugins: {
      "no-unsanitized": noUnsanitized
    },
    rules: {
      ...noUnsanitized.configs.recommended.rules
    }
  },
  {
    files: reactFiles,
    ...react.configs.flat.recommended,
    settings: {
      react: {
        version: "19.3"
      }
    },
    plugins: {
      ...react.configs.flat.recommended.plugins,
      "jsx-a11y": jsxA11y,
      "react-hooks": reactHooks
    },
    rules: {
      ...react.configs.flat.recommended.rules,
      ...react.configs.flat["jsx-runtime"].rules,
      ...warnRules(jsxA11y.configs.recommended.rules),
      ...reactHooks.configs.flat.recommended.rules,
      "react-hooks/exhaustive-deps": "warn",
      "react-hooks/immutability": "warn",
      "react-hooks/preserve-manual-memoization": "warn",
      "react-hooks/purity": "warn",
      "react-hooks/refs": "warn",
      "react-hooks/set-state-in-effect": "warn",
      "react/prop-types": "off"
    }
  },
  {
    files: apiClientFiles,
    rules: {
      "no-restricted-syntax": ["error", ...restrictedRouteSyntax]
    }
  },
  {
    // Control-plane services build URLs to routes; api.ts is the route table itself.
    files: ["apps/control-plane/src/shared/**/*.ts"],
    ignores: ["apps/control-plane/src/shared/api.ts"],
    rules: {
      "no-restricted-syntax": ["error", ...restrictedRouteSyntax]
    }
  },
  {
    files: nodeFiles,
    languageOptions: {
      globals: {
        ...globals.node
      }
    },
    plugins: {
      n: nPlugin,
      security
    },
    rules: {
      ...security.configs.recommended.rules,
      "n/no-deprecated-api": "error",
      "n/no-path-concat": "error",
      "n/prefer-node-protocol": "error",
      "security/detect-child-process": "off",
      "security/detect-non-literal-fs-filename": "off",
      "security/detect-object-injection": "off"
    }
  },
  {
    files: workerFiles,
    languageOptions: {
      globals: {
        ...globals.serviceworker
      }
    }
  },
  {
    files: ["tests/**/*.mjs", "scripts/**/*.mjs"],
    rules: {
      "no-console": "off"
    }
  }
);
