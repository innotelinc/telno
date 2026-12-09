/**
 * Telno DP7502026 — the account plan, and the XML the base fetches.
 *
 * Everything here was established against a live DP750 base (firmware 1.0.21.33),
 * in the same way the HT802 console established its port map:
 *
 *   - account N's SIP settings are NOT at a single stride. The credential
 *     family walks by one (user P4060/P4061, auth P4090/P4091, password
 *     P4120/P4121, display name P4180/P4181), while the server family walks by
 *     700 (P47/P747, proxy P48/P748) and the profile pointer by one
 *     (P4150/P4151). A naive `base + n * stride` is wrong for half the fields.
 *   - account 3 and beyond are not established. The base stores them (its own
 *     key space shows 700-stride blocks with empty values), but no parameter
 *     number for their credentials has been observed here, and writing a guess
 *     onto a working base is exactly how a line goes silently dead.
 *
 * `verified` therefore means: read on this firmware, on a live unit, with the
 * value observed coming back. Accounts 1 and 2 are verified. Anything else is
 * refused rather than approximated.
 */

/** Accounts this console will write. The base may hold more; we do not guess. */
export const ACCOUNTS = [1, 2];

/** Field table: `at` is the parameter for account 1, `step` the stride per account. */
export const FIELDS = [
  {
    key: 'server',
    label: 'SIP server',
    at: 47,
    step: 700,
    verified: true,
    evidence: 'P47 (account 1) and P747 (account 2) both carry the configured registrar',
  },
  {
    key: 'proxy',
    label: 'Outbound proxy',
    at: 48,
    step: 700,
    verified: true,
    evidence: 'P48 / P748, read back with the same value as the registrar',
  },
  {
    key: 'profile',
    label: 'SIP profile',
    at: 4150,
    step: 1,
    verified: true,
    evidence: 'P4150 = 0 and P4151 = 1: account N is bound to profile N',
  },
  {
    key: 'userId',
    // The plan on disk names this `user`; the field is `userId` because that is
    // what the device calls it. One translation, in one place.
    from: 'user',
    label: 'SIP user ID',
    at: 4060,
    step: 1,
    verified: true,
    evidence: 'P4060 / P4061 hold the extensions the base registers (201, 202)',
  },
  {
    key: 'authId',
    label: 'Authenticate ID',
    at: 4090,
    step: 1,
    verified: true,
    evidence: 'P4090 / P4091 mirror the user IDs on this unit',
  },
  {
    key: 'password',
    label: 'Authenticate password',
    at: 4120,
    step: 1,
    verified: true,
    secret: true,
    evidence: 'P4120 / P4121 hold the SIP secrets; this base answers them in plain text on read',
  },
  {
    key: 'displayName',
    // The plan calls this `label`; the device calls it the display name. It is
    // what the handset screen shows, so it is the part of the UI we own.
    from: 'label',
    label: 'Display name',
    at: 4180,
    step: 1,
    verified: true,
    evidence: 'P4180 / P4181 carry the labels the handsets show',
  },
];

const pvalue = (field, account) => `P${field.at + (account - 1) * field.step}`;

/** The parameters one account owns, ready to write. */
export function valuesForAccount(line) {
  const values = {};
  const applied = [];
  for (const field of FIELDS) {
    const value = field.key === 'profile' ? String(line.account - 1) : line[field.from ?? field.key];
    if (value === undefined || value === null || value === '') continue;
    const parameter = pvalue(field, line.account);
    values[parameter] = String(value);
    applied.push({ key: field.key, label: field.label, pvalue: parameter, verified: field.verified, secret: Boolean(field.secret) });
  }
  return { values, applied };
}

export function valuesForPlan(plan) {
  const values = {};
  const applied = [];
  for (const line of plan.lines) {
    const one = valuesForAccount(line);
    Object.assign(values, one.values);
    applied.push({ account: line.account, fields: one.applied });
  }
  // A removed account is cleared on the base by the apply, not merely dropped from
  // the plan: every parameter this console can address for that slot is written as
  // an empty value, and the read-back is what says whether the base accepted it.
  // This firmware has no established enable parameter, so clearing the fields it
  // does report is the honest way to take an account out of service.
  for (const account of plan.disabled ?? []) {
    if (plan.lines.some((line) => line.account === account)) continue;
    const fields = [];
    for (const field of FIELDS) {
      const parameter = pvalue(field, account);
      values[parameter] = '';
      fields.push({
        key: field.key,
        label: field.label,
        pvalue: parameter,
        verified: field.verified,
        secret: Boolean(field.secret),
        cleared: true,
      });
    }
    applied.push({ account, cleared: true, fields });
  }
  return { values, applied };
}

const clean = (value) => String(value ?? '').replace(/[\r\n]+/g, ' ').trim();

/**
 * A line plan from what is on disk. Anything this firmware cannot address is a
 * blocking problem, not a silently skipped field.
 */
export function normalisePlan(raw, { registrar, port } = {}) {
  const problems = [];
  const lines = [];

  // Slots removed from this console. They are not lines, but they are not nothing
  // either: an apply has to clear them, or the base keeps the account it already
  // has and the plan is lying about what it intends.
  const disabled = [...new Set((Array.isArray(raw?.disabledAccounts) ? raw.disabledAccounts : []).map(Number))]
    .filter((account) => ACCOUNTS.includes(account))
    .sort((a, b) => a - b);

  const input = Array.isArray(raw?.accounts) ? raw.accounts : [];
  if (!input.length && !disabled.length) {
    problems.push({ severity: 'block', field: 'accounts', message: 'No account is configured: the base would keep whatever it has.' });
  }

  for (const [index, entry] of input.entries()) {
    const account = Number(entry.account ?? index + 1);
    if (!ACCOUNTS.includes(account)) {
      problems.push({
        severity: 'block',
        field: `accounts[${index}].account`,
        message: `Account ${entry.account} is beyond what this console can address on this firmware (1–${ACCOUNTS.length}). Its parameter numbers are not established, so nothing is written for it.`,
      });
      continue;
    }
    const user = clean(entry.user ?? entry.userId);
    if (!user) {
      problems.push({ severity: 'block', field: `accounts[${index}].user`, message: 'An account needs a SIP user ID.' });
      continue;
    }
    const line = {
      account,
      label: clean(entry.label ?? entry.name ?? user).slice(0, 64),
      user,
      authId: clean(entry.authId ?? user),
      password: String(entry.password ?? ''),
      server: clean(entry.server ?? registrar),
      proxy: clean(entry.proxy ?? entry.server ?? registrar),
    };
    if (!line.password) {
      // Two different futures, so two different severities. Applying can leave an
      // existing password alone — the plan may simply not carry one. Serving a
      // provisioning file cannot: the base would fetch a plan with no credential and
      // drop its own.
      problems.push({
        severity: 'provision',
        field: `account ${account}.password`,
        message: 'No SIP password in the plan: applying leaves the password already on the base alone, but the provisioning file cannot be served until one is supplied.',
      });
    }
    if (!line.server) {
      problems.push({ severity: 'block', field: `account ${account}.server`, message: 'No SIP server: set SIP_REGISTRAR or a server per account.' });
    }
    lines.push(line);
  }

  const duplicated = lines.map((line) => line.account).filter((account, index, all) => all.indexOf(account) !== index);
  if (duplicated.length) {
    problems.push({ severity: 'block', field: 'accounts', message: `Account ${duplicated[0]} appears more than once.` });
  }

  // A configured line always wins over a stale removal marker. Re-adding a slot is
  // one write to `accounts`; it must not need a second write to forget the marker.
  const configured = new Set(lines.map((line) => line.account));
  return { lines, problems, disabled: disabled.filter((account) => !configured.has(account)), port: port ?? null };
}

const xmlEscape = (value) => String(value)
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

/**
 * The XML the base fetches: <gs_provision><mac/><config><Pxx>…
 *
 * Shape verified against the HT802 console's file, which this firmware family
 * accepts; the parameter numbers differ per product, the envelope does not.
 */
export function buildXml(plan, { mac = '', product = 'Telno DP7502026' } = {}) {
  const { values } = valuesForPlan(plan);
  const keys = Object.keys(values).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
  const body = keys.map((key) => `    <${key}>${xmlEscape(values[key])}</${key}>`).join('\n');

  return `<?xml version="1.0" encoding="UTF-8" ?>
<!--
  Generated by ${product}.
  ${keys.length} parameters, accounts ${plan.lines.map((line) => line.account).join(', ') || 'none'}.
  Every parameter here was observed on this firmware; none is a convention guess.
-->
<gs_provision version="1">
  <mac>${xmlEscape(String(mac).replace(/[:.-]/g, '').toUpperCase())}</mac>
  <config version="1">
${body}
  </config>
</gs_provision>
`;
}

/** What the console shows: one card per account, with the evidence beside it. */
export function describe(plan) {
  return plan.lines.map((line) => ({
    account: line.account,
    label: line.label,
    user: line.user,
    fields: FIELDS.map((field) => {
      const value = field.key === 'profile' ? String(line.account - 1) : line[field.from ?? field.key];
      return {
        key: field.key,
        label: field.label,
        pvalue: pvalue(field, line.account),
        value: field.secret ? (value ? '••••••' : '') : clean(value),
        verified: field.verified,
        evidence: field.evidence,
      };
    }),
  }));
}
