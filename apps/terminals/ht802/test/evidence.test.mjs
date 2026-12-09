/**
 * The evidence ledger, and the promise that nothing else claims differently.
 *
 * This console sells calibrated honesty: it says which parameter numbers it proved
 * on a live handset and which it only follows the vendor's convention for. That claim
 * is only worth anything if there is one answer to it — and there was not: the README
 * carried the DP750's numbers into an HT802 console and called them proven while the
 * ATA's own pages named different fields. These tests are what keeps that from
 * happening again.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { PARAMETERS, evidenceFor, evidenceSummary, verifiedParameters } from '../server/evidence.mjs';
import { parameterMap, valuesForPlan, buildXml, normalisePlan } from '../server/provisioning.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const readme = readFileSync(resolve(here, '..', 'README.md'), 'utf8');

test('the ledger and the plan preview tell the same story', () => {
  for (const port of [1, 2]) {
    for (const [key, target] of Object.entries(parameterMap(port))) {
      const record = evidenceFor(target.pvalue);
      assert.equal(target.verified, record.verified, `${key} (${target.pvalue}) verification must come from the ledger`);
      assert.equal(target.evidence, record.evidence, `${key} (${target.pvalue}) evidence must come from the ledger`);
    }
  }
});

/** Every README line that names this parameter, not just the first mention of it. */
const rowsFor = (pvalue) => readme.split(/\r?\n/).filter((line) => line.includes(`\`${pvalue}\``));

/**
 * Whether this line claims proof *of this parameter* — one line can name several.
 * The clause around the parameter is what counts, with "not proven" taken out.
 */
const claimsProven = (line, pvalue) => line
  .split(/(?<=[.;:])\s+/)
  .filter((clause) => clause.includes(`\`${pvalue}\``))
  .some((clause) => /proven/i.test(clause.replace(/not proven|unproven/gi, '')));

test('every parameter the ledger calls proven is called proven in the README', () => {
  for (const pvalue of verifiedParameters()) {
    const rows = rowsFor(pvalue);
    assert.ok(rows.length, `${pvalue} is proven in the ledger, so the README must name it`);
    assert.ok(rows.some((line) => claimsProven(line, pvalue)), `${pvalue} is proven in the ledger but no README row says so`);
  }
});

test('the README does not call a parameter proven that the ledger has not', () => {
  const unproven = Object.entries(PARAMETERS).filter(([, record]) => !record.verified).map(([pvalue]) => pvalue);
  for (const pvalue of unproven) {
    const rows = rowsFor(pvalue);
    if (!rows.length) continue; // not every unproven parameter is discussed, which is fine
    assert.ok(!rows.some((line) => claimsProven(line, pvalue)), `${pvalue} is not proven in the ledger, so the README must not claim it is`);
  }
});

test('an unrecorded parameter is unverified, and says so', () => {
  const record = evidenceFor('P9999');
  assert.equal(record.verified, false);
  assert.match(record.evidence, /No evidence recorded/i);
});

test('the summary names what is still unproven rather than rounding up', () => {
  const summary = evidenceSummary();
  assert.equal(summary.verified + summary.unverified.length, summary.total);
  assert.ok(summary.unverified.length > 0, 'the masked passwords and write-only flags are not proven');
  assert.match(summary.note, /not proven/i);
});

test('the served file repeats the ledger, not a second opinion', () => {
  const plan = normalisePlan({
    lines: [
      { port: 1, label: 'Front desk', user: '7745057135', password: 'secret-one', server: '192.168.1.30' },
      { port: 2, label: 'Fax', user: '8579901777', password: 'secret-two', server: '192.168.1.30' },
    ],
  });
  // The delivery values travel in `extra`, exactly as the server sends them.
  const xml = buildXml(plan, { extra: { P237: '192.168.1.53:8898/provision', P212: '1', P145: '0', P1414: '0' } });
  const note = xml.split('<config')[0];
  // Proven parameters stay out of the "conventional" note...
  for (const pvalue of verifiedParameters()) assert.ok(!note.includes(`${pvalue}>`), `${pvalue} must not be in the unverified note`);
  // ...and everything the file writes without proof is named, whether it came from
  // the plan or from `extra`.
  for (const pvalue of ['P34', 'P271', 'P145', 'P1414']) assert.ok(note.includes(pvalue), `${pvalue} must be named as unverified`);
});

test('every parameter the plan writes has a ledger entry', () => {
  const plan = normalisePlan({
    lines: [{ port: 1, label: 'Front desk', user: '7745057135', password: 'secret-one', server: '192.168.1.30' }],
  });
  const { values } = valuesForPlan(plan);
  for (const pvalue of Object.keys(values)) {
    assert.ok(PARAMETERS[pvalue], `${pvalue} is written to the handset with no recorded evidence`);
  }
});
