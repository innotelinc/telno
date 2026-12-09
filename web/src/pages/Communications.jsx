import { useEffect, useState } from 'react';
import { navigate, useLocation } from '../router.jsx';
import { PageHeader, Tabs } from '../ui.jsx';
import Calls from './Calls.jsx';
import Voicemail from './Voicemail.jsx';
import Fax from './Fax.jsx';
import Messages from './Messages.jsx';

/**
 * One customer conversation has four shapes: a call, a voicemail, a fax and a
 * message. They were four sidebar entries, four pages and four mental models.
 * This workspace puts them behind one tab strip while leaving each existing
 * screen (and its deep link) intact.
 */

const TABS = [
  { value: 'calls', label: 'Calls', icon: 'calls' },
  { value: 'voicemail', label: 'Voicemail', icon: 'voicemail' },
  { value: 'fax', label: 'Fax', icon: 'printer' },
  { value: 'messages', label: 'Messages', icon: 'message' },
];

// Deep links that existed before the merge. Keeping them means a bookmark, a
// dashboard card or a link from another console does not turn into a 404.
const LEGACY = {
  '/calls': 'calls',
  '/voicemail': 'voicemail',
  '/fax': 'fax',
  '/messages': 'messages',
};

const valid = (value) => TABS.some((tab) => tab.value === value);

export default function Communications() {
  const { pathname, search } = useLocation();
  const requested = new URLSearchParams(search).get('tab') || LEGACY[pathname] || 'calls';
  const [tab, setTab] = useState(valid(requested) ? requested : 'calls');

  useEffect(() => {
    if (valid(requested)) setTab(requested);
  }, [requested]);

  const select = (next) => {
    setTab(next);
    // The tab is part of the address so an operator can send a colleague
    // straight to the fax or the voicemail they are discussing.
    navigate(`/communications?tab=${next}`, { replace: true });
  };

  return (
    <>
      <PageHeader
        title="Communications"
        subtitle="Calls, voicemail, fax and messages — one inbox for every conversation"
        actions={<Tabs tabs={TABS} value={tab} onChange={select} className="comms-tabs" label="Communication type" />}
      />

      {/* The tabs above are the control; this is the panel they control. */}
      <div role="tabpanel" aria-label={TABS.find((entry) => entry.value === tab)?.label || 'Communications'}>
        {tab === 'calls' ? <Calls embedded /> : null}
        {tab === 'voicemail' ? <Voicemail embedded /> : null}
        {tab === 'fax' ? <Fax embedded /> : null}
        {tab === 'messages' ? <Messages embedded /> : null}
      </div>
    </>
  );
}
