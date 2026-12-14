import { DatabaseCredentials, isExpired } from '../../upstream/xpp-vscode/core/src/data/credentials';

/**
 * Just-in-time database credentials, kept in this fno-cloud process's memory only (never written to disk): after a
 * restart of the MCP server they must be requested again with xpp_request_database_credentials. They are used by
 * fno-cloud's private server to connect and are never returned to the model or written to a log.
 */
export class CredentialVault {
    private readonly byEnvironment = new Map<string, DatabaseCredentials>();

    /** Valid credentials of an environment; expired ones are dropped. */
    async get(environment: string): Promise<DatabaseCredentials | undefined> {
        const key = environment.toLowerCase();
        const credentials = this.byEnvironment.get(key);
        if (credentials && isExpired(credentials)) {
            this.byEnvironment.delete(key);
            return undefined;
        }
        return credentials;
    }

    async set(environment: string, credentials: DatabaseCredentials): Promise<void> {
        this.byEnvironment.set(environment.toLowerCase(), credentials);
    }

    async forget(environment: string): Promise<void> {
        this.byEnvironment.delete(environment.toLowerCase());
    }
}
