import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * A received fax is one PDF, and not every browser will show a PDF in a frame —
 * one set to "download PDFs" saves it instead of previewing it, and a phone's
 * viewer is its own app. Rasterising the page here means the inbox can show the
 * page that arrived as an image, the way it shows everything else.
 *
 * Ghostscript does the work: it is the same converter the console image uses to
 * turn a page into the TIFF the switch sends, so a deployment that sends a fax
 * already has it. When it is missing the route says so and the drawer falls back
 * to the inline PDF, which is what it showed before.
 */

const binary = () => process.env.FAXLINE_GS || 'gs';

let probed;
export function rendererAvailable() {
  if (probed === undefined) {
    const probe = spawnSync(binary(), ['--version'], { encoding: 'utf8' });
    probed = !probe.error && probe.status === 0;
  }
  return probed;
}

/**
 * Every page of a PDF as an 8-bit grey PNG.
 *
 * An attachment is part of the fax, not a label describing one: the page the
 * sender uploaded has to arrive as that page. Ghostscript rasterises the whole
 * document in one call so an uploaded PDF becomes the pages the viewer renders
 * and the PDF writer embeds; a caller with no renderer gets an empty list and
 * can fall back to a card instead of losing the attachment.
 */
export function renderPdfPages(buffer, { resolution = 150, maxPages = 50 } = {}) {
  if (!rendererAvailable()) return [];
  let dir = '';
  try {
    dir = mkdtempSync(join(tmpdir(), 'faxline-pages-'));
    const input = join(dir, 'source.pdf');
    const pattern = join(dir, 'page-%04d.png');
    writeFileSync(input, buffer);
    const result = spawnSync(
      binary(),
      [
        '-q',
        '-dNOPAUSE',
        '-dBATCH',
        '-dSAFER',
        '-sDEVICE=pnggray',
        `-r${resolution}`,
        '-dFirstPage=1',
        `-dLastPage=${maxPages}`,
        `-sOutputFile=${pattern}`,
        input,
      ],
      { encoding: 'utf8', timeout: 120_000 },
    );
    if (result.error || result.status !== 0) return [];
    return readdirSync(dir)
      .filter((entry) => /^page-\d+\.png$/.test(entry))
      .sort()
      .map((entry) => readFileSync(join(dir, entry)));
  } catch {
    return [];
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * One page of the PDF as a PNG, or null when there is no renderer or the page
 * cannot be read. A fax page is black and white, so the grey device is enough
 * and keeps the image small.
 */
export function renderPdfPage(buffer, page, { resolution = 150 } = {}) {
  if (!rendererAvailable()) return null;
  let dir = '';
  try {
    dir = mkdtempSync(join(tmpdir(), 'faxline-page-'));
    const input = join(dir, 'fax.pdf');
    const output = join(dir, 'page.png');
    writeFileSync(input, buffer);
    const result = spawnSync(
      binary(),
      [
        '-q',
        '-dNOPAUSE',
        '-dBATCH',
        '-dSAFER',
        '-sDEVICE=pnggray',
        `-r${resolution}`,
        `-dFirstPage=${page + 1}`,
        `-dLastPage=${page + 1}`,
        `-sOutputFile=${output}`,
        input,
      ],
      { encoding: 'utf8', timeout: 30_000 },
    );
    if (result.error || result.status !== 0) return null;
    return readFileSync(output);
  } catch {
    return null;
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}
