// @feature native-rust-engine-port

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type RustCommand = 'report' | 'review' | 'pictures' | 'summaries' | 'diagram' | 'serve' | 'query';

export interface ResolveBinaryOptions {
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    arch?: string;
    glibcVersion?: string | null;
    packageRoot?: string;
    binary?: string;
}

const MIN_GLIBC_MAJOR = 2;
const MIN_GLIBC_MINOR = 35;
export const MIN_GLIBC_VERSION = `${MIN_GLIBC_MAJOR}.${MIN_GLIBC_MINOR}`;
const SUPPORTED_PLATFORM = 'linux-x64-gnu';
const FORWARDED_SIGNALS: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

export function shouldUseRust(env: NodeJS.ProcessEnv = process.env): boolean {
    const raw = env.ARCHLENS_ENGINE;
    if (raw === undefined || raw === '' || raw === 'typescript') return false;
    if (raw === 'rust') return true;
    throw new Error(`Invalid ARCHLENS_ENGINE=${JSON.stringify(raw)}: expected "rust" or "typescript".`);
}

function detectGlibcVersion(platform: NodeJS.Platform): string | undefined {
    if (platform !== 'linux') return undefined;
    const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined;
    const version = report?.header?.glibcVersionRuntime;
    return typeof version === 'string' && version.length > 0 ? version : undefined;
}

function isGlibcSupported(version: string): boolean {
    const match = /^(\d+)\.(\d+)/.exec(version);
    if (!match) return false;
    const major = Number(match[1]);
    const minor = Number(match[2]);
    return major > MIN_GLIBC_MAJOR || (major === MIN_GLIBC_MAJOR && minor >= MIN_GLIBC_MINOR);
}

function platformKey(platform: NodeJS.Platform, arch: string, glibcVersion: string | undefined): string {
    if (platform === 'linux') return `${platform}-${arch}-${glibcVersion ? 'gnu' : 'musl'}`;
    return `${platform}-${arch}`;
}

function checkExecutableFile(filePath: string, command: RustCommand, label: string): string {
    if (!path.isAbsolute(filePath)) {
        throw new Error(`archlens-${command}: ${label} must be an absolute path (got ${JSON.stringify(filePath)}).`);
    }
    let stat: fs.Stats;
    try {
        stat = fs.statSync(filePath);
    } catch {
        throw new Error(`archlens-${command}: Rust binary not found at ${filePath}.`);
    }
    if (!stat.isFile()) {
        throw new Error(`archlens-${command}: Rust binary path is not a regular file: ${filePath}.`);
    }
    return filePath;
}

function scopeOf(name: string | undefined): string | undefined {
    return name ? /^(@[a-z0-9][a-z0-9._-]*)\//.exec(name)?.[1] : undefined;
}

function parentNodeModulesDirs(packageRoot: string): string[] {
    const dirs: string[] = [];
    let current = path.resolve(packageRoot);
    for (;;) {
        if (path.basename(current) !== 'node_modules') {
            dirs.push(path.join(current, 'node_modules'));
        }
        const parent = path.dirname(current);
        if (parent === current) break;
        current = parent;
    }
    return dirs;
}

function resolvePlatformPackageBinary(
    packageRoot: string,
    key: string,
    binaryName: string,
): { found?: string; packageName?: string } {
    let scope: string | undefined;
    try {
        const manifest = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8')) as {
            name?: string;
            npmName?: string;
        };
        scope = scopeOf(manifest.name) ?? scopeOf(manifest.npmName);
    } catch {
        return {};
    }
    if (!scope) return {};
    const packageName = `${scope}/archlens-${key}`;
    // Walk only node_modules parents of packageRoot so NODE_PATH cannot supply a binary from an analyzed project.
    for (const nmDir of parentNodeModulesDirs(packageRoot)) {
        const candidate = path.join(nmDir, scope, `archlens-${key}`, 'bin', binaryName);
        if (fs.existsSync(candidate)) {
            return { found: candidate, packageName };
        }
    }
    return { packageName };
}

export function resolveBinary(command: RustCommand, options: ResolveBinaryOptions = {}): string {
    const env = options.env ?? process.env;
    const explicit = options.binary ?? env.ARCHLENS_BINARY;
    if (explicit !== undefined && explicit !== '') {
        return checkExecutableFile(explicit, command, 'ARCHLENS_BINARY');
    }

    const platform = options.platform ?? process.platform;
    const arch = options.arch ?? process.arch;
    const binaryName = platform === 'win32' ? 'archlens.exe' : 'archlens';
    const glibc =
        options.glibcVersion === null
            ? undefined
            : (options.glibcVersion ?? (platform === 'linux' ? detectGlibcVersion(platform) : undefined));
    const key = platformKey(platform, arch, glibc);

    if (key !== SUPPORTED_PLATFORM) {
        throw new Error(
            `archlens-${command} has no build for ${key} yet. Available: linux-x64 with glibc ${MIN_GLIBC_MAJOR}.${MIN_GLIBC_MINOR} or newer.`,
        );
    }
    if (!glibc || !isGlibcSupported(glibc)) {
        throw new Error(
            `archlens-${command} requires glibc ${MIN_GLIBC_MAJOR}.${MIN_GLIBC_MINOR} or newer (this system has ${glibc ?? 'unknown'}).`,
        );
    }

    const packageRoot = options.packageRoot ?? path.resolve(__dirname, '..', '..');
    const localBinary = path.join(packageRoot, 'dist', 'bin', binaryName);
    if (fs.existsSync(localBinary)) {
        return checkExecutableFile(localBinary, command, 'built binary');
    }

    const pkg = resolvePlatformPackageBinary(packageRoot, key, binaryName);
    if (pkg.found) {
        return checkExecutableFile(pkg.found, command, 'platform package binary');
    }

    throw new Error(
        `archlens-${command} could not find the Rust binary: platform package ${pkg.packageName ?? 'for this scope'} is missing. Install it alongside the main package or set ARCHLENS_BINARY. For a source checkout without a built program, run \`node scripts/build-rust.cjs\`.`,
    );
}

export function launch(command: RustCommand, args: readonly string[] = process.argv.slice(2)): void {
    let binary: string;
    try {
        binary = resolveBinary(command);
    } catch (error) {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
        return;
    }

    const child = spawn(binary, [command, ...args], {
        stdio: 'inherit',
        shell: false,
    });

    const handlers = new Map<NodeJS.Signals, () => void>();
    const detachSignals = () => {
        for (const [signal, handler] of handlers) {
            process.removeListener(signal, handler);
        }
        handlers.clear();
    };

    for (const signal of FORWARDED_SIGNALS) {
        const handler = () => {
            if (child.exitCode === null && child.signalCode === null) {
                child.kill(signal);
            }
        };
        handlers.set(signal, handler);
        process.on(signal, handler);
    }

    child.on('error', (error) => {
        detachSignals();
        process.stderr.write(`archlens-${command}: failed to start ${binary}: ${error.message}\n`);
        process.exit(1);
    });

    child.on('close', (code, signal) => {
        detachSignals();
        if (signal !== null) {
            const signalNumber = os.constants.signals[signal];
            process.exitCode = typeof signalNumber === 'number' ? 128 + signalNumber : 1;
            process.kill(process.pid, signal);
            return;
        }
        process.exit(code ?? 1);
    });
}

export function launchIfRust(command: RustCommand): boolean {
    let useRust: boolean;
    try {
        useRust = shouldUseRust();
    } catch (error) {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
        return true;
    }
    if (!useRust) return false;
    launch(command);
    return true;
}
