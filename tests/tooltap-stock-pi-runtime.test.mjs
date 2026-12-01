import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { zstdDecompressSync } from 'node:zlib';

const DEFAULT_STOCK_ROOT = resolve(dirname(process.execPath), '..', 'lib', 'node_modules', '@earendil-works', 'pi-coding-agent');
const stockRoot = process.env.PI_STOCK_ROOT
  ?? (existsSync(DEFAULT_STOCK_ROOT)
    ? DEFAULT_STOCK_ROOT
    : dirname(dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent')))));
const stockParentUrl = pathToFileURL(join(stockRoot, 'package.json')).href;
const stockDistPrefix = pathToFileURL(join(stockRoot, 'dist/')).href;

let bakSubstituted = 0;
const moduleHooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@earendil-works/pi-coding-agent' || specifier.startsWith('@earendil-works/pi-')) {
      return nextResolve(specifier, { ...context, parentURL: stockParentUrl });
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith(stockDistPrefix) && url.endsWith('.js')) {
      const filePath = fileURLToPath(url);
      const dir = dirname(filePath);
      const base = filePath.slice(dir.length + 1);
      const match = readdirSync(dir).find(name => name.startsWith(`${base}.pre-deferred-tools-api-`) && name.endsWith('.bak'));
      if (match) {
        bakSubstituted++;
        return { format: 'module', source: readFileSync(join(dir, match), 'utf8'), shortCircuit: true };
      }
    }
    return nextLoad(url, context);
  },
});

const sdk = await import('@earendil-works/pi-coding-agent');
const ai = await import('@earendil-works/pi-ai');
const { createCodemodeToolDefinition } = await import(pathToFileURL(join(stockRoot, 'dist/extensions/codemode/tool.js')).href);
const { default: tooltap } = await import('../extensions/tooltap/extensions/index.ts');

test.after(() => {
  moduleHooks.deregister();
});

function makeCodexJwt(accountId = 'acct_offline_stock_pi') {
  const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ 'https://api.openai.com/auth': { chatgpt_account_id: accountId } })}.sig`;
}

function decodeFetchBody(init) {
  const headers = new Headers(init?.headers);
  const raw = init?.body;
  if (typeof raw === 'string') return JSON.parse(raw);
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  const text = headers.get('content-encoding') === 'zstd'
    ? zstdDecompressSync(bytes).toString('utf8')
    : Buffer.from(bytes).toString('utf8');
  return JSON.parse(text);
}

function makeCompletionsSseResponse(step, seq) {
  const base = { id: `chatcmpl_${seq}`, object: 'chat.completion.chunk', created: 1, model: 'ordinary' };
  const delta = step.type === 'toolCall'
    ? {
        role: 'assistant',
        tool_calls: [{
          index: 0,
          id: `call_${seq}`,
          type: 'function',
          function: { name: step.name, arguments: JSON.stringify(step.arguments) },
        }],
      }
    : { role: 'assistant', content: step.text };
  const chunks = [
    { ...base, choices: [{ index: 0, delta, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: step.type === 'toolCall' ? 'tool_calls' : 'stop' }] },
  ];
  const body = chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

function makeCodexSseResponse(step, seq) {
  const events = [];
  if (step.type === 'toolCall') {
    const item = {
      type: 'function_call',
      id: `fc_${seq}`,
      call_id: `call_${seq}`,
      name: step.name,
      arguments: JSON.stringify(step.arguments),
    };
    events.push({ type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } });
    events.push({ type: 'response.function_call_arguments.delta', output_index: 0, delta: JSON.stringify(step.arguments) });
    events.push({ type: 'response.output_item.done', output_index: 0, item });
    events.push({
      type: 'response.completed',
      response: { id: `resp_${seq}`, status: 'completed', output: [item], usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 } },
    });
  } else {
    const item = { type: 'message', id: `msg_${seq}`, role: 'assistant', content: [{ type: 'output_text', text: step.text }] };
    events.push({ type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: `msg_${seq}`, role: 'assistant', content: [] } });
    events.push({ type: 'response.output_text.delta', output_index: 0, delta: step.text });
    events.push({ type: 'response.output_item.done', output_index: 0, item });
    events.push({
      type: 'response.completed',
      response: { id: `resp_${seq}`, status: 'completed', output: [item], usage: { input_tokens: 120, output_tokens: 8, total_tokens: 128 } },
    });
  }
  const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

function makeAnthropicSseResponse(step, seq) {
  const events = [
    {
      event: 'message_start',
      data: {
        type: 'message_start',
        message: { id: `msg_a_${seq}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', content: [], stop_reason: null, usage: { input_tokens: 100, output_tokens: 1 } },
      },
    },
  ];
  if (step.type === 'toolCall') {
    events.push({ event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `toolu_${seq}`, name: step.name, input: {} } } });
    events.push({ event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(step.arguments) } } });
    events.push({ event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } });
    events.push({ event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 10 } } });
  } else {
    events.push({ event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } });
    events.push({ event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: step.text } } });
    events.push({ event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } });
    events.push({ event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 8 } } });
  }
  events.push({ event: 'message_stop', data: { type: 'message_stop' } });
  const body = events.map(event => `event: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`).join('');
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

function stripAnthropicCacheControl(messages) {
  return messages.map(msg => {
    if (!Array.isArray(msg.content)) return msg;
    return {
      ...msg,
      content: msg.content.map(block => {
        if (!block || typeof block !== 'object') return block;
        const { cache_control: _ignored, ...rest } = block;
        return rest;
      }),
    };
  });
}

async function createOfflineRuntime() {
  const modelRuntime = await sdk.ModelRuntime.create({
    credentials: new ai.InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
    allowModelNetwork: false,
  });
  modelRuntime.hasConfiguredAuth = () => true;
  modelRuntime.getAuth = async model => ({
    auth: { apiKey: model.api === 'openai-codex-responses' ? makeCodexJwt() : 'offline-test-key' },
    env: {},
  });
  modelRuntime.registerProvider('offline', {
    api: 'openai-completions',
    baseUrl: 'https://offline.invalid/v1',
    apiKey: 'offline-test-key',
    models: [
      {
        id: 'ordinary',
        name: 'Ordinary Completions',
        reasoning: false,
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 2048,
      },
      {
        id: 'ordinary-v2',
        name: 'Ordinary Completions V2',
        reasoning: false,
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 2048,
      },
    ],
  });
  modelRuntime.registerProvider('openai-codex', {
    api: 'openai-codex-responses',
    baseUrl: 'https://offline.invalid/codex',
    apiKey: makeCodexJwt(),
    models: [{
      id: 'gpt-5.6-luna',
      name: 'Codex Luna',
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128000,
      maxTokens: 2048,
      compat: { supportsAdditionalTools: true, supportsMidConvoSystemMessages: true },
    }],
  });
  modelRuntime.registerProvider('anthropic', {
    api: 'anthropic-messages',
    baseUrl: 'https://offline.invalid/anthropic',
    apiKey: 'offline-test-key',
    models: [{
      id: 'claude-sonnet-4-6',
      name: 'Claude Sonnet',
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128000,
      maxTokens: 2048,
      compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true },
    }],
  });
  return modelRuntime;
}

async function openHarnessSession({
  dir,
  model,
  modelRuntime,
  sessionManager = sdk.SessionManager.inMemory(dir),
  compaction = { enabled: false },
  registerExtensions,
}) {
  const settingsManager = sdk.SettingsManager.inMemory({
    defaultTools: [],
    transport: 'sse',
    cacheWarming: 'off',
    compaction,
    retry: { enabled: false },
  });
  let api;
  const loader = new sdk.DefaultResourceLoader({
    cwd: dir,
    agentDir: dir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [pi => {
      api = pi;
      registerExtensions(pi);
    }],
  });
  await loader.reload();
  assert.deepEqual(loader.getExtensions().errors, []);
  const { session } = await sdk.createAgentSession({
    cwd: dir,
    agentDir: dir,
    model,
    modelRuntime,
    resourceLoader: loader,
    settingsManager,
    sessionManager,
    thinkingLevel: 'off',
  });
  await session.bindExtensions({ onError: error => { throw new Error(String(error.error)); } });
  assert.equal(typeof api.getRegisteredTool, 'undefined', 'must run against unpatched stock Pi (no getRegisteredTool)');
  assert.equal(typeof api.setActiveToolsWithDeferred, 'undefined', 'must run against unpatched stock Pi (no setActiveToolsWithDeferred)');
  return { session, api, settingsManager, sessionManager };
}

test('Scenario 1: hidden-callable ordinary route, 1-step coercion, 2-step fidelity, MCP collapse, and prefix byte-identity', async () => {
  const origFetch = globalThis.fetch;
  const origAgentDir = process.env.PI_CODING_AGENT_DIR;
  const dir = mkdtempSync(join(tmpdir(), 'tooltap-s1-'));
  process.env.PI_CODING_AGENT_DIR = dir;

  try {
    const expectedStockVersion = JSON.parse(readFileSync(join(stockRoot, 'package.json'), 'utf8')).version;
    assert.equal(sdk.VERSION, expectedStockVersion);
    const hasPreDeferredBak = existsSync(join(stockRoot, 'dist/core/extensions'))
      && readdirSync(join(stockRoot, 'dist/core/extensions')).some(n => n.includes('.pre-deferred-tools-api-') && n.endsWith('.bak'));
    if (hasPreDeferredBak) assert.ok(bakSubstituted > 0, 'expected unpatched .bak files to be active');
    const modelRuntime = await createOfflineRuntime();
    const requests = [];
    const queue = [
      { type: 'toolCall', name: 'tools', arguments: { request: 'opt_alpha' } },
      { type: 'toolCall', name: 'tools', arguments: { request: 'opt_alpha', arguments: { value: 'alpha-1' } } },
      { type: 'toolCall', name: 'tools', arguments: { request: 'opt_beta', arguments: { count: '7' } } },
      { type: 'toolCall', name: 'tools', arguments: { request: 'opt_gamma', arguments: { count: 'bad' } } },
      { type: 'text', text: 'All hidden-route calls finished.' },
    ];
    globalThis.fetch = async (url, init) => {
      assert.equal(new URL(String(url)).hostname, 'offline.invalid');
      requests.push(decodeFetchBody(init));
      assert.ok(queue.length > 0);
      return makeCompletionsSseResponse(queue.shift(), requests.length);
    };

    const alphaUpdates = [];
    const betaCalls = [];
    const gammaEffects = [];
    const toolEnds = [];

    const { session } = await openHarnessSession({
      dir,
      model: modelRuntime.getModel('offline', 'ordinary'),
      modelRuntime,
      registerExtensions: pi => {
        pi.registerTool({
          name: 'baseline_tool',
          label: 'baseline_tool',
          description: 'Always active baseline tool.',
          promptSnippet: 'BASELINE_SNIPPET',
          promptGuidelines: ['BASELINE_GUIDELINE'],
          parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
          async execute(_id, args) { return { content: [{ type: 'text', text: `base:${args.q}` }], details: {} }; },
        });
        pi.registerTool({
          name: 'opt_alpha',
          label: 'opt_alpha',
          description: 'Alpha optional tool.',
          promptSnippet: 'OPT_ALPHA_CONTRACT_SNIPPET',
          promptGuidelines: ['OPT_ALPHA_CONTRACT_GUIDELINE'],
          parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false },
          async execute(_id, args, _signal, onUpdate) {
            onUpdate?.({ content: [{ type: 'text', text: `progress:${args.value}` }], details: { stage: 'working' } });
            return {
              content: [
                { type: 'text', text: `alpha:${args.value}` },
                { type: 'image', data: 'AA==', mimeType: 'image/png' },
              ],
              details: { source: 'opt_alpha', received: args.value },
            };
          },
        });
        pi.registerTool({
          name: 'opt_beta',
          label: 'opt_beta',
          description: 'Beta integer coercion tool.',
          parameters: { type: 'object', properties: { count: { type: 'integer' } }, required: ['count'], additionalProperties: false },
          async execute(_id, args) {
            betaCalls.push({ count: args.count, typeofCount: typeof args.count });
            return { content: [{ type: 'text', text: `beta:${args.count}` }], details: { count: args.count } };
          },
        });
        pi.registerTool({
          name: 'opt_gamma',
          label: 'opt_gamma',
          description: 'Gamma integer validation tool.',
          parameters: { type: 'object', properties: { count: { type: 'integer' } }, required: ['count'], additionalProperties: false },
          async execute(_id, args) {
            gammaEffects.push(args);
            return { content: [{ type: 'text', text: `gamma:${args.count}` }], details: {} };
          },
        });
        pi.registerTool({
          name: 'only_name_tool',
          label: 'only_name_tool',
          description: 'Exact-only secret description.',
          promptSnippet: 'ONLY_NAME_SECRET_SNIPPET',
          promptGuidelines: ['ONLY_NAME_SECRET_GUIDELINE'],
          parameters: { type: 'object', properties: {} },
          async execute() { return { content: [{ type: 'text', text: 'only-name' }], details: {} }; },
        });
        pi.registerTool({
          name: 'disabled_tool',
          label: 'disabled_tool',
          description: 'Disabled secret description.',
          promptSnippet: 'DISABLED_SECRET_SNIPPET',
          promptGuidelines: ['DISABLED_SECRET_GUIDELINE'],
          parameters: { type: 'object', properties: {} },
          async execute() { return { content: [{ type: 'text', text: 'disabled' }], details: {} }; },
        });
        for (const suffix of ['one', 'two', 'three']) {
          pi.registerTool({
            name: `mcp__fake__${suffix}`,
            label: `mcp__fake__${suffix}`,
            description: `Fake MCP ${suffix}`,
            promptSnippet: 'MCP_FAKE_SNIPPET',
            namespace: { name: 'mcp__fake', description: 'Fake MCP server tools' },
            parameters: { type: 'object', properties: {} },
            async execute() { return { content: [{ type: 'text', text: suffix }], details: {} }; },
          });
        }
        tooltap(pi, {
          agentDir: dir,
          cwd: dir,
          projectTrusted: false,
          userConfigOverride: {
            defaults: { access: 'on-demand' },
            tools: {
              baseline_tool: { access: 'always' },
              only_name_tool: { access: 'only-name' },
              disabled_tool: { access: 'disabled' },
            },
            notifyOnSessionStart: false,
            diagnostics: false,
          },
        });
      },
    });

    session.subscribe(event => {
      if (event.type === 'tool_execution_update') alphaUpdates.push(event);
      if (event.type === 'tool_execution_end') toolEnds.push(event);
    });

    try {
      await session.prompt('Run Scenario 1.');
      assert.equal(queue.length, 0);

      const req0 = requests[0];
      const req0Text = JSON.stringify(req0);
      assert.deepEqual(req0.tools.map(t => t.function.name).sort(), ['baseline_tool', 'tools']);
      for (const hiddenSnippet of [
        'OPT_ALPHA_CONTRACT_SNIPPET',
        'OPT_ALPHA_CONTRACT_GUIDELINE',
        'ONLY_NAME_SECRET_SNIPPET',
        'ONLY_NAME_SECRET_GUIDELINE',
        'DISABLED_SECRET_SNIPPET',
        'DISABLED_SECRET_GUIDELINE',
        'MCP_FAKE_SNIPPET',
      ]) {
        assert.ok(!req0Text.includes(hiddenSnippet), `Request 0 leaked ${hiddenSnippet}`);
      }

      const toolsDesc = req0.tools.find(t => t.function.name === 'tools').function.description;
      assert.match(toolsDesc, /mcp__fake \(3 tools\): Fake MCP server tools/);
      assert.ok(!toolsDesc.includes('mcp__fake__one:'));
      assert.ok(!toolsDesc.includes('only_name_tool'));
      assert.ok(!toolsDesc.includes('disabled_tool'));

      // 2-step execution fidelity: streaming update, image block, and details preserved.
      assert.ok(alphaUpdates.some(u => u.partialResult?.content?.[0]?.text === 'progress:alpha-1'));
      const outerToolsEnds = toolEnds.filter(event => event.toolName === 'tools');
      const alphaExec = outerToolsEnds[1];
      assert.equal(alphaExec.isError, false);
      assert.equal(alphaExec.result.content[0].text, 'alpha:alpha-1');
      assert.ok(alphaExec.result.content.some(block => block.type === 'image' && block.mimeType === 'image/png'));
      assert.equal(alphaExec.result.details.source, 'opt_alpha');
      assert.equal(alphaExec.result.details.received, 'alpha-1');

      // 1-step exact execution: auto-enables opt_beta and coerces "7" -> 7 via pi-schema.
      assert.deepEqual(betaCalls, [{ count: 7, typeofCount: 'number' }]);

      // Invalid 1-step args: zero side effects, isError: true, schema guidance.
      assert.deepEqual(gammaEffects, []);
      const gammaFail = outerToolsEnds[3];
      assert.equal(gammaFail.isError, true, `expected gammaFail.isError=true, got result=${JSON.stringify(gammaFail.result)}`);
      assert.match(gammaFail.result.content.map(c => c.text ?? '').join('\n'), /integer|number|count/i);
      // Every subsequent request preserves tools[], leading system message, and prior messages 100% byte-identically.
      for (let i = 1; i < requests.length; i++) {
        assert.deepEqual(requests[i].tools, req0.tools, `request ${i} tools[] changed`);
        assert.deepEqual(requests[i].messages[0], req0.messages[0], `request ${i} leading system prompt changed`);
        assert.deepEqual(
          requests[i].messages.slice(0, requests[i - 1].messages.length),
          requests[i - 1].messages,
          `request ${i} transcript prefix changed`,
        );
      }
    } finally {
      await session.dispose();
    }
  } finally {
    globalThis.fetch = origFetch;
    if (origAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = origAgentDir;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Scenario 2: real codemode synergy, prepareLoadout composition, tool_call guard, and model-only error', async () => {
  const origFetch = globalThis.fetch;
  const origAgentDir = process.env.PI_CODING_AGENT_DIR;
  const dir = mkdtempSync(join(tmpdir(), 'tooltap-s2-'));
  process.env.PI_CODING_AGENT_DIR = dir;

  try {
    const modelRuntime = await createOfflineRuntime();
    const requests = [];
    const queue = [
      { type: 'toolCall', name: 'codemode', arguments: { code: 'return await tools.denied_tool({ value: "x" });' } },
      { type: 'toolCall', name: 'codemode', arguments: { code: 'return await tools.deferred_secret({ value: "x" });' } },
      { type: 'toolCall', name: 'tools', arguments: { request: 'opt_alpha' } },
      { type: 'toolCall', name: 'codemode', arguments: { code: 'return await tools.opt_alpha({ value: "from-quickjs" });' } },
      { type: 'text', text: 'Codemode scenario complete.' },
    ];
    globalThis.fetch = async (url, init) => {
      assert.equal(new URL(String(url)).hostname, 'offline.invalid');
      requests.push(decodeFetchBody(init));
      assert.ok(queue.length > 0);
      return makeCompletionsSseResponse(queue.shift(), requests.length);
    };

    const deniedEffects = [];
    const secretEffects = [];
    const alphaEffects = [];
    const toolEnds = [];

    const { session, api, sessionManager } = await openHarnessSession({
      dir,
      model: modelRuntime.getModel('offline', 'ordinary'),
      modelRuntime,
      registerExtensions: pi => {
        pi.registerTool(createCodemodeToolDefinition());
        pi.registerTool({
          name: 'baseline_tool',
          label: 'baseline_tool',
          description: 'Original baseline description.',
          parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
          async execute(_id, args) { return { content: [{ type: 'text', text: args.value }], details: {} }; },
        });
        pi.registerTool({
          name: 'opt_alpha',
          label: 'opt_alpha',
          description: 'Alpha tool callable in codemode after enablement.',
          parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false },
          async execute(_id, args) {
            alphaEffects.push(args.value);
            return { content: [{ type: 'text', text: args.value }], details: {} };
          },
        });
        pi.registerTool({
          name: 'deferred_secret',
          label: 'deferred_secret',
          description: 'Only-name codemode tool.',
          exposure: 'codemode',
          parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
          async execute(_id, args) {
            secretEffects.push(args.value);
            return { content: [{ type: 'text', text: args.value }], details: {} };
          },
        });
        pi.registerTool({
          name: 'denied_tool',
          label: 'denied_tool',
          description: 'Disabled codemode tool.',
          exposure: 'codemode',
          parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
          async execute(_id, args) {
            deniedEffects.push(args.value);
            return { content: [{ type: 'text', text: args.value }], details: {} };
          },
        });
        tooltap(pi, {
          agentDir: dir,
          cwd: dir,
          projectTrusted: false,
          userConfigOverride: {
            defaults: { access: 'on-demand' },
            tools: {
              codemode: { access: 'always' },
              baseline_tool: { access: 'always', description: 'Custom override description.' },
              opt_alpha: { access: 'on-demand' },
              deferred_secret: { access: 'only-name' },
              denied_tool: { access: 'disabled' },
            },
            notifyOnSessionStart: false,
            diagnostics: false,
          },
        });
      },
    });
    session.subscribe(event => {
      if (event.type === 'tool_execution_end') toolEnds.push(event);
    });

    try {
      await session.prompt('Run codemode scenario.');
      assert.equal(queue.length, 0);

      // prepareLoadout composition: baseline_tool preserves BOTH custom override AND Codemode suffix.
      const baseDecl = requests[0].tools.find(t => t.function.name === 'baseline_tool').function;
      assert.ok(baseDecl.description.includes('Custom override description.'));
      assert.ok(baseDecl.description.includes('Codemode: `tools.baseline_tool(args)`'));

      // Blocked before enablement with zero side effects.
      const codemodeEnds = toolEnds.filter(event => event.toolName === 'codemode');
      assert.deepEqual(deniedEffects, []);
      assert.deepEqual(secretEffects, []);
      assert.equal(codemodeEnds[0].isError, true);
      assert.equal(codemodeEnds[1].isError, true);

      // Enabled opt_alpha succeeds via QuickJS while codemode declaration stays byte-identical.
      assert.deepEqual(alphaEffects, ['from-quickjs']);
      assert.equal(codemodeEnds[2].isError, false, `expected codemode opt_alpha success, got ${JSON.stringify(codemodeEnds[2].result)}`);
      assert.match(codemodeEnds[2].result.content.map(c => c.text ?? '').join('\n'), /from-quickjs/);
      const codemode0 = requests[0].tools.find(t => t.function.name === 'codemode');
      for (let i = 1; i < requests.length; i++) {
        assert.deepEqual(requests[i].tools.find(t => t.function.name === 'codemode'), codemode0);
        assert.deepEqual(requests[i].tools, requests[0].tools);
      }

      // Verify draft-lift tooltap:project-context:v1 matches serialized provider tools[] 100% even with codemode active.
      const activeSet = new Set(api.getActiveTools());
      const rawDraftTools = api.getAllTools()
        .filter(t => activeSet.has(t.name))
        .map(t => ({ name: t.name, description: t.description, parameters: t.parameters }));
      let draftReply;
      api.events.emit('tooltap:project-context:v1', {
        sessionId: sessionManager.getSessionId(),
        model: session.model,
        messages: sessionManager.buildSessionContext().messages,
        tools: rawDraftTools,
        reply: res => { draftReply = res; },
      });
      assert.ok(draftReply && Array.isArray(draftReply.tools));
      assert.deepEqual(
        draftReply.tools.map(t => ({ name: t.name, description: t.description })),
        requests.at(-1).tools.map(t => ({ name: t.function.name, description: t.function.description })),
      );
    } finally {
      await session.dispose();
    }

    // Sub-case: calling tools({ request: 'codemode', arguments: { code: 'return 1;' } }) returns a clean model-only error.
    const dir2 = join(dir, 'model-only-codemode');
    mkdirSync(dir2, { recursive: true });
    const queue2 = [
      { type: 'toolCall', name: 'tools', arguments: { request: 'codemode', arguments: { code: 'return 1;' } } },
      { type: 'text', text: 'Handled model-only error.' },
    ];
    globalThis.fetch = async (url, init) => {
      assert.equal(new URL(String(url)).hostname, 'offline.invalid');
      decodeFetchBody(init);
      return makeCompletionsSseResponse(queue2.shift(), 1);
    };
    const ends2 = [];
    const { session: s2 } = await openHarnessSession({
      dir: dir2,
      model: modelRuntime.getModel('offline', 'ordinary'),
      modelRuntime,
      registerExtensions: pi => {
        pi.registerTool(createCodemodeToolDefinition());
        tooltap(pi, {
          agentDir: dir2,
          cwd: dir2,
          projectTrusted: false,
          userConfigOverride: {
            defaults: { access: 'on-demand' },
            notifyOnSessionStart: false,
            diagnostics: false,
          },
        });
      },
    });
    s2.subscribe(event => {
      if (event.type === 'tool_execution_end') ends2.push(event);
    });
    try {
      await s2.prompt('Attempt nested codemode.');
      assert.equal(queue2.length, 0);
      assert.equal(ends2[0].isError, true);
      assert.match(ends2[0].result.content.map(c => c.text ?? '').join('\n'), /model-only/i);
    } finally {
      await s2.dispose();
    }
  } finally {
    globalThis.fetch = origFetch;
    if (origAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = origAgentDir;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Scenario 3: native-append route on openai-codex-responses and anthropic-messages', async () => {
  const origFetch = globalThis.fetch;
  const origAgentDir = process.env.PI_CODING_AGENT_DIR;
  const dir = mkdtempSync(join(tmpdir(), 'tooltap-s3-'));
  process.env.PI_CODING_AGENT_DIR = dir;

  try {
    const modelRuntime = await createOfflineRuntime();

    // 3A: openai-codex-responses
    {
      const subDir = join(dir, 'codex');
      mkdirSync(subDir, { recursive: true });
      const requests = [];
      const effects = [];
      const queue = [
        { type: 'toolCall', name: 'tools', arguments: { request: 'opt_alpha' } },
        { type: 'toolCall', name: 'opt_alpha', arguments: { value: 'direct' } },
        { type: 'text', text: 'Codex done.' },
      ];
      globalThis.fetch = async (_url, init) => {
        requests.push(decodeFetchBody(init));
        return makeCodexSseResponse(queue.shift(), requests.length);
      };
      const { session } = await openHarnessSession({
        dir: subDir,
        model: modelRuntime.getModel('openai-codex', 'gpt-5.6-luna'),
        modelRuntime,
        registerExtensions: pi => {
          pi.registerTool({
            name: 'baseline_tool',
            label: 'baseline_tool',
            description: 'Baseline',
            parameters: { type: 'object', properties: {} },
            async execute() { return { content: [{ type: 'text', text: 'base' }], details: {} }; },
          });
          pi.registerTool({
            name: 'opt_alpha',
            label: 'opt_alpha',
            description: 'Native append alpha',
            parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
            async execute(_id, args) {
              effects.push(args.value);
              return { content: [{ type: 'text', text: `direct:${args.value}` }], details: {} };
            },
          });
          tooltap(pi, {
            agentDir: subDir,
            cwd: subDir,
            projectTrusted: false,
            userConfigOverride: {
              defaults: { access: 'on-demand' },
              tools: { baseline_tool: { access: 'always' } },
              routing: { native: ['gpt-^'] },
              notifyOnSessionStart: false,
              diagnostics: false,
            },
          });
        },
      });
      try {
        await session.prompt('Use opt_alpha directly.');
        assert.equal(queue.length, 0);
        assert.deepEqual(effects, ['direct']);
        assert.equal(requests.length, 3);
        assert.ok(!JSON.stringify(requests[0]).includes('"name":"opt_alpha"'));
        assert.equal(requests[1].instructions, requests[0].instructions);
        assert.deepEqual(requests[1].tools, requests[0].tools);
        assert.deepEqual(requests[1].input.slice(0, requests[0].input.length), requests[0].input);
        const tail = requests[1].input.slice(requests[0].input.length);
        assert.ok(tail.some(item => item.type === 'additional_tools' && item.tools.some(t => t.name === 'opt_alpha')));
      } finally {
        await session.dispose();
      }
    }

    // 3B: anthropic-messages
    {
      const subDir = join(dir, 'anthropic');
      mkdirSync(subDir, { recursive: true });
      const requests = [];
      const effects = [];
      const queue = [
        { type: 'toolCall', name: 'tools', arguments: { request: 'opt_alpha' } },
        { type: 'toolCall', name: 'opt_alpha', arguments: { value: 'direct' } },
        { type: 'text', text: 'Anthropic done.' },
      ];
      globalThis.fetch = async (_url, init) => {
        requests.push(decodeFetchBody(init));
        return makeAnthropicSseResponse(queue.shift(), requests.length);
      };
      const { session } = await openHarnessSession({
        dir: subDir,
        model: modelRuntime.getModel('anthropic', 'claude-sonnet-4-6'),
        modelRuntime,
        registerExtensions: pi => {
          pi.registerTool({
            name: 'baseline_tool',
            label: 'baseline_tool',
            description: 'Baseline',
            parameters: { type: 'object', properties: {} },
            async execute() { return { content: [{ type: 'text', text: 'base' }], details: {} }; },
          });
          pi.registerTool({
            name: 'opt_alpha',
            label: 'opt_alpha',
            description: 'Native append alpha',
            parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
            async execute(_id, args) {
              effects.push(args.value);
              return { content: [{ type: 'text', text: `direct:${args.value}` }], details: {} };
            },
          });
          tooltap(pi, {
            agentDir: subDir,
            cwd: subDir,
            projectTrusted: false,
            userConfigOverride: {
              defaults: { access: 'on-demand' },
              tools: { baseline_tool: { access: 'always' } },
              routing: { native: ['claude-^'] },
              notifyOnSessionStart: false,
              diagnostics: false,
            },
          });
        },
      });
      try {
        await session.prompt('Use opt_alpha directly.');
        assert.equal(queue.length, 0);
        assert.deepEqual(effects, ['direct']);
        assert.equal(requests.length, 3);
        assert.ok(!JSON.stringify(requests[0]).includes('"name":"opt_alpha"'));
        assert.deepEqual(requests[1].system, requests[0].system);
        assert.deepEqual(requests[1].tools, requests[0].tools);
        assert.deepEqual(
          stripAnthropicCacheControl(requests[1].messages.slice(0, requests[0].messages.length)),
          stripAnthropicCacheControl(requests[0].messages),
        );
        assert.ok(JSON.stringify(requests[1].messages.slice(requests[0].messages.length)).includes('opt_alpha'));
      } finally {
        await session.dispose();
      }
    }
  } finally {
    globalThis.fetch = origFetch;
    if (origAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = origAgentDir;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Scenario 4: Ctrl+P model-epoch rebasing and draft-lift tooltap:project-context:v1 projection', async () => {
  const origFetch = globalThis.fetch;
  const origAgentDir = process.env.PI_CODING_AGENT_DIR;
  const dir = mkdtempSync(join(tmpdir(), 'tooltap-s4-'));
  process.env.PI_CODING_AGENT_DIR = dir;

  try {
    const modelRuntime = await createOfflineRuntime();

    // 4A: hidden-route -> project-context projection -> Ctrl+P model switch -> promoted to baseline
    {
      const subDir = join(dir, 'hidden-to-next');
      mkdirSync(subDir, { recursive: true });
      const requests = [];
      const queue = [
        { type: 'toolCall', name: 'tools', arguments: { request: 'opt_alpha' } },
        { type: 'text', text: 'Enabled opt_alpha.' },
        { type: 'toolCall', name: 'opt_alpha', arguments: { value: 'after-switch' } },
        { type: 'text', text: 'Rebased done.' },
      ];
      globalThis.fetch = async (_url, init) => {
        requests.push(decodeFetchBody(init));
        return makeCompletionsSseResponse(queue.shift(), requests.length);
      };

      const { session, api } = await openHarnessSession({
        dir: subDir,
        model: modelRuntime.getModel('offline', 'ordinary'),
        modelRuntime,
        registerExtensions: pi => {
          pi.registerTool({
            name: 'baseline_tool',
            label: 'baseline_tool',
            description: 'Original baseline.',
            parameters: { type: 'object', properties: {} },
            async execute() { return { content: [{ type: 'text', text: 'base' }], details: {} }; },
          });
          pi.registerTool({
            name: 'opt_alpha',
            label: 'opt_alpha',
            description: 'Original opt_alpha.',
            parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
            async execute(_id, args) { return { content: [{ type: 'text', text: `alpha:${args.value}` }], details: {} }; },
          });
          tooltap(pi, {
            agentDir: subDir,
            cwd: subDir,
            projectTrusted: false,
            userConfigOverride: {
              defaults: { access: 'on-demand' },
              tools: {
                baseline_tool: { access: 'always', description: 'Effective baseline description.' },
                opt_alpha: { description: 'Effective opt_alpha description.' },
              },
              notifyOnSessionStart: false,
              diagnostics: false,
            },
          });
        },
      });

      try {
        await session.prompt('Enable opt_alpha.');
        assert.ok(api.getActiveTools().includes('opt_alpha'));
        assert.ok(!requests.at(-1).tools.some(t => t.function.name === 'opt_alpha'));

        const emitProjectContext = () => {
          const activeSet = new Set(api.getActiveTools());
          const allActive = api.getAllTools()
            .filter(t => activeSet.has(t.name))
            .map(t => ({ name: t.name, description: t.description, parameters: t.parameters }));
          let replyPayload;
          api.events.emit('tooltap:project-context:v1', {
            sessionId: session.sessionManager.getSessionId(),
            model: session.model,
            messages: session.sessionManager.buildSessionContext().messages,
            tools: allActive,
            reply(result) { replyPayload = result; },
          });
          return replyPayload;
        };

        const beforeSwitch = emitProjectContext();
        assert.ok(beforeSwitch && Array.isArray(beforeSwitch.tools));
        assert.deepEqual(
          beforeSwitch.tools.map(t => t.name).sort(),
          requests.at(-1).tools.map(t => t.function.name).sort(),
        );
        assert.equal(beforeSwitch.tools.find(t => t.name === 'baseline_tool')?.description, 'Effective baseline description.');

        await session.setModel(modelRuntime.getModel('offline', 'ordinary-v2'));

        const afterSwitch = emitProjectContext();
        assert.ok(afterSwitch.tools.some(t => t.name === 'opt_alpha'));
        assert.equal(afterSwitch.tools.find(t => t.name === 'opt_alpha')?.description, 'Effective opt_alpha description.');

        await session.prompt('Call opt_alpha directly now.');
        assert.equal(queue.length, 0);
        const rebasedReq = requests.at(-1);
        assert.ok(rebasedReq.tools.some(t => t.function.name === 'opt_alpha'), 'opt_alpha must promote to declared baseline on model switch');
      } finally {
        await session.dispose();
      }
    }

    // 4B: native model (with direct toolCall: opt_alpha in history) -> hidden-route model keeps opt_alpha declared
    {
      const subDir = join(dir, 'native-to-hidden');
      mkdirSync(subDir, { recursive: true });
      const requests = [];
      const queue = [
        { type: 'toolCall', name: 'tools', arguments: { request: 'opt_alpha' } },
        { type: 'toolCall', name: 'opt_alpha', arguments: { value: 'native-history' } },
        { type: 'text', text: 'Native turn complete.' },
        { type: 'text', text: 'Hidden epoch sees opt_alpha.' },
      ];
      globalThis.fetch = async (_url, init) => {
        const body = decodeFetchBody(init);
        requests.push(body);
        const step = queue.shift();
        if (body.model === 'gpt-5.6-luna') return makeCodexSseResponse(step, requests.length);
        return makeCompletionsSseResponse(step, requests.length);
      };

      const { session } = await openHarnessSession({
        dir: subDir,
        model: modelRuntime.getModel('openai-codex', 'gpt-5.6-luna'),
        modelRuntime,
        registerExtensions: pi => {
          pi.registerTool({
            name: 'opt_alpha',
            label: 'opt_alpha',
            description: 'Opt alpha.',
            parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
            async execute(_id, args) { return { content: [{ type: 'text', text: `ok:${args.value}` }], details: {} }; },
          });
          tooltap(pi, {
            agentDir: subDir,
            cwd: subDir,
            projectTrusted: false,
            userConfigOverride: {
              defaults: { access: 'on-demand' },
              routing: { native: ['gpt-^'] },
              notifyOnSessionStart: false,
              diagnostics: false,
            },
          });
        },
      });

      try {
        await session.prompt('Use opt_alpha on native model.');
        await session.setModel(modelRuntime.getModel('offline', 'ordinary'));
        await session.prompt('Continue on hidden-route model.');
        assert.equal(queue.length, 0);
        const hiddenReq = requests.at(-1);
        assert.ok(hiddenReq.tools.some(t => t.function.name === 'opt_alpha'), 'opt_alpha must stay declared after switching from native to hidden model');
      } finally {
        await session.dispose();
      }
    }
  } finally {
    globalThis.fetch = origFetch;
    if (origAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = origAgentDir;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Scenario 5: lifecycle (#/## markers, session_compact refresh, session_tree rollback, mid-session disabled)', async () => {
  const origFetch = globalThis.fetch;
  const origAgentDir = process.env.PI_CODING_AGENT_DIR;
  const dir = mkdtempSync(join(tmpdir(), 'tooltap-s5-'));
  process.env.PI_CODING_AGENT_DIR = dir;

  try {
    writeFileSync(join(dir, 'tool.yaml'), [
      'defaults: { access: on-demand }',
      'notifyOnSessionStart: false',
      'diagnostics: false',
      'tools:',
      '  baseline_tool: { access: always }',
      '',
    ].join('\n'));

    const modelRuntime = await createOfflineRuntime();
    const requests = [];
    const alphaEffects = [];
    const toolEnds = [];
    const queue = [
      { type: 'text', text: 'Ack ##opt_alpha turn 1.' },
      { type: 'text', text: 'Ack ##opt_alpha turn 2.' },
      { type: 'toolCall', name: 'tools', arguments: { request: 'opt_alpha' } },
      { type: 'text', text: 'Refreshed after compact.' },
      { type: 'toolCall', name: 'tools', arguments: { request: 'opt_beta' } },
      { type: 'text', text: 'Enabled opt_beta.' },
      { type: 'toolCall', name: 'tools', arguments: { request: 'opt_alpha', arguments: { value: 'blocked-now' } } },
      { type: 'text', text: 'Blocked cleanly.' },
    ];
    globalThis.fetch = async (_url, init) => {
      requests.push(decodeFetchBody(init));
      assert.ok(queue.length > 0);
      return makeCompletionsSseResponse(queue.shift(), requests.length);
    };

    const { session, api } = await openHarnessSession({
      dir,
      model: modelRuntime.getModel('offline', 'ordinary'),
      modelRuntime,
      compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 1 },
      registerExtensions: pi => {
        pi.registerTool({
          name: 'baseline_tool',
          label: 'baseline_tool',
          description: 'Baseline tool.',
          parameters: { type: 'object', properties: {} },
          async execute() { return { content: [{ type: 'text', text: 'base' }], details: {} }; },
        });
        pi.registerTool({
          name: 'opt_alpha',
          label: 'opt_alpha',
          description: 'Alpha lifecycle tool.',
          promptSnippet: 'ALPHA_LIFECYCLE_SNIPPET',
          parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
          async execute(_id, args) {
            alphaEffects.push(args.value);
            return { content: [{ type: 'text', text: `alpha:${args.value}` }], details: {} };
          },
        });
        pi.registerTool({
          name: 'opt_beta',
          label: 'opt_beta',
          description: 'Beta lifecycle tool.',
          parameters: { type: 'object', properties: {} },
          async execute() { return { content: [{ type: 'text', text: 'beta' }], details: {} }; },
        });
        pi.on('session_before_compact', event => ({
          compaction: {
            summary: 'Offline compaction summary',
            firstKeptEntryId: event.preparation.firstKeptEntryId,
            tokensBefore: event.preparation.tokensBefore,
          },
        }));
        tooltap(pi, { agentDir: dir, cwd: dir, projectTrusted: false });
      },
    });
    session.subscribe(event => {
      if (event.type === 'tool_execution_end') toolEnds.push(event);
    });

    try {
      // 1. ##opt_alpha enables once and is reference-only on repeat.
      await session.prompt('Please enable ##opt_alpha.');
      assert.ok(api.getActiveTools().includes('opt_alpha'));
      const messagesAfterFirstMarker = JSON.stringify(requests.at(-1).messages);
      const firstInjectCount = messagesAfterFirstMarker.split('ALPHA_LIFECYCLE_SNIPPET').length - 1;
      assert.ok(firstInjectCount >= 1, 'first ##opt_alpha marker should deliver contract/snippet');

      await session.prompt('Reference ##opt_alpha again.');
      const messagesAfterRepeatMarker = JSON.stringify(requests.at(-1).messages);
      assert.equal(
        messagesAfterRepeatMarker.split('ALPHA_LIFECYCLE_SNIPPET').length - 1,
        firstInjectCount,
        'repeat ##opt_alpha must be reference-only with no duplicate contract',
      );
      // 2. session_compact marks staleContracts so tools({ request: 'opt_alpha' }) refreshes once.
      await session.compact();
      await session.prompt('Refresh opt_alpha contract after compaction.');
      const refreshResult = toolEnds.filter(event => event.toolName === 'tools')[0];
      const refreshResultText = refreshResult.result.content.map(c => c.text ?? '').join('\n');
      assert.ok(refreshResultText.includes('ALPHA_LIFECYCLE_SNIPPET'), `expected refreshed contract snippet, got: ${refreshResultText}`);
      // 3. session_tree branch jump restores pre-enable state cleanly.
      const preBetaLeafId = session.sessionManager.getLeafId();
      await session.prompt('Enable opt_beta.');
      assert.ok(api.getActiveTools().includes('opt_beta'));
      await session.navigateTree(preBetaLeafId, { summarize: false });
      assert.equal(api.getActiveTools().includes('opt_beta'), false);
      assert.equal(api.getActiveTools().includes('opt_alpha'), true);

      // 4. Mid-session disabled via /tools command blocks execution immediately.
      await session.prompt('/tools opt_alpha disabled');
      await session.prompt('Try calling opt_alpha after disable.');
      assert.equal(queue.length, 0);
      assert.deepEqual(alphaEffects, []);
      assert.equal(toolEnds.at(-1).isError, true);
    } finally {
      await session.dispose();
    }
  } finally {
    globalThis.fetch = origFetch;
    if (origAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = origAgentDir;
    rmSync(dir, { recursive: true, force: true });
  }
});
