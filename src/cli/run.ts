// @feature native-rust-engine-port

import { spawnSync } from 'node:child_process';
import { resolveBinary, type ResolveBinaryOptions, type RustCommand } from './launch';

export type { RustCommand };

const DEFAULT_MAX_BUFFER = 64 * 1024 * 1024;

export interface RunCommandOptions extends Pick<ResolveBinaryOptions, 'binary' | 'env' | 'packageRoot'> {
    input?: string | Buffer;
    cwd?: string;
    timeoutMs?: number;
    maxBuffer?: number;
}

export interface RunCommandResult {
    command: RustCommand;
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
}

export interface RunJsonResult<T = unknown> extends RunCommandResult {
    json?: T;
    jsonError?: string;
}

export function runCommand(
    command: RustCommand,
    args: readonly string[] = [],
    options: RunCommandOptions = {},
): RunCommandResult {
    const binary = resolveBinary(command, options);
    const result = spawnSync(binary, [command, ...args], {
        cwd: options.cwd,
        env: options.env ?? process.env,
        input: options.input,
        encoding: 'utf8',
        shell: false,
        timeout: options.timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: options.maxBuffer ?? DEFAULT_MAX_BUFFER,
    });
    const errorCode = (result.error as NodeJS.ErrnoException | undefined)?.code;
    const isBrokenPipe = errorCode === 'EPIPE' && (result.status !== null || result.signal !== null);
    if (result.error && !isBrokenPipe) {
        throw new Error(`archlens-${command}: failed to run ${binary}: ${result.error.message}`);
    }
    return {
        command,
        exitCode: result.status,
        signal: result.signal,
        stdout: result.stdout ?? '',
        stderr: result.stderr ?? '',
    };
}

export function runCommandJson<T = unknown>(
    command: RustCommand,
    args: readonly string[] = [],
    options: RunCommandOptions = {},
): RunJsonResult<T> {
    const result = runCommand(command, args, options);
    if (result.exitCode !== 0) {
        return result;
    }
    if (result.stdout.trim().length === 0) {
        return {
            ...result,
            jsonError: `archlens-${command}: expected JSON output on stdout, got empty output.`,
        };
    }
    try {
        return { ...result, json: JSON.parse(result.stdout) as T };
    } catch (error) {
        return {
            ...result,
            jsonError: error instanceof Error ? error.message : String(error),
        };
    }
}
