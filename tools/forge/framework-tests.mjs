import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// 创建工程和独立运行框架测试共享这份清单。新增业务文件应留在所属项目。
export const frameworkTests = Object.freeze([
    'app-lifecycle.test.ts',
    'architecture-gates.test.ts',
    'asset-queue.test.ts',
    'audio-recovery.test.ts',
    'cli-guards.test.ts',
    'commerce-and-simulation.test.ts',
    'core-lifecycle.test.ts',
    'core-recovery.test.ts',
    'declarative-ui.test.ts',
    'developer-tools.test.ts',
    'devtools.test.ts',
    'feature-generator.test.ts',
    'forge-core.test.ts',
    'framework-ownership.test.ts',
    'framework-upgrade.test.ts',
    'gameplay-flow.test.ts',
    'generated-assets.test.ts',
    'grid-spatial.test.ts',
    'iap-lifecycle.test.ts',
    'input-time.test.ts',
    'localization.test.ts',
    'navigation.test.ts',
    'new-table.test.ts',
    'optional-kits.test.ts',
    'performance.test.ts',
    'platform-lifecycle.test.ts',
    'player-session.test.ts',
    'preview-replay.test.ts',
    'project-guidance.test.ts',
    'reactive-inspection.test.ts',
    'recorder-recovery.test.ts',
    'release-audit.test.ts',
    'replay-values.test.ts',
    'resource-driver.test.ts',
    'resource-lifecycle.test.ts',
    'resource-policy.test.ts',
    'save-recovery.test.ts',
    'sdk-recovery.test.ts',
    'sdk-state-machine.test.ts',
    'storage-archive.test.ts',
    'storage-audit.test.ts',
    'storage-budget.test.ts',
    'storage-faults.test.ts',
    'storage-ledger.test.ts',
    'stress.test.ts',
    'ui-lifecycle.test.ts',
    'ui-recovery.test.ts',
    'view-bindings.test.ts',
    'window-lifecycle.test.ts',
]);

export const frameworkHelpers = Object.freeze([
    'helpers/fault-storage.ts',
    'helpers/feature-fixture.ts',
    'helpers/ledger-memory.ts',
    'helpers/memory-node-host.ts',
    'helpers/workbook.d.ts',
]);

export function isFrameworkTest(name) {
    return frameworkTests.includes(name);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    // 只运行当前项目包含的框架测试，跳过业务示例。
    const files = readdirSync('tests').filter(isFrameworkTest);
    if (!files.length) throw Error('No framework tests');
    const run = spawnSync(
        process.execPath,
        ['--import', './tools/forge/register-tests.mjs', '--test', ...files.map((name) => 'tests/' + name)],
        { stdio: 'inherit' },
    );
    if (run.error) throw run.error;
    process.exitCode = run.status ?? 1;
}
