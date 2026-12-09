/**
 * The policy is data, not prose buried in a route. It is safe to expose: it
 * states who may authorize an exception and what is retained, but never carries
 * a credential or a mutable delete switch.
 */

export const CALL_HISTORY = {
  retained: true,
  deletableByCustomer: false,
  deletableByStaff: false,
  primaryAdmin: 'Darnel Hunter',
  primaryEmail: 'darnelhunter@gmail.com',
  secondaryEmails: ['dhunter@innotel.us', 'admin@innotel.us'],
  note:
    'Call history is evidence. No customer, user or staff member can delete it. Only the named primary administrator may authorize a replacement or an exception; every authorization is appended to this ledger.',
};

export const SECURITY_POSTURE = [
  {
    id: 'retention',
    label: 'Call-history retention',
    state: 'enforced',
    detail: 'No delete route or cascade; recording replacement is admin-allowlisted and audited.',
  },
  {
    id: 'ledger',
    label: 'Evidence integrity',
    state: 'enforced',
    detail: 'Every entry is SHA-256 chained to its predecessor; the chain is verified on read and on boot.',
  },
  {
    id: 'php',
    label: 'PHP surface',
    state: 'absent',
    detail: 'No PHP runtime or served PHP entry point in the platform. Example client files are not deployed.',
  },
  {
    id: 'transport',
    label: 'Transport and headers',
    state: 'baseline',
    detail: 'TLS at the edge, strict framing, nosniff, referrer policy and a self-only CSP on the console.',
  },
  {
    id: 'dependencies',
    label: 'Dependency watch',
    state: 'monitored',
    detail: 'Production tree is audited with zero known advisories: ws is fixed, and the static plugin major (@fastify/static@11 / glob@14 / minimatch@11) closed the two moderate glob advisories.',
  },
];

export const ROADMAP = [
  {
    phase: 'Pass 1 — Continuum Core',
    state: 'prototype',
    outcome: 'One evidence ledger for calls, voicemail, fax, messages, sites and devices.',
    detail:
      'Hash-chained records, retention policy as data, and an authorization endpoint that records an exception instead of deleting history.',
  },
  {
    phase: 'Pass 2 — Evidence Mesh',
    state: 'next',
    outcome: 'Every OnTrak console writes to the same verifiable timeline.',
    detail:
      'Signed ingestion from Tix, Sentinel, Sync, Genie, Portal and Lab; dedupe keys; exportable proof bundles; read-only auditor role.',
  },
  {
    phase: 'Next version — Autonomous Assurance',
    state: 'planned',
    outcome: 'The estate notices drift before a customer does.',
    detail:
      'Policy-as-code checks, retention exceptions with expiry, anomaly detection on call and device evidence, and a staged upgrade path from the .21 instance.',
  },
];

export const DEDUPE = [
  ['Call history', 'Communications → Calls', 'One inbox tab instead of a separate sidebar destination.'],
  ['Voicemail', 'Communications → Voicemail', 'Same mailbox evidence, same tab strip.'],
  ['Fax', 'Communications → Fax', 'Faxline remains the deep workspace; the summary lives in the inbox.'],
  ['Messages', 'Communications → Messages', 'Texts and secure messages keep their distinction inside one tab.'],
];
