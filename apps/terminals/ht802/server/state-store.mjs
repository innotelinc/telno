/**
 * The last state this console read, kept across a restart.
 *
 * A restart used to leave the cache empty, so the first poll waited out its patience
 * and read "still being read" while the unit's cold pages took their time. Writing
 * the state down means that poll is answered with the last thing the console actually
 * saw, and the warm read replaces it as soon as it lands.
 *
 * A deploy replaces the container's filesystem, so this is a restart's memory, not a
 * deployment's — the same boundary the provisioning fetch record keeps. Nothing is
 * invented from it: a missing or unparseable file is simply no state, and the console
 * falls back to reading the unit.
 */
import fs from 'node:fs';
import path from 'node:path';

import { stateDirectory } from '../../shared/provisioning/fetch-record.mjs';

export function createStateStore({ name = 'ht802-state' } = {}) {
  const dir = stateDirectory();
  const file = path.join(dir, `${name}.json`);
  let warned = false;

  return {
    file,

    /** `{ at, state }`, or null when there is nothing trustworthy to restore. */
    load() {
      let saved;
      try {
        saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch {
        return null;
      }
      if (!saved || typeof saved !== 'object') return null;
      if (!saved.state || typeof saved.state !== 'object' || Array.isArray(saved.state)) return null;
      if (!Number.isFinite(Date.parse(String(saved.at ?? '')))) return null;
      return saved;
    },

    save(state) {
      try {
        fs.mkdirSync(dir, { recursive: true });
        const temp = `${file}.${process.pid}.tmp`;
        // Owner-only: this says what the ATA holds and who its lines are.
        fs.writeFileSync(temp, `${JSON.stringify({ at: new Date().toISOString(), state })}\n`, { mode: 0o600 });
        fs.renameSync(temp, file);
        return true;
      } catch (error) {
        if (!warned) {
          warned = true;
          console.warn(`[state] the last read could not be saved to ${file} (${error.code || error.message}); it is still in memory`);
        }
        return false;
      }
    },
  };
}
