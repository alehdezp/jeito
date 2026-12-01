import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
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
const { default: tooltap } = await import('../extensions/tooltap/extensions/index.ts');

test.after(() => {
  moduleHooks.deregister();
});

function makeCodexJwt(accountId = 'acct_offline_native_runtime') {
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
      response: { id: `resp_${seq}`, status: 'completed', output: [item], usage: { input_tokens: 100, output_tokens: 12, total_tokens: 112 } },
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

test('unpatched stock Pi 1.5.2: native, gateway/proxy, and mid-system fallback preserve prefixes and restore cleanly', async () => {
  const originalFetch = globalThis.fetch;
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'tooltap-native-runtime-'));
  process.env.PI_CODING_AGENT_DIR = fixtureRoot;

  try {
    const expectedStockVersion = JSON.parse(readFileSync(join(stockRoot, 'package.json'), 'utf8')).version;
    assert.equal(sdk.VERSION, expectedStockVersion);
    const hasPreDeferredBak = existsSync(join(stockRoot, 'dist/core/extensions'))
      && readdirSync(join(stockRoot, 'dist/core/extensions')).some(n => n.includes('.pre-deferred-tools-api-') && n.endsWith('.bak'));
    if (hasPreDeferredBak) assert.ok(bakSubstituted > 0, 'expected .pre-deferred-tools-api-*.bak stock Pi files to be loaded in memory');
    const baseModel = {
      id: 'gpt-5.6-luna',
      name: 'Luna fixture',
      provider: 'openai-codex',
      api: 'openai-codex-responses',
      baseUrl: 'https://offline.invalid/v1',
      reasoning: false,
      input: ['text'],
      contextWindow: 128000,
      maxTokens: 2048,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      compat: { supportsAdditionalTools: true, supportsMidConvoSystemMessages: true },
    };

    const routeCases = [
      { name: 'native', requestedRoute: 'native', effectiveRoute: 'native', midSystem: true },
      { name: 'gateway', requestedRoute: 'gateway', effectiveRoute: 'gateway', midSystem: true },
      { name: 'proxy', requestedRoute: 'proxy', effectiveRoute: 'gateway', midSystem: true },
      { name: 'native-without-mid-system', requestedRoute: 'native', effectiveRoute: 'gateway', midSystem: false },
    ];

    for (const routeCase of routeCases) {
      const cwd = join(fixtureRoot, routeCase.name);
      mkdirSync(cwd, { recursive: true });

      const modelRuntime = await sdk.ModelRuntime.create({
        credentials: new ai.InMemoryCredentialStore(),
        modelsPath: null,
        refreshOnCreate: false,
        allowModelNetwork: false,
      });
      modelRuntime.hasConfiguredAuth = () => true;
      modelRuntime.getAuth = async () => ({ auth: { apiKey: makeCodexJwt() }, env: {} });
      modelRuntime.registerProvider('openai-codex', {
        api: 'openai-codex-responses',
        baseUrl: 'https://offline.invalid/v1',
        apiKey: makeCodexJwt(),
        models: [{
          ...baseModel,
          compat: { supportsAdditionalTools: true, supportsMidConvoSystemMessages: routeCase.midSystem },
        }],
      });
      const activeModel = modelRuntime.getModel('openai-codex', 'gpt-5.6-luna');

      const settingsManager = sdk.SettingsManager.inMemory({
        defaultTools: [],
        transport: 'sse',
        cacheWarming: 'off',
        compaction: { enabled: false },
        retry: { enabled: false },
      });
      const sessionManager = sdk.SessionManager.inMemory(cwd);

      const requests = [];
      const queue = [];
      const observed = [];
      const toolResults = [];
      let api;

      globalThis.fetch = async (url, init) => {
        assert.equal(new URL(String(url)).hostname, 'offline.invalid');
        requests.push(decodeFetchBody(init));
        assert.ok(queue.length > 0, `${routeCase.name}: unexpected provider request #${requests.length}`);
        return makeCodexSseResponse(queue.shift(), requests.length);
      };

      const openSession = async () => {
        const loader = new sdk.DefaultResourceLoader({
          cwd,
          agentDir: cwd,
          settingsManager,
          noExtensions: true,
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          noContextFiles: true,
          extensionFactories: [pi => {
            api = pi;
            for (const name of ['baseline_probe', 'late_probe', 'second_probe']) {
              pi.registerTool({
                name,
                label: name,
                description: `Return a harmless ${name} result.`,
                promptSnippet: `${name} SNIPPET`,
                promptGuidelines: [`${name} GUIDELINE`],
                parameters: {
                  type: 'object',
                  properties: { value: { type: 'string' } },
                  required: ['value'],
                  additionalProperties: false,
                },
                execute: async (_id, args) => {
                  observed.push(`${name}:${args.value}`);
                  return { content: [{ type: 'text', text: `observed:${args.value}` }], details: { tool: name, value: args.value } };
                },
              });
            }
            tooltap(pi, {
              agentDir: cwd,
              cwd,
              projectTrusted: false,
              userConfigOverride: {
                defaults: { access: 'on-demand' },
                tools: { baseline_probe: { access: 'always' } },
                routing: { [routeCase.requestedRoute]: ['gpt-^'] },
                notifyOnSessionStart: false,
                diagnostics: false,
              },
            });
          }],
        });
        await loader.reload();
        assert.deepEqual(loader.getExtensions().errors, []);
        const { session } = await sdk.createAgentSession({
          cwd,
          agentDir: cwd,
          model: activeModel,
          modelRuntime,
          resourceLoader: loader,
          settingsManager,
          sessionManager,
          thinkingLevel: 'off',
        });
        await session.bindExtensions({ onError: error => { throw new Error(String(error.error)); } });
        session.subscribe(event => {
          if (event.type === 'tool_execution_end') {
            toolResults.push({ toolName: event.toolName, isError: event.isError, result: event.result });
          }
        });
        return session;
      };

      let session = await openSession();
      try {
        // Prove unpatched stock Pi 1.5.2 (patched APIs absent).
        assert.equal(typeof api.getRegisteredTool, 'undefined', 'stock Pi must not expose patched getRegisteredTool');
        assert.equal(typeof api.setActiveToolsWithDeferred, 'undefined', 'stock Pi must not expose patched setActiveToolsWithDeferred');

        const initialPrompt = session.systemPrompt;
        assert.ok(initialPrompt.includes('baseline_probe SNIPPET') && initialPrompt.includes('baseline_probe GUIDELINE'));
        assert.ok(!initialPrompt.includes('late_probe SNIPPET') && !initialPrompt.includes('late_probe GUIDELINE'));
        assert.ok(!initialPrompt.includes('second_probe SNIPPET') && !initialPrompt.includes('second_probe GUIDELINE'));

        const isNative = routeCase.effectiveRoute === 'native';
        queue.push(
          { type: 'toolCall', name: 'tools', arguments: { request: 'late_probe' } },
          isNative
            ? { type: 'toolCall', name: 'late_probe', arguments: { value: 'first' } }
            : { type: 'toolCall', name: 'tools', arguments: { request: 'late_probe', arguments: { value: 'first' } } },
          { type: 'toolCall', name: 'tools', arguments: { request: 'second_probe' } },
          isNative
            ? { type: 'toolCall', name: 'second_probe', arguments: { value: 'second' } }
            : { type: 'toolCall', name: 'tools', arguments: { request: 'second_probe', arguments: { value: 'second' } } },
          { type: 'text', text: 'Completed probes.' },
        );

        await session.prompt('Enable and run late_probe and second_probe.');
        assert.equal(queue.length, 0);
        assert.deepEqual(observed, ['late_probe:first', 'second_probe:second']);

        const req0 = requests[0];
        const req0Text = JSON.stringify(req0);
        assert.ok(!req0Text.includes('late_probe SNIPPET') && !req0Text.includes('late_probe GUIDELINE'));
        assert.ok(!req0Text.includes('second_probe SNIPPET') && !req0Text.includes('second_probe GUIDELINE'));

        const enableResults = toolResults.filter(entry => entry.toolName === 'tools' && !entry.result?.content?.[0]?.text?.startsWith('observed:'));
        assert.ok(enableResults.length >= 2);
        const lateEnableText = enableResults[0].result.content.map(part => part.text ?? '').join('\n');
        assert.ok(lateEnableText.includes('late_probe SNIPPET') && lateEnableText.includes('late_probe GUIDELINE'));

        for (let i = 1; i < requests.length; i++) {
          assert.equal(requests[i].instructions, req0.instructions, `${routeCase.name}: instructions mutated at request ${i}`);
          assert.deepEqual(requests[i].tools, req0.tools, `${routeCase.name}: top-level tools[] mutated at request ${i}`);
          assert.deepEqual(
            requests[i].input.slice(0, requests[i - 1].input.length),
            requests[i - 1].input,
            `${routeCase.name}: wire input prefix mutated at request ${i}`,
          );
          if (!isNative) {
            const wireJson = JSON.stringify({ tools: requests[i].tools, input: requests[i].input });
            assert.ok(!wireJson.includes('"name":"late_probe"'), `${routeCase.name}: gateway leaked late_probe schema`);
            assert.ok(!wireJson.includes('"name":"second_probe"'), `${routeCase.name}: gateway leaked second_probe schema`);
          }
        }

        if (isNative) {
          const allInputJson = JSON.stringify(requests.at(-1).input);
          assert.ok(allInputJson.includes('"type":"additional_tools"'));
          assert.ok(allInputJson.includes('"name":"late_probe"'));
          assert.ok(allInputJson.includes('"name":"second_probe"'));
        } else {
          assert.equal(session.systemPrompt, initialPrompt, `${routeCase.name}: changed generated systemPrompt`);
          session._refreshToolRegistry({ activeToolNames: session.getActiveToolNames() });
          assert.equal(session.systemPrompt, initialPrompt, `${routeCase.name}: registry refresh reinserted late guidance`);
        }

        // Same-model session restoration.
        await session.dispose();
        session = await openSession();
        assert.equal(api.getActiveTools().includes('late_probe'), true);
        assert.equal(api.getActiveTools().includes('second_probe'), true);
        if (!isNative) {
          assert.equal(session.systemPrompt, initialPrompt, `${routeCase.name}: same-model restore leaked late guidance`);
        }

        queue.push(
          isNative
            ? { type: 'toolCall', name: 'late_probe', arguments: { value: 'restored' } }
            : { type: 'toolCall', name: 'tools', arguments: { request: 'late_probe', arguments: { value: 'restored' } } },
          { type: 'text', text: 'Restored run complete.' },
        );
        await session.prompt('Run restored late_probe.');
        assert.equal(queue.length, 0);
        assert.deepEqual(observed, ['late_probe:first', 'second_probe:second', 'late_probe:restored']);
      } finally {
        await session.dispose();
      }
    }
  } finally {
    globalThis.fetch = originalFetch;
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});
