import { createInterface } from 'node:readline';
import { approvedOrigin } from './node-router.js';
import { webUrl } from './web-policy.js';

const readTool = {
  name: 'browser_read',
  description: 'Read an authorized origin using browser bridge routing',
  inputSchema: { type: 'object', additionalProperties: false, required: ['url'],
    properties: { url: { type: 'string' }, render: { type: 'boolean' } } }
};

export function createMcpAdapter({ origins, route }) {
  const allowed = new Set(origins.map(approvedOrigin));
  return async function handle(request) {
    const { id, method, params } = request ?? {};
    if (id === undefined) return;
    const respond = result => ({ jsonrpc: '2.0', id, result });
    const error = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
    if (method === 'initialize') {
      return respond({ protocolVersion: '2024-11-05', capabilities: { tools: {} },
        serverInfo: { name: 'agent-browser-bridge', version: '1.0.0' } });
    }
    if (method === 'ping') return respond({});
    if (method === 'tools/list') return respond({ tools: [readTool] });
    if (method !== 'tools/call') return error(-32601, 'Unknown method');
    if (params?.name !== readTool.name) return error(-32602, 'Unknown tool');
    let url;
    try {
      const args = params.arguments;
      if (typeof args?.url !== 'string' || (args.render !== undefined && typeof args.render !== 'boolean')) {
        return error(-32602, 'Expected a URL and optional render flag');
      }
      url = webUrl(args.url);
      if (!allowed.has(url.origin)) return error(-32602, 'Origin is not approved');
      const result = await route({ url: url.href, render: args.render === true });
      return respond({ content: [{ type: 'text', text: JSON.stringify(result) }],
        ...(!['ok', 'queued'].includes(result.status) && { isError: true }) });
    } catch { return error(-32000, 'Browser read failed'); }
  };
}

export async function serveMcp(options) {
  const handle = createMcpAdapter(options);
  for await (const line of createInterface({ input: process.stdin })) {
    let reply;
    try { reply = await handle(JSON.parse(line)); }
    catch { reply = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } }; }
    if (reply) process.stdout.write(JSON.stringify(reply) + '\n');
  }
}
