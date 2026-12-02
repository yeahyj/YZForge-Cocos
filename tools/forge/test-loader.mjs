import { access, readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

const importMapUrl = new URL('../../import-map.json', import.meta.url);
let importMapEntries = [];
try {
    const raw = JSON.parse(readFileSync(importMapUrl, 'utf8'));
    if (raw && typeof raw.imports === 'object') {
        importMapEntries = Object.entries(raw.imports).sort(([a], [b]) => b.length - a.length);
    }
} catch {
    /* Optional import-map.json fallback. */
}

async function tryResolveTsCandidates(baseUrl) {
    const href = baseUrl.href;
    const candidates = /\.(?:[cm]?js|tsx?|json|node)$/i.test(href)
        ? [new URL(href)]
        : [new URL(`${href}.ts`), new URL(`${href.replace(/\/$/, '')}/index.ts`)];
    for (const candidate of candidates) {
        try {
            await access(candidate);
            return { url: candidate.href, shortCircuit: true };
        } catch {
            /* Try next candidate. */
        }
    }
    return null;
}

export async function resolve(specifier, context, next) {
    if (specifier === 'cc' || specifier.startsWith('cc/')) {
        return next(specifier, context);
    }
    for (const [alias, target] of importMapEntries) {
        if (alias.endsWith('/') && specifier.startsWith(alias)) {
            const rest = specifier.slice(alias.length);
            const mapped = new URL(target + rest, importMapUrl);
            const hit = await tryResolveTsCandidates(mapped);
            if (hit) return hit;
        } else if (specifier === alias) {
            const mapped = new URL(target, importMapUrl);
            const hit = await tryResolveTsCandidates(mapped);
            if (hit) return hit;
        }
    }
    if (/^\.{1,2}\//.test(specifier) && !/\.(?:[cm]?js|tsx?|json|node)$/i.test(specifier) && context.parentURL) {
        const hit = await tryResolveTsCandidates(new URL(specifier, context.parentURL));
        if (hit) return hit;
    }
    if (specifier.startsWith('file://')) {
        const hit = await tryResolveTsCandidates(new URL(specifier));
        if (hit) return hit;
    } else if (/^[A-Za-z]:[\\/]/.test(specifier)) {
        const hit = await tryResolveTsCandidates(pathToFileURL(specifier));
        if (hit) return hit;
    }
    return next(specifier, context);
}

export async function load(url, context, next) {
    if (url.endsWith('.ts'))
        return {
            format: 'module',
            shortCircuit: true,
            source: ts.transpileModule(await readFile(new URL(url), 'utf8'), {
                fileName: url,
                compilerOptions: {
                    target: ts.ScriptTarget.ES2022,
                    module: ts.ModuleKind.ESNext,
                    experimentalDecorators: true,
                },
            }).outputText,
        };
    return next(url, context);
}
