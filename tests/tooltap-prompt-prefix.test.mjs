import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_STOCK_ROOT = resolve(dirname(process.execPath), '..', 'lib', 'node_modules', '@earendil-works', 'pi-coding-agent');
const stockRoot = process.env.PI_STOCK_ROOT
  ?? (existsSync(DEFAULT_STOCK_ROOT)
    ? DEFAULT_STOCK_ROOT
    : dirname(dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent')))));
const stockParentUrl = pathToFileURL(join(stockRoot, 'package.json')).href;
const stockDistPrefix = pathToFileURL(join(stockRoot, 'dist/')).href;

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
        return { format: 'module', source: readFileSync(join(dir, match), 'utf8'), shortCircuit: true };
      }
    }
    return nextLoad(url, context);
  },
});

const { SessionManager, convertToLlm } = await import('@earendil-works/pi-coding-agent');
const { convertResponsesMessages, convertResponsesTools, getResponsesToolSupport } = await import('@earendil-works/pi-ai/api/openai-responses-shared');
const { resolveTranscript, resolveTranscriptTools, toToolDeclaration } = await import('@earendil-works/pi-ai/utils/transcript');
const { default: tooltap } = await import('../extensions/tooltap/extensions/index.ts');
const { default: promptRuntime } = await import('../extensions/guidepin/index.ts');

test.after(() => {
  moduleHooks.deregister();
});

for (const route of ['gateway', 'proxy', 'native']) {
  test(`${route}: fixed-system Pi persistence/serialization preserves reminder and history prefixes`, async () => {
    const tempDir = mkdtempSync(join(tmpdir(), `tooltap-prefix-${route}-`));
    try {
      const session = SessionManager.inMemory(tempDir);
      const handlers = new Map();
      const eventListeners = new Map();
      const registry = new Map();
      let active = [];
      let tokens = 1000;
      const instructions = 'fixed system instructions';
      const model = {
        provider: 'openai-codex',
        api: 'openai-codex-responses',
        id: 'gpt-5.6-luna',
        input: ['text'],
        reasoning: true,
        compat: { supportsAdditionalTools: true, supportsMidConvoSystemMessages: true },
      };

      const computeLoadout = () => {
        const activeTools = active
          .map(name => registry.get(name))
          .filter(tool => tool && (tool.exposure ?? 'direct') !== 'hidden');
        const activeSet = new Set(activeTools.map(tool => tool.name));
        const callable = [...registry.values()].filter(tool => {
          const exposure = tool.exposure ?? 'direct';
          if (exposure === 'hidden' || exposure === 'model-only') return false;
          return exposure === 'codemode' || exposure === 'deferred' || activeSet.has(tool.name);
        });
        const loadout = {
          declared: activeTools,
          callable,
          registered: [...registry.values()],
          getExposure: name => registry.get(name)?.exposure ?? 'direct',
          getNamespace: name => registry.get(name)?.namespace,
          getPromptGuidelines: name => registry.get(name)?.promptGuidelines ?? [],
        };
        const descriptions = new Map();
        const hidden = new Set();
        for (const tool of activeTools) {
          if (typeof tool.prepareLoadout !== 'function') continue;
          const changes = tool.prepareLoadout(loadout);
          for (const [name, desc] of Object.entries(changes?.descriptions ?? {})) {
            descriptions.set(name, desc);
          }
          for (const name of changes?.hiddenDeclarations ?? []) {
            hidden.add(name);
          }
        }
        const visibleDeclared = activeTools
          .filter(tool => !hidden.has(tool.name))
          .map(tool => (descriptions.has(tool.name) ? { ...tool, description: descriptions.get(tool.name) } : tool));
        return { visibleDeclared, hidden, callable };
      };

      const pi = {
        on: (name, handler) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
        events: {
          on(name, handler) {
            const list = [...(eventListeners.get(name) ?? []), handler];
            eventListeners.set(name, list);
            return () => {
              eventListeners.set(name, (eventListeners.get(name) ?? []).filter(fn => fn !== handler));
            };
          },
          emit(name, payload) {
            for (const handler of eventListeners.get(name) ?? []) handler(payload);
          },
        },
        registerTool: definition => registry.set(definition.name, definition),
        getAllTools: () => [...registry.values()],
        getActiveTools: () => [...active],
        setActiveTools: names => {
          const requested = new Set(names);
          const kept = active.filter(name => requested.has(name));
          active = [...new Set([...kept, ...requested])];
        },
        getThinkingLevel: () => 'off',
        registerCommand() {},
        registerEntryRenderer() {},
        registerMessageRenderer() {},
        registerShortcut() {},
        sendMessage() {},
        sendUserMessage() {},
        appendEntry: (name, data) => session.appendCustomEntry(name, data),
      };

      assert.equal(typeof pi.getRegisteredTool, 'undefined');
      assert.equal(typeof pi.setActiveToolsWithDeferred, 'undefined');

      const ctx = {
        model,
        cwd: tempDir,
        sessionManager: session,
        getContextUsage: () => ({ tokens }),
        getSystemPrompt: () => instructions,
        getSystemPromptOptions: () => ({
          toolSnippets: Object.fromEntries([...registry.values()].flatMap(t => (t.promptSnippet ? [[t.name, t.promptSnippet]] : []))),
          toolGuidelines: Object.fromEntries([...registry.values()].flatMap(t => (t.promptGuidelines ? [[t.name, t.promptGuidelines]] : []))),
        }),
        getCallableTools: () => computeLoadout().callable,
        async executeTool(name, args, options = {}) {
          const toolCall = { type: 'toolCall', id: 'nested_call', name, arguments: args };
          const target = computeLoadout().callable.find(tool => tool.name === name);
          if (!target) {
            return { toolCall, result: { content: [{ type: 'text', text: `Tool ${name} not found` }], details: {} }, isError: true };
          }
          for (const handler of handlers.get('tool_call') ?? []) {
            const verdict = await handler({ type: 'tool_call', toolName: name, toolCallId: toolCall.id, parentToolCallId: 'parent', input: args }, ctx);
            if (verdict?.block) {
              return { toolCall, result: { content: [{ type: 'text', text: verdict.reason || `Tool ${name} blocked` }], details: {} }, isError: true };
            }
          }
          const result = await target.execute(toolCall.id, args, options.signal, options.onUpdate, ctx);
          return { toolCall, result, isError: Boolean(result?.isError) };
        },
        ui: { setStatus() {}, notify() {}, getEditorText: () => '' },
      };

      pi.registerTool({
        name: 'prefix_probe',
        label: 'prefix_probe',
        description: 'Return a harmless fixture value.',
        promptSnippet: 'PREFIX_PROBE_SNIPPET',
        promptGuidelines: ['PREFIX_PROBE_GUIDELINE'],
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        execute: async () => ({ content: [{ type: 'text', text: 'fixture-result' }], details: {} }),
      });

      tooltap(pi, {
        agentDir: tempDir,
        cwd: tempDir,
        projectTrusted: false,
        userConfigOverride: {
          defaults: { access: 'on-demand' },
          routing: { [route]: ['gpt-^'] },
          notifyOnSessionStart: false,
          diagnostics: false,
        },
      });
      const stowStartHandlers = handlers.get('before_agent_start') ?? [];
      promptRuntime(pi);
      for (const handler of handlers.get('session_start') ?? []) await handler({}, ctx);

      let sequence = 0;
      const declaredAtIndex = [];
      const seenDeclared = new Set();

      async function turn(prompt) {
        session.appendMessage({ role: 'user', content: prompt, timestamp: 1 });
        for (const handler of handlers.get('before_agent_start') ?? []) {
          const result = await handler({ prompt, systemPrompt: instructions, systemPromptOptions: ctx.getSystemPromptOptions() }, ctx);
          assert.equal(result?.systemPrompt, undefined);
          if (result?.message) {
            const m = result.message;
            session.appendCustomMessageEntry(m.customType, m.content, m.display, m.details);
          }
        }
      }

      async function request() {
        let messages = session.buildSessionContext().messages;
        for (const handler of handlers.get('context') ?? []) {
          messages = (await handler({ messages }, ctx))?.messages ?? messages;
        }
        const { visibleDeclared } = computeLoadout();
        const newlyVisible = visibleDeclared.filter(tool => !seenDeclared.has(tool.name));
        for (const tool of newlyVisible) seenDeclared.add(tool.name);
        if (declaredAtIndex.length === 0) {
          declaredAtIndex.push({ index: 0, tools: visibleDeclared.map(toToolDeclaration) });
        } else if (newlyVisible.length > 0) {
          declaredAtIndex.push({ index: messages.length, tools: newlyVisible.map(toToolDeclaration) });
        }

        const llmMessages = convertToLlm(messages);
        const transcriptMessages = [{ role: 'system', content: instructions, toolsAdded: declaredAtIndex[0].tools, timestamp: 1 }];
        let nextBoundary = 1;
        for (let i = 0; i < llmMessages.length; i++) {
          while (nextBoundary < declaredAtIndex.length && declaredAtIndex[nextBoundary].index <= i) {
            transcriptMessages.push({ role: 'system', content: '', toolsAdded: declaredAtIndex[nextBoundary].tools, timestamp: 1 });
            nextBoundary++;
          }
          transcriptMessages.push(llmMessages[i]);
        }
        while (nextBoundary < declaredAtIndex.length) {
          transcriptMessages.push({ role: 'system', content: '', toolsAdded: declaredAtIndex[nextBoundary].tools, timestamp: 1 });
          nextBoundary++;
        }

        const resolved = resolveTranscript({ messages: transcriptMessages }, model.compat.supportsMidConvoSystemMessages);
        const transcriptTools = resolveTranscriptTools(
          resolved.messages,
          getResponsesToolSupport({
            supportsMidConvoSystemMessages: model.compat.supportsMidConvoSystemMessages,
            supportsAdditionalTools: model.compat.supportsAdditionalTools,
          }),
        );
        let payload = {
          instructions,
          prompt_cache_key: 'stable-fixture-session',
          tools: convertResponsesTools(transcriptTools.requestTools, { strict: null }),
          input: convertResponsesMessages(model, resolved, new Set(['openai-codex']), {
            includeSystemPrompt: false,
            supportsMidConvoSystemMessages: model.compat.supportsMidConvoSystemMessages,
            supportsAdditionalTools: model.compat.supportsAdditionalTools,
            toolOptions: { strict: null },
          }),
        };
        for (const handler of handlers.get('before_provider_request') ?? []) {
          const next = await handler({ payload }, ctx);
          assert.equal(next, undefined, 'before_provider_request must remain observational');
        }
        return structuredClone(payload);
      }

      async function invoke(name, args) {
        const id = `call_${++sequence}`;
        for (const handler of handlers.get('tool_call') ?? []) {
          const verdict = await handler({ type: 'tool_call', toolName: name, toolCallId: id, input: args }, ctx);
          assert.ok(!verdict?.block, `unexpected block for ${name}: ${verdict?.reason}`);
        }
        const result = await registry.get(name).execute(id, args, undefined, undefined, ctx);
        session.appendMessage({
          role: 'assistant',
          provider: model.provider,
          api: model.api,
          model: model.id,
          timestamp: 1,
          stopReason: 'toolUse',
          content: [{ type: 'toolCall', id, name, arguments: args }],
        });
        session.appendMessage({
          role: 'toolResult',
          toolName: name,
          toolCallId: id,
          timestamp: 1,
          isError: Boolean(result?.isError),
          ...result,
        });
      }

      await turn('first user request');
      let previous = await request();
      const first = structuredClone(previous);

      async function unchanged({ expectProbeDeclared }) {
        const next = await request();
        assert.equal(next.instructions, previous.instructions);
        assert.equal(next.prompt_cache_key, previous.prompt_cache_key);
        assert.deepEqual(next.tools, previous.tools);
        assert.deepEqual(next.input.slice(0, previous.input.length), previous.input);
        const serialized = JSON.stringify({ tools: next.tools, input: next.input });
        if (expectProbeDeclared) {
          assert.ok(serialized.includes('"name":"prefix_probe"'), 'native route should declare prefix_probe in additional_tools');
        } else {
          assert.ok(!serialized.includes('"name":"prefix_probe"'), `${route} route must keep prefix_probe declaration hidden`);
        }
        previous = next;
      }

      const isNative = route === 'native';
      await invoke('tools', { request: 'prefix_probe' });
      await unchanged({ expectProbeDeclared: isNative });
      for (let i = 0; i < 3; i++) {
        await invoke(isNative ? 'prefix_probe' : 'tools', isNative ? {} : { request: 'prefix_probe', arguments: {} });
        await unchanged({ expectProbeDeclared: isNative });
      }
      session.appendCustomMessageEntry('subagent_result', 'asynchronous result', false);
      await unchanged({ expectProbeDeclared: isNative });
      tokens = 120_000;
      const prevPeriodic = process.env.JEITO_PERIODIC_REFRESH;
      delete process.env.JEITO_PERIODIC_REFRESH;
      try {
        await turn('new user request at 120K stays silent by default');
        await unchanged({ expectProbeDeclared: isNative });
        assert.doesNotMatch(JSON.stringify(previous.input), /append-salience-refresh/);
        process.env.JEITO_PERIODIC_REFRESH = '1';
        await turn('new user request at refresh threshold with explicit opt-in');
        await unchanged({ expectProbeDeclared: isNative });
        assert.match(JSON.stringify(previous.input), /append-salience-refresh/);
        await turn('next user request in the same bucket');
        await unchanged({ expectProbeDeclared: isNative });
        // Restart the reminder extension against the SAME persisted session.
        handlers.set('before_agent_start', stowStartHandlers);
        promptRuntime(pi);
        await turn('same-model resumed user request');
        await unchanged({ expectProbeDeclared: isNative });
        assert.equal(JSON.stringify(previous.input).split('<append-salience-refresh>').length - 1, 1);
        assert.deepEqual(previous.input.slice(0, first.input.length), first.input);
      } finally {
        if (prevPeriodic === undefined) delete process.env.JEITO_PERIODIC_REFRESH;
        else process.env.JEITO_PERIODIC_REFRESH = prevPeriodic;
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
}
