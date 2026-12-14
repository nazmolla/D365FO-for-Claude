import { mkdirSync, writeFileSync } from 'fs';
import * as path from 'path';
import { inflateRawSync } from 'zlib';
import { LauncherError } from './log';

/** Limits for an archive the launcher extracts; the server zip is a few MB. */
export interface ZipLimits {
    maxEntries: number;
    maxTotalBytes: number;
}

const DefaultLimits: ZipLimits = { maxEntries: 5000, maxTotalBytes: 512 * 1024 * 1024 };

export interface ZipEntry {
    name: string;
    directory: boolean;
    data: Buffer;
}

const CrcTable = (() => {
    const table = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) {
            c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        }
        table[n] = c;
    }
    return table;
})();

export function crc32(data: Buffer): number {
    let crc = -1;
    for (let i = 0; i < data.length; i++) {
        crc = CrcTable[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ -1) >>> 0;
}

/**
 * The relative path an entry extracts to, or an error: absolute paths, drive letters, `..` segments, alternate data
 * streams and control characters are refused (zip slip).
 */
export function safeEntryPath(name: string): string {
    const normalized = name.replace(/\\/g, '/');
    const segments = normalized.split('/').filter(s => s !== '' && s !== '.');
    if (!segments.length || normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized) || /[\u0000-\u001f:*?"<>|]/.test(normalized)
        || segments.some(s => s === '..' || /[. ]$/.test(s))) {
        throw new LauncherError(`Refused archive entry "${name}": it would extract outside the target folder.`);
    }
    return segments.join(path.sep);
}

/** Reads every entry of a zip archive (stored or deflated, no zip64, no encryption), checking sizes and CRC-32. */
export function readZip(zip: Buffer, limits: ZipLimits = DefaultLimits): ZipEntry[] {
    const eocd = findEndOfCentralDirectory(zip);
    const count = zip.readUInt16LE(eocd + 10);
    const cdSize = zip.readUInt32LE(eocd + 12);
    const cdOffset = zip.readUInt32LE(eocd + 16);
    if (count > limits.maxEntries) {
        throw new LauncherError(`Archive has ${count} entries (limit ${limits.maxEntries}).`);
    }
    if (cdOffset === 0xffffffff || cdOffset + cdSize > zip.length) {
        throw new LauncherError('Archive central directory is invalid or zip64 (not supported).');
    }
    const entries: ZipEntry[] = [];
    let total = 0;
    let p = cdOffset;
    for (let i = 0; i < count; i++) {
        if (p + 46 > zip.length || zip.readUInt32LE(p) !== 0x02014b50) {
            throw new LauncherError('Archive central directory is corrupt.');
        }
        const flags = zip.readUInt16LE(p + 8);
        const method = zip.readUInt16LE(p + 10);
        const crc = zip.readUInt32LE(p + 16);
        const compressedSize = zip.readUInt32LE(p + 20);
        const size = zip.readUInt32LE(p + 24);
        const nameLength = zip.readUInt16LE(p + 28);
        const extraLength = zip.readUInt16LE(p + 30);
        const commentLength = zip.readUInt16LE(p + 32);
        const externalAttributes = zip.readUInt32LE(p + 38);
        const localOffset = zip.readUInt32LE(p + 42);
        const name = zip.toString(flags & 0x800 ? 'utf8' : 'latin1', p + 46, p + 46 + nameLength);
        p += 46 + nameLength + extraLength + commentLength;

        safeEntryPath(name);
        if (flags & 0x1) {
            throw new LauncherError(`Archive entry "${name}" is encrypted.`);
        }
        if (((externalAttributes >>> 16) & 0o170000) === 0o120000) {
            throw new LauncherError(`Archive entry "${name}" is a symbolic link.`);
        }
        if (compressedSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) {
            throw new LauncherError(`Archive entry "${name}" needs zip64 (not supported).`);
        }
        total += size;
        if (total > limits.maxTotalBytes) {
            throw new LauncherError(`Archive expands to more than ${limits.maxTotalBytes} bytes.`);
        }
        const directory = name.endsWith('/') || name.endsWith('\\');
        if (localOffset + 30 > zip.length || zip.readUInt32LE(localOffset) !== 0x04034b50) {
            throw new LauncherError(`Archive entry "${name}" has no valid local header.`);
        }
        const start = localOffset + 30 + zip.readUInt16LE(localOffset + 26) + zip.readUInt16LE(localOffset + 28);
        if (start + compressedSize > zip.length) {
            throw new LauncherError(`Archive entry "${name}" is truncated.`);
        }
        const raw = zip.subarray(start, start + compressedSize);
        let data: Buffer;
        if (method === 0) {
            data = Buffer.from(raw);
        } else if (method === 8) {
            data = inflateRawSync(raw, { maxOutputLength: Math.max(size, 1) });
        } else {
            throw new LauncherError(`Archive entry "${name}" uses compression method ${method} (not supported).`);
        }
        if (data.length !== size || crc32(data) !== crc) {
            throw new LauncherError(`Archive entry "${name}" fails its size or CRC check.`);
        }
        entries.push({ name, directory, data });
    }
    return entries;
}

/** Extracts a zip archive into a folder; every entry path is checked before anything is written. */
export function extractZip(zip: Buffer, target: string, limits: ZipLimits = DefaultLimits): number {
    const entries = readZip(zip, limits);
    const root = path.resolve(target);
    const files = entries.map(e => {
        const file = path.resolve(root, safeEntryPath(e.name));
        if (!file.startsWith(root + path.sep)) {
            throw new LauncherError(`Refused archive entry "${e.name}": it would extract outside the target folder.`);
        }
        return { entry: e, file };
    });
    mkdirSync(root, { recursive: true });
    for (const { entry, file } of files) {
        if (entry.directory) {
            mkdirSync(file, { recursive: true });
        } else {
            mkdirSync(path.dirname(file), { recursive: true });
            writeFileSync(file, entry.data);
        }
    }
    return files.length;
}

function findEndOfCentralDirectory(zip: Buffer): number {
    for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i--) {
        if (zip.readUInt32LE(i) === 0x06054b50) {
            return i;
        }
    }
    throw new LauncherError('Not a zip archive (no end of central directory).');
}
