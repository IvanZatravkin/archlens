const cp = require('node:child_process');
const fs = require('node:fs');
const PRIVATE_WORDLIST_ENV = 'ARCHLENS_PRIVATE_WORDLIST';
const GITHUB_HOST = 'github.com';

function loadPrivateConfig() {
    const file = process.env[PRIVATE_WORDLIST_ENV];
    if (!file) throw new Error(`Set ${PRIVATE_WORDLIST_ENV} to the private release wordlist`);

    let privateConfig;
    try {
        privateConfig = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
        throw new Error(`Unable to read valid private release config from ${PRIVATE_WORDLIST_ENV}`);
    }
    if (!privateConfig || typeof privateConfig !== 'object' || Array.isArray(privateConfig)) {
        throw new Error(`Invalid release destination entries in ${PRIVATE_WORDLIST_ENV}`);
    }
    const { releaseExports, developmentRepositories } = privateConfig;
    const validRepository = (repository) => typeof repository === 'string' && /^[^/\s]+\/[^/\s]+$/.test(repository);
    if (
        !releaseExports ||
        typeof releaseExports !== 'object' ||
        Array.isArray(releaseExports) ||
        !Object.keys(releaseExports).length ||
        Object.values(releaseExports).some((repository) => !validRepository(repository)) ||
        !Array.isArray(developmentRepositories) ||
        !developmentRepositories.length ||
        developmentRepositories.some((repository) => !validRepository(repository))
    ) {
        throw new Error(`Invalid release destination entries in ${PRIVATE_WORDLIST_ENV}`);
    }
    return { releaseExports, developmentRepositories };
}

function repositoryFromUrl(url) {
    const match = url.match(/^(?:git@([^:]+):|(?:https?|ssh):\/\/(?:[^@/]+@)?([^/]+)\/)([^/]+\/[^/]+?)(?:\.git)?$/);
    const host = match?.[1] ?? match?.[2];
    if (!match || host?.toLowerCase() !== GITHUB_HOST) return null;
    return match[3];
}

function verifyDestination(exportName, repoDir) {
    const privateConfig = loadPrivateConfig();
    const allowedRepository = Object.hasOwn(privateConfig.releaseExports, exportName)
        ? privateConfig.releaseExports[exportName]
        : null;
    if (!allowedRepository) throw new Error(`Unknown release export: ${exportName}`);

    const remoteUrls = cp
        .execFileSync('git', ['-C', repoDir, 'remote', 'get-url', '--push', '--all', 'origin'], { encoding: 'utf8' })
        .split(/\r?\n/)
        .filter(Boolean);
    if (remoteUrls.length !== 1) throw new Error(`Refusing origin with ${remoteUrls.length} push URLs`);
    const [remoteUrl] = remoteUrls;
    const repository = repositoryFromUrl(remoteUrl);
    if (privateConfig.developmentRepositories.includes(repository)) {
        throw new Error(`Refusing development repository ${repository}`);
    }
    if (repository !== allowedRepository) {
        throw new Error(`Refusing ${remoteUrl}: it is not the configured destination for ${exportName}`);
    }

    const isPrivate = cp
        .execFileSync('gh', ['api', `repos/${allowedRepository}`, '--jq', '.private'], {
            encoding: 'utf8',
            timeout: 30_000,
        })
        .trim();
    if (isPrivate !== 'true')
        throw new Error(`Refusing ${allowedRepository}: GitHub does not report a private repository`);
    console.log(`Release destination verified: ${allowedRepository} is private`);
}

function main(args = process.argv.slice(2)) {
    try {
        if (args.length !== 2)
            throw new Error('Usage: node scripts/guard-release-destination.cjs <release-export> <repo-dir>');
        verifyDestination(args[0], args[1]);
    } catch (error) {
        console.error(`Release destination guard: ${error.message}`);
        process.exitCode = 1;
    }
}

if (require.main === module) main();

module.exports = { main, repositoryFromUrl, verifyDestination };
