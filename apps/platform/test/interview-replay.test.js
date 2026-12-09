import assert from 'node:assert/strict';
import test from 'node:test';
import {
  activeWordIndex,
  buildReplay,
  buildSignals,
  formatClock,
  parseTranscript,
  sentenceAt,
} from '../web/src/lib/interviewReplay.js';

const TRANSCRIPT = [
  'Interviewer: Tell me about a time you tuned a slow query.',
  'Candidate: I found the missing composite index and rewrote the join.',
  'Interviewer: What did you measure?',
  'Candidate: Latency dropped from two seconds to forty milliseconds.',
].join('\n');

test('parseTranscript keeps speaker labels and folded lines', () => {
  const turns = parseTranscript(
    'Interviewer: Tell me about the query.\nA follow-up on the same turn.\nCandidate: I added an index.\n'
  );
  assert.equal(turns.length, 2);
  assert.equal(turns[0].speaker, 'Interviewer');
  assert.match(turns[0].text, /follow-up/);
  assert.equal(turns[1].speaker, 'Candidate');
});

test('buildReplay gives every word a monotonic time and ends at the duration', () => {
  const replay = buildReplay(parseTranscript(TRANSCRIPT), 120);
  assert.ok(replay.words.length > 20);
  assert.equal(replay.duration, 120);
  assert.equal(replay.words[0].start, 0);
  assert.ok(Math.abs(replay.words[replay.words.length - 1].end - 120) < 0.001);
  for (let index = 1; index < replay.words.length; index += 1) {
    assert.ok(replay.words[index].start >= replay.words[index - 1].start);
    assert.ok(replay.words[index].start >= replay.words[index - 1].end - 0.001);
  }
});

test('activeWordIndex follows the playhead and clamps at the end', () => {
  const replay = buildReplay(parseTranscript(TRANSCRIPT), 30);
  assert.equal(activeWordIndex(replay.words, 0), 0);
  const atFifteen = activeWordIndex(replay.words, 15);
  assert.ok(atFifteen > 0 && atFifteen < replay.words.length - 1);
  assert.ok(replay.words[atFifteen].start <= 15);
  assert.equal(activeWordIndex(replay.words, 999), replay.words.length - 1);
});

test('buildSignals places evidence on the word it quotes', () => {
  const replay = buildReplay(parseTranscript(TRANSCRIPT), 30);
  const signals = buildSignals(
    [
      {
        name: 'query_optimization',
        score: 92,
        evidence: 'I found the missing composite index and rewrote the join.',
      },
      { name: 'not_in_transcript', score: 10, evidence: 'A sentence nobody said.' },
    ],
    replay.turns
  );
  assert.equal(signals.length, 1);
  assert.equal(signals[0].name, 'query optimization');
  assert.equal(signals[0].score, 92);
  assert.ok(signals[0].time > 0);
  assert.ok(signals[0].wordIndex > 0);
});

test('sentenceAt returns the sentence around the spoken word', () => {
  const replay = buildReplay(parseTranscript(TRANSCRIPT), 30);
  const turn = replay.turns[1];
  const word = turn.words.find((entry) => entry.text === 'composite');
  assert.equal(
    sentenceAt(turn, word),
    'I found the missing composite index and rewrote the join.'
  );
});

test('formatClock renders minutes and seconds', () => {
  assert.equal(formatClock(0), '0:00');
  assert.equal(formatClock(65), '1:05');
  assert.equal(formatClock(3661), '1:01:01');
});
