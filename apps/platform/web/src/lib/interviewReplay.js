/**
 * Interview replay helpers.
 *
 * Dograh stores the interview as a speaker-labelled transcript and a recording.
 * It does not store word timings for the recording, so this module estimates
 * them from the words that were actually said, weighted by word length. The
 * estimate is stable across a replay and is good enough for the caption to
 * follow the voice; clicking a word seeks to that point.
 *
 * Everything here is pure so the timing and evidence mapping can be tested
 * without a browser or an audio element.
 */

const TURN_PATTERN = /^\s*(interviewer|candidate|user|assistant|speaker)\s*:\s*/i;

const speakerName = (label) => {
  const value = String(label || '').toLowerCase();
  if (value === 'candidate' || value === 'user') return 'Candidate';
  if (value === 'interviewer' || value === 'assistant') return 'Interviewer';
  return 'Speaker';
};

/** Split a stored transcript into speaker turns, keeping unlabelled lines. */
export function parseTranscript(text) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const turns = [];
  for (const line of lines) {
    const match = line.match(TURN_PATTERN);
    if (match) {
      turns.push({ speaker: speakerName(match[1]), text: line.slice(match[0].length).trimStart() });
      continue;
    }
    if (!line.trim()) continue;
    if (turns.length) {
      turns[turns.length - 1].text = `${turns[turns.length - 1].text} ${line.trim()}`.trim();
    } else {
      turns.push({ speaker: 'Speaker', text: line.trim() });
    }
  }
  return turns.filter((turn) => turn.text.trim());
}

const wordWeight = (word) => Math.max(1, (word.match(/[A-Za-z0-9']/g) || []).length);

/**
 * Turn speaker-labelled text into a flat word timeline.
 *
 * The recording duration is distributed over the words by weight, so long
 * words occupy more time than short ones. Every word carries its turn and
 * original character offset, which is what makes evidence quotes seekable.
 */
export function buildReplay(turns, durationSeconds) {
  const words = [];
  const annotated = (Array.isArray(turns) ? turns : []).map((turn, turnIndex) => {
    const text = String(turn?.text || '');
    const wordStart = words.length;
    for (const match of text.matchAll(/\S+/g)) {
      words.push({
        text: match[0],
        offset: match.index,
        turnIndex,
        weight: wordWeight(match[0]),
      });
    }
    return {
      speaker: turn?.speaker || 'Speaker',
      text,
      wordStart,
      wordEnd: words.length - 1,
    };
  });

  const totalWeight = words.reduce((sum, word) => sum + word.weight, 0) || 1;
  const duration =
    Number(durationSeconds) > 0 ? Number(durationSeconds) : Math.max(20, words.length * 0.42);
  let elapsed = 0;
  words.forEach((word, index) => {
    word.index = index;
    word.start = elapsed;
    elapsed += (duration * word.weight) / totalWeight;
    word.end = index === words.length - 1 ? duration : elapsed;
  });

  annotated.forEach((turn) => {
    turn.words = words.slice(turn.wordStart, turn.wordEnd + 1);
    turn.start = turn.words[0]?.start ?? 0;
    turn.end = turn.words[turn.words.length - 1]?.end ?? turn.start;
  });

  return { turns: annotated, words, duration };
}

/** The word being spoken at `seconds`; -1 when the transcript is empty. */
export function activeWordIndex(words, seconds) {
  if (!Array.isArray(words) || !words.length) return -1;
  const at = Number(seconds) || 0;
  let low = 0;
  let high = words.length - 1;
  let found = 0;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (words[middle].start <= at) {
      found = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return found;
}

const cleanQuote = (value) =>
  String(value ?? '')
    .replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
    .replace(/…/g, '')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * Put each graded dimension on the timeline at the first place its evidence
 * quote appears. A quote that does not appear is left off the rail rather than
 * assigned a made-up time.
 */
export function buildSignals(dimensions, turns) {
  const signals = [];
  for (const dimension of Array.isArray(dimensions) ? dimensions : []) {
    const evidence = cleanQuote(dimension?.evidence);
    if (evidence.length < 6) continue;
    let placed = null;
    for (const turn of Array.isArray(turns) ? turns : []) {
      if (!turn?.words?.length) continue;
      const haystack = String(turn.text || '').toLowerCase();
      let at = haystack.indexOf(evidence.toLowerCase());
      if (at < 0 && evidence.length > 40) {
        at = haystack.indexOf(evidence.slice(0, 40).toLowerCase());
      }
      if (at < 0) continue;
      const before = turn.text.slice(0, at).match(/\S+/g) || [];
      const word = turn.words[Math.min(before.length, turn.words.length - 1)];
      if (!word) continue;
      placed = {
        name: String(dimension?.name || 'Signal').replace(/_/g, ' '),
        score: Number.isFinite(Number(dimension?.score)) ? Number(dimension.score) : null,
        evidence,
        time: word.start,
        wordIndex: word.index,
      };
      break;
    }
    if (placed) signals.push(placed);
  }
  return signals.sort((a, b) => a.time - b.time || a.name.localeCompare(b.name));
}

/** m:ss, or h:mm:ss for an unusually long interview. */
export function formatClock(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = total % 60;
  return hours
    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`
    : `${minutes}:${String(rest).padStart(2, '0')}`;
}

/** The sentence around the active word, for the analysis rail's live line. */
export function sentenceAt(turn, word) {
  if (!turn || !word) return '';
  const before = turn.text.slice(0, word.offset);
  const start = Math.max(
    before.lastIndexOf('. '),
    before.lastIndexOf('? '),
    before.lastIndexOf('! '),
    before.lastIndexOf('\n'),
  ) + 1;
  const after = turn.text.slice(word.offset);
  const end = after.search(/[.?!](?:\s|$)/);
  return turn.text.slice(start, end >= 0 ? word.offset + end + 1 : turn.text.length).trim();
}
