/**
 * A `Command` answer carries its text as repeated `Output:` fields, and the fax
 * screen decides whether the switch can fax by searching that text for
 * `res_fax.so`. Keeping only the last field made a working switch look empty, so
 * the parser is pinned here against the exact bytes Asterisk sends.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseBlock } from '../src/telephony/ami.js';

test('a Command answer keeps every Output line, in order', () => {
  const block = [
    'Response: Success',
    'ActionID: tl7',
    'Message: Command output follows',
    'Output: Module                         Description                              Use Count  Status      Support Level',
    'Output: res_fax.so                     Generic FAX Applications                 1          Running              core',
    'Output: res_fax_spandsp.so             Spandsp G.711 and T.38 FAX Technologies  0          Running          extended',
    'Output: 2 modules loaded',
  ].join('\r\n');

  const message = parseBlock(block);
  assert.equal(message.Response, 'Success');
  assert.equal(message.ActionID, 'tl7');
  assert.match(message.Output, /res_fax\.so/);
  assert.match(message.Output, /res_fax_spandsp\.so/);
  assert.equal(message.Output.split('\n').length, 4);
  assert.ok(message.Output.trimEnd().endsWith('2 modules loaded'));
});

test('an ordinary block is unchanged', () => {
  const message = parseBlock('Response: Success\r\nCoreStartupDate: 2026-12-01\r\nCoreStartupTime: 02:10:11');
  assert.deepEqual(message, { Response: 'Success', CoreStartupDate: '2026-12-01', CoreStartupTime: '02:10:11' });
});
