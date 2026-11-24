// Fails when a relative Markdown link in this repository points to a file or folder that does not exist.
'use strict';
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const skip = new Set(['node_modules', 'upstream', 'dist', '.git']);

/** @param {string} dir @returns {string[]} */
function markdownFiles(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            return skip.has(entry.name) ? [] : markdownFiles(full);
        }
        return entry.name.endsWith('.md') ? [full] : [];
    });
}

/** @param {string} file @returns {string[]} */
function brokenLinks(file) {
    const text = fs.readFileSync(file, 'utf8').replace(/```[\s\S]*?```/g, '');
    const broken = [];
    for (const match of text.matchAll(/\]\(<?([^)\s>]+)>?\)/g)) {
        const target = match[1].split('#')[0];
        if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target)) {
            continue;
        }
        if (!fs.existsSync(path.resolve(path.dirname(file), decodeURIComponent(target)))) {
            broken.push(`${path.relative(root, file)}: ${match[1]}`);
        }
    }
    return broken;
}

if (!fs.existsSync(path.join(root, 'upstream', 'xpp-vscode', 'package.json'))) {
    console.error('upstream/xpp-vscode is missing: run git submodule update --init');
    process.exit(1);
}
const broken = markdownFiles(root).flatMap(brokenLinks);
for (const line of broken) {
    console.error(`broken link: ${line}`);
}
process.exit(broken.length ? 1 : 0);
