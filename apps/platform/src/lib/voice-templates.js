import { db_, newId, now } from '../db/index.js';

/**
 * Pre-built voice agent templates.
 *
 * A template is a ready persona (greeting, script, voice, recording policy)
 * that a customer buys as an add-on and then turns into an ordinary voice
 * agent. Each template owns one feature and one add-on plan, so the sale goes
 * through the same checkout, subscription and entitlement path as every other
 * add-on on the platform.
 *
 * The template row holds the content; its linked plan row holds the price the
 * customer is charged. Both are edited together from the Templates page, and a
 * price edit made in Pricing is read back here from the plan row.
 */

export const templateFeatureKey = (slug) => `voice-template-${slug}`;
export const templatePlanSlug = (slug) => `template-${slug}`;

export const TEMPLATE_CATEGORIES = [
  { value: 'reception', label: 'Reception' },
  { value: 'sales', label: 'Sales' },
  { value: 'support', label: 'Support' },
  { value: 'booking', label: 'Booking' },
  { value: 'after-hours', label: 'After hours' },
  { value: 'other', label: 'Other' },
];

export const SEED_TEMPLATES = [
  {
    slug: 'receptionist',
    name: 'Receptionist',
    category: 'reception',
    tagline: 'Greets every caller, finds who they need and takes a message.',
    description:
      'A front-desk receptionist for any business. It answers warmly, routes the caller to the right person or department, and takes a clear message with name, number and reason when nobody is available.',
    voice: 'aria',
    language: 'en-US',
    greeting: 'Thank you for calling. How can I help you today?',
    prompt:
      'You are the receptionist for this business. Answer warmly and briefly, find out who is calling and why, and route the caller to the right person or department. If nobody is available, take a clear message with a name, number and the reason for the call, then confirm it back. Never invent an answer you do not have; offer a callback instead. If the caller asks for a human, transfer immediately without further questions.',
    record_inbound: 1,
    price_cents: 1900,
    featured: 1,
    sort_order: 10,
  },
  {
    slug: 'sales-enquiry',
    name: 'Sales enquiry',
    category: 'sales',
    tagline: 'Qualifies inbound callers and hands warm leads to your team.',
    description:
      'An inbound sales agent that asks the right qualifying questions, records the answers, never quotes a price it was not given, and transfers ready buyers to a specialist.',
    voice: 'sofia',
    language: 'en-US',
    greeting: 'Hi — are you calling about a new service or an existing one?',
    prompt:
      'You qualify inbound sales calls. Ask whether they are buying for a home or a business, how many people will use the service, and whether they need to keep an existing number. Record the answers. Do not quote a price or a discount; say a specialist will confirm the details, then transfer to the sales extension. If they ask to cancel, transfer to support instead. Respect a no immediately.',
    record_inbound: 1,
    price_cents: 2900,
    sort_order: 20,
  },
  {
    slug: 'support-triage',
    name: 'Support triage',
    category: 'support',
    tagline: 'Finds the problem, asks one question at a time and escalates.',
    description:
      'A support agent that confirms the issue, collects the basics without asking for secrets, and transfers angry callers or anything that needs a person.',
    voice: 'nora',
    language: 'en-US',
    greeting: 'Support — what is not working?',
    prompt:
      'You triage support calls. Get one sentence on the symptom, then ask when it started and whether it affects one line or every line. Do not troubleshoot more than one step. If the caller is angry, acknowledge it in a single sentence and transfer to a person. Never ask for a password, a card number or a verification code.',
    record_inbound: 1,
    price_cents: 2900,
    sort_order: 30,
  },
  {
    slug: 'appointment-booking',
    name: 'Appointment booking',
    category: 'booking',
    tagline: 'Books, moves and confirms appointments with a callback number.',
    description:
      'A booking assistant that collects the service, preferred day and callback number, reads the details back, and offers the nearest alternative rather than promising a slot it cannot see.',
    voice: 'aria',
    language: 'en-US',
    greeting: 'I can book that for you — what day suits you?',
    prompt:
      'You book appointments. Ask for a preferred day and a time window, confirm the name and a callback number, and read the booking back once. If the requested day is not offered, say so plainly and offer the nearest alternative. Never double-book, and never confirm a slot you were not given.',
    record_inbound: 1,
    price_cents: 1900,
    sort_order: 40,
  },
  {
    slug: 'after-hours',
    name: 'After-hours answering',
    category: 'after-hours',
    tagline: 'Answers when the office is closed and takes concise messages.',
    description:
      'An answering agent for evenings and weekends. It says when the office reopens, takes a short message with urgency, and gives approved emergency guidance without pretending a person has seen it.',
    voice: 'marcus',
    language: 'en-US',
    greeting: 'You have reached us outside business hours. I can take a message.',
    prompt:
      'You answer outside business hours. Say once that the office is closed and when it reopens. Take a name, a number and a one-line reason for the call, then confirm them back. Offer voicemail if they would rather leave a longer message. Never claim an urgent matter has been seen by a person; say it will be picked up when the office opens.',
    record_inbound: 1,
    price_cents: 1500,
    sort_order: 50,
  },
];

const bool = (value) => (value ? 1 : 0);

/** One template as the admin page reads it, with its live add-on plan. */
export function templateView(row) {
  const plan = db_.get('SELECT * FROM plans WHERE slug = ?', [templatePlanSlug(row.slug)]) || null;
  const subscribers = plan
    ? db_.get(
        "SELECT COUNT(*) AS n FROM subscriptions WHERE plan_id = ? AND status IN ('active', 'trialing', 'past_due')",
        [plan.id]
      ).n
    : 0;
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    category: row.category || 'other',
    tagline: row.tagline || '',
    description: row.description || '',
    voice: row.voice,
    language: row.language,
    model: row.model,
    greeting: row.greeting || '',
    prompt: row.prompt || '',
    recordInbound: !!row.record_inbound,
    recordOutbound: !!row.record_outbound,
    answerUnanswered: !!row.answer_unanswered,
    priceCents: plan ? plan.price_cents : row.price_cents,
    currency: plan ? plan.currency : row.currency,
    interval: plan ? plan.interval : row.interval,
    active: !!row.active,
    planActive: plan ? !!plan.active : false,
    onSale: !!row.active && !!plan && !!plan.active,
    featured: !!row.featured,
    sortOrder: row.sort_order,
    featureKey: templateFeatureKey(row.slug),
    planSlug: templatePlanSlug(row.slug),
    planId: plan?.id || '',
    subscribers,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listAdminTemplates() {
  return db_
    .all('SELECT * FROM voice_templates ORDER BY featured DESC, sort_order, name')
    .map(templateView);
}

/** The active templates on sale, with whether this account already owns each. */
export function templateCatalogFor(account, entitlement) {
  const staff = (account?.account_kind || 'staff') !== 'customer';
  const owned = new Set((entitlement?.features || []).filter(Boolean));
  return db_
    .all('SELECT * FROM voice_templates WHERE active = 1 ORDER BY featured DESC, sort_order, name')
    .map((row) => ({ row, view: templateView(row) }))
    .filter(({ view }) => view.onSale)
    .map(({ view }) => ({
      id: view.id,
      slug: view.slug,
      name: view.name,
      category: view.category,
      tagline: view.tagline,
      description: view.description,
      voice: view.voice,
      language: view.language,
      model: view.model,
      greeting: view.greeting,
      prompt: view.prompt,
      recordInbound: view.recordInbound,
      recordOutbound: view.recordOutbound,
      answerUnanswered: view.answerUnanswered,
      priceCents: view.priceCents,
      currency: view.currency,
      interval: view.interval,
      featured: view.featured,
      featureKey: view.featureKey,
      planSlug: view.planSlug,
      owned: staff || owned.has(view.featureKey),
    }));
}

export const templateOwned = (account, entitlement, row) =>
  (account?.account_kind || 'staff') !== 'customer' ||
  (entitlement?.features || []).includes(templateFeatureKey(row.slug));

/**
 * Create or refresh the feature and add-on plan behind one template.
 *
 * `sync: false` only fills what is missing, which is what the boot seed uses:
 * an operator's price edit in Pricing must survive a restart. Saving from the
 * Templates page passes `sync: true` so the plan follows the template form.
 */
export function ensureTemplateSale(row, { sync = true } = {}) {
  const featureKey = templateFeatureKey(row.slug);
  const feature = db_.get('SELECT * FROM features WHERE key = ?', [featureKey]);
  const featureFields = [
    `${row.name} template`,
    String(row.description || row.tagline || '').slice(0, 600),
    500 + (Number(row.sort_order) || 0),
    bool(row.active),
  ];
  if (!feature) {
    db_.run(
      "INSERT INTO features (key, label, description, category, addon, sort_order, active) VALUES (?, ?, ?, 'ai', 1, ?, ?)",
      [featureKey, ...featureFields]
    );
  } else if (sync) {
    db_.run(
      'UPDATE features SET label = ?, description = ?, category = ?, addon = 1, sort_order = ?, active = ? WHERE key = ?',
      [...featureFields.slice(0, 2), 'ai', featureFields[2], featureFields[3], featureKey]
    );
  }

  const planSlug = templatePlanSlug(row.slug);
  const plan = db_.get('SELECT * FROM plans WHERE slug = ?', [planSlug]);
  const planName = `${row.name} template`;
  const tagline = String(row.tagline || '').slice(0, 200);
  const description = String(row.description || '').slice(0, 600);
  const currency = String(row.currency || 'USD').toUpperCase().slice(0, 3);
  const interval = row.interval === 'year' ? 'year' : 'month';
  const price = Math.max(0, Number(row.price_cents) || 0);
  const sortOrder = 300 + (Number(row.sort_order) || 0);

  if (!plan) {
    const planId = newId('pln_');
    db_.run(
      `INSERT INTO plans (id, slug, name, tagline, description, price_cents, currency, interval,
                          seats, included_minutes, included_messages, minutes_unlimited, audience,
                          internal, active, featured, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 0, 1, 'addon', 0, ?, 0, ?)`,
      [planId, planSlug, planName, tagline, description, price, currency, interval, bool(row.active), sortOrder]
    );
    db_.run("INSERT OR IGNORE INTO plan_features (plan_id, feature_key, mode) VALUES (?, ?, 'included')", [
      planId,
      featureKey,
    ]);
  } else {
    if (sync) {
      const repriced = plan.price_cents !== price || plan.currency !== currency || plan.interval !== interval;
      db_.run(
        `UPDATE plans
            SET name = ?, tagline = ?, description = ?, price_cents = ?, currency = ?, interval = ?,
                active = ?, sort_order = ?, stripe_price_id = ?, updated_at = ?
          WHERE id = ?`,
        [
          planName,
          tagline,
          description,
          price,
          currency,
          interval,
          bool(row.active),
          sortOrder,
          repriced ? '' : plan.stripe_price_id || '',
          now(),
          plan.id,
        ]
      );
    }
    db_.run("INSERT OR IGNORE INTO plan_features (plan_id, feature_key, mode) VALUES (?, ?, 'included')", [
      plan.id,
      featureKey,
    ]);
  }
}

/** Seed the starter templates on boot. Existing rows and prices are untouched. */
export function seedVoiceTemplates() {
  for (const proto of SEED_TEMPLATES) {
    let row = db_.get('SELECT * FROM voice_templates WHERE slug = ?', [proto.slug]);
    if (!row) {
      const id = newId('vtp_');
      db_.run(
        `INSERT INTO voice_templates
           (id, slug, name, category, tagline, description, voice, language, model, greeting, prompt,
            record_inbound, record_outbound, answer_unanswered, price_cents, currency, interval,
            active, featured, sort_order)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'telno-voice-1', ?, ?, ?, 0, 0, ?, 'USD', 'month', 1, ?, ?)`,
        [
          id,
          proto.slug,
          proto.name,
          proto.category || 'other',
          proto.tagline || '',
          proto.description || '',
          proto.voice || 'aria',
          proto.language || 'en-US',
          proto.greeting || '',
          proto.prompt || '',
          bool(proto.record_inbound),
          proto.price_cents ?? 0,
          bool(proto.featured),
          proto.sort_order ?? 100,
        ]
      );
      row = db_.get('SELECT * FROM voice_templates WHERE id = ?', [id]);
    }
    ensureTemplateSale(row, { sync: false });
  }
  // The staff plan is defined as every feature: give it the new template
  // features without waiting for the next add-on catalogue sweep.
  const staff = db_.get("SELECT id FROM plans WHERE slug = 'staff'");
  if (staff) {
    for (const template of db_.all('SELECT slug FROM voice_templates')) {
      db_.run("INSERT OR IGNORE INTO plan_features (plan_id, feature_key, mode) VALUES (?, ?, 'included')", [
        staff.id,
        templateFeatureKey(template.slug),
      ]);
    }
  }
}

const FIELD_COLUMNS = {
  slug: 'slug',
  name: 'name',
  category: 'category',
  tagline: 'tagline',
  description: 'description',
  voice: 'voice',
  language: 'language',
  model: 'model',
  greeting: 'greeting',
  prompt: 'prompt',
  recordInbound: 'record_inbound',
  recordOutbound: 'record_outbound',
  answerUnanswered: 'answer_unanswered',
  priceCents: 'price_cents',
  currency: 'currency',
  interval: 'interval',
  active: 'active',
  featured: 'featured',
  sortOrder: 'sort_order',
};

export function saveVoiceTemplate(payload = {}, { id = '' } = {}) {
  const existing = id ? db_.get('SELECT * FROM voice_templates WHERE id = ? OR slug = ?', [id, id]) : null;
  const mapped = {};
  for (const [key, column] of Object.entries(FIELD_COLUMNS)) {
    if (payload[key] === undefined) continue;
    let value = payload[key];
    if (['recordInbound', 'recordOutbound', 'answerUnanswered', 'active', 'featured'].includes(key)) value = bool(value);
    if (key === 'currency') value = String(value || 'USD').toUpperCase().slice(0, 3);
    if (key === 'interval') value = value === 'year' ? 'year' : 'month';
    if (['priceCents', 'sortOrder'].includes(key)) value = Math.max(0, Number(value) || 0);
    mapped[column] = value;
  }

  if (existing) {
    const plan = db_.get('SELECT * FROM plans WHERE slug = ?', [templatePlanSlug(existing.slug)]);
    // A price changed in Pricing is the current price: keep the template row in
    // step unless this save brought its own price.
    if (payload.priceCents === undefined && plan) {
      mapped.price_cents = plan.price_cents;
      mapped.currency = plan.currency;
      mapped.interval = plan.interval;
    }
    const next = { ...existing, ...mapped };
    db_.run(
      `UPDATE voice_templates
          SET name = ?, category = ?, tagline = ?, description = ?, voice = ?, language = ?, model = ?,
              greeting = ?, prompt = ?, record_inbound = ?, record_outbound = ?, answer_unanswered = ?,
              price_cents = ?, currency = ?, interval = ?, active = ?, featured = ?, sort_order = ?, updated_at = ?
        WHERE id = ?`,
      [
        next.name,
        next.category || 'other',
        next.tagline || '',
        next.description || '',
        next.voice || 'aria',
        next.language || 'en-US',
        next.model || 'telno-voice-1',
        next.greeting || '',
        next.prompt || '',
        bool(next.record_inbound),
        bool(next.record_outbound),
        bool(next.answer_unanswered),
        Number(next.price_cents) || 0,
        String(next.currency || 'USD').toUpperCase().slice(0, 3),
        next.interval === 'year' ? 'year' : 'month',
        bool(next.active),
        bool(next.featured),
        Number(next.sort_order) || 100,
        now(),
        existing.id,
      ]
    );
    const fresh = db_.get('SELECT * FROM voice_templates WHERE id = ?', [existing.id]);
    ensureTemplateSale(fresh, { sync: true });
    return templateView(db_.get('SELECT * FROM voice_templates WHERE id = ?', [existing.id]));
  }

  const newTemplateId = newId('vtp_');
  const slug = mapped.slug || String(mapped.name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  db_.run(
    `INSERT INTO voice_templates
       (id, slug, name, category, tagline, description, voice, language, model, greeting, prompt,
        record_inbound, record_outbound, answer_unanswered, price_cents, currency, interval,
        active, featured, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      newTemplateId,
      slug,
      mapped.name || slug,
      mapped.category || 'other',
      mapped.tagline || '',
      mapped.description || '',
      mapped.voice || 'aria',
      mapped.language || 'en-US',
      mapped.model || 'telno-voice-1',
      mapped.greeting || '',
      mapped.prompt || '',
      mapped.record_inbound ?? 0,
      mapped.record_outbound ?? 0,
      mapped.answer_unanswered ?? 0,
      mapped.price_cents ?? 0,
      mapped.currency || 'USD',
      mapped.interval || 'month',
      mapped.active ?? 1,
      mapped.featured ?? 0,
      mapped.sort_order ?? 100,
    ]
  );
  const fresh = db_.get('SELECT * FROM voice_templates WHERE id = ?', [newTemplateId]);
  ensureTemplateSale(fresh, { sync: true });
  return templateView(fresh);
}

/** Retire a template and stop selling its add-on; existing buyers keep it. */
export function retireVoiceTemplate(id) {
  const row = db_.get('SELECT * FROM voice_templates WHERE id = ? OR slug = ?', [id, id]);
  if (!row) return null;
  db_.run('UPDATE voice_templates SET active = 0, updated_at = ? WHERE id = ?', [now(), row.id]);
  const plan = db_.get('SELECT * FROM plans WHERE slug = ?', [templatePlanSlug(row.slug)]);
  if (plan) {
    db_.run('UPDATE plans SET active = 0, updated_at = ? WHERE id = ?', [now(), plan.id]);
  }
  return templateView(db_.get('SELECT * FROM voice_templates WHERE id = ?', [row.id]));
}
