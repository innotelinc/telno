import Calls from './Calls.jsx';

/**
 * Telno One's Recordings panel: every call with saved audio, with its player.
 *
 * It is the call log in one filtered view rather than a second reader: the
 * recording lives on the call row, and the retention rule is the row's.
 */
export default function Recordings() {
  return <Calls embedded recordedOnly />;
}
