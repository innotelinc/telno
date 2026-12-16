import { Tabs } from './ui.jsx';
import { navigate } from './router.jsx';

/**
 * One strip for the whole voice and automation section.
 *
 * A voice agent, the interview agent built from it, the reports its calls
 * produce and the campaign that dials them were separate pages in separate
 * sidebar groups, so a workflow listed on one screen belonged to no page on
 * another. The strip makes the four screens one section: every page shows the
 * same tabs, and the sidebar keeps them together.
 */
const TABS = [
  { value: '/voice', label: 'Voice agents', icon: 'wave' },
  { value: '/templates', label: 'Templates', icon: 'sparkle' },
  { value: '/interviews/agents', label: 'Interview agents', icon: 'mic' },
  { value: '/interviews', label: 'Interviews', icon: 'check' },
  { value: '/marketing', label: 'Marketing', icon: 'megaphone' },
  { value: '/workflows', label: 'Workflows', icon: 'flow' },
];

export default function VoiceSection({ active }) {
  return (
    <div className="voice-section">
      <Tabs tabs={TABS} value={active} onChange={(value) => navigate(value)} label="Voice and automation" />
    </div>
  );
}
