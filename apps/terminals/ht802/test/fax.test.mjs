/**
 * Fax fields: applied only from what the unit reported, never from a convention.
 *
 * The fax settings that decide whether a page arrives (T.38, echo cancellation, the
 * jitter buffer) have no proven parameter numbers on this firmware, so the console
 * carries a discovery file instead of a guess. These tests pin the two behaviours that
 * matter: nothing is written without a discovery file, and what is written is reported
 * as copied rather than proven.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { faxValues, loadDiscovered } from '../server/fax.mjs';
import { buildXml, normalisePlan } from '../server/provisioning.mjs';

const line = (overrides = {}) => ({
  port: 1,
  label: 'Fax',
  user: '7745057135',
  authId: '7745057135',
  password: 'secret-one',
  server: '192.168.1.30',
  ...overrides,
});

const planWith = (extra) => normalisePlan({ lines: [line(extra)] });

const discovery = (fields) => ({
  fields,
  source: 'fax-fields.json',
  missing: false,
  error: '',
});

test('a plan with no fax line adds no fax parameters', () => {
  const { values, applied, notes } = faxValues(planWith({}), discovery([{ pvalue: 'P2999', value: '1' }]));
  assert.deepEqual(values, {});
  assert.deepEqual(applied, []);
  assert.deepEqual(notes, []);
});

test('a fax line without a discovery file writes nothing and says why', () => {
  const { values, notes } = faxValues(planWith({ uses: 'fax' }), { fields: [], source: 'x', missing: true, error: '' });

  assert.deepEqual(values, {});
  assert.equal(notes.length, 1);
  assert.match(notes[0], /grandstream-fax-discover/);
  assert.match(notes[0], /left untouched rather than guessed/i);
});

test('discovered fields are applied, and reported as copied rather than proven', () => {
  const discovered = discovery([
    { pvalue: 'P2999', value: '1', label: 'T.38 enabled', verified: false, evidence: 'read from the unit' },
    { pvalue: 'P3000', value: '2', label: 'ECM', verified: false, evidence: 'read from the unit' },
  ]);

  const { values, applied, notes } = faxValues(planWith({ uses: 'fax' }), discovered);
  assert.equal(values.P2999, '1');
  assert.equal(values.P3000, '2');
  assert.equal(applied.length, 2);
  assert.equal(applied[0].appliesTo[0], 1);
  assert.match(notes[0], /copied from what this unit holds, not proven/);
});

test('a proven fax field is not listed in the unproven note', () => {
  const discovered = discovery([{ pvalue: 'P2999', value: '1', verified: true }]);
  const { notes } = faxValues(planWith({ uses: 'fax' }), discovered);
  assert.deepEqual(notes, []);
});

test('an unreadable discovery file stops the write instead of writing half of it', () => {
  const { values, notes } = faxValues(planWith({ uses: 'fax' }), { fields: [], source: 'x', missing: false, error: 'Unexpected token' });
  assert.deepEqual(values, {});
  assert.match(notes[0], /could not be read/);
});

test('the loader ignores anything that is not a parameter number', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ht802-fax-'));
  const file = path.join(dir, 'fax-fields.json');
  fs.writeFileSync(file, JSON.stringify({
    fields: [
      { pvalue: 'P2999', value: '1', label: 'T.38' },
      { pvalue: 'fax.enable', value: '1' },
      { pvalue: 'P3000' },
    ],
  }));

  const discovered = loadDiscovered({ file });
  assert.equal(discovered.fields.length, 1);
  assert.equal(discovered.fields[0].pvalue, 'P2999');
  assert.equal(discovered.fields[0].verified, false, 'discovery is not proof');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('fax values reach the provisioning file the unit fetches', () => {
  const plan = planWith({ uses: 'fax' });
  const xml = buildXml(plan, { extra: { P2999: '1' } });
  assert.match(xml, /<P2999>1<\/P2999>/);
  assert.match(xml, /<P35>7745057135<\/P35>/);
});
