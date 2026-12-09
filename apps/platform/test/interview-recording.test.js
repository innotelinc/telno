/**
 * The recording notice is a legal control, not copy.
 *
 * These tests pin the three decisions that make it one: an all-party state
 * produces a question and a way out of the call, a one-party state produces a
 * notice the caller can object to, and an unset state gets the all-party
 * wording rather than a guess.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'telno-interview-recording-'));
process.env.SESSION_SECRET = 'test-only-session-secret';

const {
  areaCodeState,
  buildDisclaimer,
  buildInterviewDefinition,
  cityFromLocation,
  locationFromTranscript,
  noticeFromTranscript,
  recordingLaw,
} = {
  ...(await import('../src/lib/recording-consent.js')),
  ...(await import('../src/lib/dograh.js')),
};

test('all-party states require consent, one-party states do not', () => {
  assert.equal(recordingLaw('CA').consent, 'all');
  assert.equal(recordingLaw('fl').consent, 'all');
  assert.equal(recordingLaw('TX').consent, 'one');
  assert.equal(recordingLaw('NY').consent, 'one');
  // No state means the caller could be anywhere: say the strict thing.
  assert.equal(recordingLaw('').consent, 'all');
  assert.equal(recordingLaw('ZZ').consent, 'all');
});

test('a disclaimer asks for agreement only where the law makes it a question', () => {
  assert.match(buildDisclaimer('CA'), /requires everyone on the call to agree/);
  assert.match(buildDisclaimer('CA'), /Do you agree to this call being recorded\?$/);
  assert.match(buildDisclaimer('TX'), /If you do not want to be recorded/);
  assert.doesNotMatch(buildDisclaimer('TX'), /everyone on the call/);
});

test('an area code says where the caller may be, and the interview confirms it', () => {
  // The all-party states the caller is most likely to dial from.
  assert.equal(areaCodeState('+1 (415) 555-0100').state, 'CA');
  assert.equal(areaCodeState('+1 (415) 555-0100').consent, 'all');
  assert.equal(areaCodeState('1-312-555-0100').state, 'IL');
  assert.equal(areaCodeState('+1 (617) 555-0100').state, 'MA');
  assert.equal(areaCodeState('+1 (860) 555-0100').state, 'CT');
  assert.equal(areaCodeState('+1 (206) 555-0100').state, 'WA');
  // One-party states are named too, so a report can say which rule applied.
  assert.equal(areaCodeState('+1 (214) 555-0100').state, 'TX');
  assert.equal(areaCodeState('+1 (214) 555-0100').consent, 'one');
  // An unknown code is not guessed: the caller's answer decides.
  assert.equal(areaCodeState('+1 (999) 555-0100').known, false);
  assert.equal(areaCodeState('').known, false);

  const definition = buildInterviewDefinition({
    role: 'SQL Data Engineer',
    brief: 'Ask about query plans.',
    recordCalls: true,
    consentState: 'CA',
  });
  assert.match(definition.nodes.find((node) => node.id === 'start').data.prompt, /confirm the caller's city and state/i);
  assert.match(definition.nodes.find((node) => node.id === 'interview').data.prompt, /confirm the city and state/i);
  assert.match(
    definition.nodes.find((node) => node.id === 'interview').data.prompt,
    /naming the state is not a reason to ask again/i
  );
  // A city without a state does not decide the law, and the area code is a
  // hint rather than an answer, so the interviewer is told to ask once more.
  assert.match(definition.nodes.find((node) => node.id === 'interview').data.prompt, /names a city but no state/i);
  assert.match(definition.nodes.find((node) => node.id === 'start').data.prompt, /names a city but no state/i);
  // The model knows Austin is in Texas; the answer still has to come from the
  // caller, so the prompt says not to infer a state from a well-known city.
  assert.match(definition.nodes.find((node) => node.id === 'interview').data.prompt, /even a well-known one/i);
  assert.match(definition.nodes.find((node) => node.id === 'start').data.prompt, /well-known city/i);
  // The required turn is one exact question, so a model that knows the city
  // cannot answer the state itself.
  assert.match(definition.nodes.find((node) => node.id === 'interview').data.prompt, /Which state is that in\?/);
  assert.match(definition.nodes.find((node) => node.id === 'start').data.prompt, /Which state is that in\?/);
});

test('the notice on a report is the wording the caller heard, not the welcome after it', () => {
  const allParty = [
    'Interviewer: This call is being recorded. The law in California requires everyone on the call to agree to being recorded. Do you agree to this call being recorded? Hi, thanks for joining.',
    'Candidate: Yes, that is fine.',
  ].join('\n');
  assert.equal(
    noticeFromTranscript(allParty),
    'This call is being recorded. The law in California requires everyone on the call to agree to being recorded. Do you agree to this call being recorded?'
  );

  const oneParty = [
    'Interviewer: This call is being recorded for quality and review. If you do not want to be recorded, tell me now and I will stop. Ready to begin?',
    'Candidate: Ready.',
  ].join('\n');
  assert.equal(
    noticeFromTranscript(oneParty),
    'This call is being recorded for quality and review. If you do not want to be recorded, tell me now and I will stop.'
  );

  // A call that was never recorded has no notice to show, and neither does an
  // empty transcript.
  assert.equal(noticeFromTranscript('Interviewer: Hi, ready to begin?\nCandidate: Yes'), '');
  assert.equal(noticeFromTranscript(''), '');
});

test('a recorded all-party interview opens with the notice and can end on a no', () => {
  const definition = buildInterviewDefinition({
    role: 'SQL Data Engineer',
    durationMin: 30,
    brief: 'Ask about query plans and indexes.',
    recordCalls: true,
    consentState: 'CA',
  });

  const start = definition.nodes.find((node) => node.id === 'start');
  assert.match(start.data.greeting, /^This call is being recorded\./);
  assert.match(start.data.greeting, /Do you agree/);
  assert.match(start.data.prompt, /end the call/i);
  assert.ok(
    definition.edges.some((edge) => edge.source === 'start' && edge.target === 'end'),
    'an all-party state needs an edge out of the call when consent is refused'
  );
  const interview = definition.nodes.find((node) => node.id === 'interview');
  assert.match(interview.data.prompt, /Recording consent:.*do not ask for consent/i);
});

test('a candidate who has to go can end the call, not just the interview script', () => {
  const definition = buildInterviewDefinition({
    role: 'SQL Data Engineer',
    brief: 'Ask about query plans and indexes.',
    recordCalls: false,
    consentState: 'TX',
  });
  const stop = definition.edges.find((edge) => edge.id === 'interview-candidate-stop');
  assert.ok(stop, 'the interview node needs a transition that closes the call on a goodbye');
  assert.equal(stop.source, 'interview');
  // The early exit has its own Close node, so the edge out of Start that means
  // "no recording" stays the only gate on Start.
  assert.equal(stop.target, 'end-early');
  assert.match(stop.data.condition, /have to go/i);
  // A caller who leaves during the opening is in the same position: the start
  // node is the active one, so it needs the same edge.
  const early = definition.edges.find((edge) => edge.id === 'start-candidate-stop');
  assert.ok(early, 'the start node needs the same way out');
  assert.equal(early.source, 'start');
  assert.equal(early.target, 'end-early');
  const prompt = definition.nodes.find((node) => node.id === 'interview').data.prompt;
  assert.match(prompt, /candidate_wants_to_stop/);
  assert.match(prompt, /do not deliver a farewell yourself/i);
  assert.match(
    definition.nodes.find((node) => node.id === 'start').data.prompt,
    /candidate_wants_to_stop/,
    'the opening has to offer the same way out'
  );
  // The closing words depend on why the call is ending: an early exit is not a
  // completed practice session.
  assert.match(
    definition.nodes.find((node) => node.id === 'end-early').data.prompt,
    /call back and finish/i
  );
  assert.doesNotMatch(
    definition.nodes.find((node) => node.id === 'end').data.prompt,
    /call back and finish/i
  );
});

test('a one-party state gets a notice the caller can object to, and no consent gate', () => {
  const definition = buildInterviewDefinition({
    role: 'DevOps',
    brief: 'Ask about incident response.',
    recordCalls: true,
    consentState: 'TX',
  });
  const start = definition.nodes.find((node) => node.id === 'start');
  assert.match(start.data.greeting, /^This call is being recorded for quality and review\./);
  assert.ok(
    !definition.edges.some((edge) => edge.source === 'start' && edge.target === 'end'),
    'a one-party state has no consent gate'
  );
});

test('an agent that is not recorded says nothing about recording', () => {
  const definition = buildInterviewDefinition({
    role: 'DevOps',
    brief: 'Ask about incident response.',
    recordCalls: false,
    consentState: 'CA',
  });
  const start = definition.nodes.find((node) => node.id === 'start');
  assert.doesNotMatch(start.data.greeting, /recorded/i);
  assert.doesNotMatch(definition.nodes.find((node) => node.id === 'interview').data.prompt, /Recording consent/);
  // The start node answers first, so an unrecorded agent still needs the
  // required follow-up there; it has no consent instructions to carry it.
  assert.match(start.data.prompt, /Which state is that in\?/);
  assert.match(start.data.prompt, /well-known one/);
});

test('the caller\'s confirmed city and state come from their own answer', () => {
  const answered = [
    'Interviewer: I can see the area code you are calling from. Which city and state are you in?',
    'Candidate: Austin, Texas.',
    'Interviewer: Thanks — let us begin.',
  ].join('\n');
  assert.deepEqual(locationFromTranscript(answered), {
    location: 'Austin, Texas.',
    state: 'TX',
    name: 'Texas',
  });

  // A two-letter code counts only in capitals; a vague answer is kept as said
  // but must not invent a state.
  assert.equal(locationFromTranscript('Interviewer: City and state?\nCandidate: Boston, MA.').state, 'MA');
  assert.equal(locationFromTranscript('Interviewer: City and state?\nCandidate: Not sure.').state, '');
  assert.equal(locationFromTranscript('Interviewer: Hi.\nCandidate: Hello.').state, '');

  // A caller who answers the greeting with their name gets asked again; the
  // later answer is the one with the state, and it must not be lost.
  const askedTwice = [
    'Interviewer: Which city and state are you in?',
    'Candidate: Dana Whitfield.',
    'Interviewer: Thanks, Dana. And which city and state are you in?',
    'Candidate: Austin, Texas.',
  ].join('\n');
  assert.equal(locationFromTranscript(askedTwice).state, 'TX');
  assert.equal(locationFromTranscript(askedTwice).location, 'Austin, Texas.');

  // A city-only answer followed by the state is one location, not just the
  // state; the row and PDF should still be able to name the city.
  const cityThenState = [
    'Interviewer: Which city and state are you in?',
    "Candidate: I'm in Austin.",
    'Interviewer: Which state is that in?',
    'Candidate: Texas.',
  ].join('\n');
  assert.deepEqual(locationFromTranscript(cityThenState), {
    location: 'Austin, Texas',
    state: 'TX',
    name: 'Texas',
  });
  assert.equal(cityFromLocation(locationFromTranscript(cityThenState).location), 'Austin');
});

test('the list can name the caller\'s city without inventing one', () => {
  assert.equal(cityFromLocation("I'm in Austin, Texas."), 'Austin');
  assert.equal(cityFromLocation('Austin, TX'), 'Austin');
  assert.equal(cityFromLocation("I'm in Austin."), 'Austin');
  assert.equal(cityFromLocation('I live in New York City, New York.'), 'New York City');
  assert.equal(cityFromLocation('Austin Texas'), 'Austin');
  // A state on its own is not a city, and an empty answer has nothing to show.
  assert.equal(cityFromLocation('Texas'), '');
  assert.equal(cityFromLocation("I'm in Texas."), '');
  assert.equal(cityFromLocation(''), '');
});

test('an agent set to run unrecorded never plays a notice or gates the call', () => {
  const definition = buildInterviewDefinition({
    role: 'DevOps',
    brief: 'Ask about incident response.',
    recordCalls: true,
    declineAction: 'unrecorded',
    consentState: 'CA',
  });
  const start = definition.nodes.find((node) => node.id === 'start');
  assert.doesNotMatch(start.data.greeting, /recorded/i);
  assert.doesNotMatch(definition.nodes.find((node) => node.id === 'interview').data.prompt, /Recording consent/);
  assert.ok(
    !definition.edges.some((edge) => edge.source === 'start' && edge.target === 'end'),
    'an unrecorded agent has nothing to ask consent for, so there is no gate'
  );
});

test('a custom disclaimer is played word for word', () => {
  const definition = buildInterviewDefinition({
    role: 'DevOps',
    brief: 'Ask about incident response.',
    recordCalls: true,
    consentState: 'TX',
    disclaimer: 'This call is recorded by Telno. Say stop and I will end it.',
  });
  assert.match(
    definition.nodes.find((node) => node.id === 'start').data.greeting,
    /^This call is recorded by Telno\. Say stop and I will end it\. /
  );
});
