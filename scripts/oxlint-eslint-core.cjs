// Oxlint parses ArchLens's TypeScript 7 sources, which typescript-eslint refuses; this plugin lets oxlint run
// ESLint's own no-restricted-syntax rule, which oxlint has no native version of.
const { builtinRules } = require('eslint/use-at-your-own-risk');

module.exports = {
    meta: { name: 'eslint-core' },
    rules: { 'no-restricted-syntax': builtinRules.get('no-restricted-syntax') },
};
