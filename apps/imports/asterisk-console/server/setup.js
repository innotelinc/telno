/**
 * The settings the first-run wizard writes.
 *
 * The engine installer switches the AMI account on before the wizard finishes,
 * generating its secret and storing it. The wizard's form was loaded before
 * that, so its AMI secret field is empty: posting that empty string would leave
 * the account with no password and AMI disconnected. An empty secret therefore
 * means "this form never saw the value", not "clear it".
 */

export const SETUP_KEYS = [
  'pbx_name', 'pbx_timezone', 'pbx_language',
  'ami_host', 'ami_port', 'ami_user', 'ami_secret', 'ast_config_dir'
];

/**
 * The settings to store from a completed-wizard body, in the order they are
 * offered.
 *
 * `engine_version` is the line the review row names, and it is stored under the
 * key the engine installer writes (`pbx_engine_version`) so the choice survives
 * the wizard even when nothing is installed yet. It is a version id, not free
 * text: an id the console does not offer is dropped rather than stored, and an
 * empty one means "the wizard showed the existing-PBX form", so it leaves the
 * stored line alone.
 */
export function setupSettingUpdates(body = {}, { engineVersions = [] } = {}) {
  const updates = {};
  for (const key of SETUP_KEYS) {
    if (body[key] === undefined) continue;
    if (key === 'ami_secret' && body[key] === '') continue;
    updates[key] = body[key];
  }
  const chosen = body.engine_version;
  if (chosen !== undefined && chosen !== null && chosen !== '') {
    const version = String(chosen);
    if (engineVersions.map(String).includes(version)) updates.pbx_engine_version = version;
  }
  return updates;
}
