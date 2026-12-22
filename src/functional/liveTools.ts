import { CallContext, Tool } from '../cloud/mcp';
import { BrowserScenario, BrowserTests } from './browser';
import { ConfigurationChange, ConfigurationChanges } from './configuration';
import { functionalTools } from './tools';

export interface LiveFunctionalServices {
    browser: BrowserTests;
    target(signal: AbortSignal): Promise<string>;
    configuration(origin: string): ConfigurationChanges;
    runBrowser(id: string, origin: string, context: CallContext): Promise<string>;
    approvalCommand(id: string): string;
}

/** Separate opt-in surface. No model argument can approve a plan or choose a server URL. */
export function liveFunctionalTools(services: LiveFunctionalServices): Tool[] {
    const withApprovalCommand = (proposal: string): string => {
        const result = JSON.parse(proposal) as { planId: string } & Record<string, unknown>;
        return JSON.stringify({ ...result, approveInYourPowerShellTerminal: services.approvalCommand(result.planId) });
    };
    const draft = functionalTools().find(tool => tool.name === 'xpp_draft_playwright_test');
    if (!draft) throw new Error('Playwright draft schema is missing.');
    const steps = draft.inputSchema.properties.steps;
    const target = steps.items.properties.target;
    const idSchema = { type: 'object' as const, properties: { planId: { type: 'string', maxLength: 36 } },
        required: ['planId'], additionalProperties: false };
    const scalarRecord = { type: 'object', additionalProperties: { type: ['string', 'number', 'boolean'] } };
    return [
        {
            name: 'xpp_plan_configuration_change',
            description: 'Reads one company-scoped OData record and prepares an exact conditional before/after plan without changing F&O. '
                + 'Requires host-enabled functional actions, allowData, matching FNO_STUDIO_ERP_URL, ready OnlineDev, simple scalar fields and an ETag. '
                + 'A human must approve this exact plan in the local terminal. Plans expire after 30 minutes and are single-use; no MCP flag can approve.',
            inputSchema: { type: 'object', properties: {
                entity: { type: 'string', maxLength: 100 }, company: { type: 'string', maxLength: 4 },
                keys: scalarRecord, changes: scalarRecord,
            }, required: ['entity', 'company', 'keys', 'changes'], additionalProperties: false },
            annotations: { readOnlyHint: false, openWorldHint: true },
            run: async (args, context) => {
                const origin = await services.target(context.signal);
                return withApprovalCommand(await services.configuration(origin).propose({
                    entity: String(args.entity), company: String(args.company),
                    keys: args.keys as ConfigurationChange['keys'], changes: args.changes as ConfigurationChange['changes'],
                }, context.signal));
            },
        },
        {
            name: 'xpp_apply_configuration_change',
            description: 'Applies one exact host-approved configuration plan to the matching ready OnlineDev environment. Rechecks the record and ETag, '
                + 'consumes approval before PATCH, then reads back selected values. Never creates or deletes a record, uses wildcard If-Match, retries, '
                + 'or automatically rolls back. Timeouts can mean an unknown outcome: inspect the record before proposing another change. No production.',
            inputSchema: idSchema,
            annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
            run: async (args, context) => {
                const origin = await services.target(context.signal);
                return services.configuration(origin).apply(String(args.planId), context.signal);
            },
        },
        {
            name: 'xpp_plan_browser_test',
            description: 'Prepares a declarative browser scenario for human approval without opening a browser. Supply observed role, label or text locators, '
                + 'a visible company indicator, explicit menu item and business-result assertions. Synthetic fill/expected values must already exist as '
                + 'FNO_TEST_* host environment variables and are fingerprint-bound to this plan. No arbitrary script or browser profile. Requires ready OnlineDev.',
            inputSchema: { type: 'object', properties: {
                title: draft.inputSchema.properties.title, steps, companyIndicator: target,
                company: { type: 'string', maxLength: 4 }, menuItem: { type: 'string', maxLength: 100 },
            }, required: ['title', 'steps', 'companyIndicator', 'company', 'menuItem'], additionalProperties: false },
            annotations: { readOnlyHint: false, openWorldHint: true },
            run: async (args, context) => {
                const origin = await services.target(context.signal);
                return withApprovalCommand(await services.browser.propose(origin, {
                    title: String(args.title), company: String(args.company), menuItem: String(args.menuItem),
                    steps: args.steps as BrowserScenario['steps'], companyIndicator: args.companyIndicator as BrowserScenario['companyIndicator'],
                }));
            },
        },
        {
            name: 'xpp_run_browser_test',
            description: 'Runs one host-approved browser scenario in a fresh installed Microsoft Edge window on the matching ready OnlineDev environment. '
                + 'The user signs in manually. Checks origin and visible company before each approved step; returns assertion counts, not page contents. '
                + 'The entire operation has a four-minute deadline, including sign-in. '
                + 'No screenshots, traces, stored cookies, arbitrary scripts, implicit cleanup or automatic retries. Approval consumed before launch. '
                + 'Clicks and fill can change data immediately; approve every action and cleanup. Returns an operation ID for fno_operation_status.',
            inputSchema: idSchema,
            annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
            run: async (args, context) => services.runBrowser(String(args.planId), await services.target(context.signal), context),
        },
    ];
}
