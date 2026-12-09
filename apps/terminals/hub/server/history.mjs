/**
 * How long each console has been the way it is, and whether it keeps changing.
 *
 * A single sample cannot tell "down" from "flapping": a device that drops and
 * recovers between two page loads looks identical to a healthy one, and a box that
 * dropped ten minutes ago looks the same as one that dropped a second ago. So the
 * hub remembers when each answer last changed, and how often it has changed lately.
 *
 * In memory, deliberately: this is a status board, and a restart is allowed to
 * forget. Kept free of HTTP and timers so it can be tested at a fixed clock.
 */

/** Changes inside this window count towards "flapping". */
export const FLAP_WINDOW_MS = 5 * 60 * 1000;

/** Two changes inside the window is a device that cannot make up its mind. */
export const FLAP_THRESHOLD = 2;

export function createHistory({ now = () => Date.now(), windowMs = FLAP_WINDOW_MS } = {}) {
  const known = new Map(); // key -> { signature, since, changes: number[] }

  return {
    /** Record one probe result and return it with `since`, `changes` and `flapping`. */
    record(product) {
      const at = now();
      const signature = `${product.up}:${product.deviceReachable}`;
      const previous = known.get(product.key);

      if (!previous) {
        known.set(product.key, { signature, since: at, changes: [] });
        return { ...product, since: at, changes: 0, flapping: false };
      }

      if (previous.signature !== signature) {
        previous.signature = signature;
        previous.since = at;
        previous.changes.push(at);
      }

      // Only changes inside the window mean anything now; a console that flapped an
      // hour ago has settled down.
      previous.changes = previous.changes.filter((stamp) => at - stamp <= windowMs);
      const changes = previous.changes.length;
      return {
        ...product,
        since: previous.since,
        changes,
        flapping: changes >= FLAP_THRESHOLD,
      };
    },
  };
}
