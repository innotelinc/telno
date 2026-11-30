/**
 * The engine answer, as one of five states.
 *
 * Kept apart from the Docker calls that gather the facts so the mapping can be
 * tested without a daemon: "both up" and "cannot tell" are exactly the cases
 * that were reported wrongly before, and neither is reachable by hand on a
 * normal host.
 *
 *   asterisk  Asterisk is up
 *   cantus    the Cantus relay is up
 *   both      both are up — a split voice plane, reported as neither engine
 *   none      nothing is up
 *   unknown   the console could not look, so it does not claim anything
 */

const LABELS = {
  asterisk: 'Asterisk',
  cantus: 'Cantus',
  both: 'Asterisk and Cantus both running',
  none: 'No engine running',
  unknown: 'Engine unknown'
};

/**
 * @param {object} facts
 * @param {'asterisk'|'cantus'} facts.requested  what the switch is set to run
 * @param {boolean} facts.docker                 whether a Docker endpoint answered at all
 * @param {string} [facts.dockerLabel]           the endpoint, for the message
 * @param {{ running: boolean, status?: string, image?: string }|null} [facts.asterisk]
 * @param {{ role: string, running: boolean, status?: string }[]} [facts.cantus]
 * @param {string|null} [facts.error]            why the probe could not look
 */
export function classifyEngine({
  requested = 'asterisk',
  docker = true,
  dockerLabel = '',
  asterisk = null,
  cantus = [],
  error = null
} = {}) {
  const base = {
    requested,
    state: 'unknown',
    kind: null,
    label: LABELS.unknown,
    detail: '',
    asterisk,
    cantus,
    error
  };

  if (error) return { ...base, detail: `The console could not read container state: ${error}` };
  if (!docker) {
    return { ...base, detail: `No Docker endpoint at ${dockerLabel || 'the configured socket'}, so the console cannot say what is running.` };
  }

  const relay = (cantus || []).find((c) => c.role === 'relay');
  const cantusUp = Boolean(relay?.running);
  const asteriskUp = Boolean(asterisk?.running);

  if (cantusUp && asteriskUp) {
    return {
      ...base,
      state: 'both',
      label: LABELS.both,
      detail: 'Both engines are up, so this is a split voice plane: extensions may be answered twice. Stop one.'
    };
  }
  if (cantusUp) {
    const node = (cantus || []).find((c) => c.role === 'node');
    return {
      ...base,
      state: 'cantus',
      kind: 'cantus',
      label: LABELS.cantus,
      detail: `Relay ${relay.status || 'running'}${node ? `; node ${node.status || 'running'}` : '; no node was started'}.`
    };
  }
  if (asteriskUp) {
    return {
      ...base,
      state: 'asterisk',
      kind: 'asterisk',
      label: LABELS.asterisk,
      detail: `Asterisk ${asterisk.status || 'running'}.`
    };
  }
  const lastSeen = asterisk
    ? `The Asterisk container is ${asterisk.status || 'stopped'}.`
    : 'No Asterisk container exists.';
  return {
    ...base,
    state: 'none',
    label: LABELS.none,
    detail: `${lastSeen} No Cantus relay is running either.`
  };
}
