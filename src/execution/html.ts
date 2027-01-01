// @feature decision-and-execution-analysis

/** Minimal inert HTML tag scanner. Not a browser DOM; excludes comments/raw script text and template/noscript content. */
export function htmlModuleScripts(text: string): Array<{ src: string; start: number; end: number }> {
    const result: Array<{ src: string; start: number; end: number }> = [];
    let i = 0,
        inert = 0;
    while (i < text.length) {
        const start = text.indexOf('<', i);
        if (start < 0) break;
        if (text.startsWith('<!--', start)) {
            const end = text.indexOf('-->', start + 4);
            i = end < 0 ? text.length : end + 3;
            continue;
        }
        const match = /^<\s*(\/?)\s*([A-Za-z][\w:-]*)\b/.exec(text.slice(start));
        if (!match) {
            i = start + 1;
            continue;
        }
        let end = start + match[0].length,
            quote = '';
        for (; end < text.length; end++) {
            const c = text[end]!;
            if (quote) {
                if (c === quote) quote = '';
            } else if (c === '"' || c === "'") quote = c;
            else if (c === '>') break;
        }
        if (end >= text.length) break;
        const name = match[2]!.toLowerCase(),
            closing = !!match[1],
            body = text.slice(start + match[0].length, end);
        i = end + 1;
        if (['template', 'noscript'].includes(name)) {
            inert = Math.max(0, inert + (closing ? -1 : 1));
            continue;
        }
        if (closing) continue;
        if (name === 'script') {
            const attrs = new Map<string, string>();
            for (const a of body.matchAll(/([^\s=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
                const k = a[1]!.toLowerCase();
                if (!attrs.has(k)) attrs.set(k, a[2] ?? a[3] ?? a[4] ?? '');
            }
            if (!inert && attrs.get('type')?.toLowerCase() === 'module' && attrs.get('src'))
                result.push({ src: attrs.get('src')!, start, end: end + 1 });
            const close = /<\/script\s*>/gi;
            close.lastIndex = i;
            const m = close.exec(text);
            i = m ? m.index + m[0].length : text.length;
        } else if (['style', 'textarea', 'title'].includes(name)) {
            const re = new RegExp('<\\/' + name + '\\s*>', 'gi');
            re.lastIndex = i;
            const m = re.exec(text);
            i = m ? m.index + m[0].length : text.length;
        }
    }
    return result;
}
