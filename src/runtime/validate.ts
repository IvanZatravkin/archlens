// @feature runtime-profile-attribution

import {
    asObject,
    assertAllowedKeys,
    assertBoolean,
    assertFiniteNumber,
    assertNonEmptyString,
    assertNonNegativeInt,
    assertOneOf,
    assertOptionalString,
    assertStringArray,
    assertUnitShare,
} from '../core/validate';
import type {
    RuntimeDeltaFacts,
    RuntimeDeltaFolderFact,
    RuntimeDeltaProfileSummary,
    RuntimeDeltaRouteFact,
    RuntimeDeltaThreshold,
    RuntimeFacts,
    RuntimeFilePairFact,
    RuntimeFolderFact,
    RuntimeLandingFact,
    RuntimeRouteFact,
    RuntimeTimeBreakdown,
} from './model';

function validateNullableCalls(value: unknown, coverageMissing: boolean, where: string): number | null {
    if (value === null) return null;
    if (coverageMissing) {
        throw new Error(`${where} must be null when coverageMissing is true`);
    }
    return assertNonNegativeInt(value, where);
}

function validateBreakdown(value: unknown, where: string): RuntimeTimeBreakdown {
    const obj = asObject(value, where);
    assertAllowedKeys(
        obj,
        ['totalMs', 'capturedMs', 'externalMs', 'unmappedMs', 'capturedShare', 'externalShare', 'unmappedShare'],
        where,
    );
    assertFiniteNumber(obj.totalMs, `${where}.totalMs`, 0);
    assertFiniteNumber(obj.capturedMs, `${where}.capturedMs`, 0);
    assertFiniteNumber(obj.externalMs, `${where}.externalMs`, 0);
    assertFiniteNumber(obj.unmappedMs, `${where}.unmappedMs`, 0);
    assertUnitShare(obj.capturedShare, `${where}.capturedShare`);
    assertUnitShare(obj.externalShare, `${where}.externalShare`);
    assertUnitShare(obj.unmappedShare, `${where}.unmappedShare`);
    return obj as unknown as RuntimeTimeBreakdown;
}

function validateLanding(value: unknown, where: string): RuntimeLandingFact {
    const obj = asObject(value, where);
    assertAllowedKeys(obj, ['folder', 'unionMs', 'share'], where);
    assertNonEmptyString(obj.folder, `${where}.folder`);
    assertFiniteNumber(obj.unionMs, `${where}.unionMs`, 0);
    assertUnitShare(obj.share, `${where}.share`);
    return obj as unknown as RuntimeLandingFact;
}

function validateRoute(value: unknown, coverageMissing: boolean, where: string): RuntimeRouteFact {
    const obj = asObject(value, where);
    assertAllowedKeys(
        obj,
        ['callerFolder', 'calleeFolder', 'unionMs', 'share', 'calls', 'noImport', 'filePairs', 'landings'],
        where,
    );
    assertNonEmptyString(obj.callerFolder, `${where}.callerFolder`);
    assertNonEmptyString(obj.calleeFolder, `${where}.calleeFolder`);
    assertFiniteNumber(obj.unionMs, `${where}.unionMs`, 0);
    assertUnitShare(obj.share, `${where}.share`);
    validateNullableCalls(obj.calls, coverageMissing, `${where}.calls`);
    assertBoolean(obj.noImport, `${where}.noImport`);
    if (obj.filePairs !== undefined) assertNonNegativeInt(obj.filePairs, `${where}.filePairs`);
    if (obj.landings !== undefined) {
        if (!Array.isArray(obj.landings)) throw new Error(`${where}.landings must be an array`);
        for (const [i, landing] of obj.landings.entries()) validateLanding(landing, `${where}.landings[${i}]`);
    }
    return obj as unknown as RuntimeRouteFact;
}

function validateFolder(value: unknown, coverageMissing: boolean, where: string): RuntimeFolderFact {
    const obj = asObject(value, where);
    assertAllowedKeys(obj, ['folder', 'selfMs', 'selfShare', 'stackMs', 'stackShare', 'calls'], where);
    assertNonEmptyString(obj.folder, `${where}.folder`);
    assertFiniteNumber(obj.selfMs, `${where}.selfMs`, 0);
    assertUnitShare(obj.selfShare, `${where}.selfShare`);
    if (obj.stackMs !== undefined) assertFiniteNumber(obj.stackMs, `${where}.stackMs`, 0);
    if (obj.stackShare !== undefined) assertUnitShare(obj.stackShare, `${where}.stackShare`);
    if (obj.calls !== undefined) validateNullableCalls(obj.calls, coverageMissing, `${where}.calls`);
    return obj as unknown as RuntimeFolderFact;
}

function validateFilePair(value: unknown, coverageMissing: boolean, where: string): RuntimeFilePairFact {
    const obj = asObject(value, where);
    assertAllowedKeys(
        obj,
        ['callerFile', 'calleeFile', 'callerFolder', 'calleeFolder', 'unionMs', 'share', 'calls', 'noImport', 'line'],
        where,
    );
    assertNonEmptyString(obj.callerFile, `${where}.callerFile`);
    assertNonEmptyString(obj.calleeFile, `${where}.calleeFile`);
    assertNonEmptyString(obj.callerFolder, `${where}.callerFolder`);
    assertNonEmptyString(obj.calleeFolder, `${where}.calleeFolder`);
    assertFiniteNumber(obj.unionMs, `${where}.unionMs`, 0);
    assertUnitShare(obj.share, `${where}.share`);
    validateNullableCalls(obj.calls, coverageMissing, `${where}.calls`);
    assertBoolean(obj.noImport, `${where}.noImport`);
    if (obj.line !== undefined) {
        const line = assertNonNegativeInt(obj.line, `${where}.line`);
        if (line < 1) throw new Error(`${where}.line must be >= 1`);
    }
    return obj as unknown as RuntimeFilePairFact;
}

// @topic [schema-validation, source-map-runtime]
export function validateRuntimeFacts(value: unknown): RuntimeFacts {
    const obj = asObject(value, 'runtimeFacts');
    assertAllowedKeys(
        obj,
        [
            'schemaVersion',
            'view',
            'headRevision',
            'profileRevision',
            'command',
            'chromeVersion',
            'folderDepth',
            'coverageMissing',
            'unmappedScripts',
            'ambiguousSources',
            'breakdown',
            'routes',
            'folders',
            'subfolders',
            'filePairs',
            'statusLines',
        ],
        'runtimeFacts',
    );
    if (obj.schemaVersion !== 1) throw new Error('runtimeFacts.schemaVersion must be 1');
    if (obj.view !== 'runtime-routes') throw new Error("runtimeFacts.view must be 'runtime-routes'");
    assertOptionalString(obj.headRevision, 'runtimeFacts.headRevision');
    assertOptionalString(obj.profileRevision, 'runtimeFacts.profileRevision');
    assertOptionalString(obj.command, 'runtimeFacts.command');
    assertOptionalString(obj.chromeVersion, 'runtimeFacts.chromeVersion');
    const folderDepth = assertNonNegativeInt(obj.folderDepth, 'runtimeFacts.folderDepth');
    if (folderDepth < 1) throw new Error('runtimeFacts.folderDepth must be >= 1');
    const coverageMissing = assertBoolean(obj.coverageMissing, 'runtimeFacts.coverageMissing');
    assertNonNegativeInt(obj.unmappedScripts, 'runtimeFacts.unmappedScripts');
    assertNonNegativeInt(obj.ambiguousSources, 'runtimeFacts.ambiguousSources');
    validateBreakdown(obj.breakdown, 'runtimeFacts.breakdown');
    if (!Array.isArray(obj.routes)) throw new Error('runtimeFacts.routes must be an array');
    for (const [i, route] of obj.routes.entries()) validateRoute(route, coverageMissing, `runtimeFacts.routes[${i}]`);
    if (!Array.isArray(obj.folders)) throw new Error('runtimeFacts.folders must be an array');
    for (const [i, folder] of obj.folders.entries()) {
        validateFolder(folder, coverageMissing, `runtimeFacts.folders[${i}]`);
    }
    if (obj.subfolders !== undefined) {
        if (!Array.isArray(obj.subfolders)) throw new Error('runtimeFacts.subfolders must be an array');
        for (const [i, folder] of obj.subfolders.entries()) {
            validateFolder(folder, coverageMissing, `runtimeFacts.subfolders[${i}]`);
        }
    }
    if (obj.filePairs !== undefined) {
        if (!Array.isArray(obj.filePairs)) throw new Error('runtimeFacts.filePairs must be an array');
        for (const [i, fp] of obj.filePairs.entries()) {
            validateFilePair(fp, coverageMissing, `runtimeFacts.filePairs[${i}]`);
        }
    }
    assertStringArray(obj.statusLines, 'runtimeFacts.statusLines');
    return obj as unknown as RuntimeFacts;
}

const DELTA_PRESENCE = ['both', 'new', 'gone', 'snapshot'] as const;
const DELTA_VERDICT = ['hotter', 'cooler', 'within-noise', 'snapshot'] as const;
const ANCESTRY_STATUS = ['ancestor', 'not-ancestor', 'unchecked'] as const;
const SCENARIO_STATUS = ['matched', 'mismatch', 'unchecked'] as const;

function validateNullableShare(value: unknown, where: string): number | null {
    return value === null ? null : assertUnitShare(value, where);
}

function validateNullableShareDelta(value: unknown, where: string): number | null {
    return value === null ? null : assertFiniteNumber(value, where, -1, 1);
}

function validateNullableMs(value: unknown, where: string): number | null {
    return value === null ? null : assertFiniteNumber(value, where, 0);
}

function validateNullableCount(value: unknown, where: string): number | null {
    return value === null ? null : assertNonNegativeInt(value, where);
}

function validateDeltaThreshold(value: unknown, where: string): RuntimeDeltaThreshold {
    const obj = asObject(value, where);
    assertAllowedKeys(obj, ['absFloor', 'relativeFactor', 'minShareFloor', 'source'], where);
    assertUnitShare(obj.absFloor, `${where}.absFloor`);
    assertUnitShare(obj.relativeFactor, `${where}.relativeFactor`);
    assertUnitShare(obj.minShareFloor, `${where}.minShareFloor`);
    assertNonEmptyString(obj.source, `${where}.source`);
    return obj as unknown as RuntimeDeltaThreshold;
}

function validateProfileSummary(value: unknown, where: string): RuntimeDeltaProfileSummary {
    const obj = asObject(value, where);
    assertAllowedKeys(
        obj,
        [
            'revision',
            'command',
            'coverageMissing',
            'capturedShare',
            'externalShare',
            'unmappedShare',
            'totalMs',
            'statusLines',
        ],
        where,
    );
    assertOptionalString(obj.revision, `${where}.revision`);
    assertOptionalString(obj.command, `${where}.command`);
    assertBoolean(obj.coverageMissing, `${where}.coverageMissing`);
    assertUnitShare(obj.capturedShare, `${where}.capturedShare`);
    assertUnitShare(obj.externalShare, `${where}.externalShare`);
    assertUnitShare(obj.unmappedShare, `${where}.unmappedShare`);
    assertFiniteNumber(obj.totalMs, `${where}.totalMs`, 0);
    assertStringArray(obj.statusLines, `${where}.statusLines`);
    return obj as unknown as RuntimeDeltaProfileSummary;
}

function validateDeltaRoute(value: unknown, where: string): RuntimeDeltaRouteFact {
    const obj = asObject(value, where);
    assertAllowedKeys(
        obj,
        [
            'callerFolder',
            'calleeFolder',
            'presence',
            'verdict',
            'baseShare',
            'headShare',
            'shareDelta',
            'baseUnionMs',
            'headUnionMs',
            'baseCalls',
            'headCalls',
            'noImport',
        ],
        where,
    );
    assertNonEmptyString(obj.callerFolder, `${where}.callerFolder`);
    assertNonEmptyString(obj.calleeFolder, `${where}.calleeFolder`);
    assertOneOf(obj.presence, DELTA_PRESENCE, `${where}.presence`);
    assertOneOf(obj.verdict, DELTA_VERDICT, `${where}.verdict`);
    validateNullableShare(obj.baseShare, `${where}.baseShare`);
    assertUnitShare(obj.headShare, `${where}.headShare`);
    validateNullableShareDelta(obj.shareDelta, `${where}.shareDelta`);
    validateNullableMs(obj.baseUnionMs, `${where}.baseUnionMs`);
    assertFiniteNumber(obj.headUnionMs, `${where}.headUnionMs`, 0);
    validateNullableCount(obj.baseCalls, `${where}.baseCalls`);
    validateNullableCount(obj.headCalls, `${where}.headCalls`);
    assertBoolean(obj.noImport, `${where}.noImport`);
    return obj as unknown as RuntimeDeltaRouteFact;
}

function validateDeltaFolder(value: unknown, where: string): RuntimeDeltaFolderFact {
    const obj = asObject(value, where);
    assertAllowedKeys(
        obj,
        [
            'folder',
            'presence',
            'verdict',
            'baseSelfShare',
            'headSelfShare',
            'selfShareDelta',
            'baseSelfMs',
            'headSelfMs',
            'baseStackShare',
            'headStackShare',
            'stackShareDelta',
            'baseCalls',
            'headCalls',
        ],
        where,
    );
    assertNonEmptyString(obj.folder, `${where}.folder`);
    assertOneOf(obj.presence, DELTA_PRESENCE, `${where}.presence`);
    assertOneOf(obj.verdict, DELTA_VERDICT, `${where}.verdict`);
    validateNullableShare(obj.baseSelfShare, `${where}.baseSelfShare`);
    assertUnitShare(obj.headSelfShare, `${where}.headSelfShare`);
    validateNullableShareDelta(obj.selfShareDelta, `${where}.selfShareDelta`);
    validateNullableMs(obj.baseSelfMs, `${where}.baseSelfMs`);
    assertFiniteNumber(obj.headSelfMs, `${where}.headSelfMs`, 0);
    if (obj.baseStackShare !== undefined) validateNullableShare(obj.baseStackShare, `${where}.baseStackShare`);
    if (obj.headStackShare !== undefined) assertUnitShare(obj.headStackShare, `${where}.headStackShare`);
    if (obj.stackShareDelta !== undefined) validateNullableShareDelta(obj.stackShareDelta, `${where}.stackShareDelta`);
    validateNullableCount(obj.baseCalls, `${where}.baseCalls`);
    validateNullableCount(obj.headCalls, `${where}.headCalls`);
    return obj as unknown as RuntimeDeltaFolderFact;
}

// @topic [schema-validation, source-map-runtime]
export function validateRuntimeDeltaFacts(value: unknown): RuntimeDeltaFacts {
    const obj = asObject(value, 'runtimeDelta');
    assertAllowedKeys(
        obj,
        [
            'schemaVersion',
            'view',
            'mode',
            'folderDepth',
            'headRevision',
            'baseRevision',
            'ancestry',
            'scenario',
            'headProfile',
            'baseProfile',
            'threshold',
            'claimNote',
            'warnings',
            'routes',
            'folders',
            'statusLines',
        ],
        'runtimeDelta',
    );
    if (obj.schemaVersion !== 1) throw new Error('runtimeDelta.schemaVersion must be 1');
    if (obj.view !== 'runtime-delta') throw new Error("runtimeDelta.view must be 'runtime-delta'");
    const mode = assertOneOf(obj.mode, ['comparison', 'snapshot'] as const, 'runtimeDelta.mode');
    const folderDepth = assertNonNegativeInt(obj.folderDepth, 'runtimeDelta.folderDepth');
    if (folderDepth < 1) throw new Error('runtimeDelta.folderDepth must be >= 1');
    assertOptionalString(obj.headRevision, 'runtimeDelta.headRevision');
    assertOptionalString(obj.baseRevision, 'runtimeDelta.baseRevision');
    assertOneOf(obj.ancestry, ANCESTRY_STATUS, 'runtimeDelta.ancestry');
    assertOneOf(obj.scenario, SCENARIO_STATUS, 'runtimeDelta.scenario');
    validateProfileSummary(obj.headProfile, 'runtimeDelta.headProfile');
    if (mode === 'comparison') {
        if (obj.baseProfile === undefined) throw new Error('runtimeDelta.baseProfile is required in comparison mode');
        validateProfileSummary(obj.baseProfile, 'runtimeDelta.baseProfile');
    } else if (obj.baseProfile !== undefined) {
        throw new Error('runtimeDelta.baseProfile must be omitted in snapshot mode');
    }
    validateDeltaThreshold(obj.threshold, 'runtimeDelta.threshold');
    assertNonEmptyString(obj.claimNote, 'runtimeDelta.claimNote');
    assertStringArray(obj.warnings, 'runtimeDelta.warnings');
    if (!Array.isArray(obj.routes)) throw new Error('runtimeDelta.routes must be an array');
    for (const [i, route] of obj.routes.entries()) validateDeltaRoute(route, `runtimeDelta.routes[${i}]`);
    if (!Array.isArray(obj.folders)) throw new Error('runtimeDelta.folders must be an array');
    for (const [i, folder] of obj.folders.entries()) validateDeltaFolder(folder, `runtimeDelta.folders[${i}]`);
    assertStringArray(obj.statusLines, 'runtimeDelta.statusLines');
    return obj as unknown as RuntimeDeltaFacts;
}
