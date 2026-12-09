import { deflateSync, inflateSync } from 'node:zlib';

/**
 * Turn an uploaded picture into a fax page.
 *
 * The switch transmits a document, and the console joins the cover page with
 * every attachment before staging it — a join it can only do when each part is a
 * PDF. An image left as an image therefore dropped the cover page and went out
 * as its own single-document fax. Wrapping the picture in a PDF at upload time
 * keeps it mergeable, and nothing else about the attachment changes: the sender
 * still sees the name they chose.
 *
 * There is no image library here on purpose. A JPEG can be copied into the PDF
 * as a DCT stream untouched, and a PNG is already zlib-compressed pixel rows
 * once its filters are undone, so both fit the small writer below. An input the
 * writer cannot read (a 16-bit or interlaced PNG, say) returns null and the
 * upload keeps the original file, which is no worse than before.
 */

const PAGE_W = 612;
const PAGE_H = 792;
const MARGIN = 36;
// A photograph is a page, not a poster: beyond this the decoded pixels are more
// memory than an upload needs to spend.
const MAX_PIXELS = 40_000_000;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const isPng = (buffer) => buffer.length > 8 && buffer.subarray(0, 8).equals(PNG_SIGNATURE);
const isJpeg = (buffer) => buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8;

function pdfString(value) {
  return String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)')
    .replace(/\r?\n/g, ' ');
}

/** Serialise objects into a PDF, with a real xref table over binary payloads. */
function writePdf(objects, { title = 'Fax attachment' } = {}) {
  const chunks = [Buffer.from('%PDF-1.4\n%\u00e2\u00e3\u00cf\u00d3\n', 'latin1')];
  let offset = chunks[0].length;
  const offsets = [];
  objects.forEach((body, index) => {
    offsets.push(offset);
    const head = Buffer.from(`${index + 1} 0 obj\n`, 'latin1');
    const payload = Buffer.isBuffer(body) ? body : Buffer.from(body, 'latin1');
    const tail = Buffer.from('\nendobj\n', 'latin1');
    chunks.push(head, payload, tail);
    offset += head.length + payload.length + tail.length;
  });
  const xrefStart = offset;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const entry of offsets) xref += `${String(entry).padStart(10, '0')} 00000 n \n`;
  const info = objects.length;
  xref += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info ${info} 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  chunks.push(Buffer.from(xref, 'latin1'));
  return Buffer.concat(chunks);
}

/** One Letter page, the image scaled to fit inside the margins and centred. */
function pdfWithImage({ width, height, colorSpace, filter, extra = '', data, title }) {
  const scale = Math.min((PAGE_W - MARGIN * 2) / width, (PAGE_H - MARGIN * 2) / height);
  const drawW = width * scale;
  const drawH = height * scale;
  const x = (PAGE_W - drawW) / 2;
  const y = (PAGE_H - drawH) / 2;
  const content = Buffer.from(
    `q\n${drawW.toFixed(2)} 0 0 ${drawH.toFixed(2)} ${x.toFixed(2)} ${y.toFixed(2)} cm\n/Im0 Do\nQ\n`,
    'latin1',
  );
  const image = Buffer.concat([
    Buffer.from(
      `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /${colorSpace} /BitsPerComponent 8 /Filter /${filter}${extra} /Length ${data.length} >>\nstream\n`,
      'latin1',
    ),
    data,
    Buffer.from('\nendstream', 'latin1'),
  ]);

  return writePdf(
    [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /XObject << /Im0 5 0 R >> >> /Contents 4 0 R >>`,
      Buffer.concat([
        Buffer.from(`<< /Length ${content.length} >>\nstream\n`, 'latin1'),
        content,
        Buffer.from('\nendstream', 'latin1'),
      ]),
      image,
      `<< /Title (${pdfString(title)}) /Producer (Telno Faxline) >>`,
    ],
    { title },
  );
}

/** Width, height and component count from the JPEG's start-of-frame marker. */
function jpegSize(buffer) {
  let offset = 2;
  while (offset + 4 <= buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = buffer[offset + 1];
    // Standalone markers carry no length word.
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0xff) {
      offset += marker === 0xff ? 1 : 2;
      continue;
    }
    const length = buffer.readUInt16BE(offset + 2);
    if (length < 2 || offset + 2 + length > buffer.length) return null;
    const isFrame = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
    if (isFrame) {
      if (offset + 10 > buffer.length) return null;
      return {
        height: buffer.readUInt16BE(offset + 5),
        width: buffer.readUInt16BE(offset + 7),
        components: buffer[offset + 9],
      };
    }
    offset += 2 + length;
  }
  return null;
}

function pngParts(buffer) {
  let offset = 8;
  const parts = { idat: [], plte: null, trns: null, ihdr: null };
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('latin1', offset + 4, offset + 8);
    const start = offset + 8;
    const end = start + length;
    if (end + 4 > buffer.length) break;
    const data = buffer.subarray(start, end);
    if (type === 'IHDR') {
      parts.ihdr = {
        width: data.readUInt32BE(0),
        height: data.readUInt32BE(4),
        bitDepth: data[8],
        colorType: data[9],
        interlace: data[12],
      };
    } else if (type === 'PLTE') {
      parts.plte = data;
    } else if (type === 'tRNS') {
      parts.trns = data;
    } else if (type === 'IDAT') {
      parts.idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset = end + 4;
  }
  return parts;
}

const paeth = (a, b, c) => {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};

/** Undo the per-row filters PNG stores, yielding the raw pixel bytes. */
function pngPixels(raw, width, height, channels) {
  const stride = width * channels;
  if (raw.length < (stride + 1) * height) return null;
  const out = Buffer.alloc(stride * height);
  let prev = Buffer.alloc(stride);
  let offset = 0;
  for (let row = 0; row < height; row += 1) {
    const filter = raw[offset];
    offset += 1;
    const line = raw.subarray(offset, offset + stride);
    offset += stride;
    const cur = out.subarray(row * stride, (row + 1) * stride);
    for (let i = 0; i < stride; i += 1) {
      const a = i >= channels ? cur[i - channels] : 0;
      const b = prev[i];
      const c = i >= channels ? prev[i - channels] : 0;
      let value;
      switch (filter) {
        case 0:
          value = line[i];
          break;
        case 1:
          value = line[i] + a;
          break;
        case 2:
          value = line[i] + b;
          break;
        case 3:
          value = line[i] + ((a + b) >> 1);
          break;
        case 4:
          value = line[i] + paeth(a, b, c);
          break;
        default:
          return null;
      }
      cur[i] = value & 0xff;
    }
    prev = cur;
  }
  return out;
}

const over = (channel, alpha) => Math.round((channel * alpha) / 255 + 255 * (1 - alpha / 255));

function pngImage(buffer, title) {
  const { ihdr, idat, plte, trns } = pngParts(buffer);
  if (!ihdr || !idat.length) return null;
  const { width, height, bitDepth, colorType, interlace } = ihdr;
  // 8-bit, non-interlaced covers what a phone or a scanner hands over.
  if (bitDepth !== 8 || interlace !== 0) return null;
  if (!width || !height || width * height > MAX_PIXELS) return null;
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!channels) return null;

  let raw;
  try {
    raw = inflateSync(Buffer.concat(idat));
  } catch {
    return null;
  }
  const pixels = pngPixels(raw, width, height, channels);
  if (!pixels) return null;

  let data = pixels;
  let colorSpace = 'DeviceRGB';
  if (colorType === 0) {
    colorSpace = 'DeviceGray';
  } else if (colorType === 3) {
    if (!plte || plte.length < 3) return null;
    data = Buffer.alloc(width * height * 3);
    for (let i = 0; i < width * height; i += 1) {
      const index = pixels[i];
      const alpha = trns && index < trns.length ? trns[index] : 255;
      const at = index * 3;
      data[i * 3] = over(plte[at] ?? 0, alpha);
      data[i * 3 + 1] = over(plte[at + 1] ?? 0, alpha);
      data[i * 3 + 2] = over(plte[at + 2] ?? 0, alpha);
    }
  } else if (colorType === 4) {
    colorSpace = 'DeviceGray';
    data = Buffer.alloc(width * height);
    for (let i = 0; i < width * height; i += 1) data[i] = over(pixels[i * 2], pixels[i * 2 + 1]);
  } else if (colorType === 6) {
    data = Buffer.alloc(width * height * 3);
    for (let i = 0; i < width * height; i += 1) {
      const alpha = pixels[i * 4 + 3];
      data[i * 3] = over(pixels[i * 4], alpha);
      data[i * 3 + 1] = over(pixels[i * 4 + 1], alpha);
      data[i * 3 + 2] = over(pixels[i * 4 + 2], alpha);
    }
  }

  return pdfWithImage({
    width,
    height,
    colorSpace,
    filter: 'FlateDecode',
    data: deflateSync(data),
    title,
  });
}

function jpegImage(buffer, title) {
  const size = jpegSize(buffer);
  if (!size || !size.width || !size.height || size.width * size.height > MAX_PIXELS) return null;
  const colorSpace = size.components === 1 ? 'DeviceGray' : size.components === 4 ? 'DeviceCMYK' : 'DeviceRGB';
  // An Adobe CMYK JPEG stores inverted channels; the Decode array flips them
  // back so the fax does not arrive as a negative.
  const extra = size.components === 4 ? ' /Decode [1 0 1 0 1 0 1 0]' : '';
  return pdfWithImage({
    width: size.width,
    height: size.height,
    colorSpace,
    filter: 'DCTDecode',
    extra,
    data: buffer,
    title,
  });
}

/**
 * A one-page PDF for the picture, or null when it is not an image this writer
 * can read — the caller then keeps the file as uploaded.
 */
export function imagePdf(buffer, mime = '', name = 'Attachment') {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return null;
  try {
    if (isJpeg(buffer)) return jpegImage(buffer, name);
    if (isPng(buffer) || String(mime).includes('png')) return pngImage(buffer, name);
  } catch {
    return null;
  }
  return null;
}
