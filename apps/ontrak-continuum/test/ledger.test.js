import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GENESIS, Ledger, hashEntry, verifyEntries } from '../lib/ledger.js';
import { CALL_HISTORY } from '../lib/policy.js';

const tempLedger = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'continuum-'));
  return { dir, file: join(dir, 'ledger.json') };
};

test('entries chain from genesis and verify in order', async () => {
  const { dir, file } = await tempLedger();
  try {
    const ledger = new Ledger({ file, clock: () => '2026-12-06T00:00:00.000Z' });
    await ledger.append({ kind: 'genesis', subject: 'root', summary: 'start', actor: 'system' });
    await ledger.append({ kind: 'evidence', subject: 'call-1', summary: 'recording retained' });
    assert.equal(ledger.entries[0].prevHash, GENESIS);
    assert.equal(ledger.entries[1].prevHash, ledger.entries[0].hash);
    assert.equal(ledger.verify().valid, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('editing an entry breaks verification', async () => {
  const { dir, file } = await tempLedger();
  try {
    const ledger = new Ledger({ file, clock: () => '2026-12-06T00:00:00.000Z' });
    await ledger.append({ kind: 'genesis', subject: 'root', summary: 'start' });
    await ledger.append({ kind: 'evidence', subject: 'call-2', summary: 'original' });
    ledger.entries[1].summary = 'rewritten';
    const check = ledger.verify();
    assert.equal(check.valid, false);
    assert.equal(check.brokenAt, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a chain with a removed middle entry is rejected', async () => {
  const { dir, file } = await tempLedger();
  try {
    const ledger = new Ledger({ file, clock: () => '2026-12-06T00:00:00.000Z' });
    await ledger.append({ kind: 'genesis', subject: 'root', summary: 'start' });
    await ledger.append({ kind: 'evidence', subject: 'call-3', summary: 'middle' });
    await ledger.append({ kind: 'evidence', subject: 'call-4', summary: 'end' });
    ledger.entries.splice(1, 1);
    const check = verifyEntries(ledger.entries);
    assert.equal(check.valid, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the ledger survives a reload and refuses a tampered file', async () => {
  const { dir, file } = await tempLedger();
  try {
    const first = new Ledger({ file, clock: () => '2026-12-06T00:00:00.000Z' });
    await first.append({ kind: 'genesis', subject: 'root', summary: 'start' });
    await first.append({ kind: 'retention-authorization', subject: 'call-5', summary: 'approved by primary' });

    const second = new Ledger({ file });
    await second.load();
    assert.equal(second.entries.length, 2);
    assert.equal(second.verify().valid, true);

    const parsed = JSON.parse(await readFile(file, 'utf8'));
    parsed.entries[1].summary = 'tampered';
    await writeFile(file, JSON.stringify(parsed), 'utf8');
    const third = new Ledger({ file });
    await assert.rejects(() => third.load(), /failed verification/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the hash covers the predecessor and the content', async () => {
  const entry = {
    seq: 1,
    at: '2026-12-06T00:00:00.000Z',
    kind: 'genesis',
    subject: 'root',
    summary: 'start',
    actor: 'system',
    prevHash: GENESIS,
  };
  assert.equal(hashEntry(entry).length, 64);
  assert.notEqual(hashEntry(entry), hashEntry({ ...entry, summary: 'changed' }));
});

test('primary administrator is named first', () => {
  assert.equal(CALL_HISTORY.primaryEmail, 'darnelhunter@gmail.com');
  assert.equal(CALL_HISTORY.deletableByCustomer, false);
  assert.equal(CALL_HISTORY.deletableByStaff, false);
});
