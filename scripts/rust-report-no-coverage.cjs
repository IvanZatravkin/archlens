'use strict';
/**
 * Preload for rust-report-cases/expected.cjs on large cases: it takes no function coverage, which made
 * one answer take several times as long. The module list of such a case is empty, meaning not recorded.
 */
const { Session } = require('node:inspector/promises');

const post = Session.prototype.post;
Session.prototype.post = function (method, params) {
    if (method === 'Profiler.startPreciseCoverage') return Promise.resolve({});
    if (method === 'Profiler.takePreciseCoverage') return Promise.resolve({ result: [] });
    return post.call(this, method, params);
};
