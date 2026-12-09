/**
 * The console runs Asterisk CLI commands, not shell commands.
 *
 * `!` and `shell` are Asterisk's own escapes to the host shell — through this
 * page they would be a root shell on the switch for anyone with an operator
 * login. The rule that refuses them is pure and pinned here, because the page
 * would still look and feel correct with the hole open.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { commandProblem, COMMAND_LIMIT } from '../src/telephony/console.js';

test('an ordinary CLI command is accepted', () => {
  for (const command of ['core show version', 'core show channels', 'pjsip show endpoints', 'dialplan show']) {
    assert.equal(commandProblem(command), null, command);
  }
});

test('a shell escape is refused both ways Asterisk spells it', () => {
  assert.match(commandProblem('!id'), /Shell escapes/);
  assert.match(commandProblem('shell cat /etc/shadow'), /Shell escapes/);
  assert.match(commandProblem('SHELL id'), /Shell escapes/);
});

test('an empty or whitespace command is refused', () => {
  assert.match(commandProblem(''), /Type an Asterisk command/);
  assert.match(commandProblem('   '), /Type an Asterisk command/);
  assert.match(commandProblem(undefined), /Type an Asterisk command/);
});

test('one command per line, and a bounded length', () => {
  assert.match(commandProblem('core show version\n!id'), /One command at a time/);
  assert.match(commandProblem('core show version\r\nmodule reload'), /One command at a time/);
  assert.match(commandProblem('x'.repeat(COMMAND_LIMIT + 1)), /capped at 200/);
  assert.equal(commandProblem('x'.repeat(COMMAND_LIMIT)), null);
});

test('a command that merely mentions shell is not a shell escape', () => {
  assert.equal(commandProblem('core show help shell'), null);
  assert.equal(commandProblem('module show like shell'), null);
});
