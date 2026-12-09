/**
 * Is the box on the other end of this link the product this console fronts?
 *
 * Three consoles front three products over two transports, and a device link is a
 * host and a password — nothing in it says *which* unit answered. That is how a
 * green card once reported a DP750's MAC, firmware and accounts as if it were the
 * HT802: the console had been pointed at the wrong address and had no way to
 * notice. The same accident would push SIP credentials onto the wrong hardware,
 * which is worse than a wrong status dot.
 *
 * So every console asks this question before it calls a device healthy, and before
 * it writes a parameter. Two things can confirm identity, and only one of them is
 * mandatory:
 *
 *   - the model the device reports (`P89` on DP750-family firmware), compared with
 *     what this console fronts, and
 *   - the MAC, when the console has been told which unit it owns.
 *
 * A model the device did not report is `unknown`, not a pass: the console says it
 * could not confirm the unit rather than implying that it did.
 */

const hexOf = (value) => String(value ?? '').replace(/[^0-9a-f]/gi, '').toUpperCase();

/**
 * @param {{ product?: string, expectedModel?: string, expectedMac?: string,
 *   model?: string, mac?: string }} input
 * @returns {{
 *   ok: boolean, checked: boolean, note: string,
 *   model: { expected: string, reported: string, state: 'match'|'mismatch'|'unknown' },
 *   mac: { expected: string, reported: string, state: 'match'|'mismatch'|'unknown' },
 *   problems: { field: string, message: string }[]
 * }}
 */
export function identityVerdict({ product = '', expectedModel = '', expectedMac = '', model = '', mac = '' } = {}) {
  const problems = [];
  const wantedModel = String(expectedModel ?? '').trim().toUpperCase();
  const seenModel = String(model ?? '').trim().toUpperCase();
  const wantedMac = hexOf(expectedMac);
  const seenMac = hexOf(mac);

  let modelState = 'unknown';
  if (wantedModel && seenModel) {
    // Firmware answers with exactly the model on one build and with a suffix on the
    // next ("HT802" / "HT802 V2"), so a prefix match either way is the honest test.
    if (seenModel === wantedModel || seenModel.startsWith(wantedModel) || wantedModel.startsWith(seenModel)) {
      modelState = 'match';
    } else {
      modelState = 'mismatch';
      problems.push({
        field: 'model',
        message: `${product || 'This console'} fronts the ${expectedModel}, but the device at that address reports itself as "${model}".`,
      });
    }
  }

  let macState = 'unknown';
  if (wantedMac && seenMac) {
    macState = wantedMac === seenMac ? 'match' : 'mismatch';
    if (macState === 'mismatch') {
      problems.push({
        field: 'mac',
        message: `${product || 'This console'} owns the unit with MAC ${expectedMac}, but the device at that address reports ${mac}.`,
      });
    }
  }

  const note = problems.length
    ? problems[0].message
    : (wantedModel || wantedMac) && modelState === 'unknown' && macState === 'unknown'
      ? `The device did not report a model or a MAC, so ${product || 'this console'} cannot confirm it is the unit it fronts.`
      : '';

  return {
    ok: problems.length === 0,
    // `checked` says whether the console had anything to compare with at all, so a
    // caller can tell "confirmed" from "nothing was asked".
    checked: Boolean(wantedModel || wantedMac),
    note,
    model: { expected: String(expectedModel ?? ''), reported: String(model ?? ''), state: modelState },
    mac: { expected: String(expectedMac ?? ''), reported: String(mac ?? ''), state: macState },
    problems,
  };
}

/**
 * The verdict for a device this console just read, or a thrown refusal.
 *
 * Writes go through this: reading a status dot from the wrong box is embarrassing,
 * writing an extension and its password to the wrong box is a fault someone has to
 * chase on the voice side. `DeviceError` is accepted as a factory so each console
 * keeps its own error type and status mapping.
 */
export function refuseUnlessIdentity(verdict, DeviceError, product = 'This console') {
  if (verdict.ok) return verdict;
  throw new DeviceError(
    `${verdict.note} Nothing was written.`,
    { code: 'identity', status: 409 }
  );
}
