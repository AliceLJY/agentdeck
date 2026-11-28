// Security boundary: POST /api/upload takes a file name and bytes from the
// phone and writes them on the Mac. The name must never pick the directory,
// the directory must be private to the owner, nothing may be written for a
// caller that is not an approved device, and the size cap must hold.
//
// The route is imported for real (Next's NextRequest / NextResponse run fine
// under node:test); the device allowlist, $TMPDIR and the token are pointed at
// a throwaway directory first, so nothing outside it is read or written.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink } from 'node:fs/promises';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { ensurePrivateUploadDirectory, writePrivateUpload } from './secure-upload';

// Captured before the route setup below repoints $TMPDIR, so the unit tests
// keep using the real temp dir and never show up in the route's upload root.
const REAL_TMP = tmpdir();
const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
const TOKEN = 'upload-test-token';
const APPROVED = 'phone-approved';
const PENDING = 'phone-pending';

// ─── writePrivateUpload: the file name never chooses the directory ───

const HOSTILE_NAMES = [
  '../../../../etc/cron.d/evil',
  '..\\..\\..\\Windows\\evil.bat',
  '/etc/passwd',
  '/Users/alice/.ssh/authorized_keys',
  '~/.zshrc',
  '.bashrc',
  '..',
  '...',
  '.',
  '',
  'evil\0.png',
  'line\nbreak.txt',
  '$(touch PWNED).png',
  'a/../../b',
  '%2e%2e%2fsecret',
];

test('every hostile file name lands as one plain file inside the private upload dir', async (t) => {
  const root = await mkdtemp(join(REAL_TMP, 'agentdeck-sec-upload-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const uploadDir = join(root, `agentdeck-${uid ?? 'user'}`, 'uploads');

  for (const name of HOSTILE_NAMES) {
    const written = await writePrivateUpload(name, Buffer.from('x'), { baseDirectory: root, uid });
    const rel = relative(uploadDir, written);

    assert.equal(rel.includes(sep), false, `${JSON.stringify(name)} escaped into a subdirectory: ${rel}`);
    assert.equal(rel.startsWith('..'), false, `${JSON.stringify(name)} escaped the upload dir: ${written}`);
    // UUID prefix + sanitised name: no dot-file, no control characters.
    assert.match(rel, /^[0-9a-f-]{36}-[A-Za-z0-9._-]+$/, `unexpected stored name ${JSON.stringify(rel)}`);
    assert.equal(/^[0-9a-f-]{36}-\./.test(rel), false, 'stored name must not be a dot-file');
    assert.equal(rel.includes('..'), false);
    if (uid !== undefined) assert.equal((await lstat(written)).mode & 0o777, 0o600);
  }

  // Everything is in that one directory, and nothing was created around it.
  assert.equal((await readdir(uploadDir)).length, HOSTILE_NAMES.length);
  assert.deepEqual(await readdir(root), [`agentdeck-${uid ?? 'user'}`]);
  assert.deepEqual(await readdir(join(root, `agentdeck-${uid ?? 'user'}`)), ['uploads']);
});

test('an upload never follows or overwrites a file planted at its path', async (t) => {
  const root = await mkdtemp(join(REAL_TMP, 'agentdeck-sec-upload-wx-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = await writePrivateUpload('same.txt', Buffer.from('one'), { baseDirectory: root, uid });
  const second = await writePrivateUpload('same.txt', Buffer.from('two'), { baseDirectory: root, uid });

  assert.notEqual(first, second, 'same name must not reuse a path');
  assert.equal(await readFile(first, 'utf8'), 'one');
  assert.equal(await readFile(second, 'utf8'), 'two');
});

test('a symlinked uploads/ directory is refused, not written through', async (t) => {
  const root = await mkdtemp(join(REAL_TMP, 'agentdeck-sec-upload-link-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = await mkdtemp(join(REAL_TMP, 'agentdeck-sec-upload-target-'));
  t.after(() => rm(target, { recursive: true, force: true }));

  // The existing test covers a symlinked agentdeck-<uid>/; this is the inner
  // uploads/ level, which another local user could not create but a stale
  // checkout or a careless script could.
  const owner = join(root, `agentdeck-${uid ?? 'user'}`);
  await mkdir(owner, { mode: 0o700 });
  await symlink(target, join(owner, 'uploads'));

  await assert.rejects(
    writePrivateUpload('x.txt', Buffer.from('x'), { baseDirectory: root, uid }),
    /Unsafe upload directory/,
  );
  assert.deepEqual(await readdir(target), [], 'nothing may be written through the link');
});

test('an upload directory owned by someone else is refused', { skip: uid === undefined ? 'no uids on this platform' : false }, async (t) => {
  const root = await mkdtemp(join(REAL_TMP, 'agentdeck-sec-upload-owner-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  // Pretend to be a different user: the directory we create is owned by the
  // real uid, so to the code it looks like another account planted it.
  const otherUid = (uid as number) + 1;
  await mkdir(join(root, `agentdeck-${otherUid}`), { mode: 0o700 });

  await assert.rejects(
    ensurePrivateUploadDirectory(root, otherUid),
    /not owned by the current user/,
  );
});

test('a pre-existing world-readable upload directory is tightened to 0700', { skip: uid === undefined ? 'no uids on this platform' : false }, async (t) => {
  const root = await mkdtemp(join(REAL_TMP, 'agentdeck-sec-upload-mode-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const owner = join(root, `agentdeck-${uid}`);
  await mkdir(join(owner, 'uploads'), { recursive: true });
  await chmod(owner, 0o777);
  await chmod(join(owner, 'uploads'), 0o755);

  const dir = await ensurePrivateUploadDirectory(root, uid);
  assert.equal((await lstat(owner)).mode & 0o777, 0o700);
  assert.equal((await lstat(dir)).mode & 0o777, 0o700);
});

// Suspected bug, recorded rather than fixed (see PR description): the
// sanitiser keeps the full name, so a long one (or ~70 CJK characters, each
// turned into "_" but still counted) pushes "<uuid>-<name>" past the 255-byte
// file-name limit, open() throws ENAMETOOLONG and the route answers 500.
test('a very long file name is shortened instead of failing the upload', { todo: '疑似 bug：超长文件名导致 ENAMETOOLONG，上传 500' }, async (t) => {
  const root = await mkdtemp(join(REAL_TMP, 'agentdeck-sec-upload-long-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const written = await writePrivateUpload(`${'a'.repeat(300)}.png`, Buffer.from('x'), { baseDirectory: root, uid });
  assert.ok(written.endsWith('.png'));
});

// ─── The /api/upload route itself ───

type UploadRoute = typeof import('@/app/api/upload/route');
type NextServer = typeof import('next/server');
let route: UploadRoute;
let NextRequestCtor: NextServer['NextRequest'];
let sandbox: string;
let uploadsRoot: string;

before(async () => {
  sandbox = mkdtempSync(join(REAL_TMP, 'agentdeck-sec-upload-route-'));
  uploadsRoot = join(sandbox, 'tmp');
  await mkdir(uploadsRoot);
  const devicesPath = join(sandbox, 'devices.json');
  writeFileSync(devicesPath, JSON.stringify({
    [APPROVED]: { id: APPROVED, name: 'iPhone', status: 'approved', firstSeen: 1, lastSeen: 1, userAgent: '', lastIp: '' },
    [PENDING]: { id: PENDING, name: 'iPhone', status: 'pending', firstSeen: 1, lastSeen: 1, userAgent: '', lastIp: '' },
  }));
  // Read when the modules load / on each call — set before importing.
  process.env.AGENTDECK_DEVICES_PATH = devicesPath;
  process.env.AGENTDECK_TOKEN = TOKEN;
  process.env.TMPDIR = uploadsRoot;
  route = await import('@/app/api/upload/route');
  ({ NextRequest: NextRequestCtor } = await import('next/server'));
  console.log = () => {}; // the route logs every successful upload
});

after(() => rm(sandbox, { recursive: true, force: true }));

function uploadRequest(file: File | null, headers: Record<string, string>) {
  const body = new FormData();
  if (file) body.append('file', file);
  return new NextRequestCtor('http://127.0.0.1:3109/api/upload', { method: 'POST', body, headers });
}

async function filesUnder(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await filesUnder(full));
    else out.push(full);
  }
  return out;
}

test('the route writes nothing for a missing token, a wrong token, or an unapproved device', async () => {
  const file = new File([Buffer.from('payload')], 'note.txt');
  const cases: Array<[Record<string, string>, number]> = [
    [{}, 401],
    [{ 'x-token': `${TOKEN}x`, 'x-device-id': APPROVED }, 401],
    [{ 'x-token': TOKEN.toUpperCase(), 'x-device-id': APPROVED }, 401],
    [{ 'x-token': TOKEN, 'x-device-id': PENDING }, 403],
    [{ 'x-token': TOKEN, 'x-device-id': 'never-seen' }, 403],
    [{ 'x-token': TOKEN }, 403],
  ];
  for (const [headers, status] of cases) {
    const res = await route.POST(uploadRequest(file, headers));
    assert.equal(res.status, status, `headers ${JSON.stringify(headers)}`);
  }
  assert.deepEqual(await filesUnder(uploadsRoot), [], 'a refused upload must leave no file behind');
});

test('the route keeps an approved upload inside the private dir whatever its name', async () => {
  const res = await route.POST(uploadRequest(
    new File([Buffer.from('payload')], '../../../../tmp/evil.sh'),
    { 'x-token': TOKEN, 'x-device-id': APPROVED },
  ));
  assert.equal(res.status, 200);
  const body = await res.json() as { path: string };
  const privateDir = join(uploadsRoot, `agentdeck-${uid ?? 'user'}`, 'uploads');
  assert.equal(relative(privateDir, body.path).includes(sep), false, body.path);
  assert.equal(await readFile(body.path, 'utf8'), 'payload');
  await rm(body.path);
});

test('the route refuses a file over 20 MB and stores nothing', async () => {
  const before = await filesUnder(uploadsRoot);
  const tooBig = new File([new Uint8Array(20 * 1024 * 1024 + 1)], 'big.bin');
  const res = await route.POST(uploadRequest(tooBig, { 'x-token': TOKEN, 'x-device-id': APPROVED }));
  assert.equal(res.status, 400);
  assert.match((await res.json() as { error: string }).error, /too large/i);
  assert.deepEqual(await filesUnder(uploadsRoot), before);

  // Exactly at the cap is still accepted — the limit is not off by one.
  const atCap = new File([new Uint8Array(20 * 1024 * 1024)], 'cap.bin');
  const ok = await route.POST(uploadRequest(atCap, { 'x-token': TOKEN, 'x-device-id': APPROVED }));
  assert.equal(ok.status, 200);
  await rm((await ok.json() as { path: string }).path);
});

test('a request with no file field is refused without writing', async () => {
  const res = await route.POST(uploadRequest(null, { 'x-token': TOKEN, 'x-device-id': APPROVED }));
  assert.equal(res.status, 400);
  assert.deepEqual(await filesUnder(uploadsRoot), []);
});
