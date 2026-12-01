// Offline request-path investigation, not a model-behavior or credential test.
// Run: PI_TEST_RUNTIME=/absolute/path/to/pi-coding-agent node --experimental-strip-types tests/fixtures/pi-native-guidance-capture.mjs
// Exit 0: no added late system guidance; 2: captured added guidance; 1: fixture failure.
// Only authentication and HTTP responses are synthetic. The installed SDK,
// agent loop, Tooltap activation, tool execution and provider serializer run normally.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { zstdDecompressSync } from 'node:zlib';
import { isDeepStrictEqual } from 'node:util';
import { registerHooks } from 'node:module';

assert.ok(process.env.PI_TEST_RUNTIME, 'Set PI_TEST_RUNTIME to the actual installed Pi package directory');
const runtimeRoot = await realpath(resolve(process.env.PI_TEST_RUNTIME));
// The extension must see the same SDK version as its session, even when the
// editable checkout has an older development dependency. This only redirects
// module resolution inside this disposable probe process.
const sdkUrl = pathToFileURL(join(runtimeRoot, 'dist/index.js')).href;
const resolution = registerHooks({ resolve(specifier, context, nextResolve) {
  return specifier === '@earendil-works/pi-coding-agent'
    ? { url: sdkUrl, shortCircuit: true } : nextResolve(specifier, context);
} });
const sdk = await import(sdkUrl);
const { default: tooltap } = await import('../../extensions/tooltap/extensions/index.ts');
const aiRoot = join(runtimeRoot, 'node_modules/@earendil-works/pi-ai');
const ai = await import(pathToFileURL(join(aiRoot, 'dist/index.js')).href);
const runtimePackage = JSON.parse(await readFile(join(runtimeRoot, 'package.json'), 'utf8'));
const version = runtimePackage.version;
const hash = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
const lateName = 'late_guidance_sentinel';
const lateSnippet = 'NATIVE_LATE_SNIPPET_9B107C';
const lateGuideline = 'NATIVE_LATE_GUIDELINE_2F74D1';
const baselineSnippet = 'NATIVE_BASELINE_SNIPPET_8AC516';
const hasLateGuidance = value => {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.includes(lateSnippet) || text.includes(lateGuideline);
};
const guidancePresence = value => {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return { snippet: text.includes(lateSnippet), guideline: text.includes(lateGuideline) };
};
const directory = await mkdtemp(join(tmpdir(), 'pi-native-guidance-'));
const originalFetch = globalThis.fetch;
const captures = [], executions = [], hookErrors = [], turns = [];
let session, userTurn = 0, httpCalls = 0;
const deadline = setTimeout(() => {
  console.error('Native guidance fixture exceeded its 15-second deadline');
  process.exitCode = 1;
  void session?.abort();
}, 15_000);
function failureDiagnostic(phase) {
  const assistant = session?.messages.filter(message => message.role === 'assistant').at(-1);
  return JSON.stringify({ phase, httpCalls, turns,
    lastAssistant: assistant ? { stopReason: assistant.stopReason, errorMessage: assistant.errorMessage?.slice(0, 1600) } : null,
    hookErrors: hookErrors.map(error => ({ event: error.event, message: String(error.message ?? error.error).slice(0, 800) })) });
}
function assertRequestCount(expected, phase) {
  assert.equal(captures.length, expected, failureDiagnostic(phase));
}

function scriptedResponse(index) {
  const item = index < 2
    ? { type: 'function_call', id: `fc_fixture_${index}`, call_id: `call_fixture_${index}`, name: index === 0 ? 'tools' : lateName,
        arguments: JSON.stringify(index === 0 ? { request: lateName } : { value: 'actual-tool-execution' }), status: 'completed' }
    : { type: 'message', id: `msg_fixture_${index}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: `fixture response ${index}`, annotations: [] }] };
  const response = { id: `resp_fixture_${index}`, status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
  const events = [
    { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, ...(item.type === 'function_call' ? { arguments: '' } : { content: [] }) } },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response },
  ];
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

try {
  // No socket is opened. Reject unexpected requests instead of delegating to fetch.
  globalThis.fetch = async (url, init) => {
    assert.equal(new URL(String(url)).hostname, 'chatgpt.com');
    assert.equal(new URL(String(url)).pathname, '/backend-api/codex/responses');
    assert.ok(httpCalls < 4, 'Unexpected provider request or retry');
    assert.equal(captures.length, httpCalls + 1, 'Capture must come from the real provider payload hook');
    const body = new Headers(init.headers).get('content-encoding') === 'zstd'
      ? zstdDecompressSync(init.body).toString('utf8') : String(init.body);
    // JSON transport legitimately omits optional undefined fields (e.g. message.phase).
    assert.deepEqual(JSON.parse(body), JSON.parse(JSON.stringify(captures.at(-1).payload)), 'Observed hook must match the final serialized transport body');
    captures.at(-1).payload = JSON.parse(body);
    return scriptedResponse(httpCalls++);
  };
  const modelRuntime = await sdk.ModelRuntime.create({ credentials: new ai.InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
  const registeredModel = modelRuntime.getModel('openai-codex', process.env.PI_TEST_MODEL ?? 'gpt-5.6-luna');
  assert.ok(registeredModel, 'Requested model must exist in this installed runtime');
  assert.equal(registeredModel.compat?.supportsAdditionalTools, true, 'Choose a real native-deferred model');
  const model = registeredModel;
  // Authentication is explicitly outside this probe. No host store or OAuth refresh.
  const fakeToken = `fixture.${Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'offline-fixture' } })).toString('base64')}.unsigned`;
  modelRuntime.hasConfiguredAuth = provider => provider === model.provider;
  modelRuntime.getAuth = async () => ({ auth: { apiKey: fakeToken }, env: {} });
  const settingsManager = sdk.SettingsManager.inMemory({ transport: 'sse', cacheWarming: 'off', compaction: { enabled: false }, retry: { enabled: false } });
  const sessionManager = sdk.SessionManager.inMemory(directory);
  let api;
  const resourceLoader = new sdk.DefaultResourceLoader({
    cwd: directory, agentDir: directory, settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    extensionFactories: [pi => {
      api = pi;
      for (const [name, snippet, guideline] of [['baseline_guidance_sentinel', baselineSnippet, 'NATIVE_BASELINE_GUIDELINE'], [lateName, lateSnippet, lateGuideline]]) {
        pi.registerTool({ name, label: name, description: `Offline sentinel ${name}.`, promptSnippet: snippet, promptGuidelines: [guideline],
          parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false },
          execute: async (_id, args) => { executions.push({ name, value: args.value }); return { content: [{ type: 'text', text: args.value }] }; },
        });
      }
      tooltap(pi, { userConfigOverride: { policy: { core: ['baseline_guidance_sentinel'] }, routing: { native: ['gpt-^'] }, notifyOnSessionStart: false, logPayloads: false } });
      pi.on('before_agent_start', event => { turns.push({ userTurn, selectedTools: [...event.systemPromptOptions.selectedTools], hasLateGuidance: hasLateGuidance(event.systemPrompt) }); });
      pi.on('before_provider_request', (event, ctx) => { captures.push({ userTurn, payload: structuredClone(event.payload), effectiveSystemGuidance: guidancePresence(ctx.getSystemPrompt()) }); });
    }],
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  ({ session } = await sdk.createAgentSession({ cwd: directory, agentDir: directory, model, modelRuntime, resourceLoader, settingsManager, sessionManager, noTools: 'builtin', thinkingLevel: 'off' }));
  await session.bindExtensions({ onError: error => { hookErrors.push(error); } });
  assert.equal(typeof api.setActiveToolsWithDeferred, 'function', 'Actual runtime lacks native deferred API; do not patch it for this capture');
  assert.equal(typeof api.getRegisteredTool, 'function');
  assert.ok(session.systemPrompt.includes(baselineSnippet));
  assert.equal(hasLateGuidance(session.systemPrompt), false);
  userTurn = 1;
  await session.prompt('Fixture first user turn: scripted enablement and execution.');
  assertRequestCount(3, 'Expected baseline, enablement continuation and execution continuation');
  assert.deepEqual(executions, [{ name: lateName, value: 'actual-tool-execution' }]);
  const activation = session.messages.find(message => message.role === 'toolResult' && message.toolName === 'tools');
  assert.equal(activation?.details?.strategy, 'native', 'Gateway fallback is not a native-route proof');
  const declaration = session.messages.find(message => message.role === 'system' && message.toolsAdded?.some(tool => tool.name === lateName));
  assert.ok(declaration, 'Real Pi 0.87 agent loop must record the late declaration as a system toolsAdded delta');
  assert.deepEqual(guidancePresence(activation.content), { snippet: true, guideline: true }, 'Activation must retain both parts of the usage contract');
  userTurn = 2;
  await session.prompt('Fixture following user turn: finish without another tool call.');
  assertRequestCount(4, 'Expected following-user-turn provider request');
  assert.equal(httpCalls, 4, failureDiagnostic('Expected fourth transport body to pass exact equality'));
  assert.deepEqual(hookErrors, []);
  const baseline = captures[0].payload;
  assert.ok(baseline.instructions.includes(baselineSnippet));
  assert.equal(hasLateGuidance(baseline), false);
  assert.deepEqual(baseline.tools.map(tool => tool.name).sort(), ['baseline_guidance_sentinel', 'tools']);
  const labels = ['baseline', 'after-enable-same-turn', 'after-execution-same-turn', 'following-user-turn'];
  const observations = captures.map(({ userTurn: turn, payload, effectiveSystemGuidance }, index) => {
    const declarations = payload.input.filter(item => item.type === 'additional_tools' || item.type === 'tool_search_output');
    const systemItems = payload.input.filter(item => !declarations.includes(item) && (item.role === 'system' || item.role === 'developer'));
    return {
      phase: labels[index], userTurn: turn,
      leadingInstructionsEqualBaseline: payload.instructions === baseline.instructions,
      leadingInstructionsHaveLateGuidance: hasLateGuidance(payload.instructions),
      conversationSystemItemsHaveLateGuidance: hasLateGuidance(systemItems),
      guidance: { leadingInstructions: guidancePresence(payload.instructions), conversationSystem: guidancePresence(systemItems),
        activationResult: guidancePresence(payload.input.filter(item => item.type === 'function_call_output')), effectiveSystem: effectiveSystemGuidance },
      ordinaryDeclarationsEqualBaseline: JSON.stringify(payload.tools) === JSON.stringify(baseline.tools),
      ordinaryDeclarationNames: payload.tools.map(tool => tool.name),
      ordinaryDeclarationsContainLateTool: payload.tools.some(tool => tool.name === lateName),
      deferredDeclarationContainers: declarations.map(item => ({ type: item.type, names: item.tools.map(tool => tool.name) })),
      existingInputPrefixUnchanged: index === 0 || JSON.stringify(payload.input.slice(0, captures[index - 1].payload.input.length)) === JSON.stringify(captures[index - 1].payload.input),
      inputKinds: payload.input.map(item => item.type ?? item.role),
      inputShape: payload.input.map(item => ({ type: item.type, role: item.role, keys: Object.keys(item),
        ...(Array.isArray(item.tools) ? { tools: item.tools.map(tool => tool.name) } : {}) })),
      instructionHash: hash(payload.instructions), declarationHash: hash(payload.tools),
    };
  });
  const declarationDiagnostic = { modelCompat: model.compat, observations,
    systemChanges: session.messages.filter(message => message.role === 'system').map(message => ({ sections: Object.keys(message.sections ?? {}),
      toolsAdded: message.toolsAdded?.map(tool => tool.name), toolsRemoved: message.toolsRemoved?.map(tool => tool.name) })) };
  const serializedLate = captures[1].payload.input.flatMap(item => item.type === 'additional_tools' || item.type === 'tool_search_output' ? item.tools : []).find(tool => tool.name === lateName);
  const contractIssues = [];
  if (!serializedLate) contractIssues.push('After-enable request did not carry the late schema in an additional_tools/tool_search_output container');
  else if (!isDeepStrictEqual(serializedLate.parameters, api.getRegisteredTool(lateName).parameters)) contractIssues.push('Deferred schema differs from the registered schema');
  for (const observation of observations) {
    if (observation.ordinaryDeclarationsContainLateTool) contractIssues.push(`${observation.phase}: late tool appeared in ordinary declarations`);
    if (observation.leadingInstructionsHaveLateGuidance || observation.conversationSystemItemsHaveLateGuidance) contractIssues.push(`${observation.phase}: late guidance appeared in system instructions`);
  }
  const sourceHashes = Object.fromEntries(await Promise.all(['dist/core/agent-session.js', 'dist/core/system-prompt.js', 'node_modules/@earendil-works/pi-ai/dist/api/openai-codex-responses.js'].map(async name => [name, hash(await readFile(join(runtimeRoot, name), 'utf8'))])));
  const next = observations.at(-1);
  const previous = observations.at(-2);
  const containsSystemGuidance = next.leadingInstructionsHaveLateGuidance || next.conversationSystemItemsHaveLateGuidance;
  const previousContainsSystemGuidance = previous.leadingInstructionsHaveLateGuidance || previous.conversationSystemItemsHaveLateGuidance;
  console.log(JSON.stringify({ runtimeRoot, version, node: process.version, model: { provider: model.provider, api: model.api, id: model.id, compat: model.compat }, sourceHashes,
    loadedEntry: 'dist/index.js (unbundled SDK)', cliEntry: runtimePackage.bin?.pi,
    runtimeCapabilities: { getRegisteredTool: typeof api.getRegisteredTool, setActiveToolsWithDeferred: typeof api.setActiveToolsWithDeferred, declarationMetadata: 'system.toolsAdded', provenance: 'Installed source as found; no fixture patches; compatibility API presence does not establish pristine upstream provenance' },
    method: 'Isolated Pi SDK + Tooltap, generated system prompt, actual session.prompt, registered execution and installed provider serializer; synthetic auth and in-memory SSE; no network, host prompts, Guidepin or other host extensions; separate CLI bundle not exercised',
    turns, observations, systemChanges: declarationDiagnostic.systemChanges, contractIssues, nextUserTurnContainsSystemGuidance: containsSystemGuidance,
    nextUserTurnIntroducesSystemGuidance: containsSystemGuidance && !previousContainsSystemGuidance }, null, 2));
  if (contractIssues.length) process.exitCode = 2;
} finally {
  clearTimeout(deadline);
  await session?.abort();
  session?.dispose();
  globalThis.fetch = originalFetch;
  resolution.deregister();
  await rm(directory, { recursive: true, force: true });
}
