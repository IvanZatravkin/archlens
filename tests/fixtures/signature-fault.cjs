const path = require('node:path');
// In a CLI preload, initialize the public entry before patching its internal modules.
require('arch-engine/querying');
const querying = path.dirname(require.resolve('arch-engine/querying'));
const semantics = require(path.join(querying, 'ts7-session-semantics.js'));
const format = require(path.join(querying, 'ts7-evidence/format.js'));

// A blank primary result must reach the fallback. A failed batch must still leave sibling signatures available.
function failRendering(matches, message) {
    const queries = semantics.semanticQueries;
    const fallback = format.formatSignatureText;
    semantics.semanticQueries = (...args) => {
        const original = queries(...args);
        return {
            ...original,
            formatSignatures(nodes) {
                return original.formatSignatures(nodes).map((text, i) => (matches(nodes[i]) ? '' : text));
            },
            formatTypes(nodes) {
                if (nodes.some(matches)) throw new RangeError(message);
                return original.formatTypes(nodes);
            },
        };
    };
    format.formatSignatureText = (session, nodes) => {
        if (nodes.some(matches)) throw new RangeError(message);
        return fallback(session, nodes);
    };
    return () => {
        semantics.semanticQueries = queries;
        format.formatSignatureText = fallback;
    };
}

module.exports = { failRendering, querying, semantics };
