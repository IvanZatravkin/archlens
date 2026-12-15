const path = require('node:path');
const { buildBrowser } = require('./browser-build.cjs');

buildBrowser(path.resolve(__dirname, '..'), 'review-viewer', ['workspace-viewer']).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
});
