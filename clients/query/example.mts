import { run, type Question } from './run.mjs';
import { query } from './builder.mjs';

const [binary, build, repo, head] = process.argv.slice(2);
if (!binary || !build || !repo || !head) throw new Error('Usage: node example.mts BINARY BUILD REPO HEAD');
const questions: Question[] = [
    { id: 'files', query: query().repositoryFiles('**/*.ts').limit(20) },
    { id: 'reachable', query: query().files('**/*.ts').reachable({ typeOnly: false }).limit(10) },
];
const reply = await run({ repo, head }, questions, { binary, build });
console.log(JSON.stringify(reply, null, 2));
