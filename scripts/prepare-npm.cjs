const fs = require('node:fs');

// Run in a disposable release copy, before installing from the registry.
const { npmName, ...pkg } = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const scope = /^(@SCOPE|@[a-z0-9][a-z0-9._-]*)\/archlens$/.exec(npmName)?.[1];
if (!scope) throw new Error('Set the npmName scope before staging');
const version = /^file:\.staging\/arch-engine-(\d+\.\d+\.\d+)\.tgz$/.exec(pkg.dependencies['arch-engine'])?.[1];
if (!version) throw new Error('Expected an exact local arch-engine tarball pin');
pkg.name = npmName;
pkg.dependencies['arch-engine'] = `npm:${scope}/arch-engine@${version}`;
pkg.optionalDependencies = {
    ...pkg.optionalDependencies,
    [`${scope}/archlens-linux-x64-gnu`]: pkg.version,
};
fs.writeFileSync('package.json', JSON.stringify(pkg, null, 4) + '\n');
fs.writeFileSync('README.md', fs.readFileSync('README.md', 'utf8').replaceAll('@SCOPE/archlens', npmName));
