/**
 * A number that is not one of our lines still has to leave the building.
 *
 * The desks dial bare numbers. `[internal]` held only the extension rows, `_1XX`,
 * `*97` and the parking pattern, so anything else matched nothing and the caller
 * heard "no route" — with the handset working and the trunk working. A phone
 * whose endpoint context is `internal` never reaches `[from-internal]` at all,
 * which is why the fallback has to be in `[internal]` itself.
 *
 *   npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'telno-dialout-'));
process.env.SESSION_SECRET = 'test-only-session-secret';

const { db_, newId } = await import('../src/db/index.js');
const { generateConfigs } = await import('../src/telephony/provision.js');

db_.run(
  'INSERT INTO extensions (id, extension, display_name, enabled, voicemail) VALUES (?, ?, ?, 1, 1)',
  [newId('ext_'), '101', 'Reception']
);
db_.run(
  'INSERT INTO trunks (id, name, provider, host, username, secret, enabled) VALUES (?, ?, ?, ?, ?, ?, 1)',
  [newId('trk_'), 'voipms', 'voipms', 'newyork1.voip.ms', 'account', 'test-secret']
);

const dialplan = () => generateConfigs()['extensions.conf'];

/** One context's body, `[...]` headings excluded. */
function context(name) {
  const lines = dialplan().split('\n');
  const start = lines.indexOf(`[${name}]`);
  assert.ok(start >= 0, `[${name}] exists`);
  const out = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].startsWith('[')) break;
    out.push(lines[i]);
  }
  return out.join('\n');
}

test('a bare number that is not a line is offered to the carrier', () => {
  assert.ok(
    context('internal').includes('exten => _X.,1,Goto(telno-outbound-number,${EXTEN},1)'),
    'the fallback is in [internal], where a desk phone actually arrives'
  );
});

test('the codes and patterns beside the fallback keep their own extensions', () => {
  const internal = context('internal');
  for (const specific of ['exten => *97,1,', 'exten => _1XX,1,', 'exten => 101,1,']) {
    assert.ok(internal.includes(specific), `${specific} is still its own extension`);
  }
  // `_X.` does not match `*97` (not a digit), and Asterisk prefers the more
  // specific `_1XX` and parking pattern over `_X.` by match length, not order.
  assert.ok(!context('internal').includes('exten => _X.,1,Goto(internal,'));
});

test('an internal call asserts the caller name and number a phone reads from From', () => {
  assert.ok(
    context('internal').includes(
      'ExecIf($["${CALLERID(name)}" != ""]?Set(PJSIP_HEADER(add,P-Asserted-Identity)="${CALLERID(name)}" <sip:${CALLERID(num)}@'
    ),
    'P-Asserted-Identity repeats the From display name instead of leaving the handset with a bare number'
  );
});

test('ten digits become a North American number, eleven keep their country code', () => {
  const normalise = context('telno-outbound-number');
  assert.ok(
    normalise.includes(
      'ExecIf($["${LEN(${TELNO_DIALED})}" = "10"]?Set(TELNO_DIALED=+1${TELNO_DIALED}))'
    ),
    'ten digits gain the country code'
  );
  assert.ok(
    normalise.includes(
      '"11" & "${TELNO_DIALED:0:1}" = "1"]?Set(TELNO_DIALED=+${TELNO_DIALED})'
    ),
    'eleven starting with 1 lose it to a plus'
  );
  assert.ok(
    normalise.includes('GotoIf($["${TELNO_DIALED:0:1}" = "+"]?outbound,${TELNO_DIALED},1)'),
    'the result is what the outbound rules and the trunk expect'
  );
  assert.ok(normalise.includes('Playback(ss-noservice)'), 'what cannot be dialled says so');
});

test('normalisation happens once, in the one context that owns it', () => {
  assert.equal(
    dialplan().split('Set(TELNO_DIALED=${EXTEN})').length - 1,
    1,
    'one entry point normalises, not one per hint'
  );
});

test('the trunk is dialled the way the carrier routes, without the plus', () => {
  const outbound = context('outbound');
  assert.ok(
    outbound.includes('Set(TELNO_TRUNK_NUMBER=${EXTEN:1})'),
    'the plus comes off before the number reaches the carrier'
  );
  assert.ok(
    outbound.includes('Dial(PJSIP/${TELNO_TRUNK_NUMBER}@'),
    'the trunk dials the stripped number'
  );
  // Measured 2026-12-01: `+18004444444` was 404 Not Found at VoIP.ms, the bare
  // `18004444444` was 100 Trying. A plus in this Dial is a call that never rings.
  assert.ok(!outbound.includes('Dial(PJSIP/${EXTEN}@'), 'no plus-prefixed dial string');
});

test('a plus-prefixed number still goes straight to the trunk', () => {
  assert.ok(context('from-internal').includes('exten => _+X.,1,Goto(outbound,${EXTEN},1)'));
  assert.ok(context('outbound').includes('exten => _+X.,1,'), 'the trunk takes E.164');
});
