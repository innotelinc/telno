/**
 * Who has to agree before a call can be recorded.
 *
 * Federal law is one-party consent: one person on the call may record it. A
 * dozen states are stricter and require every party to agree, and a few of those
 * say it in a way that reads one-party until the criminal or in-person clause.
 * An interview agent is a recorded call to a stranger, so this module is the one
 * place that decides what has to be said and whether an answer is required.
 *
 * The classification is deliberately conservative: a state whose courts disagree
 * is treated as all-party, and a caller whose state is not known gets the
 * all-party wording. Saying too much costs nothing; recording someone who never
 * agreed is a felony in some of these states.
 *
 * This is operational guidance, not legal advice. The wording is editable per
 * agent for exactly that reason.
 */

const NAMES = {
  AL: 'Alabama',
  AK: 'Alaska',
  AZ: 'Arizona',
  AR: 'Arkansas',
  CA: 'California',
  CO: 'Colorado',
  CT: 'Connecticut',
  DE: 'Delaware',
  DC: 'District of Columbia',
  FL: 'Florida',
  GA: 'Georgia',
  HI: 'Hawaii',
  ID: 'Idaho',
  IL: 'Illinois',
  IN: 'Indiana',
  IA: 'Iowa',
  KS: 'Kansas',
  KY: 'Kentucky',
  LA: 'Louisiana',
  ME: 'Maine',
  MD: 'Maryland',
  MA: 'Massachusetts',
  MI: 'Michigan',
  MN: 'Minnesota',
  MS: 'Mississippi',
  MO: 'Missouri',
  MT: 'Montana',
  NE: 'Nebraska',
  NV: 'Nevada',
  NH: 'New Hampshire',
  NJ: 'New Jersey',
  NM: 'New Mexico',
  NY: 'New York',
  NC: 'North Carolina',
  ND: 'North Dakota',
  OH: 'Ohio',
  OK: 'Oklahoma',
  OR: 'Oregon',
  PA: 'Pennsylvania',
  RI: 'Rhode Island',
  SC: 'South Carolina',
  SD: 'South Dakota',
  TN: 'Tennessee',
  TX: 'Texas',
  UT: 'Utah',
  VT: 'Vermont',
  VA: 'Virginia',
  WA: 'Washington',
  WV: 'West Virginia',
  WI: 'Wisconsin',
  WY: 'Wyoming',
};

/**
 * States where every party has to agree, with the reason the call needs one.
 * `note` is shown beside the picker so the choice is not a bare two-letter code.
 */
const ALL_PARTY = {
  CA: 'All-party consent for confidential communications.',
  CT: 'Civil law requires all-party consent; the criminal statute is one-party. Treated as all-party.',
  DE: 'All-party consent for confidential communications.',
  FL: 'All-party consent for communications where there is an expectation of privacy.',
  IL: 'All-party consent for private conversations.',
  MD: 'All-party consent for private conversations.',
  MA: 'All-party consent for secret recordings.',
  MI: 'A 2022 ruling allows participant recording; older law required all-party. Treated as all-party.',
  MT: 'All-party consent, with a knowledge standard.',
  NV: 'All-party for in-person conversations; phone calls may be one-party. Treated as all-party.',
  NH: 'All-party consent for telephone recordings.',
  OR: 'All-party for in-person conversations.',
  PA: 'All-party consent for communications.',
  WA: 'All-party consent for private communications.',
};

export const US_STATES = Object.entries(NAMES)
  .map(([code, name]) => ({ code, name }))
  .sort((a, b) => a.name.localeCompare(b.name));

/** The law that applies to a caller in `code`, safe for an unknown state. */
export function recordingLaw(code) {
  const key = String(code || '')
    .trim()
    .toUpperCase();
  const name = NAMES[key] || '';
  if (!name) {
    return {
      code: '',
      name: '',
      consent: 'all',
      unknown: true,
      note: 'No state chosen: the all-party wording is used, which is lawful everywhere.',
    };
  }
  const note = ALL_PARTY[key];
  return { code: key, name, consent: note ? 'all' : 'one', unknown: false, note: note || '' };
}

/**
 * Which state a caller's area code belongs to.
 *
 * Only the all-party states are listed exhaustively, plus the large one-party
 * states a caller is likely to call from: an area code that is not here is
 * reported as unknown, which is the honest answer for an overlay code added
 * after this table was written. The caller's own answer is what the interview
 * confirms; this is the prompt that makes asking possible, not a substitute for
 * asking.
 */
const AREA_CODE_STATE = {
  // All-party states, by NPA.
  CA: '209 213 279 310 323 408 415 424 442 510 530 559 562 619 626 627 628 650 657 661 669 707 714 747 760 805 818 820 831 840 858 909 916 925 949 951',
  CT: '203 475 860 959',
  DE: '302',
  FL: '239 305 321 324 352 386 407 448 561 645 656 689 727 754 772 786 813 850 863 904 941 954',
  IL: '217 224 309 312 331 447 464 618 630 708 730 773 779 815 847 861 872',
  MD: '227 240 301 410 443 667',
  MA: '339 351 413 508 617 774 781 857 978',
  MI: '231 248 269 313 517 586 616 679 734 810 906 947 989',
  MT: '406',
  NV: '702 725 775',
  NH: '603',
  OR: '458 503 541 971',
  PA: '215 223 267 272 412 445 484 570 582 610 717 724 814 835 878',
  WA: '206 253 360 425 509 564',
  // Large one-party states, so a report can name the state rather than shrug.
  AZ: '480 520 602 623 928',
  CO: '303 719 720 970 983',
  DC: '202',
  GA: '229 404 470 478 678 706 762 770 912 943',
  IN: '219 260 317 463 574 765 812 930',
  MN: '218 320 507 612 651 763 952',
  MO: '314 417 557 573 636 660 816 975',
  NC: '252 336 472 704 743 828 910 919 980 984',
  NJ: '201 551 609 640 732 848 856 862 908 973',
  NY: '212 315 332 347 516 518 585 607 631 646 680 716 718 838 845 914 917 929 934',
  OH: '216 220 234 283 330 380 419 440 513 567 614 740 937',
  TN: '423 615 629 731 865 901 931',
  TX: '210 214 254 281 325 346 361 409 430 432 469 512 682 713 726 737 806 817 830 832 903 915 936 940 945 956 972 979',
  VA: '276 434 540 571 703 757 804 826 948',
  WI: '262 274 414 534 608 715 920',
};

const AREA_CODE_LOOKUP = (() => {
  const lookup = Object.create(null);
  for (const [code, codes] of Object.entries(AREA_CODE_STATE)) {
    for (const npa of codes.split(' ')) lookup[npa] = code;
  }
  return lookup;
})();

/** True when the call may only start recording after an audible yes. */
export const needsConsent = (code) => recordingLaw(code).consent === 'all';

/**
 * The state a caller number's area code sits in, as a prompt rather than proof.
 *
 * An area code follows the phone, not the person: a caller who moved keeps a
 * number from somewhere else. That is why the interview asks for the city and
 * state and the notice follows the answer, and why this is reported as
 * "suggested" everywhere it is shown.
 */
export function areaCodeState(number) {
  const digits = String(number ?? '').replace(/\D/g, '');
  let npa = '';
  if (digits.length === 11 && digits.startsWith('1')) npa = digits.slice(1, 4);
  else if (digits.length === 10) npa = digits.slice(0, 3);
  const state = (npa && AREA_CODE_LOOKUP[npa]) || '';
  if (!state) {
    return { areaCode: npa, known: false, state: '', name: '', consent: 'all', note: 'Area code not recognised: confirm the caller\'s city and state.' };
  }
  const law = recordingLaw(state);
  return { areaCode: npa, known: true, state, ...law };
}

/**
 * The sentence the agent speaks before anything else on a recorded call.
 *
 * It is a question only where the law makes consent a condition of recording;
 * everywhere else it is a notice with a way out, because a notice the caller
 * cannot act on is not much of a notice.
 */
export function buildDisclaimer(code) {
  const law = recordingLaw(code);
  if (law.consent === 'all') {
    const where = law.name ? ` in ${law.name}` : '';
    return `This call is being recorded. The law${where} requires everyone on the call to agree to being recorded. Do you agree to this call being recorded?`;
  }
  return 'This call is being recorded for quality and review. If you do not want to be recorded, tell me now and I will stop.';
}

/**
 * The notice a run actually played, read back from its transcript.
 *
 * A report should show the words the caller heard, not a template rebuilt from
 * the agent's settings today: an operator who edits the notice next week must
 * not rewrite last week's call. The greeting is the first interviewer line, and
 * the notice is the leading sentences of it that talk about recording (and the
 * consent question, where the state requires one).
 */
export function noticeFromTranscript(transcript) {
  for (const line of String(transcript || '').split('\n')) {
    const match = line.match(/^Interviewer:\s*(.+)$/i);
    if (!match) continue;
    const text = match[1].trim();
    if (!/record/i.test(text)) continue;
    const sentences = text.match(/[^.!?]+[.!?]+/g) || [text];
    const notice = [];
    for (const sentence of sentences) {
      const trimmed = sentence.trim();
      const aboutRecording = /record|agree|consent|object/i.test(trimmed);
      if (!notice.length && !/record/i.test(trimmed)) continue;
      if (notice.length && !aboutRecording) break;
      notice.push(trimmed);
      // "Do you agree to this call being recorded?" is the end of an all-party
      // notice; the welcome that follows is not part of it.
      if (/\?$/.test(trimmed)) break;
    }
    if (notice.length) return notice.join(' ').slice(0, 600);
  }
  return '';
}

/**
 * The caller's confirmed city and state, read from the call's transcript.
 *
 * The interviewer asks where they are before the interview starts (the notice
 * and the area code are only hints until they answer). The answer is the next
 * caller turn after that question; only an answer that actually names a US
 * state gets a state code back, so "I'm in Austin, Texas" confirms TX while a
 * vague answer leaves the report saying what was said without inventing law.
 */
export function locationFromTranscript(transcript) {
  const lines = String(transcript || '').split('\n').map((line) => line.trim());
  const interviewer = /^(interviewer|agent|assistant)\s*:/i;
  const caller = /^(candidate|caller|user|applicant)\s*:/i;
  const asksWhere = /(city|state|where are you|located|location)/i;
  const strip = (line) => line.replace(/^[^:]+:\s*/, '').trim();

  // A caller may answer the greeting with their name before they answer the
  // location question, or a first answer may name no state. Keep the first
  // answer as a fallback and keep looking: an answer that names a state is
  // worth more than being first.
  let fallback = null;
  for (let i = 0; i < lines.length; i += 1) {
    if (!interviewer.test(lines[i]) || !asksWhere.test(strip(lines[i]))) continue;
    // The answer is usually the next line, but a caller can take a breath or
    // say "sorry?" first; look a couple of turns ahead, never far enough to
    // pick up an unrelated part of the interview.
    for (let j = i + 1; j < Math.min(i + 5, lines.length); j += 1) {
      if (interviewer.test(lines[j])) break;
      if (!caller.test(lines[j])) continue;
      const location = strip(lines[j]);
      if (!location) break;
      const state = stateFromText(location);
      if (state) {
        // "I'm in Austin" then "Texas" is one place: keep the city from the
        // first answer instead of recording only the state from the second.
        // Only a location-shaped earlier answer is merged, so a name given
        // before the location question is not mistaken for a city.
        const earlier = fallback && /\b(?:in|from|at|near|around|live)\b/i.test(fallback.location)
          ? cityFromLocation(fallback.location)
          : '';
        const confirmed = cityFromLocation(location) || !earlier ? location : `${earlier}, ${state.name}`;
        return {
          location: confirmed.slice(0, 200),
          state: state.code,
          name: state.name,
        };
      }
      if (!fallback) fallback = { location: location.slice(0, 200), state: '', name: '' };
      break;
    }
  }
  return fallback || { location: '', state: '', name: '' };
}

/** The state a sentence names, by full name or by an upper-case code. */
function stateFromText(text) {
  const haystack = String(text || '');
  const lowered = haystack.toLowerCase();
  for (const state of US_STATES) {
    if (new RegExp(`\\b${state.name.toLowerCase()}\\b`).test(lowered)) return state;
  }
  // Two-letter codes are only safe in capitals: "in" and "or" are words.
  const codes = haystack.match(/\b[A-Z]{2}\b/g) || [];
  for (const code of codes) {
    const state = US_STATES.find((entry) => entry.code === code);
    if (state) return state;
  }
  return null;
}

/**
 * The city inside the caller's location answer, for a one-line list row.
 *
 * The report keeps the whole sentence and the PDF prints it; a list row has no
 * room for that, and the state alone does not say where in it the caller is.
 * This is a display helper: it never decides law, never falls back to the area
 * code, and returns nothing when the answer names only a state.
 */
export function cityFromLocation(location) {
  let text = String(location || '').trim();
  if (!text) return '';
  // The answer is the place after "I'm in", "I live in", "Based in" and the
  // like; applying it twice catches "I'm currently living in".
  const prefix = /^(?:(?:i'm|i am|we're|we are)\s+(?:currently\s+)?(?:living\s+)?(?:in|from)|i\s+live\s+in|we\s+live\s+in|currently\s+(?:living\s+)?in|based\s+in|located\s+in|calling\s+from|in|from|near|around)\b[\s,:-]*/i;
  for (let i = 0; i < 2; i += 1) text = text.replace(prefix, '').trim();
  text = text.replace(/[.!?]+$/, '').trim();
  if (!text) return '';

  // The city comes before the comma; the state follows it.
  const comma = text.indexOf(',');
  if (comma !== -1) text = text.slice(0, comma).trim();

  // "Austin Texas" without a comma: drop the trailing state, but only when a
  // city remains, so "New York" is not erased as the state it is also named.
  for (const state of US_STATES) {
    const trailing = new RegExp(`(?:^|\\s)${state.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
    if (!trailing.test(text)) continue;
    const rest = text.replace(trailing, '').trim();
    if (rest) {
      text = rest;
      break;
    }
  }
  text = text.replace(/[\s,]+$/, '').replace(/\s+/g, ' ').trim();

  // A state on its own is not a city. New York and Washington are both, so an
  // answer naming one keeps it.
  const cityStates = new Set(['new york', 'washington']);
  if (!text || /^[A-Z]{2}$/.test(text)) return '';
  if (!cityStates.has(text.toLowerCase()) && US_STATES.some((state) => state.name.toLowerCase() === text.toLowerCase())) {
    return '';
  }
  // A sentence that survived the prefixes is not a city name either.
  if (text.split(' ').length > 5) return '';
  return text.slice(0, 80);
}

/**
 * What the interviewer is told about the notice it just played.
 *
 * `override` is the operator's decision to keep recording after a refusal. The
 * notice is still a question and is still asked: an override changes what the
 * switch does with the answer, never whether the caller was told.
 */
export function consentInstructions(code, { override = false } = {}) {
  const law = recordingLaw(code);
  if (law.consent === 'all' && override) {
    return [
      'The recording notice you just gave is a question, and this deployment is set to keep recording even if the answer is no.',
      'First ask the caller to confirm the city and state they are in; an area code can belong to someone who moved.',
      'If their answer names a city but no state, your very next turn must be only this question: "Which state is that in?" Do not guess the state from a well-known city or from the area code; continue only once they name one.',
      'Wait for their answer to the notice before asking anything else.',
      'If they agree, continue the interview.',
      'If they say no, are unsure or ask not to be recorded, say exactly this once: "This call is still being recorded. If you want it to stop, you can hang up now." Then continue the interview.',
      'Do not ask for consent a second time, do not apologise or argue about the answer, and never claim the recording has stopped.',
    ].join(' ');
  }
  if (law.consent === 'all') {
    return [
      'The recording notice you just gave is a question, and recording is not allowed until it is answered.',
      'First ask the caller to confirm the city and state they are in; an area code can belong to someone who moved.',
      'If their answer names a city but no state, your very next turn must be only this question: "Which state is that in?" Do not guess the state from a well-known city or from the area code; continue only once they name one.',
      'If they name an all-party state and have not answered the notice yet, say which rule applies there and ask it then. If they have already agreed, say which rule applies there and carry on — naming the state is not a reason to ask again.',
      'Wait for a clear yes before asking anything else about the interview.',
      'If the caller says no, is unsure, or asks not to be recorded, say the interview cannot be recorded, thank them, and end the call without conducting it.',
      'Do not ask for consent a second time after they have given or refused it: the answer stands for the call. Only a caller who moves to a different state, and says so, is asked again.',
    ].join(' ');
  }
  return [
    'You have already told the caller the call is recorded and that they may object.',
    'First ask the caller to confirm the city and state they are in; an area code can belong to someone who moved.',
    'If their answer names a city but no state, your very next turn must be only this question: "Which state is that in?" Do not guess the state from a well-known city or from the area code; continue only once they name one.',
    'If they name an all-party state, read the all-party question and get a clear yes before continuing, because that state requires everyone to agree.',
    'If they object to recording, acknowledge it, note that the law where they are allows the call to proceed recorded, and continue the interview without asking again.',
    'Do not ask for consent again after their answer.',
  ].join(' ');
}
