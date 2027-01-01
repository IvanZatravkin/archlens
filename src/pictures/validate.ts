// @feature review-picture-generation

import {
    asObject,
    assertAllowedKeys,
    assertBoolean,
    assertNonEmptyString,
    assertOptionalString,
    assertStringArray,
} from '../core/validate';
import type { ViewRegistryDescriptor } from './model';

// @topic schema-validation
export function validateViewRegistryDescriptor(value: unknown): ViewRegistryDescriptor {
    const obj = asObject(value, 'viewRegistryEntry');
    assertAllowedKeys(
        obj,
        [
            'schemaVersion',
            'id',
            'description',
            'defaultOutput',
            'hasText',
            'hasCards',
            'hasPicture',
            'defaultTechnique',
            'techniques',
            'interactiveTab',
        ],
        'viewRegistryEntry',
    );
    if (obj.schemaVersion !== 1) throw new Error('viewRegistryEntry.schemaVersion must be 1');
    assertNonEmptyString(obj.id, 'viewRegistryEntry.id');
    assertNonEmptyString(obj.description, 'viewRegistryEntry.description');
    if (obj.defaultOutput !== 'text') throw new Error("viewRegistryEntry.defaultOutput must be 'text'");
    const hasText = assertBoolean(obj.hasText, 'viewRegistryEntry.hasText');
    const hasCards = assertBoolean(obj.hasCards, 'viewRegistryEntry.hasCards');
    if (!hasText && !hasCards) {
        throw new Error('viewRegistryEntry must support at least text or cards');
    }
    const hasPicture = assertBoolean(obj.hasPicture, 'viewRegistryEntry.hasPicture');
    const techniques = assertStringArray(obj.techniques, 'viewRegistryEntry.techniques');
    if (new Set(techniques).size !== techniques.length) {
        throw new Error('viewRegistryEntry.techniques must not contain duplicates');
    }
    const defaultTechnique = assertOptionalString(obj.defaultTechnique, 'viewRegistryEntry.defaultTechnique');
    assertOptionalString(obj.interactiveTab, 'viewRegistryEntry.interactiveTab');

    if (!hasPicture) {
        if (techniques.length > 0 || defaultTechnique !== undefined) {
            throw new Error('viewRegistryEntry with hasPicture=false cannot define techniques or defaultTechnique');
        }
    } else {
        if (techniques.length === 0) {
            throw new Error('viewRegistryEntry with hasPicture=true must define at least one technique');
        }
        if (!defaultTechnique || !techniques.includes(defaultTechnique)) {
            throw new Error('viewRegistryEntry with hasPicture=true requires defaultTechnique in techniques');
        }
    }

    return obj as unknown as ViewRegistryDescriptor;
}
