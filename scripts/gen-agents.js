// Writes the plugin's agents and skills from F&O Studio's sources in upstream/xpp-vscode:
//   plugins/fno-studio/agents/<id>.md        Claude Code subagents, from scripts/agent-definitions.js
//   plugins/fno-studio/skills/fno-agents/     routing skill: which agent fits, the rules for changes
//   plugins/fno-studio/skills/xpp/            X++ skill: tools first, guide topics (from the server's core prompt)
// Usage: node scripts/gen-agents.js [--check]   (--check fails when a generated file is missing or out of date)
'use strict';
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const upstream = path.join(root, 'upstream', 'xpp-vscode');
const plugin = path.join(root, 'plugins', 'fno-studio');
const check = process.argv.includes('--check');

/**
 * @typedef {{ label: string, agent: string, prompt: string }} Handoff
 * @typedef {{ id: string, name: string, audience: string, description: string, hint: string, rules: string[], body: string, readOnly?: boolean, handoffs?: Handoff[] }} Agent
 */
/** @type {{ agents: Agent[], Rules: Record<string, string> }} */
const { agents, Rules } = require(path.join(upstream, 'scripts', 'agent-definitions.js'));
const upstreamVersion = JSON.parse(fs.readFileSync(path.join(upstream, 'package.json'), 'utf8')).version;
const serverTools = JSON.parse(fs.readFileSync(path.join(upstream, 'server', 'Resources', 'Tools.json'), 'utf8')).tools.map((/** @type {{ name: string }} */ t) => t.name);
const corePrompt = fs.readFileSync(path.join(upstream, 'server', 'Resources', 'XppCopilotSystemPrompt.txt'), 'utf8').replace(/\r\n/g, '\n');

const PluginName = 'fno-studio';
const ServerName = 'fno-studio';
const CloudServerName = 'fno-cloud';
const mcpTool = (/** @type {string} */ name) => `mcp__plugin_${PluginName}_${ServerName}__${name}`;
const cloudTool = (/** @type {string} */ name) => `mcp__plugin_${PluginName}_${CloudServerName}__${name}`;
// The fno-cloud server's tools, from the committed bundle (data tools included: they are listed when allowData is on).
/** @type {string[]} */
const cloudTools = require(path.join(plugin, 'cloud', 'cloud.js')).cloudTools({
    options: { allowData: true }, env: { FNO_STUDIO_ALLOW_FUNCTIONAL_CHANGES: 'true' },
}).map((/** @type {{ name: string }} */ t) => t.name);

// Every server tool is classified, so a new upstream tool needs a decision here before read-only agents get it.
const WriteTools = ['xpp_create_object', 'xpp_update_object', 'xpp_delete_object', 'xpp_apply_form_pattern', 'xpp_create_label',
    'xpp_create_model', 'xpp_import_task_recording', 'xpp_add_to_project', 'xpp_remove_from_project', 'xpp_build', 'xpp_package', 'xpp_set_report_design'];
const ReadTools = ['xpp_read_object', 'xpp_find_object', 'xpp_list_objects', 'xpp_list_model_objects', 'xpp_find_references',
    'xpp_find_examples', 'xpp_analyze_security', 'xpp_get_guide', 'xpp_find_message_source', 'xpp_search_code', 'xpp_get_model_info',
    'xpp_list_models', 'xpp_read_label', 'xpp_list_project_items', 'xpp_get_environment', 'xpp_search_docs', 'xpp_validate_object',
    'xpp_get_form_layout', 'xpp_select_project', 'xpp_diff_changes', 'xpp_check_best_practice', 'xpp_find_deprecations',
    'xpp_analyze_trace', 'xpp_analyze_performance', 'xpp_check_conformance', 'xpp_get_object_type_schema', 'xpp_get_tool_schema',
    'xpp_get_report_design', 'xpp_render_report', 'xpp_measure_image', 'xpp_compare_layout', 'xpp_describe_data_model',
    'xpp_generate_data_dictionary', 'xpp_plan_fabric_link', 'xpp_assess_bi_migration', 'xpp_generate_semantic_model',
    'xpp_draft_bi_security'];
// The plugin's own tools on the same server (the launcher answers them: src/launcher/studio): read-only agents don't get the ones that
// change metadata, nor xpp_checkpoint (it reverts an agent's changes).
/** @type {{ name: string, description: string, changes?: boolean }[]} */
const studioTools = require(path.join(plugin, 'launcher', 'launcher.js')).studio.studioTools();
const StudioWriteTools = studioTools.filter(t => t.changes || t.name === 'xpp_checkpoint').map(t => t.name);
// Claude Code's own tools that change files or run commands.
const BuiltInWriteTools = ['Write', 'Edit', 'NotebookEdit', 'Bash', 'PowerShell'];

// VS Code language model tools of the extension: in Claude Code they are tools of the plugin's fno-cloud server.
const CloudTools = { xppDeploy: 'xpp_deploy', xppRunTests: 'xpp_run_tests', xppQueryData: 'xpp_query_data', xppReconcileData: 'xpp_reconcile_data' };
// fno-cloud tools that change the environment or this machine's setup: read-only agents don't get them. Requesting
// Reader database credentials stays allowed (read-only agents query data with them).
const CloudWriteTools = ['xpp_deploy', 'xpp_run_tests', 'xpp_connect_environment', 'xpp_select_environment', 'fno_configure', 'xpp_application_versions',
    'xpp_plan_configuration_change', 'xpp_apply_configuration_change', 'xpp_plan_browser_test', 'xpp_run_browser_test'];
const CloudReadTools = ['fno_status', 'fno_erp_mcp_status', 'xpp_environments', 'xpp_environment_status', 'fno_operation_status', 'xpp_request_database_credentials',
    'xpp_query_data', 'xpp_reconcile_data', 'xpp_database_insights', 'xpp_explain_plan', 'xpp_forget_database_credentials',
    'xpp_list_odata_entities', 'xpp_read_odata_entity', 'fno_erp_find_entity_type', 'fno_erp_get_entity_metadata',
    'fno_erp_find_records', 'xpp_compare_setup', 'xpp_validate_migration_data', 'xpp_validate_migration_csv',
    'xpp_inspect_rsat_parameters', 'xpp_inspect_task_recording', 'xpp_draft_playwright_test',
    // Test packs: convert recordings and write a new local test pack folder; they never contact or change an environment.
    'xpp_recording_to_test_steps', 'xpp_generate_test_pack', 'xpp_read_test_pack'];

const problems = [];
const byId = new Map(agents.map(a => [a.id, a]));
for (const t of serverTools) {
    if (!WriteTools.includes(t) && !ReadTools.includes(t)) problems.push(`server tool ${t} is not classified as read or write in scripts/gen-agents.js`);
}
for (const t of studioTools) {
    if (serverTools.includes(t.name)) problems.push(`studio tool ${t.name} has the name of a server tool`);
}
for (const t of [...WriteTools, ...ReadTools]) {
    if (!serverTools.includes(t)) problems.push(`${t} (scripts/gen-agents.js) is not a server tool`);
}
for (const t of cloudTools) {
    if (!CloudWriteTools.includes(t) && !CloudReadTools.includes(t)) problems.push(`fno-cloud tool ${t} is not classified as read or write in scripts/gen-agents.js`);
}
for (const t of [...CloudWriteTools, ...CloudReadTools, ...Object.values(CloudTools)]) {
    if (!cloudTools.includes(t)) problems.push(`${t} (scripts/gen-agents.js) is not an fno-cloud tool`);
}
for (const a of agents) {
    if (!/^[a-z][a-z0-9-]*$/.test(a.id)) problems.push(`${a.id}: agent id is not kebab-case`);
    if (!!a.readOnly !== a.rules.includes('readOnly')) problems.push(`${a.id}: readOnly flag and rules disagree`);
    for (const r of a.rules) if (!Rules[r]) problems.push(`${a.id}: unknown rule ${r}`);
    for (const h of a.handoffs ?? []) if (!byId.has(h.agent)) problems.push(`${a.id}: handoff to unknown agent ${h.agent}`);
}

/**
 * Agent text for Claude Code: the extension's VS Code tool names become the plugin's, VS Code-only steps go.
 * @param {string} text @param {string} where
 */
function forClaude(text, where) {
    let out = text.replace(/`xppReconcileData` \(`xpp_reconcile_data`\)/g, '`xpp_reconcile_data`')
        .replace(/ ?[^.\n]*`xppOpenElement`[^.\n]*\./g, '');
    for (const [vscode, claude] of Object.entries(CloudTools)) out = out.split('`' + vscode + '`').join('`' + claude + '`');
    const left = out.match(/\bxpp[A-Z]\w*/g);
    if (left) problems.push(`${where}: VS Code tool name(s) without a Claude Code mapping: ${[...new Set(left)].join(', ')}`);
    return out;
}

const q = (/** @type {string} */ s) => JSON.stringify(s);
const generated = `<!-- Generated by scripts/gen-agents.js from upstream/xpp-vscode (v${upstreamVersion}); edit the source there. -->`;
const cloudNote = '`xpp_deploy`, `xpp_run_tests`, `xpp_query_data` and `xpp_reconcile_data` are tools of the plugin\'s `fno-cloud` server '
    + '(`' + cloudTool('*') + '`). Long ones return an operation id: poll `fno_operation_status`. Follow the code and NEXT line of an error '
    + '(NOT SIGNED IN: the user runs `az login` in their own terminal, never run it yourself and never ask for credentials in the chat; NO DATABASE ACCESS: `xpp_request_database_credentials`; '
    + 'BUSY: wait). The data tools are listed only when the user turned on the plugin option allowData; if they are missing, say so.';

/** @param {Agent} a */
function agentFile(a) {
    const description = `${a.description} Give it: ${a.hint.charAt(0).toLowerCase()}${a.hint.slice(1)}.`;
    const head = ['---', `name: ${a.id}`, `description: ${q(description)}`, 'model: inherit'];
    if (a.readOnly) head.push(`disallowedTools: ${[...BuiltInWriteTools, ...WriteTools.map(mcpTool), ...StudioWriteTools.map(mcpTool), ...CloudWriteTools.map(cloudTool)].join(', ')}`);
    head.push('---');
    const body = forClaude(a.body, a.id);
    const rules = a.rules.map(r => '- ' + forClaude(Rules[r], `rule ${r}`)).join('\n');
    const usesCloud = Object.values(CloudTools).some(t => (body + rules).includes('`' + t + '`'));
    const handoffs = a.handoffs ?? [];
    const next = handoffs.length
        ? handoffs.map(h => `- ${h.label}: when this step is done, suggest the **${byId.get(h.agent)?.name}** agent (\`${PluginName}:${h.agent}\`).`).join('\n')
        : '- When the task is done, say which F&O agent fits the next step, if any.';
    return `${head.join('\n')}
${generated}

${body}

## Rules
${rules}
${usesCloud ? `\n## Environment tools\n${cloudNote}\n` : ''}
## Next steps
${next}
`;
}

function routingSkill() {
    const rows = agents.map(a => `| \`${PluginName}:${a.id}\` | ${a.name} | ${a.audience} | ${a.description} |`).join('\n');
    return `---
name: fno-agents
description: "Dynamics 365 Finance & Operations (D365FO, F&O, X++) requests: which F&O Studio agent fits the task, and the rules for changes."
---
${generated}

# F&O Studio agents

The F&O Studio plugin adds subagents for Dynamics 365 Finance & Operations work. When the request is about D365FO:

- If one agent clearly fits, say which one in one line and offer to run it.
- If a self-contained part of the task clearly fits an agent (for example a review after a change, or triage of a pasted
  error), you may run that agent as a subagent and use its result. Don't do this for small questions you can answer directly.
- Agents started this way follow the same rules: ${Rules.changes}
- Read-only agents can't change files, metadata or run commands; they recommend the change and name the agent that makes it.

| Agent | Name | For | Use it to |
|---|---|---|---|
${rows}
`;
}

/** The guide topics of the server's core prompt (the section that starts with "GUIDE"), as the skill lists them. */
function guideTopics() {
    const match = /^GUIDE\b[\s\S]*?Topics:\n([\s\S]*?)\n\s*\n/m.exec(corePrompt);
    if (!match) {
        problems.push('XppCopilotSystemPrompt.txt has no GUIDE section with topics');
        return [];
    }
    return match[1].split('\n').map(l => l.trim()).filter(Boolean).map(l => {
        const [topic, ...rest] = l.split(/\s{2,}/);
        const names = topic.split(/\s*\|\s*/).map(t => `\`${t}\``).join(', ');
        return rest.length ? `- ${names}: ${rest.join(' ')}` : `- ${names}`;
    });
}

/**
 * The X++ skill. host "code": the Claude Code plugin; "desktop": the skill uploaded to Claude Desktop next to the .mcpb extension.
 * @param {'code' | 'desktop'} host
 */
function xppSkill(host) {
    const topics = guideTopics();
    const desktop = host === 'desktop';
    const server = desktop
        ? 'The F&O Studio extension\'s MCP server (its `xpp_*` tools)'
        : `The plugin's \`fno-studio\` MCP server (\`${mcpTool('xpp_*')}\`)`;
    const enable = desktop
        ? 'Claude Desktop: Settings > Extensions > F&O Studio > **Allow changes**'
        : 'Claude Code: the plugin option `allowChanges` (`/config`, F&O Studio, or `/plugin` > F&O Studio > configure); the Claude Desktop app, '
            + 'which has no plugin options dialog: `"allowChanges": true` in `%LOCALAPPDATA%\\fno-studio\\settings.json`, edited by the user, never by you';
    return `---
name: xpp
description: "Dynamics 365 Finance & Operations (D365FO, F&O, X++) with the F&O Studio tools: use for how a standard process, table, form, menu item or security role works, licenses, where data comes from, tests, and any D365FO metadata, X++ code, label, model, report, build or best-practice task."
---
${generated}

# X++ with F&O Studio

${server} works on the D365FO metadata through the MetaModel API,
the API Visual Studio uses. Its instructions (sent when it starts) take precedence for X++ work; this skill is the short form.

## Rules
- **Tools first.** Use the \`xpp_*\` tools for all metadata work: find, read, create, update, delete, labels, build.
- **Never read, grep, list, write or edit metadata XML or label files**, with file tools or the terminal. \`xpp_read_object\`
  returns everything the XML holds, \`xpp_find_references\` answers where-used, \`xpp_read_label\` reads labels.
- **JSON only** in tool input; code is plain X++ text. If a tool falls short, stop and say which one and what it returned.
- **Guide before a task of a kind**: call \`xpp_get_guide\` with the topic (words of a section title; no topic lists all sections).
- **Narrow queries**: exact names with \`objectType\` (\`exactMatch=true\` when known), small \`maxResults\`; \`xpp_list_model_objects\`
  to list a model. Narrow a PARTIAL result, never repeat it.
- **Changes** only in custom models, with the user's permission, never in production; ask before deploy, database sync or anything destructive.
${desktop ? '- **Roles**: Claude Desktop has no F&O Studio subagents; take the role the task needs (functional consultant, solution architect, security reviewer, developer) and keep its rules.'
        : `- **Which agent**: the \`fno-agents\` skill lists the F&O Studio agents (\`${PluginName}:<id>\`).`}

## Read-only by default
The server starts **read-only**: the tools that create, update or delete elements, labels or project items, build or
package are not listed, and a call to one says so. Read, explain, analyze and propose the change instead (what to change,
where, and the tool that would make it). To make changes the user turns on **Allow changes** (${enable}); the server
restarts with the change tools. Changes still go to custom models only, with the user's permission, never in production.

## F&O Studio features as tools
Besides the server's tools, the same server has F&O Studio for VS Code's commands as tools (wizards, rename, duplicate, add to
privilege, element designer, labels, models, project export/import, compare, history, ERD and call hierarchy, web client URLs,
pre-deploy checklist, review my changes, checkpoints, form preview). The ones that change metadata come only with Allow changes
and show a preview first: apply (\`apply: true\`) only after the user agrees.
${studioTools.map(t => `- \`${t.name}\`: ${t.description.split(/(?<=\.)\s/)[0]}`).join('\n')}

## Guide topics (\`xpp_get_guide\`)
${topics.join('\n')}

## Environment (fno-cloud)
${desktop ? 'The F&O Studio Cloud extension (`fno-cloud`, installed next to F&O Studio when you work with an environment)'
        : `The plugin's \`fno-cloud\` server (\`${cloudTool('*')}\`)`} works on the environment: \`fno_status\`, \`xpp_environments\`,
\`xpp_environment_status\`, \`xpp_connect_environment\` (set this machine up for a unified developer environment),
\`xpp_select_environment\`, \`xpp_deploy\`, \`xpp_run_tests\`, \`fno_operation_status\`, and the read-only data tools when the user
turned them on (allowData). When the user gave only metadata folders, these tools answer NOT AVAILABLE: say so.
- Settings: \`fno_configure\` saves the configuration, project, rules or metadata folders the user gives you (in \`%LOCALAPPDATA%\\fno-studio\\settings.json\`;
  the Claude Desktop app has no plugin options dialog); the metadata server picks them up when Claude restarts. It never turns on
  changes or business data (allowChanges, allowData): only the user does, by editing that file. \`fno_status\` shows where each value came from.
- Sign-in is the user's own Azure CLI sign-in: on NOT SIGNED IN, ask the user to run \`az login\` in their own terminal (they sign in in the browser). Never run it yourself; never ask for a password, code or token in the chat.
- Deploy, sync, tests, environment setup and database credentials only with the user's permission, never on production.
${desktop ? '' : `
## Status
\`fno_status\` (fno-cloud) shows the plugin version, mode, configuration, project, rules, server version, what the metadata server last started with and the Azure CLI account. In a terminal: \`node <plugin folder>/launcher/launcher.js status\`.
`}`;
}

const outputs = new Map(agents.map(a => [path.join(plugin, 'agents', `${a.id}.md`), agentFile(a)]));
outputs.set(path.join(plugin, 'skills', 'fno-agents', 'SKILL.md'), routingSkill());
outputs.set(path.join(plugin, 'skills', 'xpp', 'SKILL.md'), xppSkill('code'));
// Claude Desktop: the skill is uploaded on its own (desktop/build.js zips it); no subagents there.
outputs.set(path.join(root, 'desktop', 'skills', 'xpp', 'SKILL.md'), xppSkill('desktop'));
// These functional skills are authored in the plugin; Desktop ships the same playbooks.
for (const skill of ['functional-testing', 'functional-investigation', 'fno-setup']) {
    outputs.set(path.join(root, 'desktop', 'skills', skill, 'SKILL.md'),
        fs.readFileSync(path.join(plugin, 'skills', skill, 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n'));
}

if (problems.length) {
    console.error(problems.join('\n'));
    process.exit(1);
}

const stale = [];
for (const [file, text] of outputs) {
    const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n') : null;
    if (current === text) continue;
    stale.push(path.relative(root, file));
    if (!check) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text);
    }
}
const agentDir = path.join(plugin, 'agents');
const known = new Set([...outputs.keys()].map(f => path.resolve(f)));
const extra = fs.existsSync(agentDir) ? fs.readdirSync(agentDir).map(f => path.join(agentDir, f)).filter(f => !known.has(path.resolve(f))) : [];
for (const f of extra) {
    stale.push(path.relative(root, f) + ' (not defined)');
    if (!check) fs.unlinkSync(f);
}

if (check) {
    if (stale.length) {
        console.error('Out of date (run node scripts/gen-agents.js):\n  ' + stale.join('\n  '));
        process.exit(1);
    }
    console.log(`${agents.length} agents and skills up to date.`);
} else {
    console.log(stale.length ? 'Wrote:\n  ' + stale.join('\n  ') : `${agents.length} agents and skills already up to date.`);
}
