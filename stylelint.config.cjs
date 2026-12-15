// Built-in rules only: colours reach CSS as var(--al-*) blocks generated from src/visual-language/tokens.ts.
module.exports = {
    rules: {
        'color-no-hex': true,
        'color-named': 'never',
        'function-disallowed-list': [
            'rgb',
            'rgba',
            'hsl',
            'hsla',
            'hwb',
            'lab',
            'lch',
            'oklab',
            'oklch',
            'color',
            'color-mix',
        ],
    },
};
