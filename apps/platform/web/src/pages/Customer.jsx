import { Fragment, useEffect, useState } from 'react';
import { api, relativeTime } from '../api.js';
import { Badge, Button, Card, Empty, Icon, Input, Loading, Select, Switch, useToast } from '../ui.jsx';
import { Link } from '../router.jsx';
import { useAuth } from '../auth.jsx';
import { BrandMark, useBrand } from '../brand.jsx';
import { openSoftphoneWindow } from '../softphoneWindow.js';
import Softphone from './Softphone.jsx';
import {
  AgentsTab,
  CallsTab,
  RecordingsTab,
  ExtensionsTab,
  FaxTab,
  MessagesTab,
  RoutingTab,
  TemplatesTab,
  TrunksTab,
  VoiceAgentsAddon,
  VoicemailTab,
} from './CustomerPanels.jsx';

/**
 * The customer portal.
 *
 * A subscriber is not an operator: this renders the line they hold, the plan
 * they bought and the invoices addressed to them, and it is the only console a
 * customer account can reach. Every read here comes from `/api/me`, which
 * answers for the session and nothing else, so nothing on this page has to
 * filter anybody else's data out.
 */

const money = (cents, currency = 'USD') =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency }).format((cents || 0) / 100);

const day = (value) =>
  value
    ? new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric' }).format(new Date(value))
    : '—';

/*
 * The customer portal's navigation is the telephony half of the operator
 * console, and nothing else: the switch inventory a customer actually holds
 * (lines, carriers, routing) plus the tools that act on it. Everything an
 * operator needs — the number registry, customers, plans, health — stays on
 * the operator console, because a customer has no use for it and should not
 * have to read around it.
 *
 * Billing, plan and details remain because a subscriber has to be able to see
 * what they pay for and correct who they are; they are grouped as account
 * tools rather than mixed into the phone.
 */
const TELEPHONY_TABS = [
  { id: 'home', label: 'Dashboard', icon: 'dashboard' },
  { id: 'softphone', label: 'Softphone', icon: 'phone' },
  { id: 'calls', label: 'Call history', icon: 'calls' },
  { id: 'recordings', label: 'Recordings', icon: 'mic' },
  { id: 'extensions', label: 'Extensions', icon: 'users' },
  { id: 'trunks', label: 'Trunks', icon: 'server' },
  { id: 'routing', label: 'Call routing', icon: 'branch' },
  { id: 'voicemail', label: 'Voicemail', icon: 'voicemail' },
  { id: 'fax', label: 'Fax', icon: 'printer' },
  // The Faxline workspace is its own process, proxied under this session. It is
  // an anchor, not a portal tab: the router must leave the path alone.
  { id: 'faxline', label: 'Faxline', icon: 'printer', href: '/faxline/' },
  { id: 'messages', label: 'Messages', icon: 'message' },
];

const ACCOUNT_TABS = [
  { id: 'invoices', label: 'Billing', icon: 'card' },
  { id: 'plan', label: 'Plan', icon: 'tag' },
  { id: 'details', label: 'Details', icon: 'building' },
];

const ADDON_TABS = [
  { id: 'agents', label: 'Voice agents', icon: 'wave' },
  { id: 'templates', label: 'Templates', icon: 'sparkle' },
];

const LISTING_KINDS = [
  { value: 'business', label: 'A business' },
  { value: 'person', label: 'A person' },
  { value: 'service', label: 'A service line' },
];

/**
 * Confirm (or correct) who the customer is, and answer the directory question.
 *
 * The same component is the first-login step and the Details tab: the fields are
 * the ones a directory needs, so asking twice with different shapes would only
 * teach the customer to distrust both.
 */
function ProfileForm({ profile, submitLabel = 'Save my details', onSaved }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({
    name: profile.name || '',
    company: profile.company || '',
    address: profile.address || '',
    city: profile.city || '',
    country: profile.country || '',
    website: profile.website || '',
    kind: profile.kind || 'business',
    // A posted value, not a checkbox: "not answered" is not an answer.
    directoryOptIn: profile.directoryOptIn ? 'yes' : 'no',
  });

  const save = async () => {
    setBusy(true);
    try {
      const result = await api.post('/me/profile', {
        name: form.name,
        company: form.company,
        address: form.address,
        city: form.city,
        country: form.country,
        website: form.website,
        kind: form.kind,
        directoryOptIn: form.directoryOptIn === 'yes',
      });
      toast.success(
        result.changed?.firstConfirmation ? 'Thanks — your details are saved' : 'Details updated',
        result.profile.directoryOptIn
          ? `${result.applied.listed} number(s) now appear in the public directory.`
          : 'Your numbers stay out of the public directory.'
      );
      onSaved?.(result);
    } catch (err) {
      toast.error('Could not save your details', err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="stack"
      style={{ gap: 14 }}
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
    >
      <div className="grid two">
        <Input
          label="Your name"
          value={form.name}
          onChange={(event) => setForm({ ...form, name: event.target.value })}
          required
        />
        <Input
          label="Company or business name"
          value={form.company}
          onChange={(event) => setForm({ ...form, company: event.target.value })}
          placeholder="Hudson & Vale"
          hint="The name a directory listing would carry. Blank uses your name."
        />
      </div>
      <Input
        label="Address"
        value={form.address}
        onChange={(event) => setForm({ ...form, address: event.target.value })}
        placeholder="120 Harbor Way"
        hint="Optional. Only published if you choose to be listed."
      />
      <div className="grid three">
        <Input label="City" value={form.city} onChange={(event) => setForm({ ...form, city: event.target.value })} />
        <Input
          label="Country"
          value={form.country}
          maxLength={2}
          placeholder="US"
          onChange={(event) => setForm({ ...form, country: event.target.value.toUpperCase() })}
          hint="Two-letter code."
        />
        <Input
          label="Website"
          value={form.website}
          placeholder="example.com"
          onChange={(event) => setForm({ ...form, website: event.target.value })}
        />
      </div>
      <div className="grid two">
        <Select label="This number is" value={form.kind} onChange={(event) => setForm({ ...form, kind: event.target.value })}>
          {LISTING_KINDS.map((kind) => (
            <option key={kind.value} value={kind.value}>
              {kind.label}
            </option>
          ))}
        </Select>
        <Select
          label="Public directory"
          value={form.directoryOptIn}
          onChange={(event) => setForm({ ...form, directoryOptIn: event.target.value })}
        >
          <option value="no">Keep it private — opt out</option>
          <option value="yes">List my number — anyone can look it up</option>
        </Select>
      </div>
      <p className="tiny dim" style={{ margin: 0 }}>
        {profile.numbers?.length
          ? `Applies to ${profile.numbers.map((number) => number.display).join(', ')}. Listing publishes the number and this name to the public directory; opting out hides the number and removes your entry.`
          : 'No number is assigned yet. Your answer applies as soon as one is.'}
      </p>
      <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
        <Button variant="primary" type="submit" loading={busy} disabled={form.name.trim().length < 2}>
          {submitLabel}
        </Button>
        <span className="tiny dim">
          {profile.confirmed ? `Confirmed ${day(profile.confirmedAt)}` : 'You can change any of this later.'}
        </span>
      </div>
    </form>
  );
}

/**
 * App passwords, for the apps that cannot sign in through the identity provider.
 *
 * Thunderbird, Outlook and phone mail apps ask for a password; the mailbox's
 * own sign-in is SSO. The server issues an app password per device and keeps
 * only its hash, so the secret is shown once, here, and never again.
 */
function MailApps({ mailbox }) {
  const toast = useToast();
  const [items, setItems] = useState([]);
  const [settings, setSettings] = useState(null);
  const [label, setLabel] = useState('');
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState('');

  const load = async () => {
    try {
      const data = await api.get('/me/mailbox/app-passwords');
      setItems(data.items || []);
      setSettings(data.settings || null);
    } catch {
      // The mailbox may not be on the server yet; the card above already says so.
    }
  };

  useEffect(() => {
    if (mailbox.status === 'active') load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mailbox.status, mailbox.address]);

  const create = async () => {
    setBusy('create');
    try {
      const result = await api.post('/me/mailbox/app-passwords', {
        description: label.trim() || 'Mail app',
      });
      setSecret(result.appPassword.secret);
      setLabel('');
      toast.success('App password created', 'Copy it now — the server cannot show it again.');
      await load();
    } catch (err) {
      toast.error('Could not create the app password', err.message);
    } finally {
      setBusy('');
    }
  };

  const revoke = async (item) => {
    setBusy(item.id);
    try {
      await api.delete(`/me/mailbox/app-passwords/${item.id}`);
      toast.success('App password revoked', item.description || 'That device can no longer sign in.');
      await load();
    } catch (err) {
      toast.error('Could not revoke it', err.message);
    } finally {
      setBusy('');
    }
  };

  return (
    <div className="stack" style={{ gap: 8 }}>
      <span className="tiny dim">Mail apps (IMAP / SMTP)</span>
      {settings ? (
        <span className="tiny mono">
          {settings.host} · IMAP {settings.imapPort} SSL · SMTP {settings.smtpPort} STARTTLS · user {settings.address}
        </span>
      ) : null}
      {items.length ? (
        <div className="stack" style={{ gap: 4 }}>
          {items.map((item) => (
            <div key={item.id} className="row" style={{ gap: 8, alignItems: 'center' }}>
              <span className="mono tiny">{item.description || 'Mail app'}</span>
              <Button size="sm" variant="ghost" loading={busy === item.id} onClick={() => revoke(item)}>
                Revoke
              </Button>
            </div>
          ))}
        </div>
      ) : (
        <span className="tiny dim">No app passwords yet.</span>
      )}
      {secret ? (
        <div className="stack" style={{ gap: 2 }}>
          <span className="tiny dim">New app password — shown once</span>
          <span className="tiny mono">{secret}</span>
        </div>
      ) : null}
      <div className="row wrap" style={{ gap: 8, alignItems: 'flex-end' }}>
        <Input
          label="What is it for?"
          value={label}
          onChange={(event) => setLabel(event.target.value)}
          placeholder="Phone, Outlook, scanner"
        />
        <Button size="sm" loading={busy === 'create'} onClick={create}>
          Create app password
        </Button>
      </div>
    </div>
  );
}

/**
 * The mailbox behind the numbers: one address for the account, every other DID
 * as an alias, or the customer's own address if they opted out.
 *
 * The password is the customer's own credential. It is shown here because they
 * need it to add the mailbox to a phone or a mail app; it is sealed at rest and
 * never listed anywhere else.
 */
function MailboxCard({ mailbox, onChanged }) {
  const toast = useToast();
  const [personal, setPersonal] = useState(mailbox?.personalEmail || '');
  const [busy, setBusy] = useState('');
  if (!mailbox) return null;

  const run = async (label, fn) => {
    setBusy(label);
    try {
      await fn();
      onChanged();
    } catch (err) {
      toast.error('That change did not save', err.message);
    } finally {
      setBusy('');
    }
  };

  const usePersonal = () =>
    run('personal', async () => {
      await api.patch('/me/mailbox', { mode: 'personal', personalEmail: personal });
      toast.success('Using your own email', 'Voicemail notifications now go to this address.');
    });

  const useTelno = () =>
    run('telno', async () => {
      await api.patch('/me/mailbox', { mode: 'telno' });
      toast.success('Back on your Telno address');
    });

  const assign = () =>
    run('assign', async () => {
      const result = await api.post('/me/mailbox', {});
      toast.success(
        'Mailbox created',
        result.mailbox.status === 'active'
          ? `${result.mailbox.address} is ready`
          : 'Saved — the mail server is not connected yet, so it will be created when it is.'
      );
    });

  const active = mailbox.mode === 'telno';
  return (
    <Card
      title="Email for your numbers"
      subtitle="One mailbox for the account, with every number as an address"
      actions={
        <Badge tone={!active ? 'neutral' : mailbox.status === 'active' ? 'success' : mailbox.status === 'error' ? 'danger' : 'warning'}>
          {!active ? 'Using your own email' : mailbox.status === 'active' ? 'Active' : mailbox.status === 'error' ? 'Needs attention' : 'Pending'}
        </Badge>
      }
    >
      <div className="stack" style={{ gap: 12 }}>
        {active ? (
          <>
            <div className="stack" style={{ gap: 4 }}>
              <span className="tiny dim">Your address</span>
              <strong className="mono">{mailbox.address || 'Add a number to get an address'}</strong>
              {mailbox.aliases?.length ? (
                <span className="tiny dim">Also reaches you at {mailbox.aliases.join(', ')}</span>
              ) : null}
            </div>
            {mailbox.password ? (
              <div className="stack" style={{ gap: 2 }}>
                <span className="tiny dim">Mailbox password</span>
                <span className="tiny mono">{mailbox.password}</span>
              </div>
            ) : null}
            {mailbox.status === 'active' ? <MailApps mailbox={mailbox} /> : null}
            {mailbox.status !== 'active' ? (
              <div className="row wrap" style={{ gap: 8 }}>
                <span className="tiny dim">{mailbox.lastError || 'The mailbox is waiting for the mail server.'}</span>
                <Button size="sm" loading={busy === 'assign'} onClick={assign}>
                  Create it now
                </Button>
              </div>
            ) : null}
          </>
        ) : (
          <p className="tiny" style={{ margin: 0 }}>
            Voicemail and account mail go to <strong>{mailbox.personalEmail || 'your account email'}</strong>. You can
            switch back to a Telno address whenever you like.
          </p>
        )}

        {active ? (
          <div className="stack" style={{ gap: 8 }}>
            <Input
              label="Or use your own email instead"
              type="email"
              value={personal}
              onChange={(event) => setPersonal(event.target.value)}
              placeholder="you@example.com"
              hint="Opt out of the Telno mailbox. The address is kept in case you return."
            />
            <Button
              size="sm"
              variant="ghost"
              loading={busy === 'personal'}
              disabled={!personal.includes('@')}
              onClick={usePersonal}
            >
              Opt out and use my email
            </Button>
          </div>
        ) : (
          <Button size="sm" loading={busy === 'telno'} onClick={useTelno}>
            {mailbox.assigned ? 'Use my Telno address again' : 'Create my Telno address'}
          </Button>
        )}
      </div>
    </Card>
  );
}

export default function Customer() {
  const { user, logout } = useAuth();
  const brand = useBrand();
  const toast = useToast();
  const [tab, setTab] = useState('home');
  const [data, setData] = useState(null);
  const [activity, setActivity] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  // The line's own history: adding or removing forwarding, voicemail or DND is a
  // change the customer should be able to see, including one support made for
  // them. It is a convenience beside the line, so a failure here stays quiet.
  const loadActivity = async () => {
    try {
      const result = await api.get('/me/activity');
      setActivity(result.items || []);
    } catch {
      setActivity([]);
    }
  };

  const load = async () => {
    try {
      setData(await api.get('/me'));
      await loadActivity();
    } catch (err) {
      toast.error('Could not load your account', err.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const saveLine = async (lineId, patch) => {
    setSaving(true);
    try {
      const result = await api.patch(`/me/line/${lineId}`, patch);
      setData((current) => ({
        ...current,
        lines: current.lines.map((line) => (line.id === lineId ? result.line : line)),
      }));
      toast.success(
        'Saved',
        result.scifDisabled
          ? 'Recording is on. SCIF was turned off for this line so calls can be recorded.'
          : 'Your line updates on the switch as soon as a call comes in.'
      );
      loadActivity();
    } catch (err) {
      toast.error('Could not save that', err.message);
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="portal">
        <Loading rows={4} />
      </div>
    );
  }

  const lines = data?.lines || [];
  // The add-on unlock: the entitlement decides, not the presence of an agent
  // row or a tab somebody bookmarked. An unpaid add-on renders the shop window.
  const voiceAgents = (data?.entitlement?.features || []).includes('voice-agents');
  const open = (data?.invoices || []).filter((invoice) => ['open', 'overdue'].includes(invoice.status));
  const owed = open.reduce((total, invoice) => total + invoice.amount_cents, 0);
  // A customer who has not confirmed their details and stated a directory choice
  // sees that step instead of the tabs. It is not a paywall: the line, plan and
  // invoices are already theirs; this is the one question the platform must ask.
  const unconfirmed = !!data?.profile && !data.profile.confirmed;

  return (
    <div className="portal">
      <header className="portal-top">
        <div className="row" style={{ gap: 10, alignItems: 'center', minWidth: 0 }}>
          <BrandMark brand={brand} />
        </div>

        {/* The identity a customer checks first: whose account it is, the
            reference to quote, the number the registry knows, and the login. */}
        <div className="portal-identity">
          <div className="portal-identity-item">
            <span>Account holder</span>
            <strong className="truncate">{data?.user?.name || data?.profile?.name || '—'}</strong>
          </div>
          <div className="portal-identity-item">
            <span>Account number</span>
            <strong className="mono">{data?.user?.accountNumber || '—'}</strong>
          </div>
          <div className="portal-identity-item">
            <span>Registered number</span>
            <strong className="mono">{data?.registeredNumber || '—'}</strong>
          </div>
          <div className="portal-identity-item">
            <span>Email</span>
            <strong className="truncate">{user?.email || '—'}</strong>
          </div>
        </div>
        <div className="row" style={{ gap: 8, alignItems: 'center' }}>
          <Badge tone={data?.entitlement?.active ? 'success' : 'warning'} dot="live">
            {data?.entitlement?.active ? data?.plan?.name || 'Active' : 'Needs attention'}
          </Badge>
          {lines.length ? (
            <Button size="sm" variant="ghost" icon="external" onClick={() => openSoftphoneWindow()}>
              Softphone window
            </Button>
          ) : null}
          <Button size="sm" variant="ghost" icon="logout" onClick={logout}>
            Sign out
          </Button>
        </div>
      </header>

      {unconfirmed ? (
        <main className="portal-body">
          <Card title="Confirm your details" subtitle="One step before your line is set up the way you want it">
            <p className="tiny dim" style={{ marginTop: 0 }}>
              We ask once, then use your answer everywhere. Nothing here is sold or shared, and the public directory
              only ever lists a number you choose to publish.
            </p>
            <ProfileForm profile={data.profile} submitLabel="Confirm and continue" onSaved={() => load()} />
          </Card>
        </main>
      ) : (
        <>
      <nav className="portal-nav" aria-label="Account">
        <div className="portal-nav-group">
          <span className="portal-nav-label">Telephony</span>
          <div className="portal-tabs telephony-tabs">
            {TELEPHONY_TABS.map((item) =>
              item.href ? (
                <a key={item.id} className="portal-tab" href={item.href}>
                  <Icon name={item.icon} size={15} />
                  {item.label}
                </a>
              ) : (
                <button
                  key={item.id}
                  type="button"
                  className={`portal-tab${tab === item.id ? ' on' : ''}`}
                  aria-current={tab === item.id}
                  onClick={() => setTab(item.id)}
                >
                  <Icon name={item.icon} size={15} />
                  {item.label}
                </button>
              )
            )}
          </div>
        </div>

        <div className="portal-nav-group">
          <span className="portal-nav-label">Add-ons</span>
          <div className="portal-tabs">
            {ADDON_TABS.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`portal-tab${tab === item.id ? ' on' : ''}`}
                aria-current={tab === item.id}
                onClick={() => setTab(item.id)}
              >
                <Icon name={item.icon} size={15} />
                {item.label}
                {voiceAgents ? null : <span className="portal-addon">Add-on</span>}
              </button>
            ))}
          </div>
        </div>

        <div className="portal-nav-group">
          <span className="portal-nav-label">Account</span>
          <div className="portal-tabs">
            {ACCOUNT_TABS.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`portal-tab${tab === item.id ? ' on' : ''}`}
                aria-current={tab === item.id}
                onClick={() => setTab(item.id)}
              >
                <Icon name={item.icon} size={15} />
                {item.label}
                {item.id === 'invoices' && open.length ? <span className="portal-dot">{open.length}</span> : null}
              </button>
            ))}
          </div>
        </div>
      </nav>

      <main className="portal-body">
        {tab === 'home' ? (
          <>
            <div className="grid three">
              <Card title="Your plan" subtitle={data?.plan?.tagline || 'Subscription'}>
                <div className="stack">
                  <div className="row" style={{ gap: 8, alignItems: 'baseline' }}>
                    <strong style={{ fontSize: 22 }}>{data?.plan?.name || 'No plan'}</strong>
                    {data?.plan && !data.plan.internal ? <span className="tiny dim">/{data.plan.interval}</span> : null}
                  </div>
                  <div className="tiny dim">
                    {/* A comped plan has no period to be paid through; saying so
                        is truer than "no paid period on file". */}
                    {data?.plan?.internal
                      ? 'Internal plan — fees waived, no invoices'
                      : data?.subscription?.currentPeriodEnd
                        ? `Paid through ${day(data.subscription.currentPeriodEnd)}`
                        : 'No paid period on file'}
                    {!data?.plan?.internal && data?.subscription?.cancelAtPeriodEnd ? ' · cancels at period end' : ''}
                  </div>
                  <Badge tone={data?.entitlement?.active ? 'success' : 'warning'}>
                    {data?.entitlement?.reason || 'unknown'}
                  </Badge>
                </div>
              </Card>

              <Card title="Calls this month" subtitle="Unlimited calling, so nothing to count">
                <div className="tiny dim">
                  {(data?.plan?.minutesUnlimited || !data?.plan) && 'Unlimited minutes'}
                </div>
              </Card>

              <Card
                title="Balance"
                subtitle={open.length ? `${open.length} invoice${open.length === 1 ? '' : 's'} outstanding` : 'Nothing due'}
              >
                <div className="stack">
                  <strong style={{ fontSize: 22 }}>{money(owed, data?.payments?.currency)}</strong>
                  {open.length ? (
                    <Button size="sm" variant="primary" onClick={() => setTab('invoices')}>
                      Settle it
                    </Button>
                  ) : (
                    <span className="tiny dim">All paid up.</span>
                  )}
                </div>
              </Card>
            </div>

            {lines.length ? (
              lines.map((line) => (
                <Card
                  key={line.id}
                  title={line.displayName || `Line ${line.extension}`}
                  subtitle={
                    line.numbers?.length
                      ? `${line.numbers.map((entry) => entry.display).join(' · ')} · extension ${line.extension}`
                      : line.number
                        ? `${line.number} · extension ${line.extension}`
                        : `Extension ${line.extension}`
                  }
                  actions={
                    <Badge tone={line.enabled && !line.suspendedByBilling ? 'success' : 'warning'}>
                      {line.suspendedByBilling ? 'Suspended for billing' : line.enabled ? 'Live' : 'Off'}
                    </Badge>
                  }
                >
                  <div className="grid three">
                    <Input
                      label="What to call this line"
                      defaultValue={line.displayName}
                      onBlur={(event) => saveLine(line.id, { displayName: event.target.value })}
                    />
                    <Input
                      label="Forward calls to"
                      defaultValue={line.forwardTo}
                      placeholder="102 or +1 413 555 0123"
                      maxLength={32}
                      hint="An extension, or any phone number — save by leaving the field."
                      onBlur={(event) => saveLine(line.id, { forwardTo: event.target.value })}
                    />
                    <div className="stack" style={{ gap: 10 }}>
                      <Switch
                        checked={line.voicemail}
                        label="Voicemail"
                        onChange={(checked) => saveLine(line.id, { voicemail: checked })}
                      />
                      <Switch
                        checked={line.dnd}
                        label="Do not disturb"
                        onChange={(checked) => saveLine(line.id, { dnd: checked })}
                      />
                      <Switch
                        checked={line.recordCalls}
                        label="Record calls"
                        onChange={(checked) => saveLine(line.id, { recordCalls: checked })}
                      />
                    </div>
                  </div>
                  <div className="row wrap" style={{ gap: 10, marginTop: 12 }}>
                    <Button size="sm" variant="primary" icon="phone" onClick={() => setTab('softphone')}>
                      Open the softphone
                    </Button>
                    <span className="tiny dim">
                      Encrypted (DTLS-SRTP). Your SIP secret is only ever sent to this browser session.
                    </span>
                  </div>
                </Card>
              ))
            ) : (
              <Card title="Your line" subtitle="Nothing assigned yet">
                <Empty icon="phone" title="No line on this account">
                  Your number is provisioned by the platform. Contact support and it will appear here, ready to take
                  calls and to register the softphone.
                </Empty>
              </Card>
            )}

            {activity.length ? (
              <Card
                title="Recent line changes"
                subtitle="Forwarding, voicemail, do-not-disturb and recording changes on your lines"
              >
                <div className="stack" style={{ gap: 8 }}>
                  {activity.map((item) => (
                    <div
                      key={item.id}
                      className="row wrap"
                      style={{ gap: 10, justifyContent: 'space-between', alignItems: 'baseline' }}
                    >
                      <span className="tiny">
                        {item.text} <span className="dim">· extension {item.extension}</span>
                      </span>
                      <span className="tiny dim">
                        {item.actor === 'you' ? 'You' : 'Support'} · {relativeTime(item.at)}
                      </span>
                    </div>
                  ))}
                </div>
              </Card>
            ) : null}
          </>
        ) : null}

        {tab === 'calls' ? <CallsTab /> : null}
        {tab === 'recordings' ? <RecordingsTab /> : null}

        {tab === 'extensions' ? (
          <ExtensionsTab
            lines={lines}
            onChanged={() => load()}
            canBuy={(data?.user?.kind || 'staff') === 'customer'}
          />
        ) : null}

        {tab === 'trunks' ? <TrunksTab /> : null}

        {tab === 'routing' ? <RoutingTab /> : null}

        {tab === 'messages' ? <MessagesTab /> : null}

        {tab === 'voicemail' ? <VoicemailTab /> : null}

        {tab === 'fax' ? <FaxTab /> : null}

        {tab === 'agents' ? (
          voiceAgents ? (
            <AgentsTab />
          ) : (
            <VoiceAgentsAddon
              plans={(data?.addonPlans || []).filter((plan) =>
                (plan.features || []).some((feature) => feature.key === 'voice-agents')
              )}
              subscribeUrl={data?.subscribeUrl || '/subscribe'}
            />
          )
        ) : null}

        {tab === 'templates' ? (
          <TemplatesTab
            templates={data?.templates || []}
            numbers={data?.numbers || []}
            payments={data?.payments}
            subscribeUrl={data?.subscribeUrl || '/subscribe'}
            onUsed={() => {
              setTab('agents');
              load();
            }}
          />
        ) : null}

        {tab === 'invoices' ? (
          <>
          <Card title="Invoices" subtitle="Everything addressed to your account">
            {data?.invoices?.length ? (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Invoice</th>
                      <th>Period</th>
                      <th>Due</th>
                      <th>Amount</th>
                      <th>Status</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {data.invoices.map((invoice) => (
                      <Fragment key={invoice.id}>
                      <tr>
                        <td className="mono">{invoice.number}</td>
                        <td className="tiny dim">
                          {day(invoice.periodStart)} → {day(invoice.periodEnd)}
                        </td>
                        <td className="tiny dim">{day(invoice.dueAt)}</td>
                        <td>{money(invoice.amountCents, invoice.currency)}</td>
                        <td>
                          <Badge
                            tone={
                              invoice.status === 'paid'
                                ? 'success'
                                : invoice.status === 'overdue'
                                  ? 'danger'
                                  : invoice.status === 'open'
                                    ? 'warning'
                                    : 'neutral'
                            }
                          >
                            {invoice.status}
                          </Badge>
                        </td>
                        <td className="right">
                          {invoice.payUrl ? (
                            <a className="btn primary sm" href={invoice.payUrl}>
                              Pay now
                            </a>
                          ) : invoice.paidAt ? (
                            <span className="tiny dim">Paid {relativeTime(invoice.paidAt)}</span>
                          ) : null}
                        </td>
                      </tr>
                      {invoice.items?.length ? (
                        <tr>
                          <td colSpan={6} style={{ paddingTop: 0 }}>
                            <div className="stack" style={{ gap: 4 }}>
                              {invoice.items.map((item) => (
                                <div key={item.id} className="row" style={{ gap: 10, justifyContent: 'space-between' }}>
                                  <span className="tiny dim">{item.description}</span>
                                  {/* A plan the card subscription already paid is on the
                                      bill but is not owed again. */}
                                  <span
                                    className="tiny mono"
                                    style={item.settledBy === 'subscription' ? { opacity: 0.65 } : undefined}
                                  >
                                    {item.settledBy === 'subscription'
                                      ? 'Included'
                                      : money(item.amountCents, invoice.currency)}
                                  </span>
                                </div>
                              ))}
                            </div>
                          </td>
                        </tr>
                      ) : null}
                      </Fragment>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <Empty icon="card" title="No invoices yet">
                Your invoices appear here as soon as the first billing period closes.
              </Empty>
            )}
          </Card>

          {data?.topups?.length ? (
            <Card title="Extra texts" subtitle="Bundles bought on top of a line's monthly allowance">
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Number</th>
                      <th>Month</th>
                      <th className="align-right">Texts</th>
                      <th className="align-right">Paid</th>
                      <th>Invoice</th>
                      <th>Bought</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.topups.map((topup) => (
                      <tr key={topup.id}>
                        <td className="tiny mono nowrap">{topup.number || '—'}</td>
                        <td className="tiny dim">{topup.period}</td>
                        <td className="align-right tiny mono">+{topup.messages.toLocaleString()}</td>
                        <td className="align-right tiny mono">{money(topup.priceCents, topup.currency)}</td>
                        <td className="tiny mono">{topup.invoiceNo || '—'}</td>
                        <td className="tiny dim">{day(topup.createdAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="tiny dim" style={{ margin: '10px 0 0' }}>
                Each bundle raises that line's allowance until the meter resets on the 1st. The charge is prorated to
                the days left in the month and appears as its own line on the invoice named here.
              </p>
            </Card>
          ) : null}
          </>
        ) : null}

        {tab === 'plan' ? (
          <>
            <Card
              title="Your subscription"
              subtitle={
                data?.plan
                  ? data.plan.internal
                    ? 'Internal plan — no charge'
                    : `${money(data?.plan?.priceCents, data?.plan?.currency)} per ${data?.plan?.interval}`
                  : 'No plan'
              }
            >
              <div className="stack">
                <div className="row wrap" style={{ gap: 6 }}>
                  {(data?.entitlement?.features || []).map((key) => (
                    <span key={key} className="badge neutral">
                      {String(key).replace(/-/g, ' ')}
                    </span>
                  ))}
                </div>
                <p className="tiny dim" style={{ margin: 0 }}>
                  {data?.plan?.internal ? (
                    'Internal plan: every feature, fees waived, no invoices. It does not expire and is never billed.'
                  ) : (
                    <>
                      {data?.subscription?.currentPeriodEnd
                        ? `Renews or ends on ${day(data.subscription.currentPeriodEnd)}.`
                        : 'No paid period on file.'}{' '}
                      Changing plan runs through Stripe checkout again, on the same email and password.
                    </>
                  )}
                </p>
                <div className="row" style={{ gap: 8 }}>
                  <Link className="btn sm" to="/subscribe">
                    Compare plans
                  </Link>
                  {data?.plan?.internal ? null : (
                    <Link className="btn ghost sm" to="/subscribe">
                      Change plan
                    </Link>
                  )}
                </div>
              </div>
            </Card>

            <Card
              title="Add-ons"
              subtitle={
                data?.plan?.name
                  ? `Capability ${data.plan.name} does not include`
                  : 'Capability sold on top of a plan'
              }
            >
              {data?.addonPlans?.length ? (
                <div className="stack" style={{ gap: 8 }}>
                  {data.addonPlans.map((plan) => (
                    <div
                      key={plan.id}
                      className="row wrap"
                      style={{
                        gap: 12,
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        padding: '10px 12px',
                        border: '1px solid var(--border)',
                        borderRadius: 10,
                      }}
                    >
                      <div>
                        <strong>{plan.name}</strong>
                        <div className="tiny dim">{plan.tagline}</div>
                      </div>
                      <div className="row" style={{ gap: 12, alignItems: 'center' }}>
                        <span className="mono">
                          {money(plan.priceCents, plan.currency)}/{plan.interval}
                        </span>
                        <a
                          className="btn primary sm"
                          href={`${data?.subscribeUrl || '/subscribe'}?plan=${encodeURIComponent(plan.slug)}`}
                        >
                          Add it
                        </a>
                      </div>
                    </div>
                  ))}
                  <span className="tiny dim">
                    Billed with your subscription. An add-on can be cancelled without changing your plan.
                  </span>
                </div>
              ) : (
                <p className="tiny dim" style={{ margin: 0 }}>
                  Nothing to add: your plan already includes every capability on sale.
                </p>
              )}
            </Card>

            <Card title="Data" subtitle="What this platform keeps about your line">
              <ul className="site-list">
                <li>Call detail records for your own numbers, kept for billing disputes.</li>
                <li>Voicemail audio and, when your plan includes it, call recordings.</li>
                <li>Your plan, invoices and payment references from Stripe.</li>
                <li>Nothing is sold or shared; the directory only lists numbers you submit.</li>
              </ul>
            </Card>
          </>
        ) : null}

        {tab === 'details' ? (
          <>
            <Card title="Your details" subtitle="What the platform and the public directory know about you">
              <ProfileForm profile={data.profile} submitLabel="Save changes" onSaved={() => load()} />
            </Card>
            <MailboxCard mailbox={data.mailbox} onChanged={() => load()} />
            <Card title="Directory" subtitle="Whether your number can be looked up">
              <div className="stack">
                <Badge tone={data.profile?.directoryOptIn ? 'success' : 'neutral'}>
                  {data.profile?.directoryOptIn ? 'Listed' : 'Private'}
                </Badge>
                <p className="tiny dim" style={{ margin: 0 }}>
                  {data.profile?.directoryOptIn
                    ? 'Your number and the name above appear in the public directory and can be looked up by anyone.'
                    : 'Your number is hidden from the directory: a lookup returns nothing. Choose "List my number" above to publish it.'}
                </p>
                {(data.profile?.numbers || []).length ? (
                  <div className="stack" style={{ gap: 4 }}>
                    {data.profile.numbers.map((number) => (
                      <div key={number.id} className="row" style={{ gap: 10, justifyContent: 'space-between' }}>
                        <span className="tiny mono">{number.display}</span>
                        <span className="tiny dim">{number.listed ? 'listed' : number.visibility}</span>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            </Card>
          </>
        ) : null}

        {tab === 'softphone' ? (
          <Card
            title="Softphone"
            subtitle="Register this browser as your own line"
            actions={
              lines.length ? (
                <Button size="sm" variant="ghost" icon="external" onClick={() => openSoftphoneWindow()}>
                  Pop out
                </Button>
              ) : null
            }
          >
            {lines.length ? (
              <Softphone />
            ) : (
              <Empty icon="phone" title="No line to register">
                Once a number is assigned to your account, the softphone registers here.
              </Empty>
            )}
          </Card>
        ) : null}
      </main>
        </>
      )}
    </div>
  );
}
