import http from 'node:http';

const BASE_URL = (process.env.CHUD_BROWSER_URL || '').replace(/\/+$/, '');
const TOKEN = process.env.CHUD_BROWSER_TOKEN || '';

async function callBridge(route: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (!BASE_URL || !TOKEN) {
    throw new Error('Chud Code in-app browser bridge is not active.');
  }
  const url = new URL(`${BASE_URL}${route}`);
  const data = JSON.stringify(payload);

  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(data),
          Authorization: `Bearer ${TOKEN}`,
        },
        timeout: 25_000,
      },
      (res) => {
        let body = '';
        res.on('data', (chunk: Buffer) => {
          body += chunk.toString('utf8');
        });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(body || '{}') as Record<string, unknown>;
            if (res.statusCode && res.statusCode >= 400) {
              reject(new Error(String(parsed.error || `HTTP ${res.statusCode}`)));
            } else {
              resolve(parsed);
            }
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error('Browser bridge request timed out'));
    });
    req.write(data);
    req.end();
  });
}

const TOOLS = [
  {
    name: 'chud_browser_navigate',
    description:
      'Open a URL in Chud Code\'s visible built-in browser pane so the user can watch and interact if needed. Use for reading documentation, checking licences, researching assets, or inspecting live web pages.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'The http:// or https:// URL to open' },
      },
      required: ['url'],
    },
  },
  {
    name: 'chud_browser_read_page',
    description: 'Extract the current page URL, title, readable text, and visible links from Chud Code\'s built-in browser.',
    inputSchema: {
      type: 'object',
      properties: {
        maxChars: { type: 'number', description: 'Maximum text characters to return (default 14000)' },
      },
    },
  },
  {
    name: 'chud_browser_click',
    description: 'Click a link or button inside Chud Code\'s built-in browser by CSS selector or visible label text.',
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS selector to click' },
        text: { type: 'string', description: 'Visible button/link text to click' },
      },
    },
  },
  {
    name: 'chud_browser_type',
    description: 'Type text into an input or textarea inside Chud Code\'s built-in browser.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Text to type' },
        selector: { type: 'string', description: 'Optional CSS selector for target input' },
        submit: { type: 'boolean', description: 'Press Enter / submit form after typing' },
      },
      required: ['text'],
    },
  },
  {
    name: 'chud_browser_scroll',
    description: 'Scroll Chud Code\'s built-in browser page.',
    inputSchema: {
      type: 'object',
      properties: {
        direction: { type: 'string', enum: ['up', 'down', 'top', 'bottom'] },
        amount: { type: 'number', description: 'Pixels to scroll for up/down (default 650)' },
      },
      required: ['direction'],
    },
  },
  {
    name: 'chud_browser_screenshot',
    description:
      'Capture a PNG screenshot of Chud Code\'s built-in browser and save it locally, returning its file path so you can inspect it visually.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
];

async function executeTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  if (name === 'chud_browser_navigate' || name === 'navigate') {
    return callBridge('/navigate', { url: args.url });
  }
  if (name === 'chud_browser_read_page' || name === 'read') {
    return callBridge('/read', { maxChars: args.maxChars });
  }
  if (name === 'chud_browser_click' || name === 'click') {
    return callBridge('/click', { selector: args.selector, text: args.text });
  }
  if (name === 'chud_browser_type' || name === 'type') {
    return callBridge('/type', { text: args.text, selector: args.selector, submit: args.submit });
  }
  if (name === 'chud_browser_scroll' || name === 'scroll') {
    return callBridge('/scroll', { direction: args.direction, amount: args.amount });
  }
  if (name === 'chud_browser_screenshot' || name === 'screenshot') {
    return callBridge('/screenshot', {});
  }
  throw new Error(`Unknown browser tool: ${name}`);
}

// Direct CLI mode: `node browserMcp.cjs call navigate '{"url":"https://..."}'`
if (process.argv[2] === 'call' && process.argv[3]) {
  const tool = process.argv[3];
  const rawArgs = process.argv[4] ? (JSON.parse(process.argv[4]) as Record<string, unknown>) : {};
  executeTool(tool, rawArgs)
    .then((res) => {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      process.exit(0);
    })
    .catch((err) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    });
} else {
  // Standard MCP JSON-RPC 2.0 over stdio (supports newline-delimited JSON and Content-Length framing)
  let usesContentLength = false;

  const sendMessage = (msg: Record<string, unknown>) => {
    const json = JSON.stringify(msg);
    if (usesContentLength) {
      process.stdout.write(`Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`);
    } else {
      process.stdout.write(`${json}\n`);
    }
  };

  const handleRpc = async (req: Record<string, unknown>) => {
    const id = req.id;
    const method = String(req.method || '');
    const params = (req.params as Record<string, unknown>) || {};

    if (method === 'notifications/initialized' || id === undefined) return;

    try {
      if (method === 'initialize') {
        sendMessage({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'chud-browser', version: '1.0.0' },
          },
        });
        return;
      }
      if (method === 'ping') {
        sendMessage({ jsonrpc: '2.0', id, result: {} });
        return;
      }
      if (method === 'tools/list') {
        sendMessage({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
        return;
      }
      if (method === 'tools/call') {
        const name = String(params.name || '');
        const toolArgs = (params.arguments as Record<string, unknown>) || {};
        const data = await executeTool(name, toolArgs);
        sendMessage({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
          },
        });
        return;
      }
      sendMessage({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    } catch (err) {
      sendMessage({
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
        },
      });
    }
  };

  let buffer = Buffer.alloc(0);
  process.stdin.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length > 0) {
      const str = buffer.toString('utf8');
      if (str.startsWith('Content-Length:')) {
        usesContentLength = true;
        const headerEnd = buffer.indexOf('\r\n\r\n');
        if (headerEnd < 0) break;
        const header = buffer.subarray(0, headerEnd).toString('utf8');
        const lenMatch = /Content-Length:\s*(\d+)/i.exec(header);
        if (!lenMatch) {
          buffer = buffer.subarray(headerEnd + 4);
          continue;
        }
        const len = parseInt(lenMatch[1], 10);
        const total = headerEnd + 4 + len;
        if (buffer.length < total) break;
        const body = buffer.subarray(headerEnd + 4, total).toString('utf8');
        buffer = buffer.subarray(total);
        try {
          void handleRpc(JSON.parse(body) as Record<string, unknown>);
        } catch {
          // ignore malformed
        }
      } else {
        const nl = buffer.indexOf('\n');
        if (nl < 0) break;
        const line = buffer.subarray(0, nl).toString('utf8').trim();
        buffer = buffer.subarray(nl + 1);
        if (!line) continue;
        try {
          void handleRpc(JSON.parse(line) as Record<string, unknown>);
        } catch {
          // ignore
        }
      }
    }
  });
}
