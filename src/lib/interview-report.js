/**
 * An interview report as a document.
 *
 * A report is read in the console, but it is also forwarded to a hiring
 * manager who has no account here. That is why the PDF exists: it carries the
 * grade, the evidence and the transcript in one file, and it is the same
 * document for the Print button and the email attachment, so what was emailed
 * cannot differ from what was printed.
 *
 * Formatting is US, like the rest of the console: dates as MM/DD/YYYY, times on
 * a 12-hour clock, and the file name derived from the prospect.
 */
import { buildPdf } from './pdf.js';
import { recordingLaw } from './recording-consent.js';

const VERDICT_LABEL = {
  strong_hire: 'Strong hire',
  hire: 'Hire',
  maybe: 'Maybe',
  no_hire: 'No hire',
  unknown: 'Ungraded',
};

const TRACK_LABEL = {
  it: 'IT Help Desk',
  devops: 'DevOps',
  sql: 'SQL',
  full_stack_developer: 'Full Stack',
};

const jsonArray = (value) => {
  try {
    const parsed = JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const trackLabel = (row) =>
  TRACK_LABEL[row.track] ||
  String(row.track || 'general')
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (letter) => letter.toUpperCase());

const verdictLabel = (row) => VERDICT_LABEL[row.verdict] || 'Ungraded';

/** `02/14/2026, 3:07 PM` — a report is read on paper as often as on screen. */
function stamp(value) {
  const date = new Date(value || Date.now());
  if (Number.isNaN(date.getTime())) return '';
  try {
    return new Intl.DateTimeFormat('en-US', {
      month: '2-digit',
      day: '2-digit',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZone: 'America/New_York',
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

const clean = (value) => String(value ?? '').trim();

/** The one sentence a report says about recording kept against a refusal. */
function overrideSentence(row) {
  const which = row.override_scope === 'agent' ? 'this agent' : 'the platform-wide switch';
  const by = clean(row.override_actor) ? `, set by ${clean(row.override_actor)}` : '';
  const at = clean(row.override_at) ? ` on ${stamp(row.override_at)}` : '';
  return `Yes — ${which} kept recording after a refusal${by}${at}; the caller was told the call was still being recorded`;
}

/** "Austin, Texas (TX)" — the answer without the full stop it was spoken with. */
const callerPlace = (row) =>
  `${clean(row.caller_location).replace(/[.\s]+$/, '')}${row.confirmed_state ? ` (${row.confirmed_state})` : ''}`;

/** The one-page facts, in the order a reader asks for them. */
function facts(row) {
  const recording = row.recording_url ? recordingLaw(row.consent_state) : null;
  return [
    ['Track', trackLabel(row)],
    ['Prospect', clean(row.prospect) || 'Unnamed prospect'],
    ['Caller ID', clean(row.phone) || '—'],
    // What the caller said when asked where they are, which is what the
    // recording notice follows; the area code is not on this page because it
    // is a guess, and a guess has no place in a record.
    ['Caller location', clean(row.caller_location) ? callerPlace(row) : '—'],
    ['Verdict', verdictLabel(row)],
    ['Score', Number.isFinite(row.score) ? `${row.score}/100` : '—'],
    ['Graded', stamp(row.graded_at || row.created_at)],
    ['Run', clean(row.run_id).replace(/^dograh-run-/, '') || '—'],
    ['Recording', recording ? `Yes — ${recording.name || 'unknown state'} (${recording.consent === 'all' ? 'all-party notice' : 'notice with objection'})` : 'No'],
    ...(row.override_applied ? [['Recording override', overrideSentence(row)]] : []),
  ];
}

/** A file name a person can find again. */
export function interviewFileName(row) {
  const slug = clean(row.prospect || 'interview')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50) || 'interview';
  return `${slug}-interview-report.pdf`;
}

/** The PDF both Print and Email hand out. */
export function interviewPdf(row) {
  const blocks = [
    { style: 'title', text: 'Interview report' },
    { style: 'fine', text: `Telno · graded ${stamp(row.graded_at || row.created_at)}` },
    { style: 'rule' },
    { style: 'heading', text: clean(row.prospect) || 'Unnamed prospect' },
    { style: 'body', text: `${verdictLabel(row)} · ${Number.isFinite(row.score) ? `${row.score}/100` : 'no score'} · ${trackLabel(row)}` },
    { style: 'space', size: 8 },
  ];

  for (const [label, value] of facts(row)) {
    blocks.push({ style: 'body', text: `${label}: ${value}` });
  }

  if (clean(row.summary)) {
    blocks.push({ style: 'space', size: 6 }, { style: 'heading', text: 'Summary' }, { style: 'body', text: row.summary });
  }

  const dimensions = jsonArray(row.dimensions);
  if (dimensions.length) {
    blocks.push({ style: 'space', size: 6 }, { style: 'heading', text: 'Dimensions' });
    for (const dimension of dimensions) {
      const score = Number.isFinite(dimension?.score) ? `${dimension.score}/100` : '—';
      blocks.push({ style: 'body', text: `${clean(dimension?.name).replace(/_/g, ' ') || 'Dimension'} — ${score}` });
      if (clean(dimension?.evidence)) blocks.push({ style: 'fine', text: `  “${clean(dimension.evidence)}”` });
    }
  }

  const strengths = jsonArray(row.strengths);
  if (strengths.length) {
    blocks.push({ style: 'space', size: 6 }, { style: 'heading', text: 'Strengths' });
    for (const line of strengths) blocks.push({ style: 'body', text: `• ${line}` });
  }

  const improvements = jsonArray(row.improvements);
  if (improvements.length) {
    blocks.push({ style: 'space', size: 6 }, { style: 'heading', text: 'Improvements' });
    for (const line of improvements) blocks.push({ style: 'body', text: `• ${line}` });
  }

  if (clean(row.disclaimer)) {
    blocks.push(
      { style: 'space', size: 6 },
      { style: 'heading', text: 'Recording notice played' },
      { style: 'body', text: row.disclaimer },
    );
  }

  const transcript = clean(row.transcript);
  if (transcript) {
    blocks.push({ style: 'space', size: 6 }, { style: 'heading', text: 'Transcript' });
    // One block per turn keeps the speaker labels on their own lines; the PDF
    // writer wraps long prose itself.
    for (const line of transcript.split(/\r?\n/)) {
      if (line.trim()) blocks.push({ style: 'body', text: line.trim() });
    }
  }

  return buildPdf(blocks, { footer: `Telno interview report · ${clean(row.prospect) || 'unnamed prospect'}` });
}

const escapeHtml = (value) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

// Mail providers cap a message around 15–25 MB; a recording that large is not
// going to arrive anyway, and reading it just to have the provider reject it is
// wasted work. The PDF is a few kilobytes, so this is the audio budget.
const AUDIO_LIMIT_BYTES = 10 * 1024 * 1024;
const AUDIO_TYPES = {
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/ogg': 'ogg',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/webm': 'webm',
};

function audioType(contentType, url) {
  const normalized = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (AUDIO_TYPES[normalized]) return { contentType: normalized, extension: AUDIO_TYPES[normalized] };
  const match = String(url || '').toLowerCase().match(/\.(wav|mp3|ogg|m4a|webm)(?:$|[?#])/);
  if (match) {
    const extension = match[1];
    return { contentType: extension === 'mp3' ? 'audio/mpeg' : `audio/${extension}`, extension };
  }
  return normalized.startsWith('audio/') ? { contentType: normalized, extension: 'audio' } : null;
}

/**
 * The call recording, when the report has one the mail provider can carry.
 *
 * A recording is an extra, never a condition for the message: a missing URL, a
 * dead link, a non-audio response or a file over the size limit is skipped and
 * the PDF still goes out. Text-chat sessions have no audio at all, which is the
 * common case here.
 */
export async function interviewAudioAttachment(row) {
  const url = clean(row?.recording_url);
  if (!/^https?:\/\//i.test(url)) return null;
  let response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  } catch {
    return null;
  }
  if (!response.ok) return null;
  const type = audioType(response.headers.get('content-type'), url);
  if (!type) return null;
  const declared = Number(response.headers.get('content-length') || 0);
  if (declared > AUDIO_LIMIT_BYTES) return null;
  let content;
  try {
    content = Buffer.from(await response.arrayBuffer());
  } catch {
    return null;
  }
  if (!content.length || content.length > AUDIO_LIMIT_BYTES) return null;
  const base = interviewFileName(row).replace(/-interview-report\.pdf$/, '');
  return {
    filename: `${base}-interview-audio.${type.extension}`,
    contentType: type.contentType,
    content,
    bytes: content.length,
  };
}

/** The message the PDF travels in. */
export function interviewEmail(row, note = '') {
  const name = clean(row.prospect) || 'Unnamed prospect';
  const verdict = verdictLabel(row);
  const score = Number.isFinite(row.score) ? `${row.score}/100` : 'no score';
  const subject = `Interview report — ${name} (${verdict}, ${score})`;
  const summary = clean(row.summary);
  const recording = row.recording_url ? recordingLaw(row.consent_state) : null;
  const lines = [
    `Interview report: ${name}`,
    `${verdict} · ${score} · ${trackLabel(row)}`,
    `Graded ${stamp(row.graded_at || row.created_at)}`,
    '',
    ...(summary ? [summary, ''] : []),
    ...(recording
      ? [
          `Recording: yes${recording.name ? `, ${recording.name} notice` : ''} (${recording.consent === 'all' ? 'all-party' : 'notice with objection'}).`,
          ...(row.override_applied ? [`Recording override: ${overrideSentence(row)}.`] : []),
          '',
        ]
      : []),
    // Where the caller said they were, which is what the notice follows. The
    // area code only suggested it, so the email names the answer, not the guess.
    ...(clean(row.caller_location)
      ? [
          `Caller confirmed: ${callerPlace(row)}.`,
          '',
        ]
      : []),
    ...(clean(note) ? [clean(note), ''] : []),
    'The full report, with the evidence and transcript, is attached as a PDF. The interview audio is attached when a recording is available.',
  ];
  const text = lines.join('\n');

  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:24px 12px;background:#f4f4f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#101828;">
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="max-width:600px;margin:0 auto;background:#ffffff;border-radius:14px;border:1px solid #e4e7ec;">
    <tr><td style="padding:26px 28px 8px;">
      <p style="margin:0;font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:#667085;">Telno · interview report</p>
      <h1 style="margin:8px 0 4px;font-size:22px;line-height:1.25;">${escapeHtml(name)}</h1>
      <p style="margin:0;font-size:13px;color:#475467;">${escapeHtml(verdict)} · ${escapeHtml(score)} · ${escapeHtml(trackLabel(row))}</p>
    </td></tr>
    <tr><td style="padding:8px 28px 0;">
      <p style="margin:0;font-size:12px;color:#667085;">Graded ${escapeHtml(stamp(row.graded_at || row.created_at))}</p>
    </td></tr>
    ${summary ? `<tr><td style="padding:16px 28px 0;"><p style="margin:0;font-size:14px;line-height:1.6;">${escapeHtml(summary)}</p></td></tr>` : ''}
    ${recording ? `<tr><td style="padding:16px 28px 0;"><p style="margin:0;font-size:12px;color:#475467;">Recording: yes${recording.name ? `, ${escapeHtml(recording.name)} notice` : ''} (${recording.consent === 'all' ? 'all-party' : 'notice with objection'}).</p>${row.override_applied ? `<p style="margin:4px 0 0;font-size:12px;color:#b54708;">Recording override: ${escapeHtml(overrideSentence(row))}.</p>` : ''}</td></tr>` : ''}
    ${clean(row.caller_location) ? `<tr><td style="padding:8px 28px 0;"><p style="margin:0;font-size:12px;color:#475467;">Caller confirmed: ${escapeHtml(callerPlace(row))}.</p></td></tr>` : ''}
    ${clean(note) ? `<tr><td style="padding:16px 28px 0;"><p style="margin:0;font-size:14px;line-height:1.6;white-space:pre-wrap;">${escapeHtml(note)}</p></td></tr>` : ''}
    <tr><td style="padding:20px 28px 28px;">
      <p style="margin:0;font-size:12px;color:#667085;">The full report, with the evidence and transcript, is attached as a PDF. The interview audio is attached when a recording is available.</p>
    </td></tr>
  </table>
</body></html>`;

  return { subject, text, html };
}

export { trackLabel, verdictLabel };
