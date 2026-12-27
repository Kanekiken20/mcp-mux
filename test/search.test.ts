import test from 'node:test';
import assert from 'node:assert/strict';
import { searchTools, type IndexedTool } from '../src/router/search.js';
import { handleMetaTool, META_TOOLS } from '../src/router/metaTools.js';

const tools: IndexedTool[] = [
  { name: 'get_issue', canonicalName: 'github__get_issue', server: 'github', route: { server: 'github', upstreamTool: 'get_issue' }, description: 'Fetch a GitHub issue', inputSchema: { type: 'object', properties: { owner: {}, repo: {}, issue_number: {} }, required: ['owner', 'repo', 'issue_number'] } },
  { name: 'search_repos', canonicalName: 'github__search_repos', server: 'github', route: { server: 'github', upstreamTool: 'search_repos' }, description: 'Search repositories', inputSchema: { properties: { query: {} } } }
];

test('search ranks keyword matches and emits compact signatures', () => {
  const result = searchTools(tools, 'issue');
  assert.match(result, /^github__get_issue\(owner\*, repo\*, issue_number\*\) — Fetch a GitHub issue/);
  assert.match(searchTools(tools, ''), /github__search_repos\(query\)/);
});

test('search filters by server, limit, and reports degraded upstreams', () => {
  const result = searchTools(tools, '', 1, 'github', ['downstream']);
  assert.equal(result.split('\n').length, 2);
  assert.match(result, /unavailable or degraded servers: downstream/);
});

test('mcp_describe returns partial results in found/notFound shape', async () => {
  const result = await handleMetaTool('mcp_describe', { tools: ['github__get_issue', 'missing'] }, {
    tools, degradedServers: [], callTool: async () => ({ content: [] })
  });
  assert.deepEqual(JSON.parse(result.content[0]!.text), {
    found: [{ name: 'github__get_issue', description: 'Fetch a GitHub issue', inputSchema: tools[0]!.inputSchema }],
    notFound: ['missing']
  });
  const schema = META_TOOLS.find((tool) => tool.name === 'mcp_describe')!.inputSchema;
  assert.deepEqual(schema.required, ['tools']);
  assert.equal((schema.properties.tools as { type: string }).type, 'array');
});

test('mcp_call reports an unknown canonical tool as a CallToolResult error', async () => {
  const result = await handleMetaTool('mcp_call', { tool: 'absent' }, {
    tools, degradedServers: [], callTool: async () => ({ content: [] })
  });
  assert.equal(result.isError, true);
});
