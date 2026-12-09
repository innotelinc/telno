/**
 * A campaign without a dialer line rings one that is actually up.
 *
 * The fallback used to take the lowest extension, so an office whose 101 was a
 * switched-off desk phone and whose 102 was a live handset had the click-to-call
 * ring nothing at all. The switch's registration list decides now; when it has
 * nothing to say, the old order stays as the fallback.
 *
 *   npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'telno-dialer-line-'));
process.env.SESSION_SECRET = 'test-only-session-secret';

const { dialerCandidates, pickDialer } = await import('../src/lib/marketing.js');
const { lineIsUp } = await import('../src/routes/telephony.js');

const lines = [{ extension: '101' }, { extension: '102' }, { extension: '103' }];

test('a registered line wins over a lower extension that has no phone', () => {
  const users = new Set(['102']);
  assert.equal(pickDialer(lines, (extension) => lineIsUp(users, extension)), '102');
});

test('a browser softphone counts as a registered line', () => {
  const users = new Set(['webrtc-103']);
  assert.equal(pickDialer(lines, (extension) => lineIsUp(users, extension)), '103');
});

test('nothing registered keeps the lowest extension', () => {
  assert.equal(pickDialer(lines, () => false), '101');
});

test('no lines at all names nothing, so the route can explain itself', () => {
  assert.equal(pickDialer([], () => false), '');
});

test('a fax line is never a dialer, however low its extension', () => {
  const rows = [
    { extension: '101', fax_mode: 'voice' },
    { extension: '102', fax_mode: 'fax' },
  ];
  const pool = dialerCandidates(rows);
  assert.deepEqual(pool.map((row) => row.extension), ['101']);
  assert.equal(pickDialer(pool, () => true), '101');
});

test('an auto-detect line is not auto-picked: it may answer with a machine', () => {
  const rows = [
    { extension: '101', fax_mode: 'auto' },
    { extension: '103', fax_mode: 'voice' },
  ];
  assert.deepEqual(dialerCandidates(rows).map((row) => row.extension), ['103']);
});

test('a fax-only office has no dialer at all, so the route can say so', () => {
  assert.deepEqual(dialerCandidates([{ extension: '102', fax_mode: 'fax' }]), []);
});

test('a line with no fax mode recorded counts as voice', () => {
  assert.equal(dialerCandidates([{ extension: '101', fax_mode: '' }, { extension: '103' }]).length, 2);
});
