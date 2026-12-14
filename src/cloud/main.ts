import * as path from 'path';
import { readFileSync } from 'fs';
import { ensureServer, loadManifest } from '../launcher/install';
import { AzureCli, azureCli, SignIn } from './auth';
import { CredentialVault } from './credentials';
import { DeployStates } from './devops';
import { Environments } from './environments';
import { redact } from './errors';
import { McpServer, Tool } from './mcp';
import { cloudOptions } from './options';
import { Operations } from './operations';
import { PrivateServer, ServerLaunch } from './serverProcess';
import { CloudServices, cloudTools } from './tools';

export * from './auth';
export * from './configure';
export * from './credentials';
export * from './devops';
export * from './environments';
export * from './errors';
export * from './mcp';
export * from './options';
export * from './operations';
export * from './serverProcess';
export * from './tools';

/** The plugin root (or the Claude Desktop bundle's root): the bundle lives in <root>/cloud. */
const pluginRoot = () => path.resolve(__dirname, '..');

const stderr = (line: string) => process.stderr.write(`[fno-cloud] ${redact(line)}\n`);

export const Instructions = `F&O Studio cloud tools (fno-cloud) for a Dynamics 365 Finance & Operations environment: sign-in, environments and \
their setup, deploy and database sync, SysTest runs and, when the user turned it on, read-only business data.
Rules:
- Sign-in is the user's own Azure CLI sign-in (az login in their terminal, completed in their browser). No tool signs in; never run az login \
yourself, never ask the user for a password, a code, a token or a connection string, and never suggest pasting one into the chat. fno_status shows \
the account and what F&O Studio resolved (configuration, project, rules, mode, server) and where each setting came from.
- Settings: on Claude Desktop (no plugin settings dialog) save the configuration, project, rules or metadata folders the user gives you with \
fno_configure; it never turns on changes or business data (allowChanges, allowData), which only the user does by editing the settings file. The \
metadata server picks up new settings when Claude Desktop restarts or a new session starts.
- Long operations (deploy, sync, tests, environment setup) return an operation id: poll fno_operation_status (it waits up to 60 s per call).
- Error results start with a code and end with NEXT: NO ENVIRONMENT, NOT SIGNED IN, NO DATABASE ACCESS, NOT AVAILABLE, BUSY, REFUSED, \
PREREQUISITES MISSING. Follow the NEXT line; never retry a BUSY environment blindly (xpp_environment_status first).
- Deploy, database sync, test runs and database credentials only on unified developer environments, never production; ask the user before \
each deploy, sync, test run, environment setup or credential request.
- Metadata (objects, code, labels, build) is the fno-studio server's job (xpp_* metadata tools), not this one's.`;

export interface CloudHostOptions {
    env?: NodeJS.ProcessEnv;
    cwd?: string;
    /** Replaces the Azure CLI (tests). */
    az?: AzureCli;
    /** Replaces how the private server is started (tests). */
    serverLaunch?: () => Promise<ServerLaunch>;
    overrides?: Partial<CloudServices>;
}

/** Builds fno-cloud's services from the plugin options (environment variables) and the user's profile folders. */
export function createServices(host: CloudHostOptions = {}): CloudServices & { problems: string[] } {
    const env = host.env ?? process.env;
    const cwd = host.cwd ?? process.cwd();
    const options = cloudOptions(env);
    const signIn = new SignIn(host.az ?? azureCli());
    const environments = host.overrides?.environments ?? new Environments({ root: options.root, env, cwd });
    const serverExe = host.overrides?.serverExe ?? (async () => (await ensureServer(loadManifest(path.join(pluginRoot(), 'server-manifest.json')), env, stderr)).exe);
    const configFile = async () => (await environments.activeConfig('The F&O Studio server')).configFile;
    const server = new PrivateServer(host.serverLaunch ?? (async () => ({ command: await serverExe() })), configFile, options.allowData, stderr);
    return {
        options,
        env,
        cwd,
        signIn,
        environments,
        operations: new Operations(path.join(options.root, 'operations.log'), stderr),
        vault: new CredentialVault(),
        server,
        deployStates: new DeployStates(path.join(options.root, 'deploy-state.json')),
        serverExe,
        problems: options.problems,
        ...host.overrides,
    };
}

/** The plugin's version (plugin.json), or the Claude Desktop bundle's (manifest.json). */
function version(): string {
    for (const file of [path.join(pluginRoot(), '.claude-plugin', 'plugin.json'), path.join(pluginRoot(), 'manifest.json')]) {
        try {
            return JSON.parse(readFileSync(file, 'utf8')).version ?? '0.0.0';
        } catch {
            // next
        }
    }
    return '0.0.0';
}

/** An MCP server over the given tools (tests drive it line by line). */
export function createMcpServer(tools: () => Tool[], write: (line: string) => void, log: (line: string) => void = stderr): McpServer {
    return new McpServer({ name: 'fno-cloud', version: version(), instructions: Instructions }, tools, write, log);
}

/** Runs fno-cloud on this process's stdio. */
export function serve(): void {
    const services = createServices();
    for (const problem of services.problems) {
        stderr(problem);
    }
    const tools = cloudTools(services);
    stderr(`started: ${tools.length} tools, business data ${services.options.allowData ? 'on' : 'off'}, sign-in: Azure CLI`);
    const mcp = createMcpServer(() => tools, line => process.stdout.write(line));
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk: string) => mcp.receive(chunk));
    process.stdin.on('end', () => {
        services.server.stop();
        process.exit(0);
    });
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] as const) {
        process.on(signal, () => {
            services.server.stop();
            process.exit(0);
        });
    }
}

if (require.main === module) {
    if (process.platform !== 'win32') {
        stderr(`fno-cloud needs Windows (this is ${process.platform}).`);
    }
    serve();
}
