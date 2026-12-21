import assert from 'node:assert/strict';
import test from 'node:test';
import { readBackgroundSource } from './helpers/background-source.mjs';
import vm from 'node:vm';
import { asWebProvider } from '../src/domain/generation-ui.ts';
import { TeamGatewayUnavailable, teamGatewayRequest } from '../src/background/team-gateway-http.ts';
import { readFile } from 'node:fs/promises';
const source = await readBackgroundSource();
function section(start, end) { return source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start))); }
function runtime(overrides = {}) {
  const calls = [];
  const active = { job: { id: 'job-a', resultDelivery: 'chunks' }, startedAt: Date.now() };
  const context = vm.createContext({
    Map, Promise, Date, JSON, TextDecoder, TextEncoder, Uint8Array,
    activeTeamWebJobs: new Map([['job-a', active]]),
    teamWebDeliveries: new Map(), teamResultDownloads: new Map(),
    teamWebWorkerRequest: async (path) => { calls.push(path); return {}; },
    base64ToBytes: () => new Uint8Array([1]),
    saveActiveTeamWebJobs: async () => {},
    createTeamPreview: async () => null,
    uploadTeamWebImage: async (id, _image, endpoint) => { calls.push(`${id}/${endpoint}`); },
    clearActiveTeamWebJob: async (_close, expected) => { if (context.activeTeamWebJobs.get(expected.job.id) === expected) context.activeTeamWebJobs.delete(expected.job.id); },
    failActiveTeamWebJob: async (_reason, _detail, expected) => { if (context.activeTeamWebJobs.get(expected.job.id) === expected) { calls.push('fail'); context.activeTeamWebJobs.delete(expected.job.id); } },
    scheduleBrowserResultRecoveryAlarm: () => calls.push('schedule-recovery'),
    chrome: { notifications: { create: async () => {} } },
    setTimeout: () => {},
    ...overrides,
  });
  vm.runInContext(section('function singleFlight(', 'var teamWebWorkerReady'), context);
  vm.runInContext(section('async function uploadTeamWebStorageResult(', 'async function clearActiveTeamWebJob('), context);
  vm.runInContext(section('async function completeActiveTeamWebJob(', 'async function handleTeamWebPageTaskMessage('), context);
  return { context, calls };
}
const message = { taskId: 'job-a', images: [{ mimeType: 'image/png', base64: 'aGVsbG8=' }] };
test('simultaneous original and recovery results upload and complete only once', async () => {
  const { context, calls } = runtime();
  await Promise.all([context.completeActiveTeamWebJob(message), context.completeActiveTeamWebJob(message)]);
  assert.equal(calls.filter(x => x.endsWith('/generated')).length, 1);
  assert.equal(calls.filter(x => x.endsWith('/result-chunks')).length, 1);
  assert.equal(calls.filter(x => x.endsWith('/complete')).length, 1);
});
test('legacy bundle always promotes to storage before its first direct upload', async () => {
  const { context, calls } = runtime({
    teamWebWorkerRequest: async (path) => {
      calls.push(path);
      return path.endsWith('/result-storage-upload') ? { uploadUrl: 'https://storage.example/upload', uploadId: `upload-${calls.length}` } : {};
    },
    fetch: async () => ({ ok: true, status: 200, headers: new Headers({ Etag: 'etag' }) }),
    sha256Hex: async () => 'a'.repeat(64),
  });
  context.activeTeamWebJobs.get('job-a').job.resultDelivery = 'bundle';
  await context.completeActiveTeamWebJob({ ...message, images: [...message.images, ...message.images] });
  assert.equal(calls.filter(x => x.endsWith('/use-storage')).length, 1);
  assert.equal(calls.filter(x => x.endsWith('/result-storage-upload')).length, 2);
  assert.equal(calls.filter(x => x.endsWith('/result-storage-finalize')).length, 1);
  assert.equal(calls.filter(x => /\/result-(bundle|images)\//.test(x)).length, 0);
});

test('storage delivery uploads every image directly and finalizes once', async () => {
  const { context, calls } = runtime({
    teamWebWorkerRequest: async (path) => {
      calls.push(path);
      return path.endsWith('/result-storage-upload') ? { uploadUrl: 'https://storage.example/upload', uploadId: `upload-${calls.length}` } : {};
    },
    fetch: async (_url, options) => {
      calls.push(`put:${options.method}`);
      return { ok: true, status: 200, headers: new Headers({ Etag: 'etag' }) };
    },
    sha256Hex: async () => 'a'.repeat(64),
  });
  context.activeTeamWebJobs.get('job-a').job.resultDelivery = 'storage';
  await context.completeActiveTeamWebJob({ ...message, images: [...message.images, ...message.images] });
  assert.equal(calls.filter(x => x.endsWith('/result-storage-upload')).length, 2);
  assert.equal(calls.filter(x => x === 'put:PUT').length, 2);
  assert.equal(calls.filter(x => x.endsWith('/result-storage-complete')).length, 2);
  assert.equal(calls.filter(x => x.endsWith('/result-storage-finalize')).length, 1);
  assert.equal(calls.filter(x => x.endsWith('/result-chunks') || x.endsWith('/result-bundle')).length, 0);
});

test('original result delivery completes before best-effort preview upload', () => {
  const deliver = source.slice(source.indexOf('async function deliverTeamWebJob'), source.indexOf('async function handleTeamWebPageTaskMessage'));
  assert.ok(deliver.indexOf('/result-storage-finalize') < deliver.indexOf('createTeamPreview'));
  assert.match(deliver, /uploadTeamWebImage\(active\.job\.id, preview, "preview-chunks"[\s\S]*\.catch\(\(\) => void 0\)/);
});

test('team submitter keeps polling an existing job across a transient gateway outage', async () => {
  const progress = [];
  let attempts = 0;
  const context = vm.createContext({
    TeamGatewayUnavailable, Error, Promise,
    setTimeout: callback => callback(),
    teamGatewayRequest: async () => {
      attempts += 1;
      if (attempts === 1) throw new TeamGatewayUnavailable();
      return { status: 'completed', images: [{ mimeType: 'image/png', base64: 'done' }] };
    },
    downloadTeamGatewayImages: async job => job.images,
  });
  vm.runInContext(section('async function waitForTeamGatewayJob(', 'async function recoverTeamTaskResult('), context);
  const images = await context.waitForTeamGatewayJob('job-a', detail => progress.push(detail));
  assert.equal(attempts, 2);
  assert.deepEqual(progress, ['团队服务暂时不可达，正在自动重连', '图片已生成，正在写回画布']);
  assert.equal(images[0].base64, 'done');
});
test('reloaded submitter keeps a generated remote job in delivering instead of regressing to submitted', async () => {
  const progress = [];
  const context = vm.createContext({
    Promise,
    setTimeout: callback => callback(),
    teamGatewayRequest: async () => ({ status: 'running', generatedAt: '2026-09-15T20:00:00.000Z' }),
  });
  vm.runInContext(section('async function waitForTeamGatewayJob(', 'async function recoverTeamTaskResult('), context);
  const pending = context.waitForTeamGatewayJob('job-a', (detail, status) => { progress.push([detail, status]); throw new Error('stop'); });
  await assert.rejects(pending, /stop/);
  assert.deepEqual(progress, [['图片已生成，正在回传结果', 'delivering']]);
});

test('finishing a remote web job immediately advances queued local browser work', () => {
  assert.match(source, /await clearActiveTeamWebJob\(true, active\);\s*await updateScheduler\(async \(\) => void 0\);/);
});

test('worker reconciliation clears a terminal persisted remote job before claiming more work', () => {
  assert.match(source, /teamWebWorkerRequest\(`\/jobs\/\$\{expected\.job\.id\}\/status`\)/);
  assert.match(source, /\["completed", "failed", "canceled"\]\.includes\(remote\.status\)[\s\S]*await clearActiveTeamWebJob\(true, expected\);[\s\S]*await updateScheduler\(async \(\) => void 0\);/);
  assert.match(source, /\[404, 409, 410\]\.includes\(status\)[\s\S]*await clearActiveTeamWebJob\(true, expected\);[\s\S]*await updateScheduler\(async \(\) => void 0\);/);
});
test('one worker keeps five independent Team Web jobs and claims only free browser slots', () => {
  assert.match(source, /const TEAM_WEB_MAX_CONCURRENCY = 5/);
  assert.match(source, /const activeTeamWebJobs = new Map\(\)/);
  assert.match(source, /for \(const expected of \[\.\.\.activeTeamWebJobs\.values\(\)\]\)/);
  assert.match(source, /while \(activeTeamWebJobs\.size \+ localBrowserRunning < TEAM_WEB_MAX_CONCURRENCY\)/);
  assert.match(source, /activeTeamWebJobs\.set\(expected\.job\.id, expected\)/);
  assert.match(source, /startActiveTeamWebJob\(expected\)/);
});

test('active remote job heartbeat never triggers a second submission', () => {
  const tick=source.slice(source.indexOf('async function teamWebWorkerTickOnce'),source.indexOf('async function finalizeTeamGatewayJob'));
  assert.equal(tick.match(/await startActiveTeamWebJob\(expected\)/g).length,1);
  assert.ok(tick.indexOf('await startActiveTeamWebJob(expected)')>tick.indexOf('activeTeamWebJobs.set(expected.job.id, expected)'));
  assert.match(source, /failActiveTeamWebJob\("start_error"/);
});
test('duplicate non-retryable delivery failure reports failure once and stale result does not affect next job', async () => {
  const invalid = Object.assign(new Error('invalid bundle'), { status: 400 });
  const { context, calls } = runtime({ teamWebWorkerRequest: async () => { throw invalid; } });
  await Promise.all([context.completeActiveTeamWebJob(message), context.completeActiveTeamWebJob(message)]);
  assert.deepEqual(calls, ['fail']);
  context.activeTeamWebJobs.delete('job-a');
  context.activeTeamWebJobs.set('job-b', { job: { id: 'job-b' } });
  await context.completeActiveTeamWebJob(message);
  assert.equal(context.activeTeamWebJobs.get('job-b').job.id, 'job-b');
});
test('transient delivery failure preserves the active conversation and schedules result recovery', async () => {
  const unavailable = Object.assign(new Error('relay unavailable'), { status: 503 });
  const { context, calls } = runtime({ teamWebWorkerRequest: async () => { throw unavailable; } });
  await context.completeActiveTeamWebJob(message);
  assert.equal(context.activeTeamWebJobs.get('job-a').job.id, 'job-a');
  assert.equal(context.activeTeamWebJobs.get('job-a').phase, 'delivering');
  assert.equal(context.activeTeamWebJobs.get('job-a').deliveryError, 'relay unavailable');
  assert.equal(context.teamWebDeliveries.has('job-a'), false);
  assert.deepEqual(calls, ['schedule-recovery']);
});
test('download single-flight shares successful result and permits retry after failure', async () => {
  const { context } = runtime();
  const map = new Map(); let count = 0;
  const a = context.singleFlight(map, 'x', async () => { count++; return 1; });
  const b = context.singleFlight(map, 'x', async () => { count++; return 2; });
  assert.equal(a, b); assert.equal(await a, 1); assert.equal(count, 1);
  await assert.rejects(context.singleFlight(map, 'y', async () => { throw new Error('fail'); }));
  assert.equal(await context.singleFlight(map, 'y', async () => 3), 3);
});
test('worker request retries thrown network errors as well as HTTP 503 responses', async () => {
  let networkAttempts = 0;
  const context = vm.createContext({
    Error, Promise, Number, JSON, Response, TEAM_TASKBOX_WORKER_API_KEY: 'platform-key',
    setTimeout: callback => callback(),
    teamWebWorkerSettings: async () => ({ enabled: true, relayUrl: 'https://relay.example', deviceToken: 'pfw_token', workerId: 'web-a' }),
    fetch: async () => {
      networkAttempts += 1;
      if (networkAttempts === 1) throw new TypeError('failed to fetch');
      return Response.json({ ok: true });
    },
  });
  vm.runInContext(section('function teamWebWorkerErrorMessage(', 'async function saveActiveTeamWebJobs('), context);
  assert.deepEqual(await context.teamWebWorkerRequest('/claim'), { ok: true });
  assert.equal(networkAttempts, 2);

  let unavailableAttempts = 0;
  context.fetch = async () => {
    unavailableAttempts += 1;
    return Response.json({ error: 'unavailable' }, { status: 503 });
  };
  await assert.rejects(context.teamWebWorkerRequest('/claim'), error => error.status === 503);
  assert.equal(unavailableAttempts, 5);
});
test('worker request extracts structured relay errors without object coercion', async () => {
  const context = vm.createContext({
    Error, Promise, Number, JSON, Response, TEAM_TASKBOX_WORKER_API_KEY: 'platform-key',
    setTimeout: callback => callback(),
    teamWebWorkerSettings: async () => ({ enabled: true, relayUrl: 'https://relay.example', deviceToken: 'pfw_token', workerId: 'web-a' }),
    fetch: async () => Response.json({ error: { message: '任务已完成' } }, { status: 409 }),
  });
  vm.runInContext(section('function teamWebWorkerErrorMessage(', 'async function saveActiveTeamWebJobs('), context);
  await assert.rejects(context.teamWebWorkerRequest('/claim'), error => error.status === 409 && error.message === '任务已完成');
});
test('oversize legacy bundle promotes to storage instead of calling the removed relay endpoint', async () => {
  const { context, calls } = runtime({
    teamWebWorkerRequest: async (path) => {
      calls.push(path);
      return path.endsWith('/result-storage-upload') ? { uploadUrl: 'https://storage.example/upload', uploadId: `upload-${calls.length}` } : {};
    },
    fetch: async () => ({ ok: true, status: 200, headers: new Headers({ Etag: 'etag' }) }),
    sha256Hex: async () => 'a'.repeat(64),
  });
  context.activeTeamWebJobs.get('job-a').job.resultDelivery = 'bundle';
  await context.completeActiveTeamWebJob({ ...message, images: [{ mimeType: 'image/png', base64: 'a'.repeat(18_000_004) }] });
  assert.equal(calls.filter(x => x.endsWith('/use-storage')).length, 1);
  assert.equal(calls.filter(x => x.endsWith('/result-storage-upload')).length, 1);
  assert.equal(calls.filter(x => x.endsWith('/result-storage-finalize')).length, 1);
  assert.equal(calls.filter(x => /\/result-images\//.test(x)).length, 0);
  assert.equal(calls.filter(x => x.endsWith('/result-chunks')).length, 0);
  assert.equal(calls.filter(x => x.endsWith('/result-bundle')).length, 0);
});
test('large multi-image results upload every image whole before publishing a signed manifest', async () => {
  const { context, calls } = runtime({
    teamWebWorkerRequest: async (path) => {
      calls.push(path);
      return path.endsWith('/result-storage-upload') ? { uploadUrl: 'https://storage.example/upload', uploadId: `upload-${calls.length}` } : {};
    },
    fetch: async () => ({ ok: true, status: 200, headers: new Headers({ Etag: 'etag' }) }),
    sha256Hex: async () => 'a'.repeat(64),
  });
  context.activeTeamWebJobs.get('job-a').job.resultDelivery = 'bundle';
  const images = Array.from({ length: 5 }, () => ({ mimeType: 'image/png', base64: 'a'.repeat(2_000_000) }));
  await context.completeActiveTeamWebJob({ ...message, images });
  assert.equal(calls.filter(x => x.endsWith('/use-storage')).length, 1);
  assert.equal(calls.filter(x => x.endsWith('/result-storage-upload')).length, 5);
  assert.equal(calls.filter(x => x.endsWith('/result-storage-finalize')).length, 1);
  assert.equal(calls.filter(x => /\/result-images\//.test(x)).length, 0);
  assert.equal(calls.filter(x => x.endsWith('/result-bundle')).length, 0);
  assert.equal(calls.filter(x => x.endsWith('/result-chunks')).length, 0);
});
test('real failure cleanup checks identity again after network await', async () => {
  let resolve;
  const { context, calls } = runtime({ teamWebWorkerRequest: () => new Promise(done => { resolve = done; }) });
  context.chrome.storage = { local: { set: async () => calls.push('disabled') } };
  vm.runInContext(section('async function failActiveTeamWebJob(', 'async function completeActiveTeamWebJob('), context);
  const pending = context.failActiveTeamWebJob('login_required', 'old error', context.activeTeamWebJobs.get('job-a'));
  while (!resolve) await new Promise(done => setTimeout(done, 0));
  context.activeTeamWebJobs.delete('job-a');
  context.activeTeamWebJobs.set('job-b', { job: { id: 'job-b' } });
  resolve({}); await pending;
  assert.equal(context.activeTeamWebJobs.get('job-b').job.id, 'job-b');
  assert.deepEqual(calls, []);
});
test('signed bundle download validates digest and expands multiple images once', async () => {
  const bundle = { version: 1, images: [...message.images, ...message.images] };
  let requests = 0;
  const { context } = runtime({ fetch: async () => { requests++; return new Response(JSON.stringify(bundle)); }, sha256Hex: async () => 'verified' });
  vm.runInContext(section('async function downloadTeamGatewayImages(', 'async function createTeamPreview('), context);
  const job = { id: 'download-a', images: [{ mimeType: 'application/vnd.pixel-flow.images+json', downloadUrl: 'https://relay.example/results/a', sha256: 'verified' }] };
  const [a, b] = await Promise.all([context.downloadTeamGatewayImages(job), context.downloadTeamGatewayImages(job)]);
  assert.equal(a.length, 2); assert.equal(a, b); assert.equal(requests, 1);
  await assert.rejects(context.downloadTeamGatewayImages({ ...job, id: 'bad', images: [{ ...job.images[0], sha256: 'tampered' }] }), /完整性/);
});
test('signed v2 bundle downloads each staged image and validates every checksum', async () => {
  const manifest = { version: 2, images: [{ mimeType: 'image/png', downloadUrl: 'https://relay.example/results/a/0', byteLength: 5, sha256: 'image-ok' }] };
  const { context } = runtime({
    fetch: async url => String(url).endsWith('/manifest') ? new Response(JSON.stringify(manifest)) : new Response('hello', { headers: { 'Content-Type': 'image/png' } }),
    sha256Hex: async value => value.byteLength === 5 ? 'image-ok' : 'manifest-ok',
    bytesToBase64: () => 'aGVsbG8=',
  });
  vm.runInContext(section('async function downloadTeamGatewayImages(', 'async function createTeamPreview('), context);
  const images = await context.downloadTeamGatewayImages({ id: 'v2', images: [{ mimeType: 'application/vnd.pixel-flow.images+json', downloadUrl: 'https://relay.example/manifest', sha256: 'manifest-ok' }] });
  assert.equal(images.length, 1);
  assert.equal(images[0].mimeType, 'image/png');
  assert.equal(images[0].base64, 'aGVsbG8=');
});

test('signed result prefers the authenticated taskbox proxy over the workers.dev URL', async () => {
  const bundle = { version: 1, images: [message.images[0]] };
  const calls = [];
  const { context } = runtime({
    teamGatewayResultRequest: async path => { calls.push(path); return new Response(JSON.stringify(bundle)); },
    fetch: async url => { calls.push(url); throw new Error('direct workers.dev fetch must not run'); },
    sha256Hex: async () => 'verified',
  });
  vm.runInContext(section('async function downloadTeamGatewayImages(', 'async function createTeamPreview('), context);
  const images = await context.downloadTeamGatewayImages({ id: 'proxy-a', images: [{ mimeType: 'application/vnd.pixel-flow.images+json', downloadUrl: 'https://relay.example/results/a', proxyPath: '/jobs/proxy-a/result-file', sha256: 'verified' }] });
  assert.equal(images.length, 1);
  assert.deepEqual(calls, ['/jobs/proxy-a/result-file']);
});

test('signed result falls back to the still-valid workers.dev URL when the taskbox proxy is unavailable', async () => {
  const calls = [];
  const { context } = runtime({
    teamGatewayResultRequest: async path => { calls.push(path); const error = new Error('proxy unavailable'); error.status = 502; throw error; },
    fetch: async url => { calls.push(url); return new Response('image-bytes', { headers: { 'Content-Type': 'image/png' } }); },
    sha256Hex: async () => 'verified',
    bytesToBase64: () => 'aW1hZ2UtYnl0ZXM=',
  });
  vm.runInContext(section('async function downloadTeamGatewayImages(', 'async function createTeamPreview('), context);
  const images = await context.downloadTeamGatewayImages({ id: 'proxy-fallback', images: [{ mimeType: 'image/png', downloadUrl: 'https://relay.example/results/a', proxyPath: '/jobs/proxy-fallback/result-file', sha256: 'verified' }] });
  assert.equal(images.length, 1);
  assert.deepEqual(calls, ['/jobs/proxy-fallback/result-file', 'https://relay.example/results/a']);
});

test('signed result does not bypass a taskbox authorization failure', async () => {
  let directRequests = 0;
  const { context } = runtime({
    teamGatewayResultRequest: async () => { const error = new Error('unauthorized'); error.status = 401; throw error; },
    fetch: async () => { directRequests++; return new Response('unexpected'); },
    sha256Hex: async () => 'verified',
  });
  vm.runInContext(section('async function downloadTeamGatewayImages(', 'async function createTeamPreview('), context);
  await assert.rejects(context.downloadTeamGatewayImages({ id: 'proxy-auth', images: [{ mimeType: 'image/png', downloadUrl: 'https://relay.example/results/a', proxyPath: '/jobs/proxy-auth/result-file', sha256: 'verified' }] }), /unauthorized/);
  assert.equal(directRequests, 0);
});

function uploadRuntime(request) {
  const context = vm.createContext({
    teamGatewayRequest: request, TeamGatewayUnavailable, asWebProvider,
    setTimeout: callback => callback(),
  });
  vm.runInContext(section('const TEAM_GATEWAY_CHUNK_CHARACTERS', 'async function downloadTeamGatewayImages('), context);
  vm.runInContext(section('async function waitForTeamGatewayJob(', 'async function recoverTeamTaskResult('), context);
  return context;
}

test('uncertain submit reads the original job before any retry and never deletes it', async () => {
  for (const status of ['queued', 'running', 'completed', 'canceled', 'failed', 'uploading']) {
    const calls = [];
    const ctx = uploadRuntime(async (path, options) => {
      calls.push(`${options?.method ?? 'GET'} ${path}`);
      if (path === '/health') return { protocolVersion: 10 };
      if (path === '/jobs') return { id: 'original', status: 'uploading' };
      if (path === '/jobs/original') return { id: 'original', status };
      if (calls.length === 3) throw new TeamGatewayUnavailable();
      return { id: 'original', status: 'queued' };
    });
    const job = await ctx.submitTeamGatewayJob({ requestId: 'run-a', images: [] });
    const submit = 'POST /jobs/original/submit';
    assert.deepEqual(calls, ['GET /health', 'POST /jobs', submit, 'GET /jobs/original', ...(status === 'uploading' ? [submit] : [])]);
    assert.equal(job.id, 'original');
    assert.equal(job.status, status === 'uploading' ? 'queued' : status);
  }
});

test('two concurrent interrupted uploads retry only their own unconfirmed chunk', async () => {
  const events = { a: [], b: [] };
  const ctx = uploadRuntime(async (path, options) => {
    if (path === '/health') return { protocolVersion: 10 };
    const [, , id, op] = path.split('/');
    const log = events[id];
    if (op === 'input-chunks') {
      const { chunkIndex, base64 } = JSON.parse(options.body);
      assert.equal(base64[0], id);
      log.push(chunkIndex);
      if (log.length === 2) throw new TeamGatewayUnavailable();
      return {};
    }
    log.push(op ?? 'read');
    return { id, status: op === 'submit' ? 'queued' : 'uploading' };
  });
  await Promise.all(Object.keys(events).map(id => ctx.submitTeamGatewayJob({ images: [{ base64: id.repeat(600004) }] }, id)));
  for (const log of Object.values(events)) assert.deepEqual(log, [0, 1, 'read', 1, 'submit']);
});

test('cancellation, invalid status and permanent refusal all stop upload without destructive cleanup', async () => {
  for (const reason of ['cancel', 'invalid', 'denied']) {
    let active = true;
    const calls = [];
    const ctx = uploadRuntime(async (path, options) => {
      if (path === '/health') return { protocolVersion: 10 };
      calls.push(options?.method || 'GET');
      if (reason === 'denied') throw new Error('denied');
      if (options) throw new TeamGatewayUnavailable();
      active = false;
      return reason === 'invalid' ? {} : { id: 'a', status: 'uploading' };
    });
    await assert.rejects(ctx.submitTeamGatewayJob({ images: [], assertActive() {
      if (!active) throw new Error('cancel');
    } }, 'a'), /cancel|无效|denied/);
    assert.deepEqual(calls, reason === 'denied' ? ['POST'] : ['POST', 'GET']);
  }
});

test('HTTP upload timeout and lost response return control to the status check, quota errors stay fatal', async t => {
  const previousChrome = globalThis.chrome;
  globalThis.chrome = { storage: { local: { get: async () => ({ pixelFlowTeamMemberToken: 'pfm_' + 'x'.repeat(32) }) } } };
  t.after(() => { if (previousChrome) globalThis.chrome = previousChrome; else delete globalThis.chrome; });
  const fake = t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('offline'); });
  const send = () => teamGatewayRequest('/jobs/a/submit', { method: 'POST' });
  await assert.rejects(send(), TeamGatewayUnavailable);
  assert.ok(fake.mock.calls[0].arguments[1].signal instanceof AbortSignal);
  fake.mock.mockImplementation(async () => new Response('{'));
  await assert.rejects(send(), TeamGatewayUnavailable);
  fake.mock.mockImplementation(async () => new Response('', { status: 503, headers: { 'Retry-After': '5' } }));
  await assert.rejects(send(), e => e instanceof TeamGatewayUnavailable && e.retryAfterMs === 5000);
  fake.mock.mockImplementation(async () => Response.json({ error: '今日额度已用完' }, { status: 429 }));
  await assert.rejects(send(), e => !(e instanceof TeamGatewayUnavailable) && /额度/.test(e.message));
  assert.equal(fake.mock.callCount(), 4);
});

test('a late upload failure cannot fail a replacement run on the same card', async () => {
  const oldRun = { id: 'old', status: 'uploading' };
  const reports = [];
  const ctx = vm.createContext({
    queue: { running: ['p:t'] }, createTaskScopeKey: () => 'p:t',
    database: { runs: { get: async id => id === 'old' ? oldRun : null } },
    taskRunRepository: { list: async () => [oldRun] },
    isTerminalRunStatus: status => status === 'canceled',
    updateScheduler: callback => callback(),
    teamGatewaySettings: async () => {},
    readTeamGatewayJob: async () => {
      oldRun.status = 'canceled';
      throw new Error('late failure');
    },
    persistAndBroadcast: async message => reports.push(message),
  });
  vm.runInContext(section('async function executeTeamTask(', 'async function executeTask('), ctx);
  await ctx.executeTeamTask('p', 't', {}, { apiJobId: 'old-job' });
  assert.deepEqual(reports, []);
  assert.deepEqual(ctx.queue.running, ['p:t']);
});

test('reconnecting during delivery preserves the current run stage', async () => {
  const stages = [];
  let count = 0;
  const ctx = uploadRuntime(async () => {
    if (!count++) throw new TeamGatewayUnavailable();
    return { status: 'completed' };
  });
  ctx.downloadTeamGatewayImages = async () => [];
  await ctx.waitForTeamGatewayJob('original', (_, status) => stages.push(status), 'delivering');
  assert.deepEqual(stages, ['delivering', 'delivering']);
});

test('team upload checks local storage before creation and survives an interrupted first checkpoint', async () => {
  for (const mode of ['preflight-failure', 'aborted', 'lost-ack']) {
    const run = { id: 'run-a', status: 'queued' };
    const log = [];
    let checkpoints = 0;
    const ctx = uploadRuntime(async (path, options) => {
      log.push(path);
      if (path === '/health') return { protocolVersion: 11 };
      if (path === '/jobs') {
        assert.equal(JSON.parse(options.body).requestId, run.id);
        assert.equal(JSON.parse(options.body).webProvider, mode === 'aborted' ? 'midjourney' : 'chatgpt');
        return { id: 'a', status: 'uploading' };
      }
      if (path === '/jobs/a/input-chunks') return { id: 'a', status: 'uploading' };
      if (path === '/jobs/a/submit') return { id: 'a', status: 'queued' };
      throw new Error('unexpected request: ' + path);
    });
    Object.assign(ctx, {
      queue: { running: ['p:t'] }, createTaskScopeKey: () => 'p:t',
      database: { runs: { get: async () => run } },
      taskRunRepository: { list: async () => [run] },
      isTerminalRunStatus: () => false, teamGatewaySettings: async () => {},
      prepareTaskRequest: async () => ({ images: [{ base64: 'eA==' }] }),
      scheduleApiRecoveryAlarm: () => {}, updateScheduler: callback => callback(),
      waitForTeamGatewayJob: async () => ['image'], complete: queue => queue, fail: queue => queue,
      pendingScopes: new Map(), removeActiveScope: async () => {},
      finalizeTeamGatewayJob: async () => {}, createTaskNotificationId: () => 'id',
      chrome: { runtime: { getURL: () => '' }, notifications: { create: async () => {} } },
      persistAndBroadcast: async m => {
        if (m.status === 'uploading' && !m.apiJobId) {
          log.push('preflight');
          if (mode === 'preflight-failure') throw new Error('storage unavailable');
        }
        if (m.status === 'uploading' && m.apiJobId) {
          log.push('checkpoint');
          checkpoints++;
          if (mode === 'lost-ack' || checkpoints > 1) run.providerJobId = m.apiJobId;
          if (checkpoints === 1) throw Object.assign(new Error('interrupted'), { name: 'AbortError' });
        }
        if (m.type !== 'TASK_STATUS') log.push(m.type);
      },
    });
    vm.runInContext(section('async function executeTeamTask(', 'async function executeTask('), ctx);
    await ctx.executeTeamTask('p', 't', {}, { generationMode: 'team_web', webProvider: mode === 'aborted' ? 'midjourney' : undefined });
    assert.deepEqual(log, mode === 'preflight-failure'
      ? ['preflight', 'TASK_ERROR']
      : ['preflight', '/health', '/jobs', 'checkpoint', ...(mode === 'aborted' ? ['checkpoint'] : []),
        '/jobs/a/input-chunks', '/jobs/a/submit', 'TASK_RESULT']);
  }
});
