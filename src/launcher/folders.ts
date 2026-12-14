import { createHash } from 'crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'fs';
import * as path from 'path';
import { templateConfiguration } from '../../upstream/xpp-vscode/core/src/environment/config';
export { TemplateDefaults } from '../../upstream/xpp-vscode/core/src/environment/config';
import { LauncherError } from './log';

/**
 * Folders mode: the user names the metadata folders instead of a configuration. The launcher writes an XPPConfig-format
 * file of its own (never in Microsoft's XPPConfig folder, never in the registry) and starts the server with it.
 */
export interface FoldersInput {
    /** PackagesLocalDirectory: Microsoft's packages and their bin folder (required). */
    packages: string;
    /** The custom metadata folder (ModelStoreFolder) with the team's own models; none = only standard metadata. */
    customFolder?: string;
    /** The cross-reference database; none = where-used and other cross-reference answers are unavailable. */
    xrefServer?: string;
    xrefDatabase?: string;
}

export const DefaultXrefServer = '(LocalDB)\\MSSQLLocalDB';
/** An assembly every PackagesLocalDirectory\bin carries; the server loads the D365FO assemblies from there. */
export const MetadataAssembly = 'Microsoft.Dynamics.AX.Metadata.dll';
export const DatabaseName = /^[A-Za-z0-9_.\-]{1,128}$/;
export const ServerName = /^[A-Za-z0-9_.\-\\,:() ]{1,256}$/;

const isDirectory = (dir: string) => {
    try {
        return statSync(dir).isDirectory();
    } catch {
        return false;
    }
};

/** Expands %NAME% environment references (Windows style), so options can say %LOCALAPPDATA%\...; unknown names stay as written. */
export function expandEnv(value: string, env: NodeJS.ProcessEnv = process.env): string {
    return value.replace(/%([A-Za-z_][A-Za-z0-9_()]*)%/g, (whole, name: string) => {
        const key = Object.keys(env).find(k => k.toLowerCase() === name.toLowerCase());
        return key && env[key] ? env[key] as string : whole;
    });
}

/**
 * Checks and normalizes the folders: absolute paths (relative ones against baseDir), a PackagesLocalDirectory with its
 * bin folder (the folder above it is accepted too, as a UDE download folder holds PackagesLocalDirectory), an existing
 * custom folder, and cross-reference names safe to pass on (database alone means LocalDB).
 */
export function checkFolders(input: FoldersInput, baseDir: string): FoldersInput {
    let packages = path.resolve(baseDir, expandEnv(input.packages));
    if (!existsSync(path.join(packages, 'bin', MetadataAssembly)) && existsSync(path.join(packages, 'PackagesLocalDirectory', 'bin', MetadataAssembly))) {
        packages = path.join(packages, 'PackagesLocalDirectory');
    }
    if (!isDirectory(packages)) {
        throw new LauncherError(`The PackagesLocalDirectory folder does not exist: ${packages}`, FoldersHint);
    }
    if (!existsSync(path.join(packages, 'bin', MetadataAssembly))) {
        throw new LauncherError(`${packages} is not a PackagesLocalDirectory: bin\\${MetadataAssembly} is missing.`, FoldersHint);
    }
    const customFolder = input.customFolder ? path.resolve(baseDir, expandEnv(input.customFolder)) : undefined;
    if (customFolder && !isDirectory(customFolder)) {
        throw new LauncherError(`The custom metadata folder does not exist: ${customFolder}`, FoldersHint);
    }
    const xrefDatabase = input.xrefDatabase?.trim() || undefined;
    let xrefServer = input.xrefServer?.trim() || undefined;
    if (xrefServer && !xrefDatabase) {
        throw new LauncherError('A cross-reference server needs the cross-reference database name too.', FoldersHint);
    }
    if (xrefDatabase && !DatabaseName.test(xrefDatabase)) {
        throw new LauncherError(`Not a database name: "${xrefDatabase}" (letters, digits, _ . - only).`, FoldersHint);
    }
    if (xrefDatabase) xrefServer ??= DefaultXrefServer;
    if (xrefServer && !ServerName.test(xrefServer)) {
        throw new LauncherError(`Not a SQL Server name: "${xrefServer}".`, FoldersHint);
    }
    return { packages, customFolder, xrefServer, xrefDatabase };
}

export const FoldersHint = 'Folders mode needs the PackagesLocalDirectory (the folder with bin\\ and Microsoft\'s packages, e.g. '
    + '%LOCALAPPDATA%\\Microsoft\\Dynamics365\\<version>\\PackagesLocalDirectory on a UDE or K:\\AosService\\PackagesLocalDirectory on a '
    + 'cloud-hosted environment); the custom metadata folder and the cross-reference database are optional.';

/** The application version when PackagesLocalDirectory sits in a UDE download folder named after it (...\10.0.2345.6\PackagesLocalDirectory). */
export function folderVersion(packages: string): string | undefined {
    const parent = path.basename(path.dirname(packages));
    return /^\d+(\.\d+){2,3}$/.test(parent) ? parent : undefined;
}

/** The configuration for checked folders: every Template_xppconfig.json member plus the folders. Deterministic (no dates). */
export async function foldersConfiguration(folders: FoldersInput): Promise<Record<string, unknown>> {
    const config: Record<string, unknown> = {
        ...await templateConfiguration(path.dirname(folders.packages)),
        Description: 'Folders configuration written by F&O Studio for Claude from the folders the user gave. Not registered for Visual Studio.',
        ReferencePackagesPaths: [folders.packages],
        FrameworkDirectory: folders.packages,
    };
    if (folders.customFolder) {
        config.ModelStoreFolder = folders.customFolder;
        config.DebugSourceFolder = folders.customFolder;
    }
    if (folders.xrefDatabase) {
        config.CrossReferencesDbServerName = folders.xrefServer;
        config.CrossReferencesDatabaseName = folders.xrefDatabase;
    }
    return config;
}

/** The file name for a set of folders: stable for the same folders, the application version in the XPPConfig name form. */
export function foldersConfigName(folders: FoldersInput): string {
    const key = JSON.stringify([folders.packages, folders.customFolder ?? '', folders.xrefServer ?? '', folders.xrefDatabase ?? ''].map(s => s.toLowerCase()));
    const hash = createHash('sha256').update(key).digest('hex').slice(0, 10);
    const version = folderVersion(folders.packages);
    return `folders-${hash}${version ? `___${version}` : ''}.json`;
}

/** Writes (or keeps, when unchanged) the configuration for the folders under configsFolder. Returns its path. */
export async function writeFoldersConfig(input: FoldersInput, configsFolder: string, baseDir: string): Promise<{ file: string; written: boolean }> {
    const folders = checkFolders(input, baseDir);
    const text = JSON.stringify(await foldersConfiguration(folders), null, 4) + '\n';
    const file = path.join(configsFolder, foldersConfigName(folders));
    let current: string | undefined;
    try {
        current = readFileSync(file, 'utf8');
    } catch {
        current = undefined;
    }
    if (current === text) {
        return { file, written: false };
    }
    mkdirSync(configsFolder, { recursive: true });
    const staging = `${file}.tmp-${process.pid}`;
    writeFileSync(staging, text, 'utf8');
    renameSync(staging, file);
    return { file, written: true };
}
