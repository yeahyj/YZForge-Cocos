'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');

// CPSDK 80025 still references the Support Library. Match the vendor demo before Gradle loads AGP.
async function enableAndroidX(project) {
    const file = path.join(project, 'gradle.properties');
    const source = await fs.readFile(file, 'utf8');
    const newline = source.includes('\r\n') ? '\r\n' : '\n';
    let updated = source;
    for (const name of ['useAndroidX', 'enableJetifier']) {
        const setting = `android.${name}=true`;
        const declaration = new RegExp(`^[ \\t]*android\\.${name}(?=[ \\t:=]|\\r?$)[^\\r\\n]*`, 'gm');
        if (declaration.test(updated)) updated = updated.replace(declaration, setting);
        else {
            if (updated && !updated.endsWith('\n')) updated += newline;
            updated += setting + newline;
        }
    }
    if (updated !== source) await fs.writeFile(file, updated);
}

// Creator 3.8.8 uses dest/proj as the Gradle root and dest/data as Android assets.
exports.install = async function (root, dest, config) {
    const project = path.join(dest, 'proj');
    const gradle = path.join(project, 'build.gradle');
    const services = path.join(dest, 'data', 'service.json');
    const className = 'com.zhiqu.hotel.MiguService';
    const apply = "apply from: new File(rootDir, 'migu/channel.gradle')";
    const source = await fs.readFile(gradle, 'utf8');
    const manifest = JSON.parse(
        await fs.readFile(services, 'utf8').catch((error) => {
            if (error.code !== 'ENOENT') throw error;
            return '{"serviceClasses":[]}';
        }),
    );
    if (!Array.isArray(manifest.serviceClasses)) throw Error('Creator service.json 缺少 serviceClasses');
    await enableAndroidX(project);
    await fs.cp(path.join(root, 'platforms/migu/android'), path.join(project, 'migu'), { recursive: true });
    if (!manifest.serviceClasses.includes(className)) manifest.serviceClasses.push(className);
    await fs.writeFile(services, JSON.stringify(manifest));
    await fs.writeFile(
        path.join(dest, 'data/migu-channel.json'),
        JSON.stringify({
            contentCode: config.platformAppId,
            gameName: config.sdk.parameters.gameName,
        }),
    );
    if (!source.split(/\r?\n/).includes(apply)) await fs.appendFile(gradle, '\n' + apply + '\n');
};
