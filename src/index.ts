import { SharedSession } from './shared-session.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { registerRecipeTools } from './tools/recipes.js';
import { registerMealPlanTools } from './tools/meal-plan.js';
import { registerListTools } from './tools/lists.js';
import { registerGroceryTools } from './tools/groceries.js';
import { MAX_MCP_INPUT_BYTES } from './input-limits.js';

async function main() {
  if (process.argv.includes('--reset-session')) {
    const email = process.env.ANYLIST_EMAIL, password = process.env.ANYLIST_PASSWORD;
    if (!email || !password) throw new Error('ANYLIST_EMAIL and ANYLIST_PASSWORD are required');
    const session = new SharedSession(email, password);
    try { await session.resetTokens(); } finally { session.close(); }
    console.error('AnyList saved tokens reset; existing cooldown retained. Restart all connector processes.');
    return;
  }
  const server = new McpServer({
    name: 'anylist-mcp',
    version: '1.0.0',
  });

  registerRecipeTools(server);
  registerMealPlanTools(server);
  registerListTools(server);
  registerGroceryTools(server);

  const transport = new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: MAX_MCP_INPUT_BYTES });
  await server.connect(transport);
}

main().catch(error => { console.error(error); process.exitCode = 1; });
