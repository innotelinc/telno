import { useEffect, useState } from 'react';
import { api } from './api.js';
import { Icon, Badge, Button, useToast } from './ui.jsx';
import { Link } from './router.jsx';
import { useAuth } from './auth.jsx';
import { openSoftphoneWindow } from './softphoneWindow.js';
import { BrandMark, useBrand } from './brand.jsx';
import { productName } from './product.js';

const GROUPS = [
  {
    label: 'Telephony',
    items: [
      // Shown only while the switch has no line: after that, Extensions is where
      // a line is created and this would be a permanently empty step.
      { path: '/setup', label: 'Get started', icon: 'sparkle', firstRun: true },
      { path: '/', label: 'Dashboard', icon: 'dashboard' },
      { path: '/softphone', label: 'Softphone', icon: 'phone' },
      // Calls, voicemail, fax and messages are one managed inbox. Their old
      // routes still work, but the sidebar has one door instead of four.
      { path: '/communications', label: 'Communications', icon: 'inbox' },
      { path: '/recordings', label: 'Recordings', icon: 'mic' },
      { path: '/extensions', label: 'Extensions', icon: 'users' },
      { path: '/trunks', label: 'Trunks', icon: 'server' },
      { path: '/ivr', label: 'Call routing', icon: 'branch' },
    ],
  },
  {
    // The voice products are one section. An interview is a voice agent at
    // work and a campaign is one dialling out, so the reports and the agents
    // that produce them sit here rather than under Operations.
    label: 'Voice & automation',
    items: [
      { path: '/voice', label: 'Voice agents', icon: 'wave' },
      { path: '/templates', label: 'Templates', icon: 'sparkle' },
      { path: '/interviews/agents', label: 'Interview agents', icon: 'mic' },
      { path: '/interviews', label: 'Interviews', icon: 'check' },
      { path: '/ai-numbers', label: 'AI Numbers', icon: 'numbers' },
      { path: '/marketing', label: 'Marketing', icon: 'megaphone' },
      { path: '/workflows', label: 'Workflows', icon: 'flow' },
      { path: '/agent-requests', label: 'Agent requests', icon: 'inbox' },
    ],
  },
  {
    label: 'Registry',
    items: [
      { path: '/numbers', label: 'Numbers', icon: 'numbers' },
      // The carrier is where the DIDs live: credentials, the numbers it bills
      // us for, and the pool a released line returns to.
      { path: '/carriers', label: 'Carriers', icon: 'server' },
      { path: '/directory', label: 'Moderation', icon: 'inbox', badge: 'pending' },
    ],
  },
  {
    label: 'Business',
    items: [
      // The operator's customer panel: one identity with its plan, lines, bills,
      // calls and tickets joined. Staff only — a customer has their own portal.
      { path: '/customers', label: 'Customers', icon: 'users' },
      { path: '/mailboxes', label: 'Mailboxes', icon: 'message' },
      { path: '/billing', label: 'Billing', icon: 'card' },
      { path: '/plans', label: 'Plans', icon: 'tag' },
      { path: '/pricing', label: 'Pricing', icon: 'card' },
      { path: '/estate', label: 'Estate', icon: 'building' },
    ],
  },
  {
    label: 'Operations',
    items: [
      { path: '/health', label: 'Health', icon: 'pulse' },
      // The switch's own CLI. Kept beside Health because it is the second
      // question after "is it up": what does it think is happening.
      { path: '/system', label: 'System console', icon: 'terminal' },
      { path: '/operations', label: 'Operations', icon: 'terminal' },
      { path: '/systems', label: 'Connected systems', icon: 'globe' },
      // OnTrak is the family's operations console: the portal's own account
      // table and the evidence ledger, read and written from here.
      { path: '/ontrak', label: 'OnTrak', icon: 'shield' },
      { path: '/settings', label: 'Settings', icon: 'settings' },
      // Where the password a fresh install generated can be retired. Kept out of
      // the groups above because it is about the person signed in, not the
      // platform they are signed in to.
      { path: '/account', label: 'Account', icon: 'lock' },
    ],
  },
];

const MOBILE = [
  { path: '/', label: 'Home', icon: 'dashboard' },
  { path: '/softphone', label: 'Dial', icon: 'phone' },
  { path: '/communications', label: 'Inbox', icon: 'inbox' },
  { path: '/numbers', label: 'Numbers', icon: 'numbers' },
  { path: '/customers', label: 'Customers', icon: 'users' },
  { path: '/operations', label: 'Ops', icon: 'terminal' },
];

export default function Shell({ path, title, subtitle, children }) {
  const { user, logout } = useAuth();
  const brand = useBrand();
  const toast = useToast();
  const [health, setHealth] = useState(null);
  const [pending, setPending] = useState(0);

  useEffect(() => {
    let canceled = false;
    const load = async () => {
      try {
        const data = await api.get('/system/status');
        if (!canceled) {
          setHealth(data);
          setPending(data.counts?.pending || 0);
        }
      } catch {
        if (!canceled) setHealth(null);
      }
    };
    load();
    const timer = setInterval(load, 30000);
    return () => {
      canceled = true;
      clearInterval(timer);
    };
  }, [path]);

  const telephony = health?.telephony;
  // No line means nothing on the platform can ring; say so on every page rather
  // than leaving an operator to work out why the dashboard is empty.
  const needsSetup = health?.counts?.extensions === 0 && path !== '/setup';
  const connected = telephony?.connected && !telephony?.simulated;
  const statusLabel = connected ? 'Switch connected' : telephony?.simulated ? 'Simulated switch' : 'Switch offline';
  const statusTone = connected ? 'live' : telephony?.simulated ? 'warn' : 'down';

  return (
    <div className="shell">
      <a className="skip-link" href="#main">
        Skip to content
      </a>

      <div className="brand">
        <span className="brand-mark" aria-hidden="true">
          <Icon name="phone" size={15} />
        </span>
        <BrandMark brand={brand} size={22} />
        <span className="brand-sub">{productName()?.name || 'v1.0'}</span>
      </div>

      <header className="topbar">
        <div className="topbar-title">
          <span className="truncate">{title}</span>
          <small className="dim">{subtitle}</small>
        </div>

        <span
          className="badge neutral"
          title={telephony?.error ? `AMI: ${telephony.error}` : statusLabel}
          style={{ marginRight: 2 }}
        >
          <span className={`dot ${statusTone}`} />
          <span className="nowrap" style={{ display: 'none' }}>
            {statusLabel}
          </span>
          <span className="nowrap">{telephony?.simulated ? 'Simulated' : connected ? 'Live' : 'Offline'}</span>
        </span>

        <div className="row" style={{ gap: 8 }}>
          <Button
            variant="ghost"
            size="icon"
            aria-label="Open the softphone in its own window"
            title="Open the softphone in its own window — it stays registered while you work"
            onClick={async () => {
              const result = await openSoftphoneWindow();
              if (result.blocked) toast.error('The window was blocked', 'Allow popups for this site, then try again');
              else if (result.focused) toast.success('Softphone window is already open');
              else toast.success('Softphone opened in its own window', 'It stays registered while you browse');
            }}
          >
            <Icon name="phone" />
          </Button>
          <span className="tiny dim nowrap" style={{ maxWidth: 130, overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {user?.email}
          </span>
          <Button variant="ghost" size="icon" onClick={logout} aria-label="Sign out" title="Sign out">
            <Icon name="logout" />
          </Button>
        </div>
      </header>

      <nav className="sidebar" aria-label="Sections">
        {GROUPS.map((group) => (
          <div className="nav-group" key={group.label}>
            <span className="nav-label">{group.label}</span>
            {group.items
              .filter((item) => !item.firstRun || needsSetup)
              .map((item) =>
                item.external ? (
                  <a key={item.path} href={item.path} className="nav-item">
                    <Icon name={item.icon} size={15} />
                    <span>{item.label}</span>
                    <Icon name="external" size={12} className="right dim" />
                  </a>
                ) : (
              <Link
                key={item.path}
                to={item.path}
                className="nav-item"
                aria-current={path === item.path ? 'page' : undefined}
              >
                <Icon name={item.icon} size={15} />
                <span>{item.label}</span>
                {item.badge === 'pending' && pending > 0 ? <span className="nav-badge">{pending}</span> : null}
              </Link>
                ),
            )}
          </div>
        ))}

        <div className="sidebar-footer">
          <a
            className="nav-item"
            href={`/d/${health?.catalog?.canonical || 'telno.directory'}`}
            target="_blank"
            rel="noreferrer"
          >
            <Icon name="globe" size={15} />
            <span>Public directory</span>
            <Icon name="external" size={12} className="right dim" />
          </a>
          <div className="status-line">
            <span className={`dot ${statusTone}`} />
            <span>{statusLabel}</span>
          </div>
        </div>
      </nav>

      <main className="main" id="main" tabIndex={-1}>
        {/* Billing is the one screen whose invoice table is wider than the
            house container: nine columns plus six actions per row. Give that
            table the window it needs instead of hiding the last buttons
            behind a horizontal scroll. */}
        <div className={`container${path === '/billing' ? ' container--wide' : ''}`}>
          {needsSetup ? (
            <Link to="/setup" className="setup-banner">
              <Icon name="sparkle" size={15} />
              <span>
                <strong>This switch has no line yet.</strong> Create one to place or receive your first call.
              </span>
              <span className="btn primary sm">Get started</span>
            </Link>
          ) : null}
          {children}
        </div>
      </main>

      <nav className="bottom-nav" aria-label="Primary">
        {MOBILE.map((item) => (
          <Link key={item.path} to={item.path} aria-current={path === item.path ? 'page' : undefined}>
            <Icon name={item.icon} size={19} />
            <span>{item.label}</span>
          </Link>
        ))}
      </nav>
    </div>
  );
}
