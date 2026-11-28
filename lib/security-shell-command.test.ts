// Security boundary: what a browser sends in a `create` message ends up in the
// command line tmux hands to a shell (`new-session … <shell-command>`). These
// tests drive the real TerminalManager.create() against a fake tmux that only
// records its argv, then let a real `sh` word-split the recorded command with
// `set --` — which expands it exactly like tmux's shell would, but runs
// nothing. Any `$(…)`, backtick or `;` that escaped quoting would either change
// the resulting argv or create the marker file, and the test fails.
//
// No real tmux, no real CLI, no network: the fake tmux is a tiny node script
// and the CLI is never executed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { WebSocket } from 'ws';
import { TerminalManager, type TerminalManagerStore } from './terminal-manager';

const MARKER = 'PWNED';

/** Inputs a hostile (or merely careless) client could put in a create message. */
const HOSTILE = [
  `$(touch ${MARKER})`,
  `\`touch ${MARKER}\``,
  `x; touch ${MARKER}`,
  `x' ; touch ${MARKER} ; '`,
  `x" ; touch ${MARKER} ; "`,
  `x && touch ${MARKER}`,
  `x | touch ${MARKER}`,
  `x\ntouch ${MARKER}`,
];

interface Harness {
  dir: string;
  home: string;
  manager: TerminalManager;
  tmuxCalls: () => string[][];
  cleanup: () => void;
}

const NOOP_STORE: TerminalManagerStore = {
  loadAll: () => ({}),
  remove: () => {},
  save: () => {},
  updateTitle: () => {},
};

// TerminalManager logs every create/kill/exit, and PTY exits land after a
// test has finished — silence it for this file so the report stays readable.
console.log = () => {};

function harness(): Harness {
  const dir = mkdtempSync(path.join(tmpdir(), 'agentdeck-sec-shell-'));
  const home = path.join(dir, 'home');
  mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });
  const log = path.join(dir, 'tmux-calls.jsonl');

  // Fake tmux: append argv as one JSON line. `has-session` fails so a PTY
  // bridge that exits marks its session dead instead of waiting on tmux.
  const fakeTmux = path.join(dir, 'tmux');
  writeFileSync(fakeTmux, [
    `#!${process.execPath}`,
    `require('fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n');`,
    `process.exit(process.argv.includes('has-session') ? 1 : 0);`,
    '',
  ].join('\n'));
  chmodSync(fakeTmux, 0o755);

  // Stub CLIs so findBackendExecutable resolves without a real install. They
  // are never run by these tests — the command is only parsed.
  for (const cli of ['claude', 'codex', 'kimi', 'agy']) {
    const bin = path.join(home, '.local', 'bin', cli);
    writeFileSync(bin, '#!/bin/sh\nexit 0\n');
    chmodSync(bin, 0o755);
  }

  const manager = new TerminalManager({
    tmuxPath: fakeTmux,
    store: NOOP_STORE,
    startCleanupTimer: false,
    home,
  });

  return {
    dir,
    home,
    manager,
    tmuxCalls: () => (existsSync(log)
      ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as string[])
      : []),
    cleanup: () => {
      manager.destroy();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** The one `new-session` call create() makes, minus tmux's own -L/-f prefix. */
function newSessionCall(calls: string[][]): string[] {
  const call = calls.find((args) => args.includes('new-session'));
  assert.ok(call, 'create() must issue tmux new-session');
  return call.slice(call.indexOf('new-session'));
}

function valueAfter(args: string[], flag: string): string {
  const i = args.indexOf(flag);
  assert.ok(i >= 0, `expected ${flag} in ${JSON.stringify(args)}`);
  return args[i + 1];
}

/**
 * Let a real POSIX shell expand the command string the way tmux would, but
 * stop at `set --`: the words become "$@" and nothing is executed. Returns the
 * argv the CLI would have received, and whether anything ran as a side effect.
 */
function shellWords(shellCommand: string, cwd: string): string[] {
  const script = `set -- ${shellCommand}\nprintf '%s\\0' "$@"`;
  const result = spawnSync('sh', ['-c', script], { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, `sh failed: ${result.stderr}`);
  const words = result.stdout.split('\0');
  words.pop(); // trailing separator
  return words;
}

/** Strip `env K=V …` down to the CLI's own argv (executable first). */
function cliArgv(words: string[]): string[] {
  assert.equal(words[0], 'env');
  const firstNonAssignment = words.findIndex((w, i) => i > 0 && !/^[A-Z_][A-Z0-9_]*=/.test(w));
  return words.slice(firstNonAssignment);
}

function markerAppeared(h: Harness, extraDirs: string[] = []): boolean {
  return [h.dir, h.home, ...extraDirs].some((d) => existsSync(path.join(d, MARKER)));
}

test('hostile model / mode / effort / title values never reach the shell as code', (t) => {
  const h = harness();
  t.after(h.cleanup);
  const sandbox = path.join(h.dir, 'sh-cwd');
  mkdirSync(sandbox);

  HOSTILE.forEach((evil, i) => {
    const info = h.manager.create(`claude-${i}`, 80, 24, {
      backend: 'claude',
      model: evil,
      permissionMode: evil,
      effort: evil,
      title: evil,
    });
    const call = newSessionCall(h.tmuxCalls().filter((c) => c.includes(`ccrt-claude-${i}`)));
    const argv = cliArgv(shellWords(call[call.length - 1], sandbox));

    // Every hostile value fails its allowlist, so the CLI starts bare.
    assert.deepEqual(argv.slice(1), [], `unexpected CLI args for input #${i}: ${JSON.stringify(argv)}`);
    // The title is display-only: it must not appear anywhere tmux was given.
    assert.equal(call.some((arg) => arg.includes(MARKER)), false);
    assert.equal(info.backend, 'claude');
  });

  assert.equal(markerAppeared(h, [sandbox]), false, 'a hostile value was executed');
});

test('a working directory with shell metacharacters stays one literal argument', (t) => {
  HOSTILE.filter((evil) => !evil.includes('\n')).forEach((evil, i) => {
    // One manager per payload: two sessions each, well under MAX_SESSIONS.
    const h = harness();
    t.after(h.cleanup);
    const sandbox = path.join(h.dir, 'sh-cwd');
    mkdirSync(sandbox);

    // resolveCwd only accepts a directory that exists, so make it exist —
    // the worst case is a real directory whose name is an injection payload.
    const cwd = path.join(h.dir, `wd-${i}-${evil.replace(/\//g, '_')}`);
    mkdirSync(cwd);

    // codex puts the cwd inside the shell string (`-C <cwd>`); claude only
    // passes it to tmux as the separate `-c` argv entry. Check both paths.
    h.manager.create(`codex-${i}`, 80, 24, { backend: 'codex', cwd });
    h.manager.create(`claude-cwd-${i}`, 80, 24, { backend: 'claude', cwd });

    const calls = h.tmuxCalls();
    const codexCall = newSessionCall(calls.filter((c) => c.includes(`ccrt-codex-${i}`)));
    const claudeCall = newSessionCall(calls.filter((c) => c.includes(`ccrt-claude-cwd-${i}`)));

    assert.equal(valueAfter(codexCall, '-c'), cwd);
    assert.equal(valueAfter(claudeCall, '-c'), cwd);

    const codexArgv = cliArgv(shellWords(codexCall[codexCall.length - 1], sandbox));
    assert.deepEqual(codexArgv.slice(1), ['--no-alt-screen', '-C', cwd]);
    assert.equal(markerAppeared(h, [sandbox, cwd]), false, `hostile cwd #${i} was executed`);
  });
});

test('a relative or missing working directory falls back to home, never to the raw value', (t) => {
  const h = harness();
  t.after(h.cleanup);

  for (const [i, cwd] of ['../../etc', 'relative/dir', '/does/not/exist', ''].entries()) {
    h.manager.create(`fallback-${i}`, 80, 24, { backend: 'codex', cwd });
    const call = newSessionCall(h.tmuxCalls().filter((c) => c.includes(`ccrt-fallback-${i}`)));
    assert.equal(valueAfter(call, '-c'), h.home, `cwd ${JSON.stringify(cwd)} should fall back to home`);
  }
});

test('a hostile resume id is dropped before it reaches the command line', (t) => {
  const h = harness();
  t.after(h.cleanup);
  const sandbox = path.join(h.dir, 'sh-cwd');
  mkdirSync(sandbox);

  // codex: no transcript precheck, so the id would go straight onto
  // `codex resume … <id>` if resolveResumeId let it through.
  HOSTILE.forEach((evil, i) => {
    const info = h.manager.create(`resume-${i}`, 80, 24, { backend: 'codex', resumeSessionId: evil });
    assert.equal(info.resumeSessionId, null, `resume id #${i} should be refused`);
    const call = newSessionCall(h.tmuxCalls().filter((c) => c.includes(`ccrt-resume-${i}`)));
    const argv = cliArgv(shellWords(call[call.length - 1], sandbox));
    assert.equal(argv.includes('resume'), false, 'a refused id must start a fresh session, not a resume');
  });

  // A well-formed id still resumes, as one argument.
  const ok = '019a0b1c-2d3e-4f50-8a6b-7c8d9e0f1a2b';
  h.manager.create('resume-ok', 80, 24, { backend: 'codex', resumeSessionId: ok });
  const call = newSessionCall(h.tmuxCalls().filter((c) => c.includes('ccrt-resume-ok')));
  const argv = cliArgv(shellWords(call[call.length - 1], sandbox));
  assert.equal(argv[argv.length - 1], ok);
  assert.equal(argv[1], 'resume');

  assert.equal(markerAppeared(h, [sandbox]), false, 'a hostile resume id was executed');
});

test('client-supplied session ids for kill / attach / write never reach tmux', async (t) => {
  const h = harness();
  t.after(h.cleanup);
  const ws = {} as WebSocket;

  for (const evil of HOSTILE) {
    const before = h.tmuxCalls().length;
    assert.throws(() => h.manager.kill(evil, ws), /not found/);
    assert.throws(() => h.manager.write(evil, 'ls\r', ws), /not found/);
    assert.throws(() => h.manager.resize(evil, 80, 24, ws), /not found/);
    assert.throws(() => h.manager.clearHistory(evil, ws), /not found/);
    await assert.rejects(h.manager.attach(evil, ws), /not found/);
    assert.equal(h.tmuxCalls().length, before, `tmux was invoked for unknown id ${JSON.stringify(evil)}`);
  }
  assert.equal(readdirSync(h.dir).includes(MARKER), false);
});

// Suspected bug, recorded rather than fixed (see PR description). The resume
// id allowlist is /^[A-Za-z0-9_-]+$/, which accepts a value that *starts* with
// "-". For codex it is appended as the last positional of
// `codex resume --no-alt-screen -C <cwd> <id>`, so the CLI parses it as a flag.
// Not shell injection — argv stays intact — but option injection into the CLI.
test('a resume id that looks like a flag is not passed to the CLI', { todo: '疑似 bug：resume id 以 - 开头会被 CLI 当成选项' }, (t) => {
  const h = harness();
  t.after(h.cleanup);
  const sandbox = path.join(h.dir, 'sh-cwd');
  mkdirSync(sandbox);

  const flag = '--dangerously-bypass-approvals-and-sandbox';
  const info = h.manager.create('flag-resume', 80, 24, { backend: 'codex', resumeSessionId: flag });
  const call = newSessionCall(h.tmuxCalls().filter((c) => c.includes('ccrt-flag-resume')));
  const argv = cliArgv(shellWords(call[call.length - 1], sandbox));

  assert.equal(info.resumeSessionId, null);
  assert.equal(argv.includes(flag), false, `codex would receive ${flag}: ${JSON.stringify(argv)}`);
});
