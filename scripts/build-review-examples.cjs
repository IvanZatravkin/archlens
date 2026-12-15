const path = require('node:path');
const { buildViews, snapshotFromText } = require('../dist/review/build');
const { writeReviewReport } = require('../dist/review/stored');
const root = path.resolve(__dirname, '..');
function write(name, data) {
    const dir = path.join(root, 'out', name);
    writeReviewReport(dir, data, { replace: true });
    console.log(
        name,
        data.artifacts.length,
        'files',
        data.review.nodes.length,
        'nodes',
        data.review.edges.length,
        'edges',
    );
    return data;
}
const base = {
    'tsconfig.json': JSON.stringify({
        compilerOptions: {
            strict: true,
            resolveJsonModule: true,
            moduleResolution: 'bundler',
            module: 'esnext',
        },
    }),
    'README.md':
        '# Damage system\n\nDamage first consumes shields, then health.\n\n## Authoring\n\nDefaults are in `src/config/combat.json`.\n',
    'src/config/combat.json':
        '{\n  "damage": { "ignoreShield": false, "multiplier": 1 },\n  "effects": ["impact"]\n}\n',
    'src/state/damage.ts': `import settings from '../config/combat.json';\nexport interface Entity {health: number; shield: number}\nexport function applyDamage(target: Entity, amount: number): number {\n  const absorbed = Math.min(target.shield, amount);\n  target.shield -= absorbed;\n  target.health -= amount - absorbed;\n  return target.health;\n}\n`,
    'src/abilities/fireball.ts': `import {applyDamage, Entity} from '../state/damage';\nexport function castFireball(target: Entity, power: number) {\n  return applyDamage(target, power);\n}\n`,
    'src/editor/preview.ts': `import {applyDamage, Entity} from '../state/damage';\nexport function previewDamage(target: Entity, power: number) {\n  const preview = {...target};\n  return applyDamage(preview, power);\n}\n`,
    'src/state/damage.test.ts': `import {applyDamage} from './damage';\nexport function checkDamage() {return applyDamage({health:100,shield:5},10);}\n`,
    'src/render/impact.ts': `export function renderImpact(value: number) {return {kind:'impact',value};}\n`,
    'src/simulation/combat.ts': `import {applyDamage,Entity} from '../state/damage';\nexport function resolveAttack(target: Entity,power: number){return applyDamage(target,power);}\n`,
    'docs/review.md':
        '# Review checklist\n\n## Shields\n\nA shield absorbs damage before health.\n\n## Static previews\n\nPreview must not mutate the input.\n',
    'scripts/check.mjs': `export function supported(){return true;}\n`,
    'assets/notes.txt': 'Asset metadata remains in the inventory.\n',
};
const head = {
    ...base,
    'src/state/damage.ts': `import settings from '../config/combat.json';\nexport interface Entity {health: number; shield: number}\nexport function applyDamage(target: Entity, amount: number): number {\n  const scaled = amount * settings.damage.multiplier;\n  const absorbed = settings.damage.ignoreShield ? 0 : Math.min(target.shield, scaled);\n  target.shield -= absorbed;\n  target.health -= scaled - absorbed;\n  return target.health;\n}\n`,
    'src/abilities/fireball.ts': `import {applyDamage, Entity} from '../state/damage';\nimport {renderImpact} from '../render/impact';\nexport function castFireball(target: Entity, power: number) {\n  const first = applyDamage(target, power);\n  const second = applyDamage(target, 2);\n  return renderImpact(second);\n}\n`,
    'src/config/combat.json':
        '{\n  "damage": { "ignoreShield": true, "multiplier": 1.25 },\n  "effects": ["impact", "burn"]\n}\n',
    'README.md':
        '# Damage system\n\nDamage follows the shared combat settings.\n\n## Authoring\n\nDefaults are in `src/config/combat.json`.\n\n## Preview caution\n\nCheck unchanged consumers when changing defaults.\n',
    'docs/review.md':
        '# Review checklist\n\n## Shields\n\nShield bypass is controlled by JSON.\n\n## Static previews\n\nPreview must not mutate the input.\n\n## Security fixture\n\n<img src="https://example.invalid/track.png" onerror="globalThis.ARCHLENS_PWNED=1">\n<script>globalThis.ARCHLENS_PWNED=2</script>\n',
    'src/config/extra.json': '{"mode": "presentation", "__proto__": {"polluted": true}}\n',
};
const data = buildViews(snapshotFromText(base, 'Before'), snapshotFromText(head, 'After'));
data.title = 'Damage changes · synthetic review fixture';
write('review-demo', data);
const bigBefore = { ...base },
    bigAfter = { ...head };
for (let i = 0; i < 1200; i++) {
    const file = `src/consumer${i % 12}/caller${String(i).padStart(4, '0')}.ts`,
        text = `import {applyDamage,Entity} from '../state/damage';\nexport function caller${i}(target:Entity){return applyDamage(target,${i + 1});}\n`;
    bigBefore[file] = text;
    bigAfter[file] = i % 100 === 0 ? text.replace(`${i + 1});`, `${i + 2});`) : text;
}
const big = buildViews(snapshotFromText(bigBefore, 'Before'), snapshotFromText(bigAfter, 'After'));
big.title = '1,200 callers · synthetic scale fixture';
write('review-scale', big);
