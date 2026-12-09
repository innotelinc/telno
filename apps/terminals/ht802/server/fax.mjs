/**
 * Fax parameters, as discovered from a live unit rather than assumed.
 *
 * A fax on an analogue port is not a SIP account with a label on it: T.38, echo
 * cancellation and the jitter buffer decide whether a page arrives or a line of
 * noise does, and this firmware's numbers for those fields are not in any table
 * this console has proven. So they are not invented here either.
 *
 * `scripts/grandstream-fax-discover.mjs` reads them off the unit — from its own page
 * schemas when they exist, otherwise by scanning the parameter space for values that
 * name fax behaviour — and writes `fax-fields.json`. This module applies what that
 * file reports, and says exactly what it applied.
 *
 * Two rules keep this honest:
 *   - nothing is written from a guess: a field must name a parameter and a value the
 *     unit itself reported;
 *   - nothing here is called proven. Discovery says "this number carries this value";
 *     only a fax that actually connects says the field works, and until then the plan
 *     preview and the served file say so.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { root } from './config.mjs';

/** Where the discovery run writes what it found. */
export const FIELD_FILE = 'fax-fields.json';

const PARAMETER = /^P\d{1,5}$/;

/**
 * The discovered fax fields, or an explanation of why there are none.
 *
 * @returns {{ fields: Array<{pvalue: string, value: string, label: string, verified: boolean,
 *   evidence: string}>, source: string, missing: boolean, error: string }}
 */
export function loadDiscovered({ file = resolve(root, FIELD_FILE) } = {}) {
  if (!existsSync(file)) {
    return {
      fields: [],
      source: file,
      missing: true,
      error: '',
    };
  }
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    const raw = Array.isArray(parsed?.fields) ? parsed.fields : [];
    const fields = raw
      .filter((field) => PARAMETER.test(String(field?.pvalue ?? '').toUpperCase()) && field?.value !== undefined)
      .map((field) => ({
        pvalue: String(field.pvalue).toUpperCase(),
        value: String(field.value),
        label: String(field.label ?? field.pvalue),
        // The discovery run can promote a field once someone has proved it on a fax
        // that actually worked; until then it is reported as discovered, not proven.
        verified: field.verified === true,
        evidence: String(field.evidence ?? 'Read from the unit by the discovery run.'),
      }));
    return { fields, source: file, missing: false, error: '' };
  } catch (error) {
    return { fields: [], source: file, missing: false, error: error.message };
  }
}

/**
 * The values a fax line adds to a plan.
 *
 * Only lines marked `"uses": "fax"` get them, and only from fields the unit reported
 * — an empty discovery file yields no values and a note, never a default.
 */
export function faxValues(plan, discovered = loadDiscovered()) {
  const values = {};
  const applied = [];
  const notes = [];
  const faxLines = (plan?.lines ?? []).filter((line) => String(line?.uses ?? '').toLowerCase() === 'fax');

  if (!faxLines.length) return { values, applied, notes, faxLines: [] };

  if (discovered.missing) {
    notes.push(
      `Port${faxLines.map((line) => ` ${line.port}`).join(',')} is marked as a fax, but no fax parameters have been `
      + 'discovered from a live unit yet: run scripts/grandstream-fax-discover.mjs against the handset. '
      + 'The SIP account is configured; the fax-specific fields are left untouched rather than guessed.'
    );
    return { values, applied, notes, faxLines: faxLines.map((line) => line.port) };
  }

  if (discovered.error) {
    notes.push(`The fax parameter file could not be read (${discovered.error}); fax fields were not written.`);
    return { values, applied, notes, faxLines: faxLines.map((line) => line.port) };
  }

  for (const field of discovered.fields) {
    values[field.pvalue] = field.value;
    applied.push({ ...field, appliesTo: faxLines.map((line) => line.port) });
  }
  const unproven = applied.filter((field) => !field.verified);
  if (unproven.length) {
    notes.push(
      `${unproven.length} fax parameter${unproven.length === 1 ? '' : 's'} (${unproven.map((field) => field.pvalue).join(', ')}) `
      + 'were copied from what this unit holds, not proven by a fax that connected.'
    );
  }

  return { values, applied, notes, faxLines: faxLines.map((line) => line.port) };
}
