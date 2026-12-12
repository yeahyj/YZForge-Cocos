import { readForgeProjectConfig } from './project-files.mjs';
import { runPreview } from './preview-replay.mjs';
const root = process.cwd();
if ((await readForgeProjectConfig(root)).template === 'orchard') await import('./samples/preview-orchard.mjs');
else console.log(await runPreview(root, 'tests/scenarios/start.json'));
