// @feature unified-query-engine-cross-source-queries

// The native v1 parser validates each step. These methods only append data.
const steps = [
    'files',
    'repositoryFiles',
    'packages',
    'declarations',
    'valueExports',
    'listEntries',
    'extensions',
    'members',
    'sites',
    'targets',
    'sources',
    'imports',
    'links',
    'importedBy',
    'reachable',
    'cycles',
    'heritage',
    'container',
    'dependencies',
    'where',
    'attach',
    'provider',
    'join',
    'orderBy',
    'text',
    'limit',
];

class QueryBuilder {
    #steps;

    constructor(steps) {
        this.#steps = steps;
        Object.freeze(this);
    }

    append(name, arg) {
        const step = arg === undefined ? [name] : [name, structuredClone(arg)];
        return new QueryBuilder([...this.#steps, step]);
    }

    toJSON() {
        return { v: 1, steps: structuredClone(this.#steps) };
    }
}

for (const name of steps) {
    QueryBuilder.prototype[name] = function (arg) {
        return this.append(name, arg);
    };
}

// @topic query-engine-evaluation
export function query() {
    return new QueryBuilder([]);
}

// @topic query-engine-evaluation
export function fromJSON(recipe) {
    if (recipe?.v !== 1 || !Array.isArray(recipe.steps)) throw new TypeError('Expected a v1 query recipe with steps.');
    return new QueryBuilder(structuredClone(recipe.steps));
}
