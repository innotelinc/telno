/**
 * The one table of what this console knows about the handset's parameter numbers.
 *
 * `provisioning.mjs` reads it to decide what it may claim, the plan preview shows it,
 * and the provisioning file's header repeats it — so there is exactly one answer to
 * "is this parameter proven?" instead of three that drift.
 *
 * It drifted before: this table carried the DP750 base's numbers (`P4060`, `P4090`,
 * `P4150` …) into an HT802 console, and told every ATA it served that those numbers
 * were proven. On the ATA they are not the account fields at all: its own two FXS
 * pages name `P35`/`P36`/`P34`/`P3` for port 1 and `P735`/`P736`/`P734`/`P703` for
 * port 2, and it has no profile pointer — each port holds its own server.
 *
 * `verified: true` means: observed on a live unit, in a way that could have failed.
 * For the account fields that observation is the unit's own port page, where the
 * label sits beside this parameter and it carries the line's live values; it is not
 * a claim that writing the parameter changes behaviour, and nothing here was written
 * (port 1 is a live fax line whose password cannot be read back). `P237` and `P212`
 * are the exception and the strongest kind: the ATA fetched this console's file over
 * the transport and path those two parameters name.
 */
export const PARAMETERS = {
  P47: {
    label: 'Primary SIP server, port 1',
    verified: true,
    evidence: 'Read on the unit’s port 1 page as Primary SIP Server, holding 192.168.1.113:5062 — the fax line’s live server.',
  },
  P747: {
    label: 'Primary SIP server, port 2',
    verified: true,
    evidence: 'Read on the unit’s port 2 page as Primary SIP Server; port 2 is unused, so it is empty.',
  },
  P48: {
    label: 'Outbound proxy, port 1',
    verified: true,
    evidence: 'Read on the unit’s port 1 page as Outbound Proxy, holding the same address as its server.',
  },
  P748: {
    label: 'Outbound proxy, port 2',
    verified: true,
    evidence: 'Read on the unit’s port 2 page as Outbound Proxy.',
  },
  P35: {
    label: 'SIP user ID, port 1',
    verified: true,
    evidence: 'Read on the unit’s port 1 page as SIP User ID, holding 15000 — the extension the fax line registers as.',
  },
  P735: {
    label: 'SIP user ID, port 2',
    verified: true,
    evidence: 'Read on the unit’s port 2 page as SIP User ID.',
  },
  P36: {
    label: 'Authenticate ID, port 1',
    verified: true,
    evidence: 'Read on the unit’s port 1 page as Authenticate ID, holding 15000.',
  },
  P736: {
    label: 'Authenticate ID, port 2',
    verified: true,
    evidence: 'Read on the unit’s port 2 page as Authenticate ID.',
  },
  P34: {
    label: 'Authenticate password, port 1',
    verified: false,
    evidence: 'Named by the unit’s port 1 page, but this firmware masks the value on read, so it is recorded and never written.',
  },
  P734: {
    label: 'Authenticate password, port 2',
    verified: false,
    evidence: 'Named by the unit’s port 2 page; masked on read, so it is recorded and never written.',
  },
  P3: {
    label: 'Name, port 1',
    verified: true,
    evidence: 'Read on the unit’s port 1 page as Name, holding “OFFICE FAX”.',
  },
  P703: {
    label: 'Name, port 2',
    verified: true,
    evidence: 'Read on the unit’s port 2 page as Name.',
  },
  P271: {
    label: 'Account active, port 1',
    verified: false,
    evidence: 'The Account Active control on the unit’s port 1 page; the console reads it but does not write it.',
  },
  P401: {
    label: 'Account active, port 2',
    verified: false,
    evidence: 'The Account Active control on the unit’s port 2 page; the console reads it but does not write it.',
  },
  P237: {
    label: 'Config server path',
    verified: true,
    evidence: 'The ATA fetched this console’s file at the exact host, port and path held here — observed in the journal as a request from the unit’s own address.',
  },
  P212: {
    label: 'Upgrade via',
    verified: true,
    evidence: 'Read back as HTTP (1), and the fetch that followed arrived over HTTP on this console — the transport this field names.',
  },
  P145: {
    label: 'Allow DHCP option 66 override',
    verified: false,
    evidence: 'Read back as 0 after being written; a read-back proves storage, not that the field drives the fetch.',
  },
  P1414: {
    label: '3CX auto provision',
    verified: false,
    evidence: 'Read back as 0 after being written; a read-back proves storage, not behaviour.',
  },
};

/** What is known about one parameter, with an honest default for anything unrecorded. */
export function evidenceFor(pvalue) {
  const record = PARAMETERS[String(pvalue ?? '').toUpperCase()];
  if (record) return { pvalue, ...record };
  return {
    pvalue,
    label: String(pvalue ?? ''),
    verified: false,
    evidence: 'No evidence recorded for this parameter, so the console does not claim any.',
  };
}

/** The parameters this console may describe as proven, for the plan preview. */
export const verifiedParameters = () => Object.entries(PARAMETERS)
  .filter(([, record]) => record.verified)
  .map(([pvalue]) => pvalue);

/** How much of this table is proven, and what is not — one sentence, never a guess. */
export function evidenceSummary() {
  const entries = Object.entries(PARAMETERS);
  const unverified = entries.filter(([, record]) => !record.verified).map(([pvalue]) => pvalue);
  return {
    total: entries.length,
    verified: entries.length - unverified.length,
    unverified,
    note: unverified.length
      ? `${entries.length - unverified.length} parameters are proven on a live unit; ${unverified.join(', ')} are recorded but not proven.`
      : `All ${entries.length} parameters are proven on a live unit.`,
  };
}
