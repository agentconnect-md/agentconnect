import { defineConfig } from 'oxlint'

const unscopedRead = (surface: string, fix: string) => ({
  selector: 'CallExpression[callee.property.name=/Unscoped$/]',
  message: `Tenancy-unscoped reads are forbidden on the ${surface} surface — use the org-fenced method with ${fix} (docs/designs/org-scoped-data-layer.md §6).`
})

export default defineConfig({
  plugins: ['typescript', 'import'],
  // Oxlint has no native `no-restricted-syntax`, so ESLint's own runs as `eslint-js/no-restricted-syntax`.
  jsPlugins: [{ name: 'eslint-js', specifier: 'oxlint-plugin-eslint' }],
  categories: { correctness: 'off' },
  // `.agents/skills` links to `.claude/skills`.
  ignorePatterns: [
    '.agents/**',
    '.claude/**',
    '**/dist/**',
    '**/.next/**',
    '**/*.config.{ts,mts,js,cjs,mjs}',
    'packages/web/next-env.d.ts',
    'packages/control-plane/prisma/migrations/**'
  ],
  rules: {
    'no-array-constructor': 'error',
    'no-unused-expressions': 'error',
    'no-unused-vars': ['error', { fix: { imports: 'safe-fix', variables: 'off' } }],
    // Known cycles sit in `oxlint-suppressions.json`: after fixing one run `oxlint --prune-suppressions .`, never `--suppress-all` to admit a new one.
    'import/no-cycle': 'error',
    'import/no-duplicates': 'warn',
    'import/no-self-import': 'warn',
    'typescript/ban-ts-comment': 'error',
    'typescript/no-duplicate-enum-values': 'error',
    'typescript/no-empty-object-type': 'error',
    'typescript/no-explicit-any': 'error',
    'typescript/no-extra-non-null-assertion': 'error',
    'typescript/no-misused-new': 'error',
    'typescript/no-namespace': 'error',
    'typescript/no-non-null-asserted-optional-chain': 'error',
    'typescript/no-require-imports': 'error',
    'typescript/no-this-alias': 'error',
    'typescript/no-unnecessary-type-constraint': 'error',
    'typescript/no-unsafe-declaration-merging': 'error',
    'typescript/no-unsafe-function-type': 'error',
    'typescript/no-wrapper-object-types': 'error',
    'typescript/prefer-as-const': 'error',
    'typescript/prefer-namespace-keyword': 'error',
    'typescript/triple-slash-reference': 'error'
  },
  overrides: [
    {
      files: ['**/*.{js,mjs}'],
      rules: { 'typescript/no-require-imports': 'off' }
    },
    {
      files: ['**/*.{ts,tsx,mts,cts}'],
      rules: {
        'no-var': 'error',
        'prefer-const': 'error',
        'prefer-rest-params': 'error',
        'prefer-spread': 'error'
      }
    },
    {
      files: ['**/*.{ts,tsx}'],
      rules: {
        'no-unused-expressions': 'warn',
        'no-unused-vars': [
          'error',
          {
            args: 'none',
            caughtErrors: 'none',
            ignoreRestSiblings: true,
            fix: { imports: 'safe-fix', variables: 'off' }
          }
        ],
        'typescript/ban-ts-comment': [
          'error',
          { 'ts-ignore': 'allow-with-description', 'ts-expect-error': 'allow-with-description' }
        ],
        'typescript/no-explicit-any': 'off',
        'typescript/no-this-alias': 'off'
      }
    },
    {
      // Migration guard: unconverted console and route trees are temporarily allowlisted.
      files: ['packages/web/src/**/*.{jsx,tsx}'],
      excludeFiles: ['packages/web/src/components/console/**', 'packages/web/src/app/**', '**/*.test.{jsx,tsx}'],
      rules: {
        'eslint-js/no-restricted-syntax': [
          'warn',
          {
            selector: 'JSXText[value=/[A-Za-z]/]',
            message: 'User-facing JSX text must come from the i18n message catalog.'
          },
          {
            selector: 'JSXAttribute[name.name=/^(title|placeholder|aria-label|label)$/] > Literal[value=/[A-Za-z]/]',
            message: 'User-facing JSX attributes must come from the i18n message catalog.'
          }
        ]
      }
    },
    {
      // Tenancy fence (org-scoped-data-layer.md §6): a public-by-design endpoint may disable it inline with a reason.
      files: ['packages/control-plane/src/http/routes/**/*.ts', 'packages/control-plane/src/http/mcp/**/*.ts'],
      rules: { 'eslint-js/no-restricted-syntax': ['error', unscopedRead('HTTP', 'the request org')] }
    },
    {
      // Same fence (k8s-daemon-pool.md M4): one member socket carries many orgs, so a row's own org is not trusted.
      files: ['packages/control-plane/src/ws/**/*.ts'],
      rules: {
        'eslint-js/no-restricted-syntax': ['error', unscopedRead('daemon WS', 'the frame or connection org')]
      }
    },
    {
      // Every `@iconify-icons/*` v2 subpath resolves to one shared `data.d.ts`, which reads as a duplicate import.
      files: ['packages/web/src/components/marks.tsx'],
      rules: { 'import/no-duplicates': 'off' }
    }
  ]
})
