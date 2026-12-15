/** Re-emit saved analysis with this viewer, without executing or re-analyzing target code. */
const { readReviewReport, writeReviewReport } = require('../dist/review/stored');
for (const dir of process.argv.slice(2)) {
    const { data } = readReviewReport(dir);
    data.review.toolVersion = require('../package.json').version;
    const { htmlRefused } = writeReviewReport(dir, data, { replace: true });
    if (htmlRefused) console.error(htmlRefused);
}
