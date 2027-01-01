// Every src folder has a short CLAUDE.md, and the goal sentence reads the same wherever it is stated.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { parse } = require('yaml');

const FOLDER_CAP = 2000; // bytes
// Where each file states the goal; the sentence anywhere else in the file does not count.
const secondBlock = (text) => text.split(/\r?\n\s*\n/)[1] ?? '';
// The goal is one sentence; the map description carries other prose after it.
const sentence = (text) => text?.match(/^[^]*?\.(?=\s|$)/)?.[0];
const GOAL_TEXT = {
    'README.md': (text) => secondBlock(text).match(/^\*\*([^]*?)\*\*/)?.[1],
    'docs/project-map/local-source-review.yaml': (text) => sentence(parse(text).description?.replace(/^Goal:\s*/, '')),
};

const root = path.resolve(process.argv[2] ?? path.join(__dirname, '..'));
const errors = [];

const listed = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', 'src'], {
    cwd: root,
    encoding: 'utf8',
}).split('\0');
const folders = new Set(['src']);
for (const file of listed.filter((name) => name && fs.existsSync(path.join(root, name)))) {
    for (let dir = path.posix.dirname(file); dir !== '.'; dir = path.posix.dirname(dir)) folders.add(dir);
}

function capped(file, cap) {
    const full = path.join(root, file);
    const stat = fs.statSync(full, { throwIfNoEntry: false });
    if (!stat?.isFile()) {
        errors.push(`${file}: missing. Summarise this folder (see src/CLAUDE.md).`);
        return;
    }
    const { size } = stat;
    if (size > cap) errors.push(`${file}: ${size} bytes, cap ${cap}. Cut detail the code already shows.`);
}
for (const folder of [...folders].sort()) capped(`${folder}/CLAUDE.md`, FOLDER_CAP);

const flat = (text) => text.replace(/\s+/g, ' ').trim();
const goal = flat(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).description ?? '');
if (!goal.startsWith('Agents use ArchLens ')) errors.push('package.json: "description" must be the goal sentence.');
else {
    for (const [file, goalText] of Object.entries(GOAL_TEXT)) {
        if (flat(goalText(fs.readFileSync(path.join(root, file), 'utf8')) ?? '') !== goal) {
            errors.push(`${file}: its goal text must be the package.json "description" sentence, exactly.`);
        }
    }
}

const mapDir = 'docs/project-map';
const firstRuling = new Map();
for (const name of fs.readdirSync(path.join(root, mapDir)).sort()) {
    if (!/\.ya?ml$/.test(name)) continue;
    const file = `${mapDir}/${name}`;
    let rulings;
    try {
        rulings = parse(fs.readFileSync(path.join(root, file), 'utf8'))?.rulings;
    } catch (error) {
        console.warn(`warning: cannot check ruling IDs in ${file}: ${error.message}`);
        continue;
    }
    if (!Array.isArray(rulings)) continue;
    for (const [index, ruling] of rulings.entries()) {
        const id = ruling?.id;
        if (typeof id !== 'string' || !id.trim()) continue;
        const location = `${file}#rulings[${index}]`;
        const first = firstRuling.get(id);
        if (first) console.warn(`warning: duplicate ruling ID ${id} in ${first} and ${location}`);
        else firstRuling.set(id, location);
    }
}

if (errors.length) console.log(errors.join('\n'));
else console.log(`context: ${folders.size} folder summaries, goal sentence in sync`);
process.exitCode = errors.length ? 1 : 0;
