import { execFile } from 'child_process';
import { existsSync, promises as fs } from 'fs';
import * as path from 'path';
import { Dataverse, resolveDataverseUrl, validateDataverseUrl } from '../../upstream/xpp-vscode/core/src/dataverse';
import { DbSync, deployPackages, syncDatabase } from '../../upstream/xpp-vscode/core/src/deploy';
import { DataClient, DatabaseTarget, readOnlyQuery } from '../../upstream/xpp-vscode/core/src/data/client';
import { DatabaseCredentials, publicAddress, requestSqlCredentials, SqlRole } from '../../upstream/xpp-vscode/core/src/data/credentials';
import { MaxReconcileChecks, reconcileMeasures, ReconcileCheck } from '../../upstream/xpp-vscode/core/src/analytics/reconcile';
import { listConfigurations, readRegistryValue, ConfigurationsKey, XppEnvironment } from '../../upstream/xpp-vscode/core/src/environment/discovery';
import { checkPrerequisites, PrerequisiteStatus, SetupFreeBytes } from '../../upstream/xpp-vscode/core/src/environment/prerequisites';
import { runUdeSetup, UdeSetupOptions } from '../../upstream/xpp-vscode/core/src/environment/setup';
import { EnvironmentStatus, formatEnvironmentStatus, readEnvironmentStatus } from '../../upstream/xpp-vscode/core/src/environment/status';
import { checkUdeConnection, readUdeEnvironment } from '../../upstream/xpp-vscode/core/src/environment/ude';
import { NoTestsFound, runTests, TestRunResult } from '../../upstream/xpp-vscode/core/src/tests';
import { pluginOptions, resolveProject } from '../launcher/discovery';
import { isDesktopHost } from '../shared/mode';
import { GlobalDiscovery, SignIn } from './auth';
import { CredentialVault } from './credentials';
import { DeployStates, modelsOf, packageOf, readProject, refuseNonSelect, selectPackages } from './devops';
import { ActiveEnvironment, Environments } from './environments';
import { CloudError, invalid, Next, notSignedIn } from './errors';
import { CallContext, Tool } from './mcp';
import { CloudOptions } from './options';
import { Operation, Operations } from './operations';
import { PrivateServer } from './serverProcess';

/** Everything the tools use; tests replace the parts that reach the network, the registry or a process. */
export interface CloudServices {
    options: CloudOptions;
    env: NodeJS.ProcessEnv;
    cwd: string;
    signIn: SignIn;
    environments: Environments;
    operations: Operations;
    vault: CredentialVault;
    server: PrivateServer;
    deployStates: DeployStates;
    /** XppVsCode.Server.exe (resolved like the launcher: XPP_SERVER_EXE, cache, verified download). */
    serverExe(): Promise<string>;
    publicAddress?: () => Promise<string | undefined>;
    setup?: (dataverseUrl: string, options: UdeSetupOptions) => Promise<string>;
    prerequisites?: (serverExe: string, requiredFreeBytes: number) => Promise<PrerequisiteStatus[]>;
    registry?: Registry;
    /** How long a starting tool waits for its operation before returning the operation id (ms); 5 s by default. */
    startWaitMs?: number;
    /** How long xpp_sign_in waits for the browser sign-in before returning the operation id (s); 50 by default. */
    signInWaitSeconds?: number;
    /** Poll interval of deploy/sync/test jobs (tests use a short one). */
    pollIntervalMs?: number;
}

/** Visual Studio's active configuration (HKCU …\Development\Configurations). */
export interface Registry {
    read(name: string): Promise<string | undefined>;
    write(name: string, value: string): Promise<void>;
    remove(name: string): Promise<void>;
}

export const systemRegistry: Registry = {
    read: readRegistryValue,
    write: (name, value) => reg(['add', ConfigurationsKey, '/v', name, '/t', 'REG_SZ', '/d', value, '/f']),
    remove: name => reg(['delete', ConfigurationsKey, '/v', name, '/f']),
};

function reg(args: string[]): Promise<void> {
    return new Promise((resolve, reject) => execFile('reg', args, { windowsHide: true }, err => err ? reject(err) : resolve()));
}

const DataTools = new Set(['xpp_request_database_credentials', 'xpp_query_data', 'xpp_reconcile_data']);
const NoDatabaseAccess = 'NO DATABASE ACCESS: the environment\'s database needs temporary credentials.\nNEXT: ' + Next.credentials;
const DevelopmentType = 'onlinedev';

/** The fno-cloud tools; the data tools only when the plugin option allowData is on. */
export function cloudTools(services: CloudServices): Tool[] {
    const all = buildTools(services);
    return services.options.allowData ? all : all.filter(t => !DataTools.has(t.name));
}

function str(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function buildTools(s: CloudServices): Tool[] {
    const { operations, environments, signIn } = s;

    /** The active environment, or the error code that says why there is none. */
    const active = (what: string) => environments.active(what);

    /** A Dataverse client for a unified environment with a silent token, else NOT SIGNED IN. */
    const dataverse = async (url: string): Promise<Dataverse> => {
        const token = await signIn.getToken(url, { interactive: false });
        if (!token) {
            throw notSignedIn(url);
        }
        return new Dataverse(url, `${url}/api/data/v9.2`, token);
    };

    /** Status of a development environment; production and sandboxes are refused for changes. */
    const developmentStatus = async (dv: Dataverse, what: string, signal: AbortSignal): Promise<EnvironmentStatus> => {
        const status = await readEnvironmentStatus(dv, signal);
        if ((status.deploymentType ?? '').toLowerCase() !== DevelopmentType) {
            throw new CloudError('REFUSED', `${what} runs only on unified developer environments (OnlineDev); ${dv.url} is ${status.deploymentType ?? 'of unknown type'}. Nothing was done.`,
                'Tell the user. F&O Studio never deploys, syncs, runs tests or requests database credentials on production or sandbox environments.');
        }
        return status;
    };

    const ensureReady = (status: EnvironmentStatus, what: string) => {
        if (!status.ready) {
            throw new CloudError('BUSY', `The environment can't start the ${what} now.\n${formatEnvironmentStatus(status)}`, Next.status);
        }
    };

    const ensureIdle = (environment: string) => {
        const running = operations.runningOn(environment);
        if (running) {
            throw new CloudError('BUSY', `${running.title} (operation ${running.id}) runs on ${environment}.`,
                `Call fno_operation_status with operationId ${running.id}; never start another deploy, sync or test run meanwhile.`);
        }
    };

    /** Starts an operation and waits briefly, so quick failures come back at once; else the running state. */
    const startAndWait = async (kind: string, title: string, environment: string | undefined, work: (c: import('./operations').OperationContext) => Promise<string>,
        context: CallContext, waitMs = s.startWaitMs ?? 5000): Promise<string> => {
        const op = operations.start(kind, title, environment, work);
        await operations.wait(op.id, waitMs / 1000, context.progress, context.signal);
        return finish(op);
    };

    const finish = (op: Operation): string => {
        if (op.state === 'failed' || op.state === 'cancelled') {
            // The operation's own result already carries the error code (NOT SIGNED IN, BUSY, FAILED…).
            throw new ResultError(operations.format(op));
        }
        return operations.format(op);
    };

    const project = async (): Promise<ReturnType<typeof readProject>> => {
        try {
            return await readProject(resolveProject(pluginOptions(s.env), { env: s.env, cwd: s.cwd, desktop: isDesktopHost(s.env) })?.file);
        } catch {
            return undefined;
        }
    };

    /** The database of the active environment: local AxDB (Windows authentication) or stored JIT credentials. */
    const databaseTarget = async (): Promise<DatabaseTarget | undefined> => {
        const { env } = await active('Querying business data');
        if (env.local) {
            return { environment: env.name, server: env.databaseServer || 'localhost', database: env.businessDatabaseName || 'AxDB', cloud: false };
        }
        const credentials = await s.vault.get(env.name);
        return credentials && { environment: env.name, server: credentials.server, database: credentials.database, cloud: true, credentials };
    };

    const dataClient = () => new DataClient(s.server, async target => {
        if (target.cloud) {
            await s.vault.forget(target.environment);
        }
    });

    const tools: Tool[] = [
        {
            name: 'xpp_sign_in',
            title: 'Sign in (browser)',
            description: 'Signs the user in to Microsoft Entra ID for the D365FO environment (Dataverse) in the system BROWSER: opens a sign-in '
                + 'window that the user completes there. Call it when another fno-cloud tool answers NOT SIGNED IN, or when the user asks to sign in. '
                + 'Never ask the user for a password, a code or a token in the chat. Returns the signed-in account (never a token); when the user '
                + 'is still signing in after ~50 s it returns an operation id: call fno_operation_status with it. Afterwards tokens refresh silently. '
                + 'Needs the plugin option clientId (an app registration); without it, an Azure CLI sign-in the user made on their own is used.',
            inputSchema: {
                type: 'object',
                properties: { environmentUrl: { type: 'string', description: 'Dataverse (https://org.crm.dynamics.com) or F&O URL to sign in to. Default: the active environment, else Dataverse discovery.' } },
                additionalProperties: false,
            },
            annotations: { readOnlyHint: false, openWorldHint: true },
            run: async (args, context) => {
                let resource = str(args.environmentUrl);
                if (resource) {
                    const problem = validateDataverseUrl(resource);
                    if (problem) throw invalid(problem);
                    resource = await resolveDataverseUrl(resource);
                } else {
                    resource = (await active('Sign-in').catch(() => undefined))?.dataverseUrl ?? GlobalDiscovery;
                }
                const running = operations.list().find(o => o.kind === 'sign-in' && o.state === 'running');
                if (running) {
                    await operations.wait(running.id, s.signInWaitSeconds ?? 50, context.progress, context.signal);
                    return finish(running);
                }
                const account = await signIn.account();
                if (account && await signIn.getToken(resource, { interactive: false })) {
                    return `SIGNED IN: ${account.username} (${account.source}) for ${resource}.`;
                }
                if (!signIn.browserSignInAvailable) {
                    const viaCli = await signIn.signInInteractive(resource);
                    if (await signIn.getToken(resource, { interactive: false })) {
                        return `SIGNED IN: ${viaCli.username} (${viaCli.source}) for ${resource}.`;
                    }
                    throw new CloudError('NOT SIGNED IN', `Azure CLI is signed in as ${viaCli.username} but returns no token for ${resource} (another tenant, or the sign-in expired).`,
                        'Ask the user to set the plugin option "clientId" for the browser sign-in, or to refresh their Azure CLI sign-in themselves. Never ask for credentials in the chat.');
                }
                return startAndWait('sign-in', `Browser sign-in for ${resource}`, undefined, async ({ progress }) => {
                    progress.report('A sign-in window opened in the browser; complete the sign-in there.');
                    const result = await signIn.signInInteractive(resource);
                    return `SIGNED IN: ${result.username} (${result.source}) for ${resource}.`;
                }, context, (s.signInWaitSeconds ?? 50) * 1000);
            },
        },
        {
            name: 'xpp_sign_out',
            title: 'Sign out',
            description: 'Signs out of F&O Studio for Claude: removes the plugin\'s cached sign-in (tokens). Database credentials stay until they expire; Azure CLI\'s own sign-in is the user\'s and is not changed.',
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
            annotations: { readOnlyHint: false, destructiveHint: false },
            run: async () => signIn.signOut(),
        },
        {
            name: 'xpp_environments',
            title: 'List environments',
            description: 'Lists the D365FO environments F&O Studio can work with on this machine: the active one (and why), the environments '
                + 'connected by the plugin, the metadata configurations in XPPConfig (shared with Visual Studio; V marks Visual Studio\'s active one), '
                + 'with type (unified developer environment or cloud-hosted/VHD) and application version. online=true also lists the Dataverse '
                + 'environments the signed-in user can open (to pick one for xpp_connect_environment). Read-only.',
            inputSchema: {
                type: 'object',
                properties: { online: { type: 'boolean', description: 'Also list the user\'s Dataverse environments (needs sign-in). Default false.' } },
                additionalProperties: false,
            },
            annotations: { readOnlyHint: true },
            run: async (args, context) => {
                const lines = await environments.describe();
                if (args.online === true) {
                    lines.push(...await onlineEnvironments(signIn, context.signal));
                }
                return lines.join('\n');
            },
        },
        {
            name: 'xpp_select_environment',
            title: 'Select environment',
            description: 'Makes an environment that is already set up on this machine the active one for the fno-cloud tools (by org name, '
                + 'configuration name or configuration file from xpp_environments). Does not change Visual Studio\'s active configuration. '
                + 'The fno-studio metadata server picks it up after the plugin\'s MCP servers restart (/mcp, reconnect). To set up a new environment use xpp_connect_environment.',
            inputSchema: {
                type: 'object',
                properties: { environment: { type: 'string', description: 'Org name, configuration name or configuration file.' } },
                required: ['environment'],
                additionalProperties: false,
            },
            run: async args => {
                const selected = await environments.select(String(args.environment));
                return `ACTIVE: ${selected.org} (${selected.configFile}). Restart the plugin's MCP servers (/mcp) so the fno-studio metadata server uses it too.`;
            },
        },
        {
            name: 'xpp_environment_status',
            title: 'Environment status',
            description: 'Read-only status of the active unified developer environment: READY or BUSY, its state (ExternalOrchestration while a '
                + 'deploy or sync holds it), type and versions, the deploy/sync operations running now (who started them, job status) and the last '
                + 'operations with their result, plus fno-cloud\'s own running operations and packages built after their last deploy. Call it before '
                + 'xpp_deploy or xpp_run_tests, and when one of them fails, instead of retrying blindly. Errors: NO ENVIRONMENT, NOT SIGNED IN, NOT AVAILABLE.',
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
            annotations: { readOnlyHint: true },
            run: async (_args, context) => {
                const a = await active('The environment status');
                const ours = operations.list().filter(o => o.state === 'running' && (!o.environment || o.environment === a.env.name));
                const tail = ours.length ? `\nfno-cloud operations running: ${ours.map(o => `${o.title} (${o.id})`).join('; ')}` : '';
                if (a.env.local) {
                    return `LOCAL: ${a.env.name} is a cloud-hosted or VHD environment (local AOS, database ${a.env.businessDatabaseName ?? 'AxDB'}); `
                        + `packages run from disk once built, there is no Dataverse status, deploy or cloud test run.${tail}`;
                }
                const dv = await dataverse(a.dataverseUrl!);
                const status = await readEnvironmentStatus(dv, context.signal);
                const stale = await staleLines(s, a);
                return `${formatEnvironmentStatus(status)}\nEnvironment: ${a.env.name}, Dataverse ${dv.url}.${tail}${stale}`;
            },
        },
        {
            name: 'xpp_connect_environment',
            title: 'Connect environment (UDE setup)',
            description: 'Sets this machine up for a unified developer environment (UDE), as Visual Studio\'s "Connect to Dataverse" does: checks '
                + 'the prerequisites (64-bit Windows, .NET Framework 4.8, SQL Server LocalDB, 16 GB free disk), downloads the environment\'s system '
                + 'metadata (PackagesLocalDirectory, several GB), the cross-reference database and the FinOps tools, restores the cross-references, '
                + 'links the runtime packages and writes the configuration, then makes it the active environment for F&O Studio. It does NOT change '
                + 'Visual Studio\'s active configuration unless makeVisualStudioActive=true. Takes 30+ minutes: returns an operation id, poll with '
                + 'fno_operation_status. checkOnly=true runs only the read-only checks (sign-in, environment type, download links). Ask the user '
                + 'before a full setup. Prerequisites that need administrator rights are reported (PREREQUISITES MISSING), never installed. Only '
                + 'unified developer environments (OnlineDev) are set up. Errors: NOT SIGNED IN (xpp_sign_in with this URL), REFUSED, BUSY.',
            inputSchema: {
                type: 'object',
                properties: {
                    environmentUrl: { type: 'string', description: 'Dataverse URL (https://org.crm.dynamics.com) or the F&O URL of the environment.' },
                    checkOnly: { type: 'boolean', description: 'Only the read-only checks; nothing is downloaded or written. Default false.' },
                    makeVisualStudioActive: { type: 'boolean', description: 'Also make it Visual Studio\'s active configuration (registry CurrentMetadataConfig). Default false.' },
                },
                required: ['environmentUrl'],
                additionalProperties: false,
            },
            annotations: { readOnlyHint: false, openWorldHint: true },
            run: async (args, context) => connectEnvironment(s, String(args.environmentUrl), args.checkOnly === true, args.makeVisualStudioActive === true, context,
                (kind, title, env, work) => startAndWait(kind, title, env, work, context)),
        },
        {
            name: 'xpp_deploy',
            title: 'Deploy packages',
            description: 'Deploys locally built custom D365FO package(s) and/or synchronizes the database on the active unified developer '
                + 'environment (UDE) through Dataverse, the way Visual Studio deploys (uploads the built package zip, then the environment applies '
                + 'it). Build with xpp_build (fno-studio server) first! Ask the user before deploying or syncing. models: custom model or package '
                + 'names (default: the project\'s model); dbSync: "Module" (default), "None" (code/report-only change) or "Full"; syncOnly=true runs '
                + 'the database sync without uploading (always a full sync). Takes minutes: returns an operation id, poll with fno_operation_status. '
                + 'Only on OnlineDev environments (production and sandboxes are refused). Errors: NO ENVIRONMENT, NOT SIGNED IN, BUSY (an operation '
                + 'runs: wait, never start another deploy or sync meanwhile), REFUSED, NOT AVAILABLE.',
            inputSchema: {
                type: 'object',
                properties: {
                    models: { type: 'array', items: { type: 'string' }, maxItems: 20, description: 'Custom model or package names. Default: the active project\'s model.' },
                    dbSync: { type: 'string', enum: ['Module', 'None', 'Full'], description: 'Database synchronization: Module (default), None or Full.' },
                    syncOnly: { type: 'boolean', description: 'Only synchronize the database (no upload).' },
                },
                additionalProperties: false,
            },
            annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
            run: async (args, context) => {
                const a = await active('Deploying');
                const sync = (str(args.dbSync) ?? 'Module') as DbSync;
                if (args.syncOnly === true && sync === 'None') {
                    throw invalid('syncOnly needs dbSync "Module" or "Full".');
                }
                if (a.env.local) {
                    return 'NOTHING TO DEPLOY: this is a cloud-hosted or VHD environment; packages run on the local AOS once built with xpp_build. '
                        + 'A database sync of the local AxDB needs administrator rights (SyncEngine): ask the user to run it from Visual Studio as administrator.';
                }
                ensureIdle(a.env.name);
                const dv = await dataverse(a.dataverseUrl!);
                ensureReady(await developmentStatus(dv, 'Deploy and database sync', context.signal), args.syncOnly ? 'database sync' : 'deployment');
                if (args.syncOnly === true) {
                    const requested = (args.models as string[] | undefined) ?? [];
                    return startAndWait('sync', `Database sync (Full) on ${a.env.name}`, a.env.name, async ({ log, progress, signal }) => {
                        const started = Date.now();
                        await syncDatabase(dv, sync === 'Full' ? 'Full' : 'Module', requested, { log, progress, signal, pollIntervalMs: s.pollIntervalMs });
                        return `DATABASE SYNC SUCCEEDED on ${dv.url} in ${Math.round((Date.now() - started) / 1000)} s.`;
                    }, context);
                }
                const packages = await selectPackages(a.env.modelStoreFolder, ((args.models as string[] | undefined) ?? []).map(m => m.trim()).filter(Boolean), await project());
                const names = packages.map(p => p.name).join(', ');
                return startAndWait('deploy', `Deploy of ${names} to ${a.env.name} (database sync ${sync})`, a.env.name, async ({ log, progress, signal }) => {
                    const started = Date.now();
                    await deployPackages(dv, packages, sync, { log, progress, signal, pollIntervalMs: s.pollIntervalMs });
                    await s.deployStates.deployed(a.env.name, packages.map(p => p.name));
                    const models = await modelsOf(packages);
                    return `DEPLOY SUCCEEDED: ${names} (models: ${models.join(', ')}) to ${dv.url} with database sync '${sync}' in ${Math.round((Date.now() - started) / 1000)} s.`;
                }, context);
            },
        },
        {
            name: 'xpp_run_tests',
            title: 'Run SysTest tests',
            description: 'Runs X++ unit tests (SysTestCase classes) on the active unified developer environment\'s cloud runtime, as Visual Studio\'s '
                + 'Test Explorer does, and returns pass/fail per test with assertion messages and infolog (failures first). Tests run against the '
                + 'code DEPLOYED to the environment: build (xpp_build) and deploy (xpp_deploy) first; a warning says when the build is newer. Without '
                + 'classes it runs every test class of the active project. Test classes extend SysTestCase; test methods are public and start with '
                + '"test" or carry [SysTestMethod]. Tests may create data on the environment: ask the user first. Returns an operation id when it takes '
                + 'longer than a few seconds (poll with fno_operation_status). Only on OnlineDev environments. Errors: NO ENVIRONMENT, NOT SIGNED IN, BUSY, REFUSED, NOT AVAILABLE.',
            inputSchema: {
                type: 'object',
                properties: {
                    classes: { type: 'array', items: { type: 'string' }, maxItems: 50, description: 'Test class names. Default: all test classes of the active project.' },
                    methods: { type: 'array', items: { type: 'string' }, maxItems: 100, description: 'Only these test methods of the classes.' },
                    model: { type: 'string', description: 'Model whose package holds the tests. Default: the active project\'s model.' },
                    timeoutMinutes: { type: 'number', description: 'How long to wait for results on the environment. Default 30.' },
                },
                additionalProperties: false,
            },
            annotations: { readOnlyHint: false, openWorldHint: true },
            run: async (args, context) => {
                const a = await active('Running tests');
                if (a.env.local) {
                    throw new CloudError('REFUSED', 'Tests run through Dataverse, which only unified developer environments have.',
                        'On a cloud-hosted or VHD environment, ask the user to run them from Visual Studio on the VM.');
                }
                ensureIdle(a.env.name);
                const info = await project();
                const model = str(args.model) ?? info?.model;
                if (!model) {
                    throw invalid('Pass "model" (the model whose package holds the tests): no X++ project is active.');
                }
                const classes = args.classes as string[] | undefined;
                if (!classes?.length && !info?.classes.length) {
                    throw invalid('Pass "classes": no X++ project with classes is active.');
                }
                const dv = await dataverse(a.dataverseUrl!);
                ensureReady(await developmentStatus(dv, 'A test run', context.signal), 'test run');
                const pkg = await packageOf(a.env.modelStoreFolder, model);
                const stale = await s.deployStates.staleMessage(a.env.name, a.env.modelStoreFolder, pkg);
                const timeoutMinutes = typeof args.timeoutMinutes === 'number' ? Math.max(1, Math.min(240, args.timeoutMinutes)) : undefined;
                const text = await startAndWait('tests', `Test run (${classes?.join(', ') ?? `project ${path.basename(info!.file)}`}) on ${a.env.name}`, a.env.name,
                    async ({ log, signal }) => {
                        const result = await runTests({ classes, methods: args.methods as string[] | undefined, timeoutMinutes }, {
                            reader: s.server,
                            dataverse: async () => dv,
                            model,
                            runtimeRoot: a.env.runtimePackagesDirectory ?? a.env.frameworkDirectory,
                            projectClasses: async () => info?.classes,
                            log,
                            signal,
                            pollIntervalMs: s.pollIntervalMs,
                        });
                        return summarizeRun(result, stale);
                    }, context);
                return text;
            },
        },
        {
            name: 'fno_operation_status',
            title: 'Operation status',
            description: 'Status of a long fno-cloud operation (deploy, database sync, test run, environment setup, browser sign-in) by the '
                + 'operationId another tool returned: waits until it ends or waitSeconds pass (at most 60), then returns RUNNING with the latest '
                + 'progress, or the result (SUCCEEDED / FAILED / CANCELLED). Call it again while it answers RUNNING. Without operationId it lists '
                + 'this session\'s operations. cancel=true stops waiting for the operation (an environment job that already started keeps running there).',
            inputSchema: {
                type: 'object',
                properties: {
                    operationId: { type: 'string', description: 'The id another fno-cloud tool returned.' },
                    waitSeconds: { type: 'number', description: 'Seconds to wait for the end, 0-60. Default 30.' },
                    cancel: { type: 'boolean', description: 'Stop the operation (its environment job, if started, continues).' },
                },
                additionalProperties: false,
            },
            annotations: { readOnlyHint: true },
            run: async (args, context) => {
                const id = str(args.operationId);
                if (!id) {
                    const list = operations.list().slice(0, 10);
                    return list.length ? list.map(o => `${o.id}  ${o.state.toUpperCase()}  ${o.title}${o.progress && o.state === 'running' ? `: ${o.progress}` : ''}`).join('\n')
                        : 'No operations in this session.';
                }
                if (args.cancel === true) {
                    operations.cancel(id);
                }
                const op = await operations.wait(id, typeof args.waitSeconds === 'number' ? args.waitSeconds : 30, context.progress, context.signal);
                return finish(op);
            },
        },
        {
            name: 'xpp_request_database_credentials',
            title: 'Request database credentials',
            description: 'Requests just-in-time SQL credentials for the business database (AxDB) of the active unified developer environment. '
                + 'Prerequisite of xpp_query_data and xpp_reconcile_data: call it when they answer NO DATABASE ACCESS. Ask the user first and give the '
                + 'reason in their words (recorded with the request). Access is allowed from this machine\'s public IPv4 address only; the credentials '
                + 'are kept DPAPI-protected on this machine until they expire (hours) and are NEVER shown. Role Reader; Writer only when the user '
                + 'explicitly asked to change data in SQL (role "Writer" and userRequestedWriter=true; queries stay read-only anyway). Only on OnlineDev '
                + 'environments. Not needed for cloud-hosted/VHD environments (local AxDB, Windows authentication).',
            inputSchema: {
                type: 'object',
                properties: {
                    reason: { type: 'string', maxLength: 500, description: 'Why access is needed, in a few words (recorded with the request).' },
                    role: { type: 'string', enum: ['Reader', 'Writer'], description: 'Reader (default) or Writer.' },
                    userRequestedWriter: { type: 'boolean', description: 'True only when the user explicitly asked for write access in this conversation.' },
                },
                required: ['reason'],
                additionalProperties: false,
            },
            annotations: { readOnlyHint: false, openWorldHint: true },
            run: async (args, context) => {
                const reason = String(args.reason).trim();
                if (reason.length < 5) {
                    throw invalid('Give the reason for the access in a few words (it is recorded with the request).');
                }
                const role: SqlRole = args.role === 'Writer' ? 'Writer' : 'Reader';
                if (role === 'Writer' && args.userRequestedWriter !== true) {
                    throw new CloudError('REFUSED', 'Writer access is requested only when the user explicitly asked to change data in SQL. Nothing was requested.',
                        'Use role Reader; ask the user if they really need Writer (SQL changes skip X++ business logic).');
                }
                const a = await active('Database credentials');
                if (a.env.local) {
                    return `NO CREDENTIALS NEEDED: ${a.env.name}'s database is on this machine and uses Windows authentication. Use xpp_query_data.`;
                }
                const dv = await dataverse(a.dataverseUrl!);
                await developmentStatus(dv, 'Requesting database credentials', context.signal);
                const addresses = await (s.publicAddress ?? publicAddress)();
                if (!addresses) {
                    throw new CloudError('FAILED', 'Could not find this machine\'s public IPv4 address (the database firewall allows only that address).', 'Check the network connection and try again.');
                }
                const credentials: DatabaseCredentials = await requestSqlCredentials(dv, { reason, addresses, role }, context.signal);
                await s.vault.set(a.env.name, credentials);
                return `DATABASE ACCESS GRANTED: ${credentials.role} on ${a.env.name}'s database${credentials.expiration ? ` until ${credentials.expiration}` : ''}, `
                    + 'from this machine\'s public address. The credentials are kept protected on this machine and are not shown. '
                    + 'Azure SQL can take a few minutes to activate them. xpp_query_data and xpp_reconcile_data can run now.';
            },
        },
        {
            name: 'xpp_query_data',
            title: 'Query business data (read-only)',
            description: 'Runs ONE read-only T-SQL SELECT (or WITH … SELECT) against the business database (AxDB) of the active environment and '
                + 'returns tab-separated rows. Use it to look at actual data while investigating behaviour. Rules: SELECT only (no INSERT/UPDATE/DELETE/'
                + 'EXEC/INTO; the batch is rolled back anyway); one statement; SQL names are the table and field names (e.g. CUSTTABLE.ACCOUNTNUM); filter '
                + 'per company with DATAAREAID = \'usmf\' (lower case); always add TOP or WHERE and select only the columns you need. Enum fields hold '
                + 'integers; RecId values come back as text. At most 500 rows. If it answers NO DATABASE ACCESS, call xpp_request_database_credentials first.',
            inputSchema: {
                type: 'object',
                properties: {
                    sql: { type: 'string', maxLength: 20000, description: 'One SELECT statement.' },
                    maxRows: { type: 'number', description: 'Rows to return, 1-500. Default 50.' },
                },
                required: ['sql'],
                additionalProperties: false,
            },
            annotations: { readOnlyHint: true },
            run: async (args, context) => {
                const sql = String(args.sql);
                const refused = refuseNonSelect(sql);
                if (refused) {
                    throw new CloudError('REFUSED', `Not run: ${refused}`, 'Rewrite it as one SELECT statement.');
                }
                const target = await databaseTarget();
                if (!target) {
                    throw new ResultError(NoDatabaseAccess);
                }
                const text = await readOnlyQuery(dataClient(), async () => target, { sql, maxRows: args.maxRows as number | undefined },
                    { noAccessMessage: NoDatabaseAccess, signal: context.signal });
                if (text.startsWith('QUERY FAILED')) {
                    throw new ResultError(text);
                }
                return text;
            },
        },
        {
            name: 'xpp_reconcile_data',
            title: 'Reconcile BI measures with AxDB',
            description: 'Compares BI / Power BI / Fabric measure values against authoritative read-only T-SQL SELECT queries on the active '
                + 'environment\'s AxDB, computes absolute and percentage variances, and diagnoses F&O-specific causes (missing DATAAREAID, 1:N join '
                + 'fan-out, AmountCur vs AmountMST, UTC cut-offs, ValidTimeState, Fabric Link IsDelete/duplicates). Every query runs SELECT-only and rolled '
                + `back; at most ${MaxReconcileChecks} checks. If it answers NO DATABASE ACCESS, call xpp_request_database_credentials first.`,
            inputSchema: {
                type: 'object',
                properties: {
                    checks: {
                        type: 'array',
                        maxItems: MaxReconcileChecks,
                        description: 'Reconciliation checks to run.',
                        items: {
                            type: 'object',
                            properties: {
                                name: { type: 'string', description: 'Measure or metric name.' },
                                fnoSql: { type: 'string', description: 'Read-only T-SQL SELECT returning one numeric aggregate from AxDB.' },
                                expectedValue: { type: 'number', description: 'Expected measure value from Power BI / Fabric / DAX.' },
                                toleranceAbs: { type: 'number', description: 'Absolute tolerance (default 0.01).' },
                                tolerancePct: { type: 'number', description: 'Relative tolerance as a fraction (0.001 = 0.1%).' },
                            },
                            required: ['name', 'fnoSql', 'expectedValue'],
                        },
                    },
                },
                required: ['checks'],
                additionalProperties: false,
            },
            annotations: { readOnlyHint: true },
            run: async (args, context) => {
                const checks = args.checks as ReconcileCheck[];
                for (const check of checks) {
                    const refused = refuseNonSelect(check.fnoSql);
                    if (refused) {
                        throw new CloudError('REFUSED', `Check "${check.name}" not run: ${refused}`, 'Every fnoSql must be one SELECT statement.');
                    }
                }
                const target = await databaseTarget();
                if (!target) {
                    throw new ResultError(NoDatabaseAccess);
                }
                const result = await reconcileMeasures(dataClient(), async () => target, checks, { noAccessMessage: NoDatabaseAccess, signal: context.signal });
                return `RECONCILIATION: ${result.passed} passed, ${result.failed} failed.\n${result.markdown}`;
            },
        },
    ];
    return tools;
}

/** An error result whose text is already complete (it carries its own code). */
export class ResultError extends CloudError {
    constructor(private readonly text: string) {
        super('FAILED', text);
    }

    override toText(): string {
        return this.text;
    }
}

/** Failures first, then the rest; at most 60 lines. */
export function summarizeRun(result: TestRunResult, stale?: string): string {
    if (result.summary === NoTestsFound) {
        return result.summary;
    }
    const [head, ...rest] = result.summary.split('\n');
    const blocks: string[][] = [];
    for (const line of rest) {
        if (/^ {2}\S/.test(line)) blocks.push([line]);
        else if (blocks.length) blocks[blocks.length - 1].push(line);
    }
    const failed = blocks.filter(b => !/^ {2}PASSED /.test(b[0]));
    const passed = blocks.filter(b => /^ {2}PASSED /.test(b[0]));
    const lines = [head, ...[...failed, ...passed].flat()];
    const cut = lines.length > 60 ? [...lines.slice(0, 60), `  … ${lines.length - 60} more lines`] : lines;
    const warning = stale ? `WARNING: ${stale} The tests ran against the deployed code; deploy with xpp_deploy and run them again to test the latest build.\n` : '';
    return warning + cut.join('\n');
}

async function staleLines(s: CloudServices, a: ActiveEnvironment): Promise<string> {
    const store = a.env.modelStoreFolder;
    if (!store || !existsSync(store)) {
        return '';
    }
    const info = await readProject(resolveProjectSafe(s));
    const pkgs = info?.model ? [await packageOf(store, info.model)] : [];
    const messages = (await Promise.all(pkgs.map(p => s.deployStates.staleMessage(a.env.name, store, p)))).filter(Boolean);
    return messages.length ? `\nNot deployed yet: ${messages.join(' ')}` : '';
}

function resolveProjectSafe(s: CloudServices): string | undefined {
    try {
        return resolveProject(pluginOptions(s.env), { env: s.env, cwd: s.cwd, desktop: isDesktopHost(s.env) })?.file;
    } catch {
        return undefined;
    }
}

/** The Dataverse environments of the signed-in user (global discovery), at most 30. */
async function onlineEnvironments(signIn: SignIn, signal: AbortSignal): Promise<string[]> {
    const token = await signIn.getToken(GlobalDiscovery, { interactive: false });
    if (!token) {
        return ['Online: not signed in (xpp_sign_in lists them after the browser sign-in).'];
    }
    const dv = new Dataverse(GlobalDiscovery, `${GlobalDiscovery}/api/discovery/v2.0`, token);
    const found = await dv.json('GET', 'Instances?$select=FriendlyName,Url,UniqueName,Version,State', undefined, {}, signal);
    const instances: any[] = found?.value ?? [];
    const lines = [`Online (Dataverse environments you can open, ${instances.length}):`];
    for (const i of instances.slice(0, 30)) {
        lines.push(`  ${i.FriendlyName ?? i.UniqueName}  ${i.Url}${i.Version ? `  Dataverse ${i.Version}` : ''}${i.State === 1 ? '  (disabled)' : ''}`);
    }
    if (instances.length > 30) {
        lines.push(`  … and ${instances.length - 30} more`);
    }
    lines.push('Only unified developer environments (with Finance and Operations) can be connected; xpp_connect_environment checkOnly=true tells.');
    return lines;
}

type Starter = (kind: string, title: string, environment: string | undefined, work: (c: import('./operations').OperationContext) => Promise<string>) => Promise<string>;

/** xpp_connect_environment: checks, then the UDE setup as an operation; the plugin's own configuration, not the registry. */
async function connectEnvironment(s: CloudServices, input: string, checkOnly: boolean, makeVisualStudioActive: boolean, context: CallContext, start: Starter): Promise<string> {
    const problem = validateDataverseUrl(input);
    if (problem) {
        throw invalid(problem);
    }
    const url = await resolveDataverseUrl(input);
    const org = new URL(url).hostname.split('.')[0].toLowerCase();
    const token = await s.signIn.getToken(url, { interactive: false });
    if (!token) {
        throw new CloudError('NOT SIGNED IN', `No sign-in for ${url}.`, `Call xpp_sign_in with environmentUrl ${url}; the user completes it in the browser. Then run this again.`);
    }
    if (checkOnly) {
        const lines: string[] = [];
        const ok = await checkUdeConnection(url, s.signIn, { line: l => lines.push(l) });
        return `${ok ? 'CHECK PASSED' : 'NOT A UNIFIED DEVELOPER ENVIRONMENT'}: ${url}\n${lines.join('\n')}`;
    }
    s.environments.requireEnvironmentMode('Connecting an environment');
    const environment = await readUdeEnvironment(url, token);
    if ((environment.deploymentType ?? '').toLowerCase() !== DevelopmentType || !environment.applicationVersion) {
        throw new CloudError('REFUSED', `${url} is ${environment.deploymentType ?? 'of unknown type'}, not a unified developer environment (OnlineDev). Nothing was set up.`,
            'Only unified developer environments are set up on this machine. Check the URL with the user (xpp_environments online=true lists theirs).');
    }
    if (s.operations.runningOn(org)) {
        throw new CloudError('BUSY', `An operation runs on ${org}.`, 'Call fno_operation_status and wait for it to end.');
    }
    const serverExe = await s.serverExe();
    const existing = (await listConfigurations(org).catch(() => [])).length > 0;
    const prerequisites = await (s.prerequisites ?? ((exe, bytes) => checkPrerequisites({ serverExe: exe, requiredFreeBytes: bytes })))(serverExe, existing ? 0 : SetupFreeBytes);
    const missing = prerequisites.filter(p => !p.ok);
    if (missing.length) {
        const lines = missing.map(p => `  - ${p.label}: ${p.detail}${p.fix === 'install' ? ` (needs administrator rights: the user installs it${p.infoUrl ? `, ${p.infoUrl}` : ''})`
            : p.fix === 'start' ? ' (the user starts it: "sqllocaldb start MSSQLLocalDB" in their own terminal)' : ''}`);
        throw new CloudError('PREREQUISITES MISSING', `This machine is not ready for the environment setup:\n${lines.join('\n')}`,
            'Tell the user what to install or free; F&O Studio does not run installers or anything that needs administrator rights. Then call xpp_connect_environment again.');
    }
    const registry = s.registry ?? systemRegistry;
    const setup = s.setup ?? runUdeSetup;
    return start('connect', `Environment setup of ${org} (application ${environment.applicationVersion})`, org, async ({ progress, signal }) => {
        const before = { config: await registry.read('CurrentMetadataConfig'), framework: await registry.read('FrameworkDirectory') };
        const activeEnv = await s.environments.active('Environment setup').then(a => a.env as XppEnvironment).catch(() => undefined);
        let xppConfig: string;
        try {
            xppConfig = await setup(url, {
                tokens: s.signIn,
                serverExe,
                progress: { report: message => progress.report(message) },
                signal,
                activeEnvironment: async () => activeEnv,
            });
        } finally {
            if (!makeVisualStudioActive) {
                await restoreRegistry(registry, before);
            }
        }
        const json = JSON.parse((await fs.readFile(xppConfig, 'utf8')).replace(/^\uFEFF/, ''));
        if (makeVisualStudioActive) {
            await registry.write('CurrentMetadataConfig', xppConfig);
            await registry.write('FrameworkDirectory', json.FrameworkDirectory);
        }
        const configFile = path.join(s.environments.configsFolder, path.basename(xppConfig));
        await fs.mkdir(s.environments.configsFolder, { recursive: true });
        await fs.copyFile(xppConfig, configFile);
        await s.environments.remember({
            org, dataverseUrl: url, configFile, xppConfigFile: xppConfig, applicationVersion: environment.applicationVersion, connectedAt: new Date().toISOString(),
        });
        return `CONNECTED: ${org} (application ${environment.applicationVersion}) is the active environment for F&O Studio in Claude.\n`
            + `Configuration: ${configFile} (copy of ${xppConfig}). Metadata: ${json.FrameworkDirectory}. Custom models: ${json.ModelStoreFolder}.\n`
            + (makeVisualStudioActive ? 'Visual Studio\'s active configuration is now this one too.\n' : 'Visual Studio\'s active configuration was not changed.\n')
            + 'NEXT: restart the plugin\'s MCP servers (/mcp) so the fno-studio metadata server uses it.';
    });
}

/** Puts Visual Studio's active configuration back as it was before the setup (the setup may set it). */
async function restoreRegistry(registry: Registry, before: { config?: string; framework?: string }): Promise<void> {
    for (const [name, value] of [['CurrentMetadataConfig', before.config], ['FrameworkDirectory', before.framework]] as const) {
        const now = await registry.read(name).catch(() => undefined);
        if (now === value) {
            continue;
        }
        await (value === undefined ? registry.remove(name) : registry.write(name, value)).catch(() => undefined);
    }
}
