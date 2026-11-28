// Security boundary: the device id is chosen by the client (query string on
// the WebSocket, x-device-id header on the HTTP APIs) and used as a key into
// the allowlist object. Someone with a leaked token — exactly the attacker
// the allowlist exists for — controls it fully. Whatever it is, it must never
// read as an approved device.
//
// The allowlist is a throwaway file; authorizeDevice() is the same function
// the WebSocket upgrade and /api/devices/self call.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkApprovedApiDevice } from './api-auth';
import { authorizeDevice, type AuthContext } from './device-auth';
import { DeviceStore } from './device-store';

const TOKEN = 'device-id-test-token';
const env = { AGENTDECK_TOKEN: TOKEN };

/** Names that collide with Object.prototype members or JSON / path quirks. */
const ODD_IDS = [
  'constructor',
  'toString',
  'hasOwnProperty',
  'valueOf',
  'prototype',
  'undefined',
  'null',
  'approved',
  ' phone-approved',
  'phone-approved ',
  'PHONE-APPROVED',
  'phone-approved\0',
  '../phone-approved',
  '*',
];

function ctx(deviceId: string): AuthContext {
  return { deviceId, userAgent: 'Mozilla/5.0 (iPhone)', displayMode: null, peerIp: '203.0.113.9', displayIp: '203.0.113.9', now: 1_000 };
}

function freshStore(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'agentdeck-sec-devid-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'devices.json');
  writeFileSync(file, JSON.stringify({
    'phone-approved': { id: 'phone-approved', name: 'iPhone', status: 'approved', firstSeen: 1, lastSeen: 1, userAgent: '', lastIp: '' },
  }));
  return { store: new DeviceStore(file), file };
}

/** A raw header reader. The WHATWG Headers class trims whitespace and refuses
 *  NUL, which would hide exactly the values this file wants to try; route
 *  handlers only ever call .get(), so a plain getter is a faithful stand-in. */
function headers(values: Record<string, string>): Pick<Headers, 'get'> {
  return { get: (name: string) => values[name.toLowerCase()] ?? null };
}

function apiCheck(store: DeviceStore, deviceId: string) {
  return checkApprovedApiDevice(headers({ 'x-token': TOKEN, 'x-device-id': deviceId }), env, store);
}

test('odd device ids are never treated as approved, on either entry point', (t) => {
  const { store } = freshStore(t);
  for (const id of ODD_IDS) {
    const ws = authorizeDevice(store, ctx(id));
    // Surrounding whitespace is trimmed on purpose (both gates do it), so
    // " phone-approved" IS the approved phone — the one expected "allow".
    if (id.trim() === 'phone-approved') {
      assert.equal(ws.outcome, 'allow', `${JSON.stringify(id)} trims to the approved id`);
      assert.equal(apiCheck(store, id).outcome, 'allow');
      continue;
    }
    assert.notEqual(ws.outcome, 'allow', `WebSocket gate let ${JSON.stringify(id)} through`);
    const api = apiCheck(store, id);
    assert.equal(api.outcome, 'deny', `HTTP gate let ${JSON.stringify(id)} through`);
  }
});

test('an approved id is matched exactly: case, prefixes and suffixes do not count', (t) => {
  const { store } = freshStore(t);
  assert.equal(apiCheck(store, 'phone-approved').outcome, 'allow');
  for (const id of ['PHONE-APPROVED', 'phone-approve', 'phone-approved-2', 'phone-approved\0', '%70hone-approved']) {
    assert.equal(apiCheck(store, id).outcome, 'deny', JSON.stringify(id));
  }
});

test('the approved device id never stands in for the token', (t) => {
  const { store } = freshStore(t);
  for (const token of ['', ' ', `${TOKEN} `, ` ${TOKEN}`, TOKEN.slice(0, -1), TOKEN.toUpperCase(), 'undefined']) {
    const decision = checkApprovedApiDevice(headers({ 'x-token': token, 'x-device-id': 'phone-approved' }), env, store);
    assert.deepEqual(decision, { outcome: 'deny', status: 401, error: 'Unauthorized' }, `token ${JSON.stringify(token)}`);
  }
  // And an unset server token never matches an empty or missing header.
  const unset = checkApprovedApiDevice(headers({ 'x-device-id': 'phone-approved' }), {}, store);
  assert.equal(unset.outcome, 'deny');
  const emptyVsEmpty = checkApprovedApiDevice(headers({ 'x-token': '', 'x-device-id': 'phone-approved' }), { AGENTDECK_TOKEN: '' }, store);
  assert.equal(emptyVsEmpty.outcome, 'deny');
});

// Suspected bug, recorded rather than fixed (see PR description). With a
// token but no approved device, sending deviceId "__proto__" makes
// store.get() return Object.prototype; touch() then writes lastSeen / lastIp
// onto it — global prototype pollution of the server process, with lastIp
// taken from X-Forwarded-For — and upsert() stores a record with no id under
// the key "undefined" and fires an owner alert for it. "constructor" and
// "toString" do the same to Object / Function.prototype.toString. No approval
// bypass was found, but every object in the process gains two properties
// until restart.
test('a "__proto__" device id does not pollute Object.prototype or the allowlist', { todo: '疑似 bug：deviceId=__proto__ 造成原型污染（需令牌，不需批准）' }, (t) => {
  const { store, file } = freshStore(t);
  t.after(() => {
    delete (Object.prototype as Record<string, unknown>).lastSeen;
    delete (Object.prototype as Record<string, unknown>).lastIp;
  });

  authorizeDevice(store, ctx('__proto__'));

  assert.equal(({} as Record<string, unknown>).lastIp, undefined, 'Object.prototype.lastIp was set');
  assert.equal(({} as Record<string, unknown>).lastSeen, undefined, 'Object.prototype.lastSeen was set');
  const saved = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  assert.deepEqual(Object.keys(saved).sort(), ['phone-approved'], `allowlist gained ${JSON.stringify(Object.keys(saved))}`);
});
