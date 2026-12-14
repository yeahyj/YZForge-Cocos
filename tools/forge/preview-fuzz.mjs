import { readFile, writeFile } from 'node:fs/promises';
import { resolve, relative } from 'node:path';
import { randomInt } from 'node:crypto';
import { toPosixPath } from './diagnostics.mjs';
import { localUrl } from './preview-client.mjs';
import { runPreview, screenshots, validateScenario } from './preview-replay.mjs';

function integer(value, maximum, min = 0) {
    if (!/^\d+$/.test(String(value)) || Number(value) < min || Number(value) > maximum)
        throw Error('Expected integer ' + min + '..' + maximum);
    return Number(value);
}

// Exercise only the project's declared sample flow. Never enumerate and click arbitrary game buttons.
function defaults({ home, openButton } = {}) {
    if (!home || !openButton) throw Error('Declare preview.home and preview.openButton or supply --recipe.');
    const cycle = [
        { click: { view: home, control: openButton } },
        { button: 'btn_close' },
        { click: 'btn_close' },
        { view: home },
        { frames: 3 },
    ];
    return {
        start: [{ view: home }, ...cycle, { checkpoint: 'warm' }],
        actions: [
            { name: 'open-close', steps: cycle },
            { name: 'resume', steps: [{ lifecycle: 'resume' }, ...cycle] },
            { name: 'low-memory', steps: [{ lifecycle: 'low-memory' }, ...cycle] },
            { name: 'back', steps: [cycle[0], cycle[1], { lifecycle: 'back' }, ...cycle.slice(3)] },
        ],
        finish: [{ view: home }, { balanced: 'warm' }],
    };
}

export function planFuzz(recipe, seed, rounds) {
    let state = integer(seed, 0xffffffff);
    const next = () => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return state / 4294967296;
    };
    const { start = [], actions, finish = [] } = recipe;
    if (
        !Array.isArray(start) ||
        !Array.isArray(finish) ||
        !Array.isArray(actions) ||
        !actions.length ||
        actions.length > 64
    )
        throw Error('Expected start, 1..64 actions and finish');
    const names = new Set();
    const scenario = (sequence) => ({ version: 1, steps: [...start, ...sequence.flatMap((a) => a.steps), ...finish] });
    for (const action of actions) {
        if (
            typeof action?.name !== 'string' ||
            !/^[a-zA-Z0-9_-]{1,48}$/.test(action.name) ||
            names.has(action.name) ||
            !Array.isArray(action.steps) ||
            !action.steps.length
        )
            throw Error('Each action needs a unique name and steps');
        names.add(action.name);
        validateScenario(scenario([action]));
    }
    const sequence = Array.from({ length: integer(rounds, 50, 1) }, () => {
        const action = actions[Math.floor(next() * actions.length)];
        return { name: action.name, steps: [{ frames: 1 + Math.floor(next() * 5) }, ...action.steps] };
    });
    const full = scenario(sequence);
    const steps = validateScenario(full).length;
    return { sequence, scenario, full, steps };
}

// Keep start and finish fixed. Accept a reduction only when a fresh preview fails in the same way.
export async function minimize(sequence, reproduces, limit = 10) {
    let best = sequence,
        attempts = 0;
    for (let size = Math.ceil(best.length / 2); size >= 1 && attempts < limit; size = Math.floor(size / 2)) {
        for (let at = 0; at < best.length && attempts < limit;) {
            const candidate = best.slice(0, at).concat(best.slice(at + size));
            attempts++;
            if (await reproduces(candidate)) best = candidate;
            else at += size;
        }
    }
    return { best, attempts };
}

function reproduction(replay, url) {
    const argv = ['replay', replay];
    let reproduce = 'npm run forge -- replay ' + replay;
    if (url) {
        argv.push('--url', url);
        // Keep query parameters in one literal argument in PowerShell or a POSIX shell.
        const escaped = url.replaceAll("'", process.platform === 'win32' ? "''" : "'\\''");
        reproduce += " --url '" + escaped + "'";
    }
    return { argv, reproduce };
}

export async function fuzzPreview(root, project, flags, execute = runPreview) {
    const seed = integer(flags.seed ?? randomInt(4294967296), 0xffffffff);
    const rounds = integer(flags.rounds ?? 8, 50, 1);
    const target = flags.url ?? process.env.FORGE_SMOKE_URL;
    const url = target ? localUrl(target) : undefined;
    const recipe =
        flags.recipe === undefined
            ? defaults(project.preview)
            : JSON.parse((await readFile(resolve(root, flags.recipe), 'utf8')).replace(/^\uFEFF/, ''));
    const { sequence, scenario, full, steps } = planFuzz(recipe, seed, rounds);
    const summary = { seed, rounds, steps, actions: sequence.map((s) => s.name) };
    if (flags['dry-run']) return { ...summary, dryRun: true, scenario: full };
    const run = (input) => execute(root, 'fuzz', { url }, input);
    try {
        const result = await run(full);
        return { ...summary, checks: result.checks, resources: result.resources };
    } catch (error) {
        const dir = await screenshots(root, 'temp/forge-fuzz');
        const save = async (name, value) => {
            const file = resolve(dir, name + '.json');
            await writeFile(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
            return toPosixPath(relative(root, file));
        };
        const original = await save('original', full);
        const key = error.failure;
        const { best, attempts } = key
            ? await minimize(sequence, async (subset) => {
                  const candidate = scenario(subset);
                  if (!candidate.steps.length) return false;
                  try {
                      await run(candidate);
                      return false;
                  } catch (e) {
                      return e.failure === key;
                  }
              })
            : { best: sequence, attempts: 0 };
        const replay = best === sequence ? original : await save('reduced', scenario(best));
        const evidence = {
            ...summary,
            attempts,
            remaining: best.map((s) => s.name),
            original,
            replay,
            ...reproduction(replay, url),
        };
        await save('run', evidence);
        return { ...evidence, failed: error.message };
    }
}
