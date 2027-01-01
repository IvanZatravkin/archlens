// @feature local-source-review

/** Pure, serialization-safe runtime validation helpers shared across domain contract validators. */

// @topic schema-validation
export function asObject(value: unknown, where: string): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`${where} must be a JSON object`);
    }
    return value as Record<string, unknown>;
}

// @topic schema-validation
export function assertAllowedKeys(obj: Record<string, unknown>, allowed: readonly string[], where: string): void {
    for (const key of Object.keys(obj)) {
        if (!allowed.includes(key)) throw new Error(`Unknown ${where} key: ${key}`);
    }
}

// @topic schema-validation
export function assertNonEmptyString(value: unknown, where: string): string {
    if (typeof value !== 'string' || !value.trim() || value.includes('\0')) {
        throw new Error(`${where} must be a nonempty string`);
    }
    return value;
}

// @topic schema-validation
export function assertOptionalString(value: unknown, where: string): string | undefined {
    if (value === undefined) return undefined;
    return assertNonEmptyString(value, where);
}

// @topic schema-validation
export function assertStringArray(value: unknown, where: string): string[] {
    if (!Array.isArray(value)) throw new Error(`${where} must be an array`);
    return value.map((item, i) => assertNonEmptyString(item, `${where}[${i}]`));
}

// @topic schema-validation
export function assertOptionalStringArray(value: unknown, where: string): string[] | undefined {
    if (value === undefined) return undefined;
    return assertStringArray(value, where);
}

// @topic schema-validation
export function assertBoolean(value: unknown, where: string): boolean {
    if (typeof value !== 'boolean') throw new Error(`${where} must be a boolean`);
    return value;
}

// @topic schema-validation
export function assertFiniteNumber(value: unknown, where: string, min = -Infinity, max = Infinity): number {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
        throw new Error(`${where} must be a finite number in [${min}, ${max}]`);
    }
    return value;
}

// @topic schema-validation
export function assertNonNegativeInt(value: unknown, where: string): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        throw new Error(`${where} must be a non-negative integer`);
    }
    return value;
}

// @topic schema-validation
export function assertUnitShare(value: unknown, where: string): number {
    return assertFiniteNumber(value, where, 0, 1);
}

// @topic schema-validation
export function assertOneOf<T extends string>(value: unknown, allowed: readonly T[], where: string): T {
    if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
        throw new Error(`${where} must be one of ${allowed.join(', ')}`);
    }
    return value as T;
}

// @topic schema-validation
export function assertOptionalStringRecord(value: unknown, where: string): Record<string, string> | undefined {
    if (value === undefined) return undefined;
    const obj = asObject(value, where);
    for (const [k, v] of Object.entries(obj)) {
        assertNonEmptyString(k, `${where} key`);
        assertNonEmptyString(v, `${where}.${k}`);
    }
    return obj as Record<string, string>;
}
