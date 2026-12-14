import * as path from 'path';
import { DatabaseCredentials, isExpired } from '../../upstream/xpp-vscode/core/src/data/credentials';
import { ProtectedFile, Protector } from './dpapi';

/**
 * Just-in-time database credentials, one DPAPI-protected file per environment under %LOCALAPPDATA%\fno-studio\credentials.
 * They are used by fno-cloud's private server to connect and are never returned to the model or written to a log.
 */
export class CredentialVault {
    constructor(private readonly folder: string, private readonly protector: Protector) {}

    private file(environment: string): ProtectedFile {
        const safe = environment.toLowerCase().replace(/[^a-z0-9_-]/g, '_').slice(0, 80) || 'environment';
        return new ProtectedFile(path.join(this.folder, `${safe}.dat`), this.protector);
    }

    /** Valid credentials of an environment; expired ones are removed. */
    async get(environment: string): Promise<DatabaseCredentials | undefined> {
        const data = await this.file(environment).read();
        if (!data) {
            return undefined;
        }
        try {
            const credentials = JSON.parse(data.toString('utf8')) as DatabaseCredentials;
            if (isExpired(credentials)) {
                await this.forget(environment);
                return undefined;
            }
            return credentials;
        } catch {
            return undefined;
        }
    }

    async set(environment: string, credentials: DatabaseCredentials): Promise<void> {
        await this.file(environment).write(Buffer.from(JSON.stringify(credentials), 'utf8'));
    }

    async forget(environment: string): Promise<void> {
        await this.file(environment).remove();
    }
}
