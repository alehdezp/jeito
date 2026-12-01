// Isolated bundled-CLI counterpart. Root drives two RPC prompts, waiting for
// agent_settled between them. Never load this fixture in an ordinary Pi session.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { buildSessionContext, getAgentDir } from '@earendil-works/pi-coding-agent';
import tooltap from '../../extensions/tooltap/extensions/index.ts';

const late = 'late_guidance_sentinel', snippet = 'NATIVE_LATE_SNIPPET_9B107C', guideline = 'NATIVE_LATE_GUIDELINE_2F74D1';
const baseline = 'baseline_guidance_sentinel', baselineSnippet = 'NATIVE_BASELINE_SNIPPET_8AC516';
const hash = (value: any) => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
const presence = (value: any) => { const text = typeof value === 'string' ? value : JSON.stringify(value); return { snippet: text.includes(snippet), guideline: text.includes(guideline) }; };
const present = (value: any) => { const result = presence(value); return result.snippet || result.guideline; };
const identity = (model: any) => ({ provider: model?.provider, api: model?.api, id: model?.id, compat: model?.compat });
function sse(index: number) {
  const item = index < 2
    ? { type: 'function_call', id: `fc_fixture_${index}`, call_id: `call_fixture_${index}`, name: index === 0 ? 'tools' : late,
        arguments: JSON.stringify(index === 0 ? { request: late } : { value: 'actual-tool-execution' }), status: 'completed' }
    : { type: 'message', id: `msg_fixture_${index}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: `fixture response ${index}`, annotations: [] }] };
  const response = { id: `resp_fixture_${index}`, status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
  return new Response([
    { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, ...(item.type === 'function_call' ? { arguments: '' } : { content: [] }) } },
    { type: 'response.output_item.done', output_index: 0, item }, { type: 'response.completed', response },
  ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
}

export default function fixture(pi: any) {
  assert.equal(process.env.PI_NATIVE_GUIDANCE_FIXTURE, 'isolated-rpc');
  assert.ok(process.env.PI_NATIVE_GUIDANCE_AGENT_DIR, 'Explicit owned temporary agent directory required');
  assert.equal(realpathSync(getAgentDir()), realpathSync(process.env.PI_NATIVE_GUIDANCE_AGENT_DIR));
  for (const flag of ['--offline', '--no-session', '--no-builtin-tools', '--no-context-files', '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-themes']) assert.ok(process.argv.includes(flag), `Missing ${flag}`);
  assert.equal(process.argv[process.argv.indexOf('--mode') + 1], 'rpc');
  for (const flag of ['--system-prompt', '--append-system-prompt']) assert.equal(process.argv[process.argv.indexOf(flag) + 1], '', `${flag} must explicitly disable prompt-file discovery`);
  const settings = JSON.parse(readFileSync(join(getAgentDir(), 'settings.json'), 'utf8'));
  assert.equal(settings.transport, 'sse', 'Temporary fixture settings must prevent WebSocket transport');
  assert.equal(settings.cacheWarming, 'off');
  const originalFetch = globalThis.fetch, captures: any[] = [], executions: any[] = [], turns: any[] = [];
  let httpCalls = 0, userTurn = 0, timeout: NodeJS.Timeout | undefined, reported = false;
  const emit = (kind: string, data: any) => process.stderr.write(`NATIVE_GUIDANCE_${kind} ${JSON.stringify(data)}\n`);
  globalThis.fetch = async (url: any, init: any) => {
    assert.equal(new URL(String(url)).href, 'https://chatgpt.com/backend-api/codex/responses');
    assert.ok(httpCalls < 4, 'Unexpected provider request or retry');
    assert.equal(captures.length, httpCalls + 1, 'Request must pass through the real provider hook');
    const body = new Headers(init.headers).get('content-encoding') === 'zstd' ? zstdDecompressSync(init.body).toString('utf8') : String(init.body);
    const payload = JSON.parse(body);
    assert.deepEqual(payload, JSON.parse(JSON.stringify(captures.at(-1).payload)), 'Final transport differs from observed serialized payload');
    captures.at(-1).payload = payload;
    return sse(httpCalls++);
  };
  for (const [name, promptSnippet, promptGuideline] of [[baseline, baselineSnippet, 'NATIVE_BASELINE_GUIDELINE'], [late, snippet, guideline]]) {
    pi.registerTool({ name, label: name, description: `Offline sentinel ${name}.`, promptSnippet, promptGuidelines: [promptGuideline],
      parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false },
      execute: async (_id: string, args: any) => { executions.push({ name, value: args.value }); return { content: [{ type: 'text', text: args.value }] }; },
    });
  }
  tooltap(pi, { userConfigOverride: { policy: { core: [baseline] }, routing: { native: ['gpt-^'] }, notifyOnSessionStart: false, logPayloads: false } });
  pi.on('session_start', (_event: any, ctx: any) => {
    assert.equal(typeof pi.setActiveToolsWithDeferred, 'function');
    assert.equal(typeof pi.getRegisteredTool, 'function');
    emit('READY', { cli: realpathSync(process.argv[1]), model: identity(ctx.model), registeredModel: identity(ctx.modelRegistry.find('openai-codex', ctx.model.id)) });
  });
  pi.on('before_agent_start', (event: any) => {
    userTurn++;
    assert.ok(userTurn <= 2, 'Fixture expects exactly two user turns');
    turns.push({ userTurn, selectedTools: [...event.systemPromptOptions.selectedTools], guidance: presence(event.systemPrompt) });
    timeout = setTimeout(() => { emit('FAILURE', { reason: 'Fixture request exceeded 15 seconds', userTurn, httpCalls }); process.exit(1); }, 15_000);
  });
  pi.on('before_provider_request', (event: any, ctx: any) => {
    captures.push({ userTurn, payload: structuredClone(event.payload), model: identity(ctx.model), effectiveSystemGuidance: presence(ctx.getSystemPrompt()) });
  });
  pi.on('agent_settled', (_event: any, ctx: any) => {
    clearTimeout(timeout);
    if (!userTurn || reported) return;
    let messages: any[] = [];
    try {
      messages = buildSessionContext(ctx.sessionManager.getEntries(), ctx.sessionManager.getLeafId()).messages;
      assert.equal(captures.length, userTurn === 1 ? 3 : 4);
      assert.equal(httpCalls, captures.length);
      assert.deepEqual(executions, [{ name: late, value: 'actual-tool-execution' }]);
      const activation = messages.find(message => message.role === 'toolResult' && message.toolName === 'tools');
      assert.equal(activation?.details?.strategy, 'native');
      assert.deepEqual(presence(activation.content), { snippet: true, guideline: true });
      assert.ok(messages.some(message => message.role === 'system' && message.toolsAdded?.some((tool: any) => tool.name === late)));
      if (userTurn === 1) { emit('FIRST_SETTLED', { httpCalls, nativeActivation: true, directExecution: true }); return; }
      reported = true;
      const first = captures[0].payload;
      assert.deepEqual(first.tools.map((tool: any) => tool.name).sort(), [baseline, 'tools']);
      assert.ok(first.instructions.includes(baselineSnippet));
      assert.equal(present(first), false);
      const phases = ['baseline', 'after-enable-same-turn', 'after-execution-same-turn', 'following-user-turn'];
      const observations = captures.map((capture, index) => {
        const { payload } = capture;
        const declarations = payload.input.filter((item: any) => item.type === 'additional_tools' || item.type === 'tool_search_output');
        const systems = payload.input.filter((item: any) => !declarations.includes(item) && ['system', 'developer'].includes(item.role));
        return { phase: phases[index], userTurn: capture.userTurn, requestTimeModel: capture.model, wireModel: payload.model,
          leadingInstructionsEqualBaseline: payload.instructions === first.instructions,
          guidance: { leading: presence(payload.instructions), conversationSystem: presence(systems), activation: presence(payload.input.filter((item: any) => item.type === 'function_call_output')), effectiveSystem: capture.effectiveSystemGuidance },
          ordinaryDeclarationsEqualBaseline: JSON.stringify(payload.tools) === JSON.stringify(first.tools), ordinaryDeclarationNames: payload.tools.map((tool: any) => tool.name),
          deferredDeclarationContainers: declarations.map((item: any) => ({ type: item.type, names: item.tools.map((tool: any) => tool.name) })),
          existingInputPrefixUnchanged: index === 0 || JSON.stringify(payload.input.slice(0, captures[index - 1].payload.input.length)) === JSON.stringify(captures[index - 1].payload.input),
          instructionHash: hash(payload.instructions), declarationHash: hash(payload.tools) };
      });
      const cli = realpathSync(process.argv[1]), packageRoot = dirname(dirname(dirname(cli)));
      const systemChanges = messages.filter(message => message.role === 'system').map(message => ({ sections: Object.keys(message.sections ?? {}), toolsAdded: message.toolsAdded?.map((tool: any) => tool.name), toolsRemoved: message.toolsRemoved?.map((tool: any) => tool.name) }));
      emit('RESULT', { cli, cliHash: hash(readFileSync(cli, 'utf8')), version: JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')).version,
        method: 'Actual bundled CLI, two RPC prompts, native Tooltap activation/direct execution, synthetic CLI auth and in-memory SSE transport; no external request or host prompt/settings edits',
        httpCalls, turns, observations, systemChanges });
    } catch (error: any) {
      reported = true;
      process.exitCode = 1;
      const assistant = messages.filter(message => message.role === 'assistant').at(-1);
      emit('FAILURE', { message: error.message.slice(0, 1200), userTurn, httpCalls, captureCount: captures.length, lastAssistant: { stopReason: assistant?.stopReason, errorMessage: assistant?.errorMessage?.slice(0, 1200) } });
    }
  });
  pi.on('session_shutdown', () => { clearTimeout(timeout); globalThis.fetch = originalFetch; });
}
