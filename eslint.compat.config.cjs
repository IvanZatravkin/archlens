// Oxlint's parser accepts these sloppy CommonJS forms; retain the two diagnostic gaps here.
module.exports = [{ files: ['**/*.{js,cjs}'], rules: { 'no-dupe-args': 'error', 'no-octal': 'error' } }];
