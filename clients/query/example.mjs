import { run } from './run.mjs';
import { query } from './builder.mjs';

const [binary, build, repo, head] = process.argv.slice(2);
if (!binary || !build || !repo || !head) throw new Error('Usage: node example.mjs BINARY BUILD REPO HEAD');
const answer = await run(
    { repo, head },
    [
        { id: 'files', query: query().repositoryFiles('**/*.ts').limit(20) },
        { id: 'imports', query: query().files('**/*.ts').imports() },
    ],
    { binary, build },
);
process.stdout.write(`${JSON.stringify(answer, null, 2)}\n`);
