import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export const GENESIS = '0'.repeat(64);

const canonical = (entry) =>
  JSON.stringify({
    seq: entry.seq,
    at: entry.at,
    kind: entry.kind,
    subject: entry.subject,
    summary: entry.summary,
    actor: entry.actor,
    prevHash: entry.prevHash,
  });

export function hashEntry(entry) {
  return createHash('sha256').update(canonical(entry), 'utf8').digest('hex');
}

/**
 * Verify the whole chain, not just the last row. A row whose own hash is valid
 * but whose predecessor was edited is still broken, which is the point of
 * chaining rather than checksumming each entry independently.
 */
export function verifyEntries(entries) {
  let previous = GENESIS;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (!entry || entry.prevHash !== previous) {
      return { valid: false, brokenAt: index + 1, reason: 'predecessor hash mismatch' };
    }
    if (entry.hash !== hashEntry(entry)) {
      return { valid: false, brokenAt: index + 1, reason: 'entry hash mismatch' };
    }
    if (entry.seq !== index + 1) {
      return { valid: false, brokenAt: index + 1, reason: 'sequence gap' };
    }
    previous = entry.hash;
  }
  return { valid: true, brokenAt: 0, reason: '' };
}

export class Ledger {
  constructor({ file, clock = () => new Date().toISOString() } = {}) {
    this.file = file;
    this.clock = clock;
    this.entries = [];
  }

  async load() {
    if (!this.file) return;
    try {
      const raw = await readFile(this.file, 'utf8');
      const parsed = JSON.parse(raw);
      const entries = Array.isArray(parsed) ? parsed : parsed.entries;
      if (!Array.isArray(entries)) throw new Error('ledger file does not contain an entries array');
      const check = verifyEntries(entries);
      if (!check.valid) {
        throw new Error(`ledger failed verification at entry ${check.brokenAt}: ${check.reason}`);
      }
      this.entries = entries;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  async append({ kind, subject, summary, actor = 'system' }) {
    const prevHash = this.entries.at(-1)?.hash || GENESIS;
    const base = {
      seq: this.entries.length + 1,
      at: this.clock(),
      kind: String(kind || 'evidence'),
      subject: String(subject || '').slice(0, 200),
      summary: String(summary || '').slice(0, 2000),
      actor: String(actor || 'system').slice(0, 200),
      prevHash,
    };
    const entry = { id: randomUUID(), ...base, hash: hashEntry(base) };
    this.entries.push(entry);
    await this.persist();
    return entry;
  }

  async persist() {
    if (!this.file) return;
    await mkdir(dirname(this.file), { recursive: true });
    const temp = `${this.file}.${process.pid}.tmp`;
    await writeFile(temp, JSON.stringify({ version: 1, entries: this.entries }, null, 2), 'utf8');
    await rename(temp, this.file);
  }

  verify() {
    return verifyEntries(this.entries);
  }

  tail(limit = 50) {
    return this.entries.slice(-limit).reverse();
  }
}
