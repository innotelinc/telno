/**
 * Finishing the wizard posts the form back. The form was read before the engine
 * installer generated the AMI secret, so its secret field is empty: that empty
 * value must not overwrite the generated one and leave AMI with no password.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { setupSettingUpdates } from '../server/setup.js';

const apply = (store, body) => {
  for (const [key, value] of Object.entries(setupSettingUpdates(body))) store.set(key, value);
  return store;
};

/** The server passes the offered version ids; nothing else is a valid line. */
const applyWith = (store, body) => {
  for (const [key, value] of Object.entries(setupSettingUpdates(body, { engineVersions: ['22', '24'] }))) {
    store.set(key, value);
  }
  return store;
};

test("finishing the wizard with an empty ami_secret keeps the installer's generated secret", () => {
  const store = new Map([
    ['ami_secret', 'installer-generated'],
    ['ami_host', 'asterisk'],
    ['ami_port', '5038'],
    ['ami_user', 'console']
  ]);

  apply(store, {
    pbx_name: 'Reception',
    pbx_timezone: 'America/New_York',
    pbx_language: 'en',
    ami_host: 'asterisk',
    ami_port: '5038',
    ami_user: 'console',
    ami_secret: '',
    ast_config_dir: '/data/pbx'
  });

  assert.equal(store.get('ami_secret'), 'installer-generated');
  // The rest of the form is still saved.
  assert.equal(store.get('pbx_name'), 'Reception');
  assert.equal(store.get('ast_config_dir'), '/data/pbx');
});

test('a secret typed into the wizard replaces the generated one', () => {
  const store = new Map([['ami_secret', 'installer-generated']]);

  apply(store, { ami_secret: 'typed-by-operator' });

  assert.equal(store.get('ami_secret'), 'typed-by-operator');
});

test('fields the wizard did not send are left alone', () => {
  const store = new Map([['ami_secret', 'installer-generated']]);

  apply(store, { pbx_name: 'Reception' });

  assert.deepEqual([...store.keys()], ['ami_secret', 'pbx_name']);
  assert.equal(store.get('ami_secret'), 'installer-generated');
});

/*
 * The review row names an engine. Before this it named one the instance had not
 * saved: finishing the wizard wrote the AMI fields and left `engine_version`
 * empty, so pressing Install later started whatever the picker happened to show.
 */
test('the engine line the review row names is stored under the installer key', () => {
  const store = new Map();

  applyWith(store, { pbx_name: 'Reception', engine_version: '24' });

  assert.equal(store.get('pbx_engine_version'), '24');
});

test('an engine line the console does not offer is not stored', () => {
  const store = new Map([['pbx_engine_version', '22']]);

  applyWith(store, { engine_version: '23' });

  assert.equal(store.get('pbx_engine_version'), '22');
  assert.equal(store.has('engine_version'), false);
});

test('finishing from the existing-PBX form leaves the stored engine line alone', () => {
  const store = new Map([['pbx_engine_version', '22']]);

  applyWith(store, { pbx_name: 'Reception', engine_version: '' });

  assert.equal(store.get('pbx_engine_version'), '22');
});

test('without the offered lines, no engine id is stored at all', () => {
  const store = new Map();

  apply(store, { engine_version: '24' });

  assert.equal(store.has('pbx_engine_version'), false);
});
