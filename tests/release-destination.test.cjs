const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const GUARD = path.join(__dirname, '../scripts/guard-release-destination.cjs');
const REAL_GIT = process.env.PATH.split(path.delimiter)
    .map((directory) => path.join(directory, 'git'))
    .find((file) => fs.existsSync(file));

test('release destination guard refuses unsafe destinations before push', (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archlens-destination-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    const destinations = {
        archlens: 'fixture-owner/first-release',
        engine: 'fixture-owner/second-release',
        development: ['fixture-owner/first-development', 'fixture-owner/second-development'],
    };
    const wordlist = path.join(root, 'private-wordlist.json');
    fs.writeFileSync(
        wordlist,
        JSON.stringify({
            releaseExports: { 'archlens-export': destinations.archlens, 'engine-export': destinations.engine },
            developmentRepositories: destinations.development,
        }),
    );
    const invalidWordlist = path.join(root, 'invalid-wordlist.json');
    fs.writeFileSync(invalidWordlist, '{');
    const schemaInvalidWordlist = path.join(root, 'schema-invalid-wordlist.json');
    fs.writeFileSync(
        schemaInvalidWordlist,
        JSON.stringify({ releaseExports: { 'engine-export': destinations.engine }, developmentRepositories: [] }),
    );

    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    const eventLog = path.join(root, 'events.log');
    const writeExecutable = (name, source) => {
        fs.writeFileSync(path.join(bin, name), `#!/usr/bin/env node\n${source}\n`, { mode: 0o755 });
    };
    writeExecutable(
        'git',
        `const fs=require('node:fs');const {spawnSync}=require('node:child_process');const args=process.argv.slice(2);if(args.includes('push')){fs.appendFileSync(process.env.EVENT_LOG,'push\\n');process.exit(0)}const result=spawnSync(process.env.REAL_GIT,args,{encoding:'utf8'});if(result.stdout)process.stdout.write(result.stdout);if(result.stderr)process.stderr.write(result.stderr);process.exit(result.status??1)`,
    );
    writeExecutable(
        'gh',
        `const fs=require('node:fs');const args=process.argv.slice(2);fs.appendFileSync(process.env.EVENT_LOG,'gh:'+args[1]+'\\n');console.log(process.env.GH_PRIVATE)`,
    );

    const forRepository = (exportName, repository, options = {}) => ({
        exportName,
        urls: [`git@github.com:${repository}.git`],
        ...options,
    });
    const cases = [
        ...destinations.development.map((repository) => forRepository('engine-export', repository)),
        forRepository('engine-export', 'fixture-owner/engine-typo'),
        forRepository('engine-export', destinations.archlens),
        {
            exportName: 'archlens-export',
            urls: [`git@github.com:${destinations.engine}.git`, `git@github.com:${destinations.archlens}.git`],
        },
        forRepository('engine-export', destinations.engine, {
            private: 'false',
            events: [`gh:repos/${destinations.engine}`],
        }),
        forRepository('engine-export', destinations.engine, {
            events: [`gh:repos/${destinations.engine}`, 'push'],
        }),
        {
            exportName: 'archlens-export',
            urls: [`https://github.com/${destinations.archlens}.git`],
            events: [`gh:repos/${destinations.archlens}`, 'push'],
        },
        forRepository('engine-export', destinations.engine, { wordlist: null }),
        forRepository('engine-export', destinations.engine, { wordlist: schemaInvalidWordlist }),
        forRepository('engine-export', destinations.engine, {
            wordlist: invalidWordlist,
        }),
    ];

    const wrapper = `const {execFileSync}=require('node:child_process');try{execFileSync(process.execPath,[process.argv[1],process.argv[3],process.argv[2]],{stdio:'inherit'})}catch{process.exit(1)}execFileSync('git',['-C',process.argv[2],'push','origin','HEAD:main']);`;
    for (const [index, scenario] of cases.entries()) {
        fs.writeFileSync(eventLog, '');
        const repoDir = path.join(root, `repo-${index}`);
        execFileSync(REAL_GIT, ['init', '--quiet', repoDir]);
        execFileSync(REAL_GIT, [
            '-C',
            repoDir,
            'remote',
            'add',
            'origin',
            'git@github.com:fixture-owner/fetch-only.git',
        ]);
        execFileSync(REAL_GIT, ['-C', repoDir, 'remote', 'set-url', '--push', 'origin', scenario.urls[0]]);
        for (const url of scenario.urls.slice(1))
            execFileSync(REAL_GIT, ['-C', repoDir, 'remote', 'set-url', '--add', '--push', 'origin', url]);
        const env = {
            ...process.env,
            PATH: `${bin}${path.delimiter}${process.env.PATH}`,
            REAL_GIT,
            ARCHLENS_PRIVATE_WORDLIST: scenario.wordlist ?? wordlist,
            EVENT_LOG: eventLog,
            GH_PRIVATE: scenario.private ?? 'true',
        };
        if (scenario.wordlist === null) delete env.ARCHLENS_PRIVATE_WORDLIST;
        const result = spawnSync(process.execPath, ['-e', wrapper, GUARD, repoDir, scenario.exportName], {
            encoding: 'utf8',
            env,
        });
        const expectedEvents = scenario.events ?? [];
        assert.equal(result.status, expectedEvents.includes('push') ? 0 : 1, scenario.exportName);
        if (!expectedEvents.includes('push')) assert.match(result.stderr, /Release destination guard:/);
        assert.deepEqual(fs.readFileSync(eventLog, 'utf8').trim().split('\n').filter(Boolean), expectedEvents);
    }
});
