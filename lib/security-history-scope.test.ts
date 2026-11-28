// Security boundary: the history pane reads transcript files named by
// `projectId` / `sessionId` straight from the query string of
// /api/history/session. Whatever an approved browser sends, the readers must
// stay inside each CLI's own history root and never open a file elsewhere on
// the machine. These tests plant a "secret" transcript just outside the root
// and try to reach it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  readAgyTranscript,
  readClaudeTranscript,
  readCodexTranscript,
  readKimiTranscript,
} from './history-index';

const SECRET = 'TOP-SECRET-OUTSIDE-THE-HISTORY-ROOT';

function jsonl(rows: unknown[]): string {
  return rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
}

/** A minimal Claude transcript whose only user line is the secret. */
function claudeTranscript(sessionId: string): string {
  return jsonl([{
    type: 'user',
    message: { role: 'user', content: SECRET },
    timestamp: '2026-11-01T00:00:00.000Z',
    cwd: '/tmp/outside',
    sessionId,
  }]);
}

/** Inputs that try to climb out of a single path segment. */
const TRAVERSAL = [
  '..',
  '../secret',
  '../../secret',
  '..\\secret',
  'a/../../secret',
  '/etc/passwd',
  'nested/secret',
  'C:\\Windows\\win',
  '....//secret',
  '',
];

async function claudeFixture() {
  const base = await mkdtemp(join(tmpdir(), 'agentdeck-sec-history-'));
  const root = join(base, 'projects');
  const project = join(root, '-Users-alice-app');
  await mkdir(project, { recursive: true });
  await writeFile(join(project, 'legit.jsonl'), claudeTranscript('legit').replace(SECRET, 'hello'));
  // The file an attacker wants: one level above the projects root.
  await writeFile(join(base, 'secret.jsonl'), claudeTranscript('secret'));
  return { base, root };
}

test('claude reader refuses projectId / sessionId that leave one path segment', async (t) => {
  const { base, root } = await claudeFixture();
  t.after(() => rm(base, { recursive: true, force: true }));

  for (const bad of TRAVERSAL) {
    await assert.rejects(
      readClaudeTranscript({ rootDir: root, projectId: bad, sessionId: 'legit' }),
      /Invalid projectId/,
      `projectId ${JSON.stringify(bad)} must be refused`,
    );
    await assert.rejects(
      readClaudeTranscript({ rootDir: root, projectId: '-Users-alice-app', sessionId: bad }),
      /Invalid sessionId/,
      `sessionId ${JSON.stringify(bad)} must be refused`,
    );
  }

  // The one that matters most, spelled out: project ".." + session "secret"
  // would resolve to exactly the planted file if it were allowed.
  await assert.rejects(
    readClaudeTranscript({ rootDir: root, projectId: '..', sessionId: 'secret' }),
    /Invalid projectId/,
  );

  // Control: a legitimate pair still reads, so the refusals above are not
  // just "everything fails".
  const ok = await readClaudeTranscript({ rootDir: root, projectId: '-Users-alice-app', sessionId: 'legit' });
  assert.equal(ok.messages.some((m) => m.text.includes('hello')), true);
});

test('a NUL byte in an id fails instead of truncating the path', async (t) => {
  const { base, root } = await claudeFixture();
  t.after(() => rm(base, { recursive: true, force: true }));

  // "legit\0" would read legit.jsonl in a C-string world; Node must refuse it.
  await assert.rejects(
    readClaudeTranscript({ rootDir: root, projectId: '-Users-alice-app', sessionId: 'legit\0../../secret' }),
  );
});

test('kimi reader ignores index entries whose sessionDir escapes the sessions root', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'agentdeck-sec-kimi-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const sessionsRoot = join(base, 'sessions');
  await mkdir(sessionsRoot, { recursive: true });

  // Three escapes the existing "/etc" case does not cover: a sibling whose
  // name merely starts with the root's name, a relative climb, and a root
  // spelled with a trailing slash.
  const outsides = {
    session_sibling: join(base, 'sessions-evil', 'session_sibling'),
    session_climb: join(sessionsRoot, '..', 'outside', 'session_climb'),
    session_parent: base + '/',
  };
  for (const dir of Object.values(outsides)) {
    await mkdir(join(dir, 'agents', 'main'), { recursive: true });
    await writeFile(join(dir, 'agents', 'main', 'wire.jsonl'), jsonl([
      { type: 'metadata', protocol_version: '1.4', created_at: 1785000000000 },
      {
        type: 'context.append_message',
        message: { role: 'user', content: [{ type: 'text', text: SECRET }] },
        time: 1785000000100,
      },
    ]));
  }
  const indexFile = join(base, 'session_index.jsonl');
  await writeFile(indexFile, jsonl(Object.entries(outsides).map(([sessionId, sessionDir]) => ({
    sessionId, sessionDir, workDir: '/tmp',
  }))));

  for (const sessionId of Object.keys(outsides)) {
    await assert.rejects(
      readKimiTranscript({ sessionsRootDir: sessionsRoot, indexFile, projectId: 'p', sessionId }),
      /Kimi session not found/,
      `${sessionId} points outside the root and must not be read`,
    );
  }
});

test('kimi, agy and codex readers refuse traversal ids before touching disk', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'agentdeck-sec-other-'));
  t.after(() => rm(base, { recursive: true, force: true }));

  for (const bad of TRAVERSAL) {
    await assert.rejects(
      readKimiTranscript({ sessionsRootDir: base, indexFile: join(base, 'none'), projectId: 'p', sessionId: bad }),
      /Invalid sessionId/,
    );
    await assert.rejects(
      readAgyTranscript({ brainRoot: base, lastConvFile: join(base, 'none'), projectId: 'p', sessionId: bad }),
      /Invalid sessionId/,
    );
    await assert.rejects(
      readCodexTranscript({ sessionsRootDir: base, archivedRootDir: base, projectId: bad, sessionId: 's' }),
      /Invalid projectId/,
    );
  }
});

test('agy reader only opens a brain directory that is really there', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'agentdeck-sec-agy-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const brain = join(base, 'brain');
  await mkdir(brain, { recursive: true });
  // A transcript at the agy layout, but one level above brain/.
  await mkdir(join(base, '.system_generated', 'logs'), { recursive: true });
  await writeFile(join(base, '.system_generated', 'logs', 'transcript.jsonl'), `${SECRET}\n`);

  // "." passes the segment check, so it is the interesting case: it must not
  // resolve to brain/./.system_generated or anything above it.
  for (const id of ['.', 'brain', 'missing-id']) {
    await assert.rejects(
      readAgyTranscript({ brainRoot: brain, lastConvFile: join(base, 'none'), projectId: 'p', sessionId: id }),
      /Agy session not found/,
    );
  }
});

// Suspected bug, recorded rather than fixed (see PR description). The segment
// check stops "..", but readClaudeTranscript then stat()s and reads whatever
// the name points at, following symlinks. A symlinked project dir or .jsonl
// inside ~/.claude/projects exposes its target through the history API.
// Only someone who can already write to ~/.claude/projects can plant one, so
// this is local-only.
test('a symlink inside the history root does not expose a file outside it', async (t) => {
  const { base, root } = await claudeFixture();
  t.after(() => rm(base, { recursive: true, force: true }));
  await symlink(join(base, 'secret.jsonl'), join(root, '-Users-alice-app', 'linked.jsonl'));

  await assert.rejects(
    readClaudeTranscript({ rootDir: root, projectId: '-Users-alice-app', sessionId: 'linked' }),
  );
});

test('a symlinked project directory does not expose files outside the history root', async (t) => {
  const { base, root } = await claudeFixture();
  t.after(() => rm(base, { recursive: true, force: true }));
  // the directory link points at base, which holds secret.jsonl outside the root
  await symlink(base, join(root, '-Users-evil'));

  await assert.rejects(
    readClaudeTranscript({ rootDir: root, projectId: '-Users-evil', sessionId: 'secret' }),
  );
});
