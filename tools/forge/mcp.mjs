import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));

export function createClient(project = root, { fetchImpl = fetch } = {}) {
    const config = JSON.parse(readFileSync(resolve(project, 'funplay-cocos-mcp.config.json'), 'utf8'));
    if (!['127.0.0.1', 'localhost', '::1'].includes(config.host))
        throw Error('Only local editor endpoints are supported');
    const entries = config.clientConfigEntries ?? {};
    const identity =
        config.projectIdentity ??
        entries[config.lastClientTargetId]?.projectIdentity ??
        Object.values(entries).find((entry) => entry?.projectIdentity)?.projectIdentity;
    const route = identity ? `mcp/project/${encodeURIComponent(identity)}/` : '';
    const endpoint = `http://${config.host === '::1' ? '[::1]' : config.host}:${config.port}/${route}`;
    let sequence = 0;
    let session;
    async function rpc(method, params) {
        const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
        if (session) headers['mcp-session-id'] = session;
        const response = await fetchImpl(endpoint, {
            method: 'POST',
            headers,
            body: JSON.stringify({ jsonrpc: '2.0', id: ++sequence, method, params }),
            signal: AbortSignal.timeout(120000),
        });
        session = response.headers.get('mcp-session-id') ?? session;
        const raw = await response.text();
        const payload = JSON.parse(
            response.headers.get('content-type')?.includes('text/event-stream')
                ? raw
                      .split(/\r?\n/)
                      .filter((line) => line.startsWith('data:'))
                      .at(-1)
                      .slice(5)
                : raw,
        );
        if (!response.ok || payload.error) throw Error(JSON.stringify(payload.error ?? payload));
        return payload.result;
    }
    function decode(result) {
        let value = result.structuredContent;
        if (!value) {
            const raw = result.content?.find((item) => item.type === 'text')?.text;
            try {
                value = JSON.parse(raw);
            } catch {
                throw Error(raw || 'MCP returned no structured result');
            }
        }
        if (result.isError || value.ok === false) throw Error(JSON.stringify(value));
        return value;
    }
    let verified = false;
    async function call(name, args = {}) {
        if (!verified) {
            const hello = await rpc('initialize', {
                protocolVersion: '2024-11-05',
                capabilities: {},
                clientInfo: { name: 'forge-tools', version: '1.0.0' },
            });
            const normalize = (path) => realpathSync(path).replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
            if (identity) {
                const context = hello.funplay?.context;
                if (context?.project_id !== identity || normalize(context.project_path) !== normalize(project))
                    throw Error('Funplay editor context does not match the configured project');
            }
            const state = decode(await rpc('tools/call', { name: 'get_project_info', arguments: {} }));
            if (normalize(state.data.projectPath) !== normalize(project))
                throw Error(`Wrong editor project: ${state.data.projectPath}`);
            verified = true;
        }
        return decode(await rpc('tools/call', { name, arguments: args }));
    }
    async function schemas(pattern) {
        const result = await rpc('tools/list', {});
        return result.tools
            .filter((tool) => new RegExp(pattern).test(tool.name))
            .map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
    }
    return { call, schemas };
}

let client;
export const call = (name, args = {}) => (client ??= createClient()).call(name, args);
export const schemas = (pattern) => (client ??= createClient()).schemas(pattern);

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const [name, raw] = process.argv.slice(2);
    const args = raw?.startsWith('@')
        ? JSON.parse(readFileSync(resolve(raw.slice(1)), 'utf8'))
        : JSON.parse(raw ?? '{}');
    console.log(
        JSON.stringify(name === 'schemas' ? await schemas(args.pattern ?? '.') : await call(name, args), null, 2),
    );
}
