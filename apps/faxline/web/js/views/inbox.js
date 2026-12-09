import { icon } from '../lib.js';
import { renderFaxList } from './fax-list.js';

export async function render(ctx) {
  return renderFaxList(ctx, {
    direction: 'in',
    eyebrow: 'Received',
    title: 'Inbox',
    sub: 'Inbound faxes captured on your numbers. Previews render at fax resolution and every page is downloadable as PDF.',
    actionsHtml: `<a class="btn btn--primary" href="/send" data-link>${icon('send', 15)} New fax</a>`,
    tabs: [
      { key: 'all', label: 'All', match: () => true },
      { key: 'unread', label: 'Unread', match: (fax) => !fax.read },
      { key: 'starred', label: 'Starred', match: (fax) => fax.starred },
      { key: 'archived', label: 'Archived', match: (fax) => fax.archived },
    ],
    emptyTitle: 'Inbox is clear',
    emptyText: 'Inbound faxes land here automatically, with unread tracking and PDF export.',
  });
}
