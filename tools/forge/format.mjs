import prettier from 'prettier';

export async function formatWithPrettier(source, filepath) {
    const resolved = (await prettier.resolveConfig(filepath)) ?? {};
    return prettier.format(source, { ...resolved, filepath });
}
