/**
 * Readable text out of the document types the composer accepts.
 *
 * The fax engine renders pages itself, so a Word file is not transmitted as a
 * .docx (nothing on the wire could read it) — its text is laid out on fax pages
 * first. A PDF keeps its own pages; everything else has to become text or an
 * image to have any chance of arriving.
 */
import { inflateRawSync } from 'node:zlib';

const MAX_TEXT = 400_000;

function decodeEntities(text) {
  return text
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** The central directory of a ZIP, enough to read one entry. */
function zipEntries(buffer) {
  const EOCD = 0x06054b50;
  let eocd = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65_557); i -= 1) {
    if (buffer.readUInt32LE(i) === EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return [];
  const count = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  const entries = [];
  for (let i = 0; i < count && offset + 46 <= buffer.length; i += 1) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) break;
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength);
    entries.push({ name, method, compressedSize, localOffset });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function zipRead(buffer, entry) {
  if (buffer.readUInt32LE(entry.localOffset) !== 0x04034b50) return null;
  const nameLength = buffer.readUInt16LE(entry.localOffset + 26);
  const extraLength = buffer.readUInt16LE(entry.localOffset + 28);
  const start = entry.localOffset + 30 + nameLength + extraLength;
  const data = buffer.subarray(start, start + entry.compressedSize);
  try {
    if (entry.method === 0) return Buffer.from(data);
    if (entry.method === 8) return inflateRawSync(data);
  } catch {
    return null;
  }
  return null;
}

/** A .docx is a ZIP whose word/document.xml holds the paragraphs. */
export function docxText(buffer) {
  const entry = zipEntries(buffer).find((item) => item.name === 'word/document.xml');
  if (!entry) return null;
  const xml = zipRead(buffer, entry)?.toString('utf8');
  if (!xml) return null;
  const text = xml
    .replace(/<w:tab\b[^>]*\/>/g, '\t')
    .replace(/<w:br\b[^>]*\/>/g, '\n')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<w:t(?:\s[^>]*)?>/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/\n{3,}/g, '\n\n');
  return decodeEntities(text).trim();
}

/** Text for a name the caller already knows is .txt or .docx; null otherwise. */
export function documentText(name, buffer) {
  const extension = (/\.([a-z0-9]+)$/i.exec(String(name || '')) || [])[1]?.toLowerCase() || '';
  let text = null;
  if (extension === 'docx') text = docxText(buffer);
  else if (extension === 'txt') text = buffer.toString('utf8').replace(/^\uFEFF/, '');
  if (text == null) return null;
  return text.replace(/\r\n?/g, '\n').slice(0, MAX_TEXT);
}
