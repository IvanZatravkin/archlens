// Re-render an existing local evidence snapshot without executing its source or changing coverage.
const path = require('node:path');
const { readReviewReport, writeReviewHtml } = require('../dist/review/stored');
const dir = path.resolve(process.argv[2] || 'out/review-demo');
const refused = writeReviewHtml(dir, readReviewReport(dir), { overwrite: true });
if (refused) console.error(refused);
