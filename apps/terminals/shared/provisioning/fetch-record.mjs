/**
 * The last real request for a provisioning file, kept across a console restart.
 *
 * It used to live only in memory, so a supervisor restart of the console — a crash,
 * a `Ctrl-C` on the set, a config reload — turned "the handset fetched at 07:44" back
 * into "never". That erased the one fact an operator came to the page to check, and it
 * erased it silently. The record is a request this process observed, so it is written
 * down: the MAC it asked for, when, and the address it came from. Nothing is derived
 * from it: no record, or a record that does not parse, is "no fetch known".
 *
 * Where it lives: `TELNO_STATE_DIR`, otherwise a directory under the OS temp dir. The
 * default is a deliberate boundary, not an oversight — a Coolify deploy replaces the
 * container's filesystem, and a fetch from a build that no longer exists must not be
 * presented as this build's. Across a deploy the journal (`[provision] … fetched by …`)
 * is the durable record; this file carries the same fact across a process restart.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAC = /^[0-9A-F]{12}$/;
const AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** A directory this process is meant to be able to write. */
export function stateDirectory() {
  return process.env.TELNO_STATE_DIR || path.join(os.tmpdir(), 'telno-state');
}

/**
 * A named record: `load()` at boot, `save()` on every non-probe fetch.
 *
 * A write failure is reported once per console, not per fetch, and never stops a
 * file from being served — the journal line and the in-process value are still true.
 */
export function createFetchRecord({ name, label }) {
  const dir = stateDirectory();
  const file = path.join(dir, `${name}.json`);
  let warned = false;

  function load() {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      return null;
    }
    let record;
    try {
      record = JSON.parse(text);
    } catch {
      return null;
    }
    if (!record || typeof record !== 'object') return null;
    const mac = String(record.mac ?? '').toUpperCase();
    const at = String(record.at ?? '');
    // A record that has been edited or truncated is not evidence of anything.
    if (!MAC.test(mac) || !AT.test(at)) return null;
    return { mac, at, remote: typeof record.remote === 'string' ? record.remote : '' };
  }

  function save(record) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const temp = `${file}.${process.pid}.tmp`;
      // One line, owner-only: the same reason the plan file is not world-readable —
      // this says which handset talks to which address.
      fs.writeFileSync(temp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
      fs.renameSync(temp, file);
      return true;
    } catch (error) {
      if (!warned) {
        warned = true;
        console.warn(`[provision] ${label}: the last fetch could not be saved to ${file} (${error.code || error.message}); it is still in the journal`);
      }
      return false;
    }
  }

  return { file, load, save };
}
