import { db_, newId, now } from '../db/index.js';
import { config } from '../config.js';
import { getSecret } from './vault.js';
import { hashPassword } from './security.js';
import { logEvent } from './audit.js';
import { checkoutForSubscription, fetchStripeSubscription } from './payments.js';
import { publicBrand } from './brand.js';
import { sendWelcome } from './onboarding.js';
import { ensureCustomerIdentity, authentikReady } from './authentik.js';
import { sendEmail } from './channels.js';
import { customerLoginEmail } from './mail.js';
import { seedVoiceTemplates } from './voice-templates.js';

/**
 * Plans, features and subscriptions.
 *
 * Three rules make this small enough to reason about:
 *
 *  1. Plans and features are rows. The admin console edits them, the public
 *     subscribe page reads the same rows, and the entitlement a customer holds
 *     is derived from the plan — never copied per customer.
 *  2. A subscription is a snapshot of what was sold. Editing a plan tomorrow
 *     must not rewrite what somebody agreed to pay today.
 *  3. Access is decided in one function, `entitlementFor`, so the login gate,
 *     the console and the portal cannot disagree about whether an account is
 *     paid up.
 */

/** Statuses that mean "this subscription is in force right now". */
export const LIVE_STATUSES = ['active', 'trialing'];
/** Everything that is not paid for and never will be again. */
export const DEAD_STATUSES = ['canceled', 'incomplete'];

/** Plans that came with a fresh install. Insert-if-missing so edits stick. */
const STARTER_FEATURES = [
  ['calling', 'Calling', 'Unlimited calls over your own numbers', 'calling', 0, 10],
  ['voicemail', 'Voicemail', 'Recorded messages with transcripts', 'calling', 0, 20],
  ['fax', 'Fax in and out', 'Send and receive faxes on the same number', 'calling', 0, 30],
  ['sms', 'SMS and messaging', 'Text on your business numbers', 'messaging', 0, 40],
  ['video-calling', 'Video calling', 'Encrypted video in the browser and on a handset', 'calling', 0, 50],
  ['encrypted-media', 'Encrypted media', 'DTLS-SRTP on every call, both directions', 'security', 0, 60],
  ['scif', 'SCIF secure calling', 'The secure calling platform: encrypted media, withheld identity and no recording', 'security', 0, 65],
  ['secure-messaging', 'Secure internal messaging', 'Signed, encrypted messaging between staff lines', 'security', 0, 70],
  ['voice-agents', 'Voice agents', 'AI personas that answer and place calls', 'ai', 1, 80],
  ['ai-numbers', 'AI agent number', 'A number assigned to an AI agent, with texting and MCP tools', 'ai', 0, 85],
  ['ai-grading', 'Campaign grading', 'Every marketing call graded against its goal', 'ai', 1, 90],
  ['campaigns', 'Outbound campaigns', 'Dialing queues, dispositions and reports', 'marketing', 1, 100],
  ['marketing-autopilot', 'Marketing autopilot', 'A voice agent created with every campaign, plus grading and reports', 'marketing', 1, 105],
  ['rostering', 'Estate inventory', 'Sites, handsets and gateways with check-ins', 'operations', 1, 110],
  ['recording', 'Call recording', 'Kept per direction, per agent', 'compliance', 1, 120],
];

/*
 * One flat price per plan, unlimited calling, no per-seat arithmetic: the
 * public pages render "Unlimited minutes" and never a meter. `audience` is what
 * separates the two ladders a customer chooses between.
 */
const STARTER_PLANS = [
  {
    // The number is the product: one DID, wired to an AI agent that answers,
    // texts and exposes its tools over MCP. Featured on every pricing surface
    // because an agent with no number cannot do anything.
    slug: 'ai-numbers',
    name: 'AI Numbers',
    audience: 'business',
    tagline: 'A phone number that belongs to an AI agent.',
    description:
      'One number assigned to an AI agent: it answers the calls, replies to texts and gives the agent the tools to read and send messages over MCP. Built for agents that need a line of their own.',
    price_cents: 3900,
    // A line for an agent is a line that texts; the allowance is part of the
    // bundle rather than a surprise on the first invoice.
    included_messages: 1000,
    interval: 'month',
    features: ['ai-numbers', 'calling', 'sms', 'voicemail', 'voice-agents'],
    sort_order: 5,
    featured: 1,
  },
  {
    slug: 'starter',
    name: 'Starter',
    audience: 'business',
    tagline: 'One office, one number, everything you need to sound bigger.',
    description: 'A single site with unlimited encrypted calling, voicemail, fax and texting on your own numbers.',
    price_cents: 2900,
    interval: 'month',
    features: ['calling', 'voicemail', 'fax', 'sms', 'encrypted-media'],
    sort_order: 10,
  },
  {
    slug: 'business',
    name: 'Business',
    audience: 'business',
    tagline: 'Video, voice agents and the full console.',
    description: 'Unlimited calling plus video, AI voice agents and outbound campaigns over the same numbers, for teams that sell on the phone.',
    price_cents: 7900,
    interval: 'month',
    features: [
      'calling',
      'voicemail',
      'fax',
      'sms',
      'video-calling',
      'encrypted-media',
      'secure-messaging',
      'campaigns',
      'ai-grading',
    ],
    sort_order: 20,
    is_default: 1,
  },
  {
    slug: 'scale',
    name: 'Scale',
    audience: 'business',
    tagline: 'Multi-site estate, recording and every AI surface.',
    description: 'Everything in Business plus site inventory, per-agent recording and the marketing pipeline with graded reports.',
    price_cents: 19900,
    interval: 'month',
    // Add-ons are bought on top of a plan, never bundled into one.
    features: STARTER_FEATURES.filter((feature) => !feature[4]).map((feature) => feature[0]),
    sort_order: 30,
  },
  {
    slug: 'home',
    name: 'Home',
    audience: 'residential',
    tagline: 'One home line with unlimited calling.',
    description: 'Unlimited local and long-distance calling on a number you keep, with voicemail and encrypted audio.',
    price_cents: 1995,
    interval: 'month',
    features: ['calling', 'voicemail', 'encrypted-media'],
    sort_order: 110,
  },
  {
    slug: 'home-plus',
    name: 'Home Plus',
    audience: 'residential',
    tagline: 'Video calls, texting and fax from the same line.',
    description: 'Everything in Home plus encrypted video calling, texting and a fax number the household can use.',
    price_cents: 2995,
    interval: 'month',
    features: ['calling', 'voicemail', 'encrypted-media', 'video-calling', 'sms', 'fax'],
    sort_order: 120,
  },
  {
    slug: 'home-pro',
    name: 'Home Pro',
    audience: 'residential',
    tagline: 'Two lines, a screened answering agent and recordings you keep.',
    description: 'For a household that runs on the phone: a second line, an AI agent that screens unknown callers, call recording and the secure messaging channel.',
    price_cents: 4495,
    interval: 'month',
    features: [
      'calling',
      'voicemail',
      'encrypted-media',
      'video-calling',
      'sms',
      'fax',
      'secure-messaging',
      'recording',
    ],
    sort_order: 130,
  },
];

/*
 * The internal plan staff accounts are comped onto: unlimited calling and every
 * feature, including the ones customers buy as add-ons. `audience: 'staff'`
 * keeps it off every pricing page and out of the signup ladder — it exists to be
 * assigned from the console, not sold.
 */
const STAFF_PLAN = {
  slug: 'staff',
  name: 'Staff',
  audience: 'business',
  internal: 1,
  tagline: 'Unlimited everything, internal use.',
  description: 'A comped internal plan: unlimited calling and every feature, including the add-ons.',
  price_cents: 0,
  interval: 'month',
  features: STARTER_FEATURES.map((feature) => feature[0]),
  sort_order: 900,
};

/*
 * A grant, not a shelf: every service on the platform (voice, fax, voice agents,
 * voicemail, SMS, video calling and SCIF secure calling) for one account, at no
 * charge. `internal` keeps it off the public pricing page, so a promotion is
 * assigned from the console instead of being signed up for by anybody who finds
 * the URL.
 */
const PROMOTION_PLAN = {
  slug: 'promotion',
  name: 'Promotion',
  audience: 'business',
  internal: 1,
  tagline: 'Every service, on the house, for a limited promotion.',
  description: 'Voice, fax, voice agents, voicemail, SMS, video calling and the SCIF secure calling platform — the whole estate, granted to one account.',
  price_cents: 0,
  interval: 'month',
  features: [
    'calling',
    'voicemail',
    'fax',
    'sms',
    'video-calling',
    'encrypted-media',
    'scif',
    'secure-messaging',
    'voice-agents',
  ],
  sort_order: 40,
};

/*
 * Add-ons are plans too: the same checkout, the same subscription rows, the
 * same entitlement check. `audience: 'addon'` is what keeps them out of the
 * base ladders and off the "choose a plan" grid, and what makes the platform
 * union their features into an existing customer rather than replace it.
 *
 * One plan per capability, not one bundle for everything: a customer is shown
 * only the add-ons whose capability their own plan lacks, so each has to be
 * priced and bought on its own. The figures below are suggestions — the plan
 * row is the price, and the Pricing page edits it.
 */
const ADDON_PRICES = {
  'voice-agents': 2900,
  'ai-grading': 1900,
  campaigns: 2400,
  'marketing-autopilot': 3900,
  rostering: 2900,
  recording: 1500,
};

const STARTER_ADDON_PLANS = [
  ...STARTER_FEATURES.filter((feature) => feature[4]).map(([key, label, description], index) => ({
    slug: key,
    name: label,
    audience: 'addon',
    tagline: `${label}, on the line you already hold.`,
    description: `${description}. Added to your plan for one monthly price, and cancelled on its own.`,
    price_cents: ADDON_PRICES[key] ?? 1900,
    interval: 'month',
    features: [key],
    sort_order: 200 + index,
  })),
  {
    // The one bundle left: three capabilities at less than their sum, for a
    // customer who wants the whole marketing pipeline in a single line.
    slug: 'marketing',
    name: 'Marketing',
    audience: 'addon',
    tagline: 'A voice agent for every campaign.',
    description:
      'Adds marketing autopilot to a Business plan: each campaign gets its own outbound voice agent, with campaign grading and reports. Priced per account, not per campaign.',
    price_cents: 4900,
    interval: 'month',
    features: ['campaigns', 'ai-grading', 'marketing-autopilot', 'voice-agents'],
    sort_order: 260,
  },
];

/** Idempotent seed: run on boot, so a fresh container has something to sell. */
export function seedCommerce() {
  for (const [key, label, description, category, addon, sortOrder] of STARTER_FEATURES) {
    db_.run(
      `INSERT INTO features (key, label, description, category, addon, sort_order)
       VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (key) DO NOTHING`,
      [key, label, description, category, addon, sortOrder]
    );
  }
  for (const plan of [...STARTER_PLANS, ...STARTER_ADDON_PLANS, STAFF_PLAN, PROMOTION_PLAN]) {
    if (db_.get('SELECT id FROM plans WHERE slug = ?', [plan.slug])) continue;
    const id = newId('pln_');
    db_.run(
      `INSERT INTO plans (id, slug, name, tagline, description, price_cents, currency, interval,
                          seats, included_minutes, included_messages, minutes_unlimited, audience,
                          internal, is_default, featured, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, 'USD', ?, 1, 0, ?, 1, ?, ?, ?, ?, ?)`,
      [
        id,
        plan.slug,
        plan.name,
        plan.tagline,
        plan.description,
        plan.price_cents,
        plan.interval,
        plan.included_messages || 0,
        plan.audience,
        plan.internal || 0,
        plan.is_default || 0,
        plan.featured || 0,
        plan.sort_order,
      ]
    );
    for (const key of plan.features) {
      db_.run("INSERT OR IGNORE INTO plan_features (plan_id, feature_key, mode) VALUES (?, ?, 'included')", [id, key]);
    }
  }
  // An install that seeded AI Numbers before the allowance existed gets it
  // once. A row an operator has deliberately set to another figure (or cleared)
  // is left alone, which is why this only fills the unset value.
  db_.run("UPDATE plans SET included_messages = 1000 WHERE slug = 'ai-numbers' AND included_messages = 0");
  // Pre-built voice agent templates and their add-on plans: inserted only when
  // missing, so an operator's price edit is never overwritten by a restart.
  seedVoiceTemplates();
  ensureAddonCatalog();
}

/**
 * Voice agents ship with every service, and are still priced as an add-on.
 *
 * This is the deliberate inversion of an upsell: agents are our niche and the
 * best thing on the platform, so a customer gets them unless they opt out —
 * never the other way around. The add-on plan remains in the catalogue so the
 * price is visible and a stand-alone add-on can still be sold, but the feature
 * is attached to every base plan here rather than stripped from it.
 *
 * Enforced on boot so an install that predates this decision gains the agents
 * on its next start, not only on a fresh database.
 */
export function ensureAddonCatalog() {
  db_.run("UPDATE features SET addon = 1 WHERE key = 'voice-agents'");
  const base = db_.all("SELECT id FROM plans WHERE COALESCE(audience, 'business') <> 'addon'");
  for (const plan of base) {
    db_.run(
      "INSERT OR IGNORE INTO plan_features (plan_id, feature_key, mode) VALUES (?, 'voice-agents', 'included')",
      [plan.id]
    );
  }
  // The staff plan is defined as "every feature", shipped or still to come. A
  // capability added after the plan was first seeded (SCIF, today) would
  // otherwise be the one thing staff did not have until somebody ticked a box
  // by hand, and one still switched off in the catalog is exactly what an
  // internal seat should be able to exercise before customers see it.
  const staff = db_.get("SELECT id FROM plans WHERE slug = 'staff'");
  if (staff) {
    for (const feature of db_.all('SELECT key FROM features')) {
      db_.run(
        "INSERT OR IGNORE INTO plan_features (plan_id, feature_key, mode) VALUES (?, ?, 'included')",
        [staff.id, feature.key]
      );
    }
  }
}

/**
 * Comp a staff account onto the Staff plan.
 *
 * A staff seat exists to use the platform, not to be sold to. Without the row
 * the portal answers "No plan / No paid period on file" even though access rests
 * on the staff bypass, so the plan is attached the moment the account exists.
 * Idempotent, and a no-op for a customer or a seat that already holds a
 * subscription of any status: this never overwrites a deliberate assignment.
 */
export function ensureStaffSubscription(account) {
  if (!account || (account.account_kind || 'staff') === 'customer') return null;
  const plan = db_.get("SELECT * FROM plans WHERE slug = 'staff'");
  if (!plan) return null;
  const existing = db_.get(
    'SELECT * FROM subscriptions WHERE account_id = ? ORDER BY created_at DESC LIMIT 1',
    [account.id]
  );
  if (existing) return existing;
  const id = newId('sub_');
  db_.run(
    `INSERT INTO subscriptions (id, account_id, plan_id, plan_name, plan_slug, price_cents, currency,
                                interval, seats, status)
     VALUES (?, ?, ?, ?, ?, 0, ?, ?, 1, 'active')`,
    [id, account.id, plan.id, plan.name, plan.slug, plan.currency || 'USD', plan.interval]
  );
  logEvent({
    actor: 'system',
    action: 'billing.staff_comped',
    subject: account.email,
    detail: `${plan.name} · no charge`,
  });
  return db_.get('SELECT * FROM subscriptions WHERE id = ?', [id]);
}

/**
 * The boot sweep: every staff seat without a plan is comped.
 *
 * Accounts made before this rule existed, or by a path that does not know about
 * billing, are put right on the next start rather than by hand. Counts only the
 * rows it created, so the log line is honest about whether anything happened.
 */
export function ensureStaffSubscriptions() {
  let created = 0;
  for (const account of db_.all(
    "SELECT * FROM accounts WHERE COALESCE(account_kind, 'staff') <> 'customer'"
  )) {
    const had = db_.get('SELECT 1 AS hit FROM subscriptions WHERE account_id = ?', [account.id]);
    if (ensureStaffSubscription(account) && !had) created += 1;
  }
  return { created };
}

/* ------------------------------------------------------------------ views -- */

export const featureView = (row) => ({
  key: row.key,
  label: row.label,
  description: row.description,
  category: row.category,
  addon: !!row.addon,
  sortOrder: row.sort_order,
  active: !!row.active,
  plans: row.plans ?? undefined,
});

export const planView = (row, features = []) => ({
  id: row.id,
  slug: row.slug,
  name: row.name,
  tagline: row.tagline,
  description: row.description,
  priceCents: row.price_cents,
  price: `$${(row.price_cents / 100).toFixed(2)}`,
  currency: row.currency,
  interval: row.interval,
  seats: row.seats,
  includedMinutes: row.included_minutes,
  // The monthly text allowance the plan carries; zero on every plan but AI
  // Numbers, and what the usage meter divides by.
  includedMessages: row.included_messages ?? 0,
  // A flat-rate plan says "unlimited" rather than printing a meter nobody
  // watches; the flag travels with the plan so every page agrees.
  minutesUnlimited: !!row.minutes_unlimited,
  audience: row.audience || 'business',
  internal: !!row.internal,
  isDefault: !!row.is_default,
  // The plan a pricing page leads with. Separate from `is_default`, which is
  // the plan a customer with no subscription lands on: an AI agent number is
  // prominent without becoming the default for every business signup.
  featured: !!row.featured,
  active: !!row.active,
  sortOrder: row.sort_order,
  stripePriceId: row.stripe_price_id,
  features,
});

export const subscriptionView = (row) => ({
  id: row.id,
  accountId: row.account_id,
  email: row.email || '',
  planId: row.plan_id || '',
  planName: row.plan_name,
  planSlug: row.plan_slug,
  priceCents: row.price_cents,
  currency: row.currency,
  interval: row.interval,
  seats: row.seats || 1,
  status: row.status,
  stripeCustomerId: row.stripe_customer_id,
  stripeSubscriptionId: row.stripe_subscription_id,
  currentPeriodEnd: row.current_period_end,
  cancelAtPeriodEnd: !!row.cancel_at_period_end,
  canceledAt: row.canceled_at,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

/* ------------------------------------------------------------------ plans -- */

export function listFeatures() {
  return db_
    .all('SELECT * FROM features ORDER BY sort_order, label')
    .map((row) => featureView(row));
}

export function featuresForPlan(planId, { includeInactive = false } = {}) {
  return db_
    .all(
      `SELECT f.*, pf.mode FROM plan_features pf
         JOIN features f ON f.key = pf.feature_key
        WHERE pf.plan_id = ?${includeInactive ? '' : ' AND f.active = 1'}
        ORDER BY f.sort_order`,
      [planId]
    )
    .map((row) => ({ ...featureView(row), mode: row.mode }));
}

/** Every active plan with its feature list, in display order. */
export function listPlans({ activeOnly = false, withFeatures = true } = {}) {
  const rows = db_.all(
    `SELECT * FROM plans ${activeOnly ? 'WHERE active = 1' : ''}
      ORDER BY featured DESC, sort_order, price_cents`
  );
  return rows.map((row) => planView(row, withFeatures ? featuresForPlan(row.id) : []));
}

export const planById = (id) => db_.get('SELECT * FROM plans WHERE id = ? OR slug = ?', [id, id]) || null;

/**
 * The add-ons worth showing to somebody holding `featureKeys`.
 *
 * An add-on carries capability, so it is only an offer if it carries at least
 * one thing the customer's own plan does not already include. Printing a price
 * for something they are already paying for is not an upsell, it is a mistake
 * on the bill.
 */
export const addonOffersFor = (featureKeys = []) => {
  const held = new Set(featureKeys || []);
  return listPlans({ activeOnly: true }).filter(
    (plan) => plan.audience === 'addon' && plan.features.some((feature) => !held.has(feature.key))
  );
};

export function savePlan(payload, { id = '' } = {}) {
  const existing = id ? planById(id) : null;
  const fields = {
    slug: payload.slug,
    name: payload.name,
    tagline: payload.tagline,
    description: payload.description,
    price_cents: payload.priceCents,
    currency: payload.currency,
    interval: payload.interval,
    seats: payload.seats,
    included_minutes: payload.includedMinutes,
    included_messages: payload.includedMessages,
    minutes_unlimited: payload.minutesUnlimited,
    audience: payload.audience,
    active: payload.active,
    featured: payload.featured === undefined ? undefined : payload.featured ? 1 : 0,
    sort_order: payload.sortOrder,
  };

  if (existing) {
    const columnFor = {
      slug: 'slug',
      name: 'name',
      tagline: 'tagline',
      description: 'description',
      price_cents: 'price_cents',
      currency: 'currency',
      interval: 'interval',
      seats: 'seats',
      included_minutes: 'included_minutes',
      included_messages: 'included_messages',
      minutes_unlimited: 'minutes_unlimited',
      audience: 'audience',
      active: 'active',
      featured: 'featured',
      sort_order: 'sort_order',
    };
    const sets = [];
    const params = [];
    for (const [key, value] of Object.entries(fields)) {
      if (value === undefined) continue;
      sets.push(`${columnFor[key]} = ?`);
      params.push(value);
    }
    if (sets.length) {
      sets.push('updated_at = ?');
      params.push(now(), existing.id);
      db_.run(`UPDATE plans SET ${sets.join(', ')} WHERE id = ?`, params);
    }
    if (Array.isArray(payload.features)) setPlanFeatures(existing.id, payload.features);
    return planById(existing.id);
  }

  const newPlanId = newId('pln_');
  db_.run(
    `INSERT INTO plans (id, slug, name, tagline, description, price_cents, currency, interval, seats,
                        included_minutes, included_messages, minutes_unlimited, audience, active, featured, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      newPlanId,
      fields.slug || `plan-${newPlanId.slice(-6)}`,
      fields.name,
      fields.tagline || '',
      fields.description || '',
      fields.price_cents ?? 0,
      (fields.currency || 'USD').toUpperCase(),
      fields.interval || 'month',
      fields.seats ?? 1,
      fields.included_minutes ?? 0,
      fields.included_messages ?? 0,
      // A new plan is flat rate with unlimited calling unless told otherwise.
      fields.minutes_unlimited ?? 1,
      fields.audience || 'business',
      fields.active ?? 1,
      fields.featured ?? 0,
      fields.sort_order ?? 100,
    ]
  );
  if (Array.isArray(payload.features)) setPlanFeatures(newPlanId, payload.features);
  return planById(newPlanId);
}

/**
 * Replace a plan's feature list in one transaction. Adding and removing are the
 * same operation — this is the row set the plan carries — so the public page and
 * the portal cannot show a half-applied edit.
 */
export function setPlanFeatures(planId, keys) {
  const wanted = [...new Set((keys || []).map((key) => String(key).trim()).filter(Boolean))];
  db_.tx(() => {
    db_.run('DELETE FROM plan_features WHERE plan_id = ?', [planId]);
    for (const key of wanted) {
      if (!db_.get('SELECT key FROM features WHERE key = ?', [key])) continue;
      db_.run("INSERT OR IGNORE INTO plan_features (plan_id, feature_key, mode) VALUES (?, ?, 'included')", [planId, key]);
    }
  });
  return featuresForPlan(planId);
}

export function saveFeature(payload) {
  const key = String(payload.key || '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 48);
  if (!key) return null;
  const existing = db_.get('SELECT * FROM features WHERE key = ?', [key]);
  if (existing) {
    db_.run(
      'UPDATE features SET label = ?, description = ?, category = ?, addon = ?, sort_order = ?, active = ? WHERE key = ?',
      [
        payload.label ?? existing.label,
        payload.description ?? existing.description,
        payload.category ?? existing.category,
        payload.addon === undefined ? existing.addon : payload.addon ? 1 : 0,
        payload.sortOrder ?? existing.sort_order,
        payload.active === undefined ? existing.active : payload.active ? 1 : 0,
        key,
      ]
    );
  } else {
    db_.run(
      'INSERT INTO features (key, label, description, category, addon, sort_order, active) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [
        key,
        payload.label || key,
        payload.description || '',
        payload.category || 'calling',
        payload.addon ? 1 : 0,
        payload.sortOrder ?? 100,
        payload.active === undefined ? 1 : payload.active ? 1 : 0,
      ]
    );
  }
  return db_.get('SELECT * FROM features WHERE key = ?', [key]);
}

/** Removing a feature removes it from every plan that had it. */
export function deleteFeature(key) {
  const row = db_.get('SELECT * FROM features WHERE key = ?', [key]);
  if (!row) return false;
  db_.tx(() => {
    db_.run('DELETE FROM plan_features WHERE feature_key = ?', [key]);
    db_.run('DELETE FROM features WHERE key = ?', [key]);
  });
  return true;
}

/**
 * Mirror a plan into the subscriber system of record.
 *
 * Magnate owns the commercial catalog; this platform owns service. Its catalog
 * is written through the admin API — `POST /api/admin/plans` creates one and
 * `PUT /api/admin/plans/:id` re-prices or retires it — behind a standing admin
 * key (`Authorization: Bearer mag_admin_…`). The plan is filed under
 * `service: 'telno'` so it stays in this service's funnel and never becomes a
 * platform-wide price on Magnate's own storefront.
 *
 * A push that fails is logged and does not block the edit: the public page here
 * has already changed, and a retry is the admin's call.
 */
export const magnateUrl = () => {
  const raw = getSecret('MAGNATE_API_URL') || process.env.MAGNATE_API_URL ||
    getSecret('MAGNATE_WEBHOOK_URL') || process.env.MAGNATE_WEBHOOK_URL || '';
  // Accept an origin or a URL that still carries the old webhook path: the
  // catalog lives at /api/admin/plans on that same host.
  return raw.trim().replace(/\/+$/, '').replace(/\/api\/(admin\/plans|webhook)$/, '');
};

const magnateToken = () => getSecret('MAGNATE_API_TOKEN') || process.env.MAGNATE_API_TOKEN || '';

/** One Telno plan in the shape Magnate's admin API accepts. */
function magnatePlanBody(plan) {
  const price = Number(plan.price_cents) || 0;
  const yearly = plan.interval === 'year';
  return {
    name: String(plan.name || plan.slug).slice(0, 64),
    slug: String(plan.slug).slice(0, 64),
    // The tagline is the one-line pitch Magnate's pricing card shows.
    description: String(plan.tagline || plan.description || '').slice(0, 300) || null,
    // A monthly plan has no annual price here, and vice versa: a figure the
    // operator never set must not become one something can be billed against.
    priceMonthlyCents: yearly ? 0 : price,
    priceYearlyCents: yearly ? price : 0,
    // Magnate prints these beside the price; a feature key would read as jargon.
    features: featuresForPlan(plan.id).map((feature) => feature.description || feature.label).slice(0, 12),
    highlighted: !!(plan.is_default || plan.featured),
    addon: (plan.audience || 'business') === 'addon',
    active: !!plan.active,
    sortOrder: Number(plan.sort_order) || 0,
    service: 'telno',
  };
}

export async function syncPlanToMagnate(plan) {
  const base = magnateUrl();
  if (!base) return { ok: false, error: 'magnate_not_configured' };
  const token = magnateToken();
  if (!token) return { ok: false, error: 'magnate_token_missing' };

  const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` };
  const body = magnatePlanBody(plan);
  const signal = AbortSignal.timeout(10_000);

  try {
    // Magnate has no upsert: find the plan this one is (same slug, this
    // service) and update it, or create it. A slug is unique per service, so
    // the lookup is the identity the two catalogs share.
    let existingId = null;
    const listed = await fetch(`${base}/api/admin/plans`, {
      headers: { authorization: `Bearer ${token}` },
      signal,
    });
    if (listed.status === 401) return { ok: false, error: 'magnate_unauthorized' };
    if (listed.ok) {
      const { plans = [] } = await listed.json();
      const match = plans.find((row) => row.slug === body.slug && (!row.service || row.service === 'telno'));
      if (match) existingId = match.id;
    }

    const res = existingId === null
      ? await fetch(`${base}/api/admin/plans`, { method: 'POST', headers, body: JSON.stringify(body), signal })
      : await fetch(`${base}/api/admin/plans/${existingId}`, { method: 'PUT', headers, body: JSON.stringify(body), signal });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      return { ok: false, error: `http_${res.status}${detail ? ` ${detail.slice(0, 120)}` : ''}` };
    }
    const data = await res.json().catch(() => ({}));
    return { ok: true, id: data.plan?.id ?? existingId, action: existingId === null ? 'created' : 'updated' };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/* ---------------------------------------------------------- subscriptions -- */

/** The newest subscription row for an account, whatever its status. */
export const subscriptionForAccount = (accountId) =>
  db_.get('SELECT * FROM subscriptions WHERE account_id = ? ORDER BY created_at DESC LIMIT 1', [accountId]) || null;

export const subscriptionForStripeId = (stripeId) =>
  (stripeId && db_.get('SELECT * FROM subscriptions WHERE stripe_subscription_id = ?', [stripeId])) || null;

/**
 * When the paid period ends, in seconds, from either Stripe shape.
 *
 * API version 2025-03-31 moved `current_period_end` off the subscription and
 * onto its items, so a deployment whose webhook endpoint runs on a newer
 * version would otherwise store no paid-through date at all — and an account
 * with no date to check never looks lapsed. Reading both means the version a
 * customer's endpoint happens to use cannot change whether access expires.
 */
export function subscriptionPeriodEnd(subscription) {
  const direct = Number(subscription?.current_period_end);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const items = Array.isArray(subscription?.items?.data) ? subscription.items.data : [];
  const ends = items
    .map((item) => Number(item?.current_period_end))
    .filter((seconds) => Number.isFinite(seconds) && seconds > 0);
  // The period ends when the last item's does; a plan with an add-on item keeps
  // access until the add-on lapses too.
  return ends.length ? Math.max(...ends) : null;
}

/**
 * The subscription an invoice belongs to, from either Stripe shape. Before
 * 2025-03-31 that was `invoice.subscription`; the parent field replaced it.
 */
export function invoiceSubscriptionId(invoice) {
  const candidates = [
    invoice?.subscription,
    invoice?.parent?.subscription_details?.subscription,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate) return candidate;
    if (candidate && typeof candidate.id === 'string' && candidate.id) return candidate.id;
  }
  return '';
}

const planForSubscription = (row) =>
  (row?.plan_id ? db_.get('SELECT * FROM plans WHERE id = ?', [row.plan_id]) : null);

const subscriptionIsLive = (row, at = Date.now()) =>
  LIVE_STATUSES.includes(row.status) &&
  !(row.current_period_end && new Date(row.current_period_end).getTime() < at);

/**
 * The whole access decision, in one place.
 *
 * A customer may hold more than one live subscription: a base plan and one or
 * more add-ons. Access needs a live base plan, and the features are the union
 * of every live row's plan — so buying the voice-agent add-on unlocks the
 * agent tools without replacing the line the customer already pays for.
 *
 * A staff account is never gated: the owner locking themselves out of their own
 * platform because the commerce side hiccuped is not a feature.
 */
export function entitlementFor(account) {
  if (!account) return { active: false, reason: 'no_account' };
  if ((account.account_kind || 'staff') !== 'customer') {
    // Staff are comped, not sold to — but the portal still has to answer "what
    // am I on". Answering with no plan made the owner's own screen read "No
    // plan / No paid period on file", as if the install were broken, and gave
    // the plan tab no features to list even though the staff plan holds them
    // all. The live row is preferred so a staff account on a real plan shows
    // that plan; otherwise the comped staff plan speaks for it.
    const rows = db_.all('SELECT * FROM subscriptions WHERE account_id = ? ORDER BY created_at DESC', [account.id]);
    const live = rows.find((row) => subscriptionIsLive(row)) || null;
    const plan =
      (live ? planForSubscription(live) : null) ||
      (rows.length ? planForSubscription(rows[0]) : null) ||
      db_.get("SELECT * FROM plans WHERE slug = 'staff'") ||
      null;
    return {
      active: true,
      reason: 'staff',
      // Every feature, including ones not on sale yet: a comped seat is where
      // the next capability is exercised first.
      features: plan ? featuresForPlan(plan.id, { includeInactive: true }).map((feature) => feature.key) : null,
      plan: plan ? planView(plan) : null,
      subscription: live ? subscriptionView(live) : rows.length ? subscriptionView(rows[0]) : null,
    };
  }
  const rows = db_.all('SELECT * FROM subscriptions WHERE account_id = ? ORDER BY created_at DESC', [account.id]);
  if (!rows.length) return { active: false, reason: 'no_subscription', features: [] };

  const at = Date.now();
  const live = rows.filter((row) => subscriptionIsLive(row, at));
  const base = live.filter((row) => (planForSubscription(row)?.audience || 'business') !== 'addon');
  if (!base.length) {
    // An add-on on its own is not service: there is no line for the agent to
    // answer. Report the newest row's own reason so the portal can explain it.
    const newest = rows[0];
    const reason = !LIVE_STATUSES.includes(newest.status)
      ? newest.status
      : newest.current_period_end && new Date(newest.current_period_end).getTime() < at
        ? 'period_ended'
        : 'addon_only';
    return { active: false, reason, subscription: subscriptionView(newest), features: [] };
  }

  const primary = base[0];
  const features = [
    ...new Set(
      live.flatMap((row) => {
        const plan = planForSubscription(row);
        return plan ? featuresForPlan(plan.id).map((feature) => feature.key) : [];
      })
    ),
  ].filter((key) => !(account.voice_agents_opt_out && key === 'voice-agents'));
  const plan = planForSubscription(primary);
  return {
    active: true,
    reason: 'subscribed',
    subscription: subscriptionView(primary),
    plan: plan ? planView(plan) : null,
    features,
  };
}

/**
 * Start a subscription: create the pending row, then ask Stripe for a page.
 * The row exists before redirecting so the webhook has something to update and
 * an abandoned checkout is visible as `incomplete` rather than invisible.
 */
export async function startSubscription({ account, plan, origin, actor = 'customer' }) {
  const subscriptionId = newId('sub_');
  db_.run(
    `INSERT INTO subscriptions (id, account_id, plan_id, plan_name, plan_slug, price_cents, currency,
                                interval, seats, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'incomplete')`,
    [
      subscriptionId,
      account.id,
      plan.id,
      plan.name,
      plan.slug,
      plan.price_cents,
      plan.currency,
      plan.interval,
      plan.seats,
    ]
  );

  const checkout = await checkoutForSubscription({ plan, account, subscriptionId, origin });
  if (!checkout.ok) {
    // Nothing was created in Stripe, so the row would only ever be noise.
    db_.run('DELETE FROM subscriptions WHERE id = ?', [subscriptionId]);
    return { ok: false, error: checkout.error };
  }
  logEvent({
    actor,
    action: 'portal.subscription_started',
    subject: account.email,
    detail: `${plan.name} (${plan.interval})`,
  });
  return { ok: true, url: checkout.url, subscriptionId };
}

/** The plan a customer would land on with no subscription: the default one. */
export const defaultPlan = () =>
  db_.get(
    "SELECT * FROM plans WHERE active = 1 AND COALESCE(audience, 'business') <> 'addon' AND COALESCE(internal, 0) = 0 ORDER BY is_default DESC, sort_order LIMIT 1"
  ) || null;

/**
 * A completed Checkout Session for a subscription. Called from the webhook, so
 * it is the purchase event — not the browser — that grants access.
 */
export async function activateFromSession(session) {
  const metadata = session?.metadata || {};
  const subscriptionId = String(metadata.subscriptionId || '');
  const row = subscriptionId
    ? db_.get('SELECT * FROM subscriptions WHERE id = ?', [subscriptionId])
    : null;
  if (!row) return { ok: false, error: 'unknown_subscription', subscriptionId };

  const stripeSubscriptionId = typeof session.subscription === 'string' ? session.subscription : session.subscription?.id || '';
  const stripeCustomerId = typeof session.customer === 'string' ? session.customer : session.customer?.id || '';

  // Checkout does not carry the billing period; Stripe's subscription does.
  let periodEnd = null;
  if (stripeSubscriptionId) {
    const remote = await fetchStripeSubscription(stripeSubscriptionId);
    const seconds = remote.ok ? subscriptionPeriodEnd(remote.data) : null;
    if (seconds) periodEnd = new Date(seconds * 1000).toISOString();
  }

  db_.run(
    `UPDATE subscriptions
        SET status = 'active', stripe_subscription_id = ?, stripe_customer_id = ?,
            stripe_session_id = ?, current_period_end = COALESCE(?, current_period_end), updated_at = ?
      WHERE id = ?`,
    [stripeSubscriptionId, stripeCustomerId, session.id || '', periodEnd, now(), row.id]
  );
  logEvent({
    actor: 'stripe',
    action: 'portal.subscription_active',
    subject: row.plan_name,
    detail: `account ${row.account_id}${periodEnd ? ` until ${periodEnd.slice(0, 10)}` : ''}`,
  });
  return { ok: true, subscriptionId: row.id, stripeSubscriptionId, periodEnd };
}

/** `customer.subscription.updated` / `deleted`: the standing instruction moved. */
export function applySubscriptionEvent(subscription, { deleted = false } = {}) {
  if (!subscription?.id) return { ok: false, error: 'no_subscription' };
  const row = subscriptionForStripeId(subscription.id);
  if (!row) return { ok: false, error: 'unknown_subscription' };
  const status = deleted ? 'canceled' : String(subscription.status || row.status);
  const periodEnd = subscriptionPeriodEnd(subscription);
  // 'unpaid' and 'paused' are lapses too: nothing is entitling the account any
  // more, so they are stored rather than ignored in favor of the old status.
  const known = ['active', 'trialing', 'past_due', 'canceled', 'unpaid', 'paused', 'incomplete', 'incomplete_expired'];
  db_.run(
    `UPDATE subscriptions
        SET status = ?, current_period_end = ?, cancel_at_period_end = ?,
            canceled_at = ?, updated_at = ?
      WHERE id = ?`,
    [
      known.includes(status) ? status : row.status,
      periodEnd ? new Date(periodEnd * 1000).toISOString() : row.current_period_end,
      subscription.cancel_at_period_end ? 1 : 0,
      deleted ? now() : row.canceled_at,
      now(),
      row.id,
    ]
  );
  logEvent({
    actor: 'stripe',
    action: 'portal.subscription_updated',
    subject: row.plan_name,
    detail: `${status}${subscription.cancel_at_period_end ? ' (cancels at period end)' : ''}`,
  });
  return { ok: true, subscriptionId: row.id, status };
}

/** `invoice.payment_failed`: a renewal did not go through. */
export function markSubscriptionPastDue(stripeSubscriptionId) {
  const row = subscriptionForStripeId(stripeSubscriptionId);
  if (!row) return { ok: false, error: 'unknown_subscription' };
  db_.run("UPDATE subscriptions SET status = 'past_due', updated_at = ? WHERE id = ?", [now(), row.id]);
  logEvent({
    actor: 'stripe',
    action: 'portal.subscription_past_due',
    subject: row.plan_name,
    detail: `account ${row.account_id}`,
  });
  return { ok: true, subscriptionId: row.id };
}

/**
 * An operator's override: comp an account, correct a status, cancel a
 * subscription. Stripe is told nothing — this is the "mark it paid" equivalent
 * for access, and the ledger says who did it.
 */
export function setSubscriptionStatus(subscriptionId, status, actor = 'operator') {
  const row = db_.get('SELECT * FROM subscriptions WHERE id = ?', [subscriptionId]);
  if (!row) return null;
  db_.run('UPDATE subscriptions SET status = ?, updated_at = ? WHERE id = ?', [status, now(), row.id]);
  if (status === 'canceled') {
    db_.run('UPDATE subscriptions SET canceled_at = ? WHERE id = ?', [now(), row.id]);
  }
  logEvent({
    actor,
    action: 'portal.subscription_override',
    subject: row.plan_name,
    detail: `${row.status} -> ${status} for account ${row.account_id}`,
  });
  return db_.get('SELECT s.*, a.email FROM subscriptions s JOIN accounts a ON a.id = s.account_id WHERE s.id = ?', [row.id]);
}

/** Change the plan on a subscription, keeping the price snapshot honest. */
export function changeSubscriptionPlan(subscriptionId, planId, actor = 'operator') {
  const row = db_.get('SELECT * FROM subscriptions WHERE id = ?', [subscriptionId]);
  const plan = planById(planId);
  if (!row || !plan) return null;
  db_.run(
    `UPDATE subscriptions
        SET plan_id = ?, plan_name = ?, plan_slug = ?, price_cents = ?, currency = ?, interval = ?, seats = ?, updated_at = ?
      WHERE id = ?`,
    [plan.id, plan.name, plan.slug, plan.price_cents, plan.currency, plan.interval, plan.seats, now(), row.id]
  );
  logEvent({
    actor,
    action: 'portal.subscription_plan_changed',
    subject: plan.name,
    detail: `${row.plan_name} -> ${plan.name} for account ${row.account_id}`,
  });
  return db_.get('SELECT * FROM subscriptions WHERE id = ?', [row.id]);
}

/** Every subscription with its account, for the admin list. */
export function listSubscriptions({ status = '' } = {}) {
  const where = status ? 'WHERE s.status = ?' : '';
  return db_
    .all(
      `SELECT s.*, a.email, a.name AS account_name FROM subscriptions s
         JOIN accounts a ON a.id = s.account_id
        ${where}
        ORDER BY s.created_at DESC LIMIT 200`,
      status ? [status] : []
    )
    .map((row) => ({ ...subscriptionView(row), accountName: row.account_name }));
}

/**
 * Create a customer account for a self-serve signup. A customer is a distinct
 * kind of account: it holds a subscription and is gated on it. Staff created by
 * the owner are never customers.
 */
/**
 * Give a new customer a Cerulean identity and the credential to use it.
 *
 * Fire and forget: a signup must not fail because the identity provider is
 * briefly unreachable, and the platform row (the thing billing is keyed to)
 * already exists. A failure is logged with the address so it can be re-run.
 */
function provisionCustomer(account) {
  if (!authentikReady()) return;
  ensureCustomerIdentity(account.email, account.name)
    .then(async (result) => {
      if (!result.ok || !result.created) return;
      const message = customerLoginEmail({
        account,
        password: result.password,
        signInUrl: config.authentik.signInUrl,
      });
      const sent = await sendEmail({ to: account.email, ...message });
      if (!sent.delivered) {
        console.warn(`[authentik] credential for ${account.email} not delivered: ${sent.error || sent.provider}`);
      }
    })
    .catch((err) => console.warn(`[authentik] could not provision ${account.email}: ${err.message}`));
}

export function createCustomerAccount({ email, name, password }) {
  const existing = db_.get('SELECT * FROM accounts WHERE email = ?', [email]);
  if (existing) {
    // Someone with a staff account should not be turned into a customer by a
    // public form, and an existing customer signs in instead of signing up.
    return { ok: false, error: 'exists', account: existing };
  }
  const id = newId('acc_');
  db_.run(
    "INSERT INTO accounts (id, email, name, password_hash, role, account_kind) VALUES (?, ?, ?, ?, 'viewer', 'customer')",
    [id, email, name || email.split('@')[0], hashPassword(password)]
  );
  logEvent({ actor: 'public', action: 'portal.account_created', subject: email });
  const account = db_.get('SELECT * FROM accounts WHERE id = ?', [id]);
  // Buying a plan is not a reason to wait on an email provider, and a signup
  // must not fail because one is misconfigured: sent after the row exists, never
  // awaited, with the reason in the log when it does not go out.
  sendWelcome(account).catch((err) => console.warn(`[welcome] could not send: ${err.message}`));
  provisionCustomer(account);
  return { ok: true, account };
}

/** The public pricing page's data: plans, features and what the portal needs. */
export function publicPricing() {
  // The staff plan is comped, not sold: it never reaches a pricing page.
  const plans = listPlans({ activeOnly: true }).filter((plan) => !plan.internal);
  const brand = publicBrand();
  return {
    // Kept for compatibility with the first shape; the `brand` block is what a
    // white-labeled page actually renders.
    product: brand.name,
    vendor: brand.vendor,
    brand,
    plans,
    addons: db_
      .all('SELECT * FROM features WHERE active = 1 AND addon = 1 ORDER BY sort_order')
      .map((row) => featureView(row)),
    // What an add-on costs: a plan with `audience: 'addon'`, listed on the
    // subscribe page beside the base ladders rather than inside them. The page
    // narrows these to the capabilities the plan being bought does not include.
    addonPlans: plans.filter((plan) => plan.audience === 'addon'),
    subscribeUrl: config.subscribeUrl || '',
  };
}
