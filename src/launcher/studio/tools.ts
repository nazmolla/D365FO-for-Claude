import { designerTools } from './designer';
import { insightTools } from './insight';
import { labelTools, manageTools } from './labels';
import { refactorTools } from './refactor';
import { productivityTools } from './productivity';
import { reportTools } from './reports';
import { scaffoldTools } from './scaffold';
import { semanticModelTools } from './semanticModel';
import { StudioTool } from './common';

export * from './common';
export { parseCsv } from './labels';
export { defaultGrants } from './refactor';
export { batchJobElements } from './scaffold';
export { formPreviewHtml, parseChanges } from './reports';
export { parseSignature, testMethod } from './productivity';

/**
 * The plugin's own tools on the fno-studio MCP server: F&O Studio for VS Code features that the server has as bridge
 * actions but not as agent tools (wizards, refactorings, designer edits, labels, models, reports, checkpoints...). The
 * launcher answers them and calls the server underneath (src/launcher/proxy.ts).
 */
export function studioTools(): StudioTool[] {
    return [...scaffoldTools, ...refactorTools, ...designerTools, ...insightTools, ...labelTools, ...manageTools, ...reportTools, ...productivityTools, ...semanticModelTools];
}
