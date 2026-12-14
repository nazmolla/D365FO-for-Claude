import { existsSync, promises as fs } from 'fs';
import * as path from 'path';
import { deployStaleness, deployStateKey, staleDeployMessage } from '../../upstream/xpp-vscode/core/src/environment/deployState';
import { builtPackages, DeployPackage } from '../../upstream/xpp-vscode/core/src/deploy';
import { packageFolders } from '../../upstream/xpp-vscode/core/src/packages';
import { CloudError, invalid } from './errors';

/** The X++ project the plugin works with: its model and its classes (read from the .rnrproj, an MSBuild file). */
export interface ProjectInfo {
    file: string;
    model?: string;
    classes: string[];
}

export async function readProject(file: string | undefined): Promise<ProjectInfo | undefined> {
    if (!file) {
        return undefined;
    }
    const text = await fs.readFile(file, 'utf8').catch(() => undefined);
    if (text === undefined) {
        return undefined;
    }
    const model = /<Model>\s*([^<\s]+)\s*<\/Model>/i.exec(text)?.[1];
    const classes = [...text.matchAll(/<Content\s+Include="AxClass\\([^"\\]+)"/gi)].map(m => m[1]);
    return { file, model, classes };
}

/**
 * The package (folder of the custom metadata store) that holds a model: the package with Descriptor\<model>.xml,
 * else the name itself (a package is usually named after its model).
 */
export async function packageOf(store: string, model: string): Promise<string> {
    for (const pkg of await packageFolders(store)) {
        if (existsSync(path.join(store, pkg, 'Descriptor', `${model}.xml`))) {
            return pkg;
        }
    }
    return model;
}

/** The models in packages (the names of their descriptors), so the deploy state of each is updated. */
export async function modelsOf(packages: DeployPackage[]): Promise<string[]> {
    const models: string[] = [];
    for (const pkg of packages) {
        const descriptors = await fs.readdir(path.join(pkg.folder, 'Descriptor')).catch(() => [] as string[]);
        const names = descriptors.filter(f => f.toLowerCase().endsWith('.xml')).map(f => f.slice(0, -4));
        models.push(...names.length ? names : [pkg.name]);
    }
    return models;
}

/** The built packages to deploy: the requested models, else the project's model, else the only built package. */
export async function selectPackages(store: string, requested: string[], project: ProjectInfo | undefined): Promise<DeployPackage[]> {
    const built = await builtPackages(store);
    if (!built.length) {
        throw new CloudError('FAILED', `Nothing to deploy: no package in ${store} has been built yet.`, 'Build with xpp_build (fno-studio server) first.');
    }
    if (requested.length) {
        const packages: DeployPackage[] = [];
        for (const name of requested) {
            const pkg = (await packageOf(store, name)).toLowerCase();
            const found = built.find(p => p.name.toLowerCase() === pkg || p.name.toLowerCase() === name.toLowerCase());
            if (!found) {
                throw new CloudError('FAILED', `Package '${pkg}' (model '${name}') has not been built in ${store}. Built packages: ${built.map(b => b.name).join(', ')}.`,
                    `Build '${name}' with xpp_build first.`);
            }
            if (!packages.includes(found)) {
                packages.push(found);
            }
        }
        return packages;
    }
    if (project?.model) {
        const pkg = (await packageOf(store, project.model)).toLowerCase();
        const found = built.filter(p => p.name.toLowerCase() === pkg);
        if (!found.length) {
            throw new CloudError('FAILED', `Package '${pkg}' (model '${project.model}' of the project) has not been built yet.`, 'Build it with xpp_build first.');
        }
        return found;
    }
    if (built.length === 1) {
        return built;
    }
    throw invalid(`Several packages are built (${built.map(b => b.name).join(', ')}) and no X++ project is active: pass models.`);
}

/**
 * Built versus deployed per environment and package: built = the package assembly's time, deployed = the last deploy
 * from this machine through fno-cloud (deploy-state.json).
 */
export class DeployStates {
    constructor(private readonly file: string) {}

    private async read(): Promise<Record<string, { deployedAt?: number }>> {
        try {
            return JSON.parse(await fs.readFile(this.file, 'utf8'));
        } catch {
            return {};
        }
    }

    async deployed(environment: string, packages: string[], at = Date.now()): Promise<void> {
        const states = await this.read();
        for (const pkg of packages) {
            states[deployStateKey(environment, pkg)] = { deployedAt: at };
        }
        await fs.mkdir(path.dirname(this.file), { recursive: true });
        await fs.writeFile(this.file, JSON.stringify(states, null, 2), 'utf8');
    }

    /** One line for a package built after its last deploy from this machine; undefined when it is current or unknown. */
    async staleMessage(environment: string, store: string, pkg: string): Promise<string | undefined> {
        const dll = path.join(store, pkg, 'bin', `Dynamics.AX.${pkg}.dll`);
        const builtAt = (await fs.stat(dll).catch(() => undefined))?.mtimeMs;
        const states = await this.read();
        return staleDeployMessage(pkg, deployStaleness({ builtAt, deployedAt: states[deployStateKey(environment, pkg)]?.deployedAt }));
    }
}

/**
 * Defence in depth before the server's own SELECT-only, rolled-back execution: one SELECT (or WITH … SELECT) and no
 * statement or function that writes, executes or reaches outside the database. Comments and string literals are
 * ignored. Returns why the text is refused, or undefined.
 */
export function refuseNonSelect(sql: string): string | undefined {
    const code = sql
        .replace(/--[^\n]*/g, ' ')
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/N?'(?:[^']|'')*'/g, "''")
        .replace(/\[[^\]]*\]/g, '[x]')
        .trim();
    if (!/^(select|with)\b/i.test(code)) {
        return 'only a SELECT (or WITH … SELECT) statement is allowed.';
    }
    if (/;\s*\S/.test(code)) {
        return 'only one statement is allowed.';
    }
    const word = /\b(insert|update|delete|merge|truncate|drop|alter|create|exec|execute|grant|revoke|deny|dbcc|backup|restore|shutdown|kill|bulk|openrowset|opendatasource|openquery|openxml|waitfor|reconfigure|into|xp_\w+|sp_\w+)\b/i.exec(code);
    return word ? `"${word[1]}" is not allowed: queries are read-only.` : undefined;
}
