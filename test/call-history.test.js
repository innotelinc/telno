import test from 'node:test';
import assert from 'node:assert/strict';
import {
  callHistoryAdminEmails,
  callHistoryPolicyView,
  isCallHistoryAdmin,
} from '../src/lib/call-history.js';

test('the primary administrator is first and every named identity is allowed', () => {
  const admins = callHistoryAdminEmails();
  assert.equal(admins[0], 'darnelhunter@gmail.com');
  assert.ok(admins.includes('dhunter@innotel.us'));
  assert.ok(admins.includes('admin@innotel.us'));
});

test('matching is case-insensitive and ignores surrounding whitespace', () => {
  assert.equal(isCallHistoryAdmin({ email: '  DARNELHUNTER@GMAIL.COM ' }), true);
  assert.equal(isCallHistoryAdmin({ email: 'DHunter@InnoTel.US' }), true);
});

test('an account outside the policy cannot remove call history', () => {
  assert.equal(isCallHistoryAdmin({ email: 'operator@example.com' }), false);
  assert.equal(isCallHistoryAdmin({ email: '' }), false);
  assert.equal(isCallHistoryAdmin(null), false);
});

test('the policy view does not hand the escalation list to a non-admin', () => {
  const outsider = callHistoryPolicyView({ email: 'viewer@example.com' });
  assert.equal(outsider.retained, true);
  assert.equal(outsider.canRemove, false);
  assert.equal(outsider.primaryAdmin, 'Darnel Hunter');
  assert.equal(outsider.primaryEmail, 'darnelhunter@gmail.com');
  assert.deepEqual(outsider.secondaryEmails, []);
});

test('an admin sees that removal is allowed, with the secondary identities', () => {
  const admin = callHistoryPolicyView({ email: 'dhunter@innotel.us' });
  assert.equal(admin.canRemove, true);
  assert.deepEqual(admin.secondaryEmails, ['dhunter@innotel.us', 'admin@innotel.us']);
});
