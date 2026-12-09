/**
 * Which product this page is, decided by the hostname it was opened on.
 *
 * One build serves the operator's two doors — "Telno One" for the platform and
 * "Telno Estate" for sites and equipment — the customer's "My Telno", and
 * whatever hostname a plain install uses. The name is a label, not a
 * permission — roles and the API decide what is reachable. Keeping it here
 * means a new hostname is a line in this table rather than a build.
 */
const PRODUCTS = [
  { host: 'telno.services', name: 'Telno', short: 'Telno', tagline: 'Business phones that answer, dial and grade themselves.' },
  { host: 'www.telno.services', name: 'Telno', short: 'Telno', tagline: 'Business phones that answer, dial and grade themselves.' },
  { host: 'one.telno.services', name: 'Telno One', short: 'One', tagline: 'Platform & system control' },
  { host: 'estate.telno.services', name: 'Telno Estate', short: 'Estate', tagline: 'Sites and the equipment installed at them' },
  { host: 'my.telno.services', name: 'My Telno', short: 'My', tagline: 'Your line, calls and billing' },
];

export function productName(hostname = typeof window !== 'undefined' ? window.location.hostname : '') {
  const host = String(hostname || '').toLowerCase();
  return PRODUCTS.find((item) => host === item.host || host.startsWith(`${item.host}:`)) || null;
}
