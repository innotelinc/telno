import { ToastProvider, Loading } from './ui.jsx';
import { AuthProvider, useAuth } from './auth.jsx';
import { navigate, useLocation } from './router.jsx';
import Shell from './Shell.jsx';
import Login from './pages/Login.jsx';
import Dashboard from './pages/Dashboard.jsx';
import Numbers from './pages/Numbers.jsx';
import Communications from './pages/Communications.jsx';
import Extensions from './pages/Extensions.jsx';
import Trunks from './pages/Trunks.jsx';
import Ivr from './pages/Ivr.jsx';
import Moderation from './pages/Moderation.jsx';
import Voice from './pages/Voice.jsx';
import Templates from './pages/Templates.jsx';
import AiNumbers from './pages/AiNumbers.jsx';
import Workflows from './pages/Workflows.jsx';
import Billing from './pages/Billing.jsx';
import Estate from './pages/Estate.jsx';
import Health from './pages/Health.jsx';
import System from './pages/System.jsx';
import Operations from './pages/Operations.jsx';
import Interviews from './pages/Interviews.jsx';
import InterviewAgents from './pages/InterviewAgents.jsx';
import AgentRequests from './pages/AgentRequests.jsx';
import Carriers from './pages/Carriers.jsx';
import Settings from './pages/Settings.jsx';
import Account from './pages/Account.jsx';
import Systems from './pages/Systems.jsx';
import Ontrak from './pages/Ontrak.jsx';
import Softphone from './pages/Softphone.jsx';
import Marketing from './pages/Marketing.jsx';
import Plans from './pages/Plans.jsx';
import Pricing from './pages/Pricing.jsx';
import Subscribe from './pages/Subscribe.jsx';
import Site from './pages/Site.jsx';
import PublicDirectory from './pages/PublicDirectory.jsx';
import Customer from './pages/Customer.jsx';
import Customers from './pages/Customers.jsx';
import Mailboxes from './pages/Mailboxes.jsx';
import Setup, { useSetupStatus } from './pages/Setup.jsx';
import Onboarding from './pages/Onboarding.jsx';
import Recordings from './pages/Recordings.jsx';
import { productName } from './product.js';
import { isNativeApp, isNativeShell } from './native.js';

const PAGES = [
  { path: '/', title: 'Dashboard', subtitle: 'Platform and registry at a glance', Component: Dashboard },
  { path: '/setup', title: 'Get started', subtitle: 'The line, number and registration a fresh install needs', Component: Setup },
  { path: '/communications', title: 'Communications', subtitle: 'Calls, voicemail, fax and messages in one inbox', Component: Communications },
  // Old deep links stay valid after the merge. The workspace reads the path
  // and opens the matching tab, so a bookmark never lands on a 404.
  { path: '/calls', title: 'Communications', subtitle: 'Call history', Component: Communications },
  { path: '/voicemail', title: 'Communications', subtitle: 'Voicemail', Component: Communications },
  { path: '/fax', title: 'Communications', subtitle: 'Fax', Component: Communications },
  { path: '/messages', title: 'Communications', subtitle: 'Messages', Component: Communications },
  { path: '/recordings', title: 'Recordings', subtitle: 'Recorded calls with audio playback, newest first', Component: Recordings },
  { path: '/softphone', title: 'Softphone', subtitle: 'Encrypted audio and video in the browser', Component: Softphone },
  { path: '/extensions', title: 'Extensions', subtitle: 'Devices and voicemail boxes', Component: Extensions },
  { path: '/trunks', title: 'Trunks', subtitle: 'Carrier and SIP connectivity', Component: Trunks },
  { path: '/ivr', title: 'Call routing', subtitle: 'Menus, inbound DIDs and destinations', Component: Ivr },
  { path: '/voice', title: 'Voice agents', subtitle: 'Personas that answer and place calls', Component: Voice },
  { path: '/templates', title: 'Templates', subtitle: 'Pre-built voice agent templates sold as add-ons', Component: Templates },
  { path: '/ai-numbers', title: 'AI Numbers', subtitle: 'Numbers assigned to an AI agent, with texting and MCP tools', Component: AiNumbers },
  { path: '/marketing', title: 'Marketing', subtitle: 'Outbound campaigns with graded reports', Component: Marketing },
  { path: '/workflows', title: 'Workflows', subtitle: 'Triggered automation with recorded runs', Component: Workflows },
  { path: '/numbers', title: 'Number registry', subtitle: 'One canonical row per E.164 number', Component: Numbers },
  { path: '/directory', title: 'Moderation', subtitle: 'Submitted listings awaiting review', Component: Moderation },
  { path: '/customers', title: 'Customers', subtitle: 'One record per customer: plan, lines, bills, calls and what is waiting on us', Component: Customers },
  { path: '/mailboxes', title: 'Mailboxes', subtitle: 'One Telno email per customer, named after their number', Component: Mailboxes },
  { path: '/billing', title: 'Billing', subtitle: 'Invoices grouped by currency', Component: Billing },
  { path: '/plans', title: 'Plans and subscriptions', subtitle: 'What the subscribe page sells and who is paying', Component: Plans },
  { path: '/pricing', title: 'Pricing', subtitle: 'The price book: plan prices, features and number rent', Component: Pricing },
  { path: '/estate', title: 'Estate', subtitle: 'Sites and the equipment installed at them', Component: Estate },
  { path: '/health', title: 'Health', subtitle: 'Live probes across the container', Component: Health },
  { path: '/system', title: 'System console', subtitle: "Asterisk's own CLI on the live switch", Component: System },
  { path: '/operations', title: 'Operations', subtitle: 'Incidents, changes and provisioning', Component: Operations },
  { path: '/interviews', title: 'Interviews', subtitle: 'Graded mock interviews, with score, evidence and transcript', Component: Interviews },
  { path: '/interviews/agents', title: 'Interview agents', subtitle: 'A described interview, a real number and a Dograh agent that answers it', Component: InterviewAgents },
  { path: '/agent-requests', title: 'Agent requests', subtitle: 'Messages, callbacks, appointments and handoffs the voice agent filed', Component: AgentRequests },
  { path: '/carriers', title: 'Carriers', subtitle: 'Carrier endpoints, purchased numbers and the pool they return to', Component: Carriers },
  { path: '/systems', title: 'Connected systems', subtitle: 'The consoles this platform sits beside', Component: Systems },
  { path: '/ontrak', title: 'OnTrak', subtitle: 'The portal, its account table and the evidence its writes leave behind', Component: Ontrak },
  { path: '/settings', title: 'Settings', subtitle: 'Domains, API keys and telephony', Component: Settings },
  { path: '/account', title: 'Account', subtitle: 'Your password and the credential this install started with', Component: Account },
];

function Router() {
  const { pathname, search } = useLocation();
  const { status, user, reason, onboarding } = useAuth();
  // My Telno is the customer door even for a staff session: opening it should
  // show the product a paying customer gets, not the switch behind it. Staff
  // keep the operator console on its own hostname.
  const product = productName();
  const customerHost = product?.host === 'my.telno.services';
  // The doors the edge signs you in at. They are never a shop window: a visitor
  // who is not recognised there is sent to the edge's sign-in, not to the site —
  // which is what made "Customer login" bounce back to the landing page.
  const edgeHost = ['my.telno.services', 'one.telno.services', 'estate.telno.services'].includes(product?.host);
  // Estate is the physical side of the same platform. Its front door should be
  // the estate itself, not a dashboard about a switch the visitor did not open
  // this hostname to manage. Every other route stays reachable from the shell.
  const estateHost = product?.host === 'estate.telno.services';
  // Whether this install still has no line at all: the one thing that makes the
  // console empty rather than busy, and the reason a first run starts on setup.
  const setup = useSetupStatus(status === 'ready' && (user?.kind || 'staff') !== 'customer');

  // Public directory: /d/<host> and /lookup?number=...
  if (pathname.startsWith('/d/') || pathname === '/lookup') {
    return <PublicDirectory host={decodeURIComponent(pathname.replace('/d/', ''))} search={search} />;
  }

  // The shop window. Public on purpose: a stranger has to be able to reach it,
  // and an unpaid customer is sent here rather than to a login form.
  if (pathname === '/welcome') {
    return <Site />;
  }
  if (pathname === '/subscribe') {
    return <Subscribe user={user} locked={status === 'unpaid' ? reason : null} />;
  }

  // The first login comes before the plans, and before the console: terms,
  // details, address, phone and a line, in that order. The server refuses every
  // other route until then, so this is the door rather than a greeting — and a
  // subscriber whose payment has not settled can still walk through it.
  if (onboarding?.required) {
    return <Onboarding />;
  }

  // A valid session without a paid subscription gets the plans, not the console.
  if (status === 'unpaid') {
    return <Subscribe user={user} locked={reason} />;
  }

  if (pathname === '/login') {
    if (status === 'ready') {
      navigate('/', { replace: true });
      return null;
    }
    return <Login />;
  }

  if (status === 'loading') {
    return (
      <div style={{ display: 'grid', placeItems: 'center', minHeight: '100dvh' }}>
        <Loading rows={2} />
      </div>
    );
  }

  if (status === 'anon') {
    // A visitor who is not signed in lands on the site, not on a login form:
    // the console is a paid product and the site is how somebody buys it.
    // The native app and the SSO doors are the exceptions: they exist to sign
    // somebody in, so an unrecognised visitor goes to the sign-in, never the shop
    // window. On an edge host the sign-in screen asks the proxy and, when it
    // answers 202, comes straight back to the console.
    if (pathname === '/' && !isNativeApp() && !isNativeShell() && !edgeHost) return <Site />;
    navigate('/login', { replace: true });
    return <Login />;
  }

  // The softphone's own window: one document, one registration, no console
  // around it — so it keeps the line while the console is navigated.
  if (pathname === '/softphone' && new URLSearchParams(search).get('window') === '1') {
    return (
      <div className="popout">
        <Softphone />
      </div>
    );
  }

  // A subscriber gets the customer portal, not the operator's console: their
  // own line, plan and invoices, and no way through to the switch.
  if (user?.kind === 'customer' || customerHost) {
    return <Customer />;
  }

  // A switch with no line cannot place a call, so the dashboard is the wrong
  // place to land first. Only the dashboard redirects: Settings and Numbers are
  // needed to finish setting up, so they stay reachable.
  if (setup?.needed && pathname === '/') {
    navigate('/setup', { replace: true });
    return null;
  }

  if (estateHost && pathname === '/') {
    navigate('/estate', { replace: true });
    return null;
  }

  const route = PAGES.find((page) => page.path === pathname);
  // A number's holder links to their record as /customers/<account id>. The
  // panel is one page, so the id is handed to it rather than being a route of
  // its own — otherwise that link lands on "That page does not exist".
  const customerId =
    !route && pathname.startsWith('/customers/')
      ? decodeURIComponent(pathname.slice('/customers/'.length))
      : '';
  if (!route && !customerId) {
    return (
      <Shell path={pathname} title="Not found" subtitle={pathname}>
        <div className="card">
          <div className="empty">
            <strong>That page does not exist</strong>
            <a className="btn primary sm" href="/">
              Back to the dashboard
            </a>
          </div>
        </div>
      </Shell>
    );
  }

  const page = route || PAGES.find((entry) => entry.path === '/customers');

  // The four communications deep links all belong to one sidebar entry.
  const shellPath = ['/calls', '/voicemail', '/fax', '/messages'].includes(pathname)
    ? '/communications'
    : pathname;

  return (
    // The sidebar highlights Customers while a single record is open: the
    // record is part of that page, not a section of its own.
    <Shell path={customerId ? '/customers' : shellPath} title={page.title} subtitle={page.subtitle}>
      {customerId ? <Customers customerId={customerId} /> : <page.Component />}
    </Shell>
  );
}

export default function App() {
  return (
    <ToastProvider>
      <AuthProvider>
        <Router />
      </AuthProvider>
    </ToastProvider>
  );
}
