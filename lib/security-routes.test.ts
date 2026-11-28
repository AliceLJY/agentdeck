// Security boundary: the HTTP routes a phone reaches through the tunnel.
// Covers three things the existing unit tests leave to the route layer:
//   1. where the shared token may come from — only the x-token header. A
//      cookie or a ?token= query would make the APIs reachable cross-site
//      (CSRF) or leak the token into proxy logs, and there is no Origin check
//      anywhere, so this is what keeps a foreign page out;
//   2. that a device holding the token cannot approve itself, and that the
//      Telegram approval link is single-use and matches the exact nonce;
//   3. that /api/history/session keeps its reads inside ~/.claude/projects.
// Routes are imported for real with $HOME, the allowlist and the token
// pointed at a throwaway directory first. No network, no tmux, no CLI.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TOKEN = 'routes-test-token';
const APPROVED = 'phone-approved';
const PENDING = 'phone-pending';
const NONCE = 'a'.repeat(48);
const SECRET = 'TOP-SECRET-OUTSIDE-THE-HISTORY-ROOT';

let sandbox: string;
let devicesPath: string;
let NextRequestCtor: typeof import('next/server')['NextRequest'];
let historyRoute: typeof import('@/app/api/history/route');
let sessionRoute: typeof import('@/app/api/history/session/route');
let devicesRoute: typeof import('@/app/api/devices/route');
let approveRoute: typeof import('@/app/api/devices/approve/route');
let selfRoute: typeof import('@/app/api/devices/self/route');

function writeDevices(extra: Record<string, unknown> = {}): void {
  writeFileSync(devicesPath, JSON.stringify({
    [APPROVED]: { id: APPROVED, name: 'iPhone', status: 'approved', firstSeen: 1, lastSeen: 1, userAgent: '', lastIp: '' },
    [PENDING]: {
      id: PENDING, name: 'Android phone', status: 'pending', firstSeen: 1, lastSeen: 1, userAgent: '', lastIp: '',
      approvalNonce: NONCE, nonceExpiresAt: Date.now() + 10 * 60_000,
    },
    ...extra,
  }));
}

function devices(): Record<string, { status: string; approvalNonce?: string }> {
  return JSON.parse(readFileSync(devicesPath, 'utf8'));
}

before(async () => {
  sandbox = mkdtempSync(join(tmpdir(), 'agentdeck-sec-routes-'));
  const home = join(sandbox, 'home');
  const project = join(home, '.claude', 'projects', '-Users-alice-app');
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, 'legit.jsonl'), JSON.stringify({
    type: 'user', message: { role: 'user', content: 'hello' }, timestamp: '2026-11-01T00:00:00.000Z',
    cwd: '/Users/alice/app', sessionId: 'legit',
  }) + '\n');
  // What a traversal would be after: ~/.claude/secret.jsonl, one level above projects/.
  writeFileSync(join(home, '.claude', 'secret.jsonl'), JSON.stringify({
    type: 'user', message: { role: 'user', content: SECRET }, timestamp: '2026-11-01T00:00:00.000Z',
    cwd: '/tmp', sessionId: 'secret',
  }) + '\n');

  devicesPath = join(sandbox, 'devices.json');
  writeDevices();
  process.env.HOME = home;
  process.env.AGENTDECK_DEVICES_PATH = devicesPath;
  process.env.AGENTDECK_TOKEN = TOKEN;
  delete process.env.CC_TERMINAL_TOKEN;
  // No Telegram config → an alert is logged instead of sent (no network).
  delete process.env.AGENTDECK_TG_BOT_TOKEN;
  delete process.env.AGENTDECK_TG_CHAT_ID;

  ({ NextRequest: NextRequestCtor } = await import('next/server'));
  historyRoute = await import('@/app/api/history/route');
  sessionRoute = await import('@/app/api/history/session/route');
  devicesRoute = await import('@/app/api/devices/route');
  approveRoute = await import('@/app/api/devices/approve/route');
  selfRoute = await import('@/app/api/devices/self/route');
  console.log = () => {};
  console.warn = () => {};
});

after(() => rmSync(sandbox, { recursive: true, force: true }));

function get(url: string, headers: Record<string, string> = {}) {
  return new NextRequestCtor(`http://127.0.0.1:3109${url}`, { headers });
}

const approvedHeaders = { 'x-token': TOKEN, 'x-device-id': APPROVED };

// Keep 401s to five per file: after FREE_FAILURES the shared throttle starts
// delaying, which would only slow the suite down.
test('the token is only accepted from the x-token header, never a cookie or the query', async () => {
  const viaCookie = await historyRoute.GET(get('/api/history', {
    cookie: `token=${TOKEN}; x-token=${TOKEN}; agentdeck_token=${TOKEN}`,
    'x-device-id': APPROVED,
  }));
  assert.equal(viaCookie.status, 401, 'a cookie must not authenticate (would allow CSRF)');

  const viaQuery = await historyRoute.GET(get(`/api/history?token=${TOKEN}&x-token=${TOKEN}&deviceId=${APPROVED}`, {
    'x-device-id': APPROVED,
  }));
  assert.equal(viaQuery.status, 401, 'a query-string token must not authenticate HTTP APIs');

  const viaAuthorization = await historyRoute.GET(get('/api/history', {
    authorization: `Bearer ${TOKEN}`,
    'x-device-id': APPROVED,
  }));
  assert.equal(viaAuthorization.status, 401);

  // Control: the header works, so the refusals above are about the channel.
  const ok = await historyRoute.GET(get('/api/history', approvedHeaders));
  assert.equal(ok.status, 200);
});

test('a device holding the token cannot approve itself or anyone else', async () => {
  writeDevices();
  const tokenOnly = { 'x-token': TOKEN, 'x-device-id': PENDING, 'content-type': 'application/json' };

  for (const action of ['approve', 'rename', 'delete', 'revoke']) {
    const res = await devicesRoute.POST(new NextRequestCtor('http://127.0.0.1:3109/api/devices', {
      method: 'POST',
      headers: tokenOnly,
      body: JSON.stringify({ action, deviceId: action === 'revoke' ? APPROVED : PENDING, name: 'mine now' }),
    }));
    assert.equal(res.status, 403, `${action} from a pending device must be refused`);
  }
  const after = devices();
  assert.equal(after[PENDING].status, 'pending');
  assert.equal(after[APPROVED].status, 'approved');

  // Listing devices is owner-only too: it would reveal every approved id,
  // which together with the token is all a client needs.
  const list = await devicesRoute.GET(get('/api/devices', { 'x-token': TOKEN, 'x-device-id': PENDING }));
  assert.equal(list.status, 403);
});

test('devices/self reports pending without granting anything, even from "loopback"', async () => {
  writeDevices();
  const res = await selfRoute.GET(get(`/api/devices/self?deviceId=${PENDING}`, {
    'x-token': TOKEN,
    // A client cannot make itself look local: both are ignored for decisions.
    'x-forwarded-for': '127.0.0.1',
    'x-agentdeck-peer': '127.0.0.1',
  }));
  assert.equal(res.status, 200);
  assert.equal((await res.json() as { status: string }).status, 'pending');
  assert.equal(devices()[PENDING].status, 'pending');

  const wrong = await selfRoute.GET(get(`/api/devices/self?deviceId=${PENDING}`, { 'x-token': 'nope' }));
  assert.equal(wrong.status, 401);
});

test('the approval link approves only on the exact nonce, and only once', async () => {
  writeDevices();
  for (const nonce of ['', 'a', NONCE.slice(0, -1), `${NONCE}a`, NONCE.toUpperCase(), ' ' + NONCE]) {
    const res = await approveRoute.GET(get(`/api/devices/approve?nonce=${encodeURIComponent(nonce)}`));
    assert.equal(res.status, 410, `nonce ${JSON.stringify(nonce)} must not approve`);
  }
  assert.equal(devices()[PENDING].status, 'pending');

  const ok = await approveRoute.GET(get(`/api/devices/approve?nonce=${NONCE}`));
  assert.equal(ok.status, 200);
  assert.equal(devices()[PENDING].status, 'approved');
  assert.equal(devices()[PENDING].approvalNonce, undefined, 'a spent nonce must be cleared');

  const replay = await approveRoute.GET(get(`/api/devices/approve?nonce=${NONCE}`));
  assert.equal(replay.status, 410, 'the same link must not work twice');
});

test('an expired or revoked device\'s link does nothing', async () => {
  writeDevices({
    lapsed: { id: 'lapsed', name: 'iPad', status: 'pending', firstSeen: 1, lastSeen: 1, userAgent: '', lastIp: '',
      approvalNonce: 'b'.repeat(48), nonceExpiresAt: Date.now() - 1 },
    gone: { id: 'gone', name: 'iPad', status: 'revoked', firstSeen: 1, lastSeen: 1, userAgent: '', lastIp: '',
      approvalNonce: 'c'.repeat(48), nonceExpiresAt: Date.now() + 60_000 },
  });
  for (const [nonce, id] of [['b'.repeat(48), 'lapsed'], ['c'.repeat(48), 'gone']]) {
    const res = await approveRoute.GET(get(`/api/devices/approve?nonce=${nonce}`));
    assert.equal(res.status, 410);
    assert.notEqual(devices()[id].status, 'approved');
  }
});

test('history/session refuses ids that climb out of ~/.claude/projects', async () => {
  const attempts: Array<[string, string]> = [
    ['..', 'secret'],
    ['%2e%2e', 'secret'],
    ['-Users-alice-app', '..%2Fsecret'],
    ['-Users-alice-app', '../secret'],
    ['-Users-alice-app%2F..', '..%2Fsecret'],
    ['%2Fetc', 'passwd'],
  ];
  for (const [projectId, sessionId] of attempts) {
    const res = await sessionRoute.GET(get(
      `/api/history/session?backend=claude&projectId=${projectId}&sessionId=${sessionId}`,
      approvedHeaders,
    ));
    const text = await res.text();
    assert.notEqual(res.status, 200, `${projectId} / ${sessionId} was read`);
    assert.equal(text.includes(SECRET), false, `${projectId} / ${sessionId} leaked the planted file`);
  }

  // Control: the legitimate transcript is reachable.
  const ok = await sessionRoute.GET(get(
    '/api/history/session?backend=claude&projectId=-Users-alice-app&sessionId=legit',
    approvedHeaders,
  ));
  assert.equal(ok.status, 200);
});

test('an unknown backend name falls back to a real reader, not to an arbitrary path', async () => {
  const res = await sessionRoute.GET(get(
    '/api/history/session?backend=..%2F..%2Fetc&projectId=..&sessionId=secret',
    approvedHeaders,
  ));
  assert.notEqual(res.status, 200);
  assert.equal((await res.text()).includes(SECRET), false);
});

// Suspected bug, recorded rather than fixed (see PR description): a failed
// read returns err.message verbatim, and for a missing file that is Node's
// "ENOENT … stat '/Users/<name>/.claude/projects/…'" — the account name and
// home layout of the Mac, sent to whoever is on the other end of the tunnel.
test('a missing transcript does not echo the server\'s absolute path', { todo: '疑似 bug：500 错误原样返回含家目录的绝对路径' }, async () => {
  const res = await sessionRoute.GET(get(
    '/api/history/session?backend=claude&projectId=-Users-alice-app&sessionId=missing',
    approvedHeaders,
  ));
  assert.equal(res.status, 500);
  const { error } = await res.json() as { error: string };
  assert.equal(error.includes(process.env.HOME as string), false, `error leaks a server path: ${error}`);
});
