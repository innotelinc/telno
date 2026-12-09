/**
 * The portal's one real claim about sessions: two apps that both call their cookie
 * PHPSESSID must not sign each other out. A cookie has no port in its scope, so the
 * name is the only thing keeping them apart.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { rewriteSetCookie, unprefixCookie } from '../server/cookies.mjs';

test('two apps setting the same cookie name do not overwrite each other', () => {
  const platform = rewriteSetCookie('platform', 'PHPSESSID=aaa; Path=/; HttpOnly');
  const directory = rewriteSetCookie('directory', 'PHPSESSID=bbb; Path=/; HttpOnly');
  assert.match(platform, /^t_platform_PHPSESSID=aaa;/);
  assert.match(directory, /^t_directory_PHPSESSID=bbb;/);
  assert.notEqual(platform.split('=')[0], directory.split('=')[0]);
});

test('a cookie keeps its attributes, except the Domain it cannot claim', () => {
  const out = rewriteSetCookie('platform', 'session=abc; Domain=.innotel.us; Path=/; SameSite=Lax');
  assert.match(out, /^t_platform_session=abc;/);
  assert.match(out, /Path=\//);
  assert.match(out, /SameSite=Lax/);
  assert.ok(!/Domain=/i.test(out), 'the portal is not innotel.us and must not claim that domain');
});

test('only the calling app’s cookies go upstream, under their real names', () => {
  const jar = 't_platform_PHPSESSID=aaa; t_directory_PHPSESSID=bbb; unrelated=1';
  assert.equal(unprefixCookie('platform', jar), 'PHPSESSID=aaa');
  assert.equal(unprefixCookie('directory', jar), 'PHPSESSID=bbb');
});

test('a login round trip survives the rename untouched', () => {
  // Upstream sets a session cookie; the browser later echoes ours back to us.
  const set = rewriteSetCookie('platform', 'PHPSESSID=s3cr3t.sig; Path=/; HttpOnly');
  const name = set.split('=')[0];
  const value = set.split(';')[0].slice(name.length + 1);
  assert.equal(value, 's3cr3t.sig', 'the value is never altered');

  const echoed = `${name}=${value}`;
  assert.equal(unprefixCookie('platform', echoed), 'PHPSESSID=s3cr3t.sig');
});
