import { db_, now } from '../db/index.js';
import { normalizeNumber, formatNumber } from '../lib/e164.js';
import { resolveNumber, addListing, listingsFor, mergeNumbers, normalizeName } from '../lib/registry.js';
import { notFound, badRequest } from '../lib/errors.js';
import * as v from '../lib/validate.js';
import { logEvent } from '../lib/audit.js';
import { applyAfterChange } from '../telephony/index.js';
import { chargesForNumber, repriceCurrentMonth } from '../lib/rentals.js';
import { assignNumberBilling, releaseNumberBilling } from '../lib/number-lifecycle.js';
import { syncNumberToListing } from '../lib/profile.js';
import { syncMailboxNumbers } from '../lib/mail-accounts.js';

/**
 * A route whose success can change the generated dialplan.
 *
 * A DID *is* a number joined to an extension, so creating, editing, deleting
 * or merging a number can rewrite `extensions.conf`. The handler runs first,
 * so a rejected request never touches the switch, and the reply says whether
 * the change reached it. Nothing here needs an operator to press Apply.
 */
const withSwitch = (handler) => async (request, reply) => {
  const result = await handler(request, reply);
  const applied = await applyAfterChange(request);
  return applied ? { ...(result || {}), applied } : result;
};

const agentOnNumber = (table, numberId) =>
  numberId
    ? db_.get(`SELECT name FROM ${table} WHERE number_id = ? ORDER BY name LIMIT 1`, [numberId])?.name || ''
    : '';

const numberView = (row, extra = {}) => {
  // Which agent answers this line, derived from the agent tables. A number can
  // be attached to a voice agent and to an interview agent; either makes it in
  // use, and the list shows which one so a line is never silently occupied.
  const voiceAgent =
    row.voice_agent_name !== undefined ? row.voice_agent_name || '' : agentOnNumber('voice_agents', row.id);
  const interviewAgent =
    row.interview_agent_name !== undefined ? row.interview_agent_name || '' : agentOnNumber('interview_agents', row.id);
  return {
  id: row.id,
  e164: row.e164,
  display: formatNumber(row.e164),
  country: row.country,
  national: row.national,
  ext: row.ext,
  lineType: row.line_type,
  carrier: row.carrier,
  region: row.region,
  timezone: row.timezone,
  status: row.status,
  visibility: row.visibility,
  trust: row.trust_score,
  verifiedAt: row.verified_at,
  source: row.source,
  // Who holds the number on the platform, when a customer rented it.
  accountId: row.account_id || '',
  // A rented line carries where it came from and what it costs a month. Empty
  // provider means an operator typed the row in and there is no rent.
  provider: row.provider || '',
  providerRef: row.provider_ref || '',
  monthlyCostCents: Number(row.monthly_cost_cents || 0),
  currency: row.cost_currency || 'USD',
  nextBillingAt: row.next_billing_at || null,
  rentedAt: row.rented_at || null,
  releasedAt: row.released_at || null,
  // How a call to this number is answered: voice, straight to the fax machine,
  // or voice with T.38 detection handing a fax call over mid-ring.
  faxMode: row.fax_mode || 'voice',
  // The raster a fax line sends with unless the operator says otherwise.
  faxPreset: row.fax_preset || 'letter',
  // A number is "in use" when an agent answers it. An extension on the same
  // line is a person, not an agent, and is shown separately.
  voiceAgent,
  interviewAgent,
  inUse: !!(voiceAgent || interviewAgent),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  ...extra,
  };
};

const listingView = (row) => ({
  id: row.id,
  name: row.name,
  kind: row.kind,
  category: row.category,
  address: row.address,
  city: row.city,
  country: row.country,
  website: row.website,
  email: row.email,
  languages: row.languages,
  tags: row.tags,
  domain: row.domain_slug,
  verifiedAt: row.verified_at,
  updatedAt: row.updated_at,
});

function readListing(body) {
  return {
    name: v.str(body.name, { name: 'name', max: 160 }),
    kind: v.oneOf(body.kind || 'business', ['person', 'business', 'service', 'government', 'emergency'], 'kind'),
    category: v.str(body.category, { name: 'category', max: 80, required: false }),
    address: v.str(body.address, { name: 'address', max: 200, required: false }),
    city: v.str(body.city, { name: 'city', max: 80, required: false }),
    country: v.str(body.country, { name: 'country', max: 2, required: false }).toUpperCase(),
    website: v.url(body.website),
    email: v.email(body.email, { required: false }),
    languages: v.csvList(body.languages),
    tags: v.csvList(body.tags),
    domainSlug: v.str(body.domain, { name: 'domain', max: 120, required: false }),
  };
}

export default async function registryRoutes(app) {
  // Reads need registry:read; anything that changes data needs registry:write.
  app.addHook('preHandler', async (request) => {
    const scope = ['GET', 'HEAD', 'OPTIONS'].includes(request.method) ? 'registry:read' : 'registry:write';
    await app.authenticateAny(request, scope);
  });

  app.get('/numbers', async (request) => {
    const query = request.query || {};
    const limit = v.integer(query.limit, { name: 'limit', min: 1, max: 100, required: false, fallback: 25 });
    const page = v.integer(query.page, { name: 'page', min: 1, max: 10000, required: false, fallback: 1 });
    const search = v.str(query.q, { name: 'q', max: 120, required: false });
    const country = v.str(query.country, { name: 'country', max: 2, required: false }).toUpperCase();
    const status = v.str(query.status, { name: 'status', max: 20, required: false });

    const where = [];
    const params = [];
    if (country) {
      where.push('n.country = ?');
      params.push(country);
    }
    if (status) {
      where.push('n.status = ?');
      params.push(status);
    }
    if (search) {
      const digits = search.replace(/\D/g, '');
      const like = `%${search.toLowerCase()}%`;
      if (digits.length >= 3) {
        where.push('(n.e164 LIKE ? OR l.name_norm LIKE ?)');
        params.push(`%${digits}%`, like);
      } else {
        where.push('l.name_norm LIKE ?');
        params.push(like);
      }
    }

    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const rows = db_.all(
      `SELECT n.*, l.id AS listing_id, l.name AS listing_name, l.kind AS listing_kind,
              l.category AS listing_category, l.city AS listing_city,
              (SELECT e.extension FROM extensions e WHERE e.number_id = n.id
                UNION
               SELECT e2.extension FROM extension_numbers en JOIN extensions e2 ON e2.id = en.extension_id
                WHERE en.number_id = n.id
                LIMIT 1) AS extension,
              (SELECT name FROM voice_agents WHERE number_id = n.id ORDER BY name LIMIT 1) AS voice_agent_name,
              (SELECT name FROM interview_agents WHERE number_id = n.id ORDER BY name LIMIT 1) AS interview_agent_name
         FROM numbers n
         LEFT JOIN listings l ON l.number_id = n.id
         LEFT JOIN extensions e ON e.number_id = n.id
         ${clause}
        GROUP BY n.id
        ORDER BY n.updated_at DESC
        LIMIT ? OFFSET ?`,
      [...params, limit, (page - 1) * limit]
    );

    const total =
      db_.get(
        `SELECT COUNT(DISTINCT n.id) AS n FROM numbers n LEFT JOIN listings l ON l.number_id = n.id ${clause}`,
        params
      )?.n || 0;

    return {
      items: rows.map((row) =>
        numberView(row, {
          name: row.listing_name || '',
          kind: row.listing_kind || '',
          category: row.listing_category || '',
          city: row.listing_city || '',
          extension: row.extension || '',
          listingCount: db_.get('SELECT COUNT(*) AS n FROM listings WHERE number_id = ?', [row.id]).n,
        })
      ),
      total,
      page,
      pages: Math.max(1, Math.ceil(total / limit)),
    };
  });

  app.post('/numbers', withSwitch(async (request, reply) => {
    const body = request.body || {};
    const resolved = resolveNumber(body.number, {
      visibility: body.visibility ? v.oneOf(body.visibility, ['public', 'unlisted', 'private'], 'visibility') : undefined,
      lineType: body.lineType,
      carrier: v.str(body.carrier, { name: 'carrier', max: 80, required: false }),
      region: v.str(body.region, { name: 'region', max: 120, required: false }),
      source: 'operator',
    });

    let listing = null;
    if (v.str(body.name, { name: 'name', max: 160, required: false })) {
      listing = addListing(resolved.id, readListing(body));
    }

    logEvent({
      actor: request.account?.email || request.apiKey?.label || 'api',
      action: resolved.created ? 'registry.number_created' : 'registry.number_touched',
      subject: resolved.e164,
      ip: request.ip,
    });

    reply.status(resolved.created ? 201 : 200);
    return {
      number: numberView(resolved.number),
      listing: listing ? listingView(listing.listing) : null,
      created: resolved.created,
      deduplicated: !resolved.created,
      parsed: resolved.parsed.valid === false ? { reason: resolved.parsed.reason, valid: false } : { valid: true },
    };
  }));

  app.get('/numbers/:id', async (request) => {
    const row = db_.get('SELECT * FROM numbers WHERE id = ? OR e164 = ?', [request.params.id, request.params.id]);
    if (!row) throw notFound('Number not found');
    // A number rings a line either as its primary DID or as one of the extra
    // DIDs it answers (`extension_numbers`). Reading only the primary column
    // made every second DID on an account look unassigned on this screen.
    const extension = db_.get(
      `SELECT e.* FROM extensions e WHERE e.number_id = ?
        UNION
       SELECT e.* FROM extension_numbers en JOIN extensions e ON e.id = en.extension_id WHERE en.number_id = ?
        LIMIT 1`,
      [row.id, row.id]
    );
    // The holder, named. The console used to say only "a customer", which is a
    // claim the Customers screen could not back up when the account holding the
    // number is a staff account: the number named a customer that was nowhere
    // to be found. The screen now has the account itself, so it can say who and
    // link to them.
    const account = row.account_id
      ? db_.get('SELECT id, email, name, company, account_kind, role FROM accounts WHERE id = ?', [row.account_id])
      : null;
    const calls = db_.all(
      'SELECT * FROM calls WHERE from_number = ? OR to_number = ? ORDER BY started_at DESC LIMIT 10',
      [row.e164, row.e164]
    );
    return {
      number: numberView(row, {
        voiceAgent: agentOnNumber('voice_agents', row.id),
        interviewAgent: agentOnNumber('interview_agents', row.id),
      }),
      account: account
        ? {
            id: account.id,
            email: account.email,
            name: account.name || '',
            company: account.company || '',
            kind: account.account_kind || 'staff',
            role: account.role || '',
          }
        : null,
      listings: listingsFor(row.id).map(listingView),
      // Rent history for a rented line: the months this number has cost money.
      charges: chargesForNumber(row.id),
      extension: extension ? { id: extension.id, extension: extension.extension, name: extension.display_name } : null,
      calls: calls.map((c) => ({
        id: c.id,
        direction: c.direction,
        from: c.from_number,
        to: c.to_number,
        startedAt: c.started_at,
        duration: c.duration,
        disposition: c.disposition,
      })),
    };
  });

  app.patch('/numbers/:id', withSwitch(async (request) => {
    const row = db_.get('SELECT * FROM numbers WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Number not found');
    // Whoever held it before the patch: a number moving away still has to lose
    // its alias on the old account's mailbox, which the new row cannot say.
    const previousAccountId = row.account_id;
    const body = request.body || {};
    const patch = {};
    if (body.status !== undefined) {
      patch.status = v.oneOf(body.status, ['registered', 'active', 'reserved', 'ported', 'retired'], 'status');
    }
    if (body.visibility !== undefined) {
      patch.visibility = v.oneOf(body.visibility, ['public', 'unlisted', 'private'], 'visibility');
    }
    if (body.lineType !== undefined) {
      patch.line_type = v.oneOf(body.lineType, ['fixed', 'mobile', 'voip', 'tollfree', 'premium', 'unknown'], 'lineType');
    }
    if (body.carrier !== undefined) patch.carrier = v.str(body.carrier, { name: 'carrier', max: 80, required: false });
    if (body.region !== undefined) patch.region = v.str(body.region, { name: 'region', max: 120, required: false });
    if (body.timezone !== undefined) patch.timezone = v.str(body.timezone, { name: 'timezone', max: 60, required: false });
    // Fax on this number is a routing decision, and it rewrites the dialplan:
    // 'fax' answers as a machine, 'auto' answers voice and takes a T.38 call
    // over when the far end turns out to be one.
    if (body.faxMode !== undefined) patch.fax_mode = v.oneOf(body.faxMode, ['voice', 'fax', 'auto'], 'faxMode');
    // Text, photo, mixed or superfine: what this line sends when nobody chooses.
    if (body.faxPreset !== undefined) {
      patch.fax_preset = v.oneOf(body.faxPreset, ['letter', 'photo', 'mixed', 'superfine'], 'faxPreset');
    }
    if (body.trust !== undefined) patch.trust_score = v.integer(body.trust, { name: 'trust', min: 0, max: 100 });
    // What the carrier charges for this line each month. 0 is allowed and means
    // "not priced": the screen then shows no rent rather than an invented one.
    if (body.monthlyCostCents !== undefined) {
      patch.monthly_cost_cents = v.integer(body.monthlyCostCents, {
        name: 'monthlyCostCents',
        min: 0,
        max: 10_000_00,
      });
    }
    if (body.currency !== undefined) {
      patch.cost_currency = (v.str(body.currency, { name: 'currency', max: 3, required: false }) || 'USD').toUpperCase();
    }
    // Handing a number to a customer, or taking it back: by account email, like
    // every other assignment in the console, and '' releases it.
    if (body.account !== undefined) {
      const email = v.str(body.account, { name: 'account', max: 160, required: false });
      if (!email) patch.account_id = null;
      else {
        const target = db_.get('SELECT id FROM accounts WHERE email = ?', [email]);
        if (!target) throw notFound(`No account with the email ${email}`);
        patch.account_id = target.id;
      }
    }
    if (!Object.keys(patch).length) throw badRequest('Nothing to update');

    const sets = Object.keys(patch).map((k) => `${k} = ?`).join(', ');
    db_.run(`UPDATE numbers SET ${sets}, updated_at = ? WHERE id = ?`, [...Object.values(patch), now(), row.id]);
    const fresh = db_.get('SELECT * FROM numbers WHERE id = ?', [row.id]);
    // A customer who asked to be listed gets their new number listed too, and a
    // number taken back stops carrying their directory entry.
    let billing = null;
    if (body.account !== undefined) {
      syncNumberToListing(fresh.id);
      // The money follows the line in the same action: assigning puts the
      // current and future rent on the account, releasing takes it off and
      // clears it from any unpaid bill. Neither is a separate chore.
      billing = patch.account_id
        ? assignNumberBilling(fresh.id, patch.account_id)
        : releaseNumberBilling(fresh.id);
      // The mailbox follows the number: a new first number becomes the address,
      // a second becomes an alias, and a released one stops being either. Both
      // sides are synced, because a transfer empties one and fills the other.
      for (const accountId of new Set([previousAccountId, fresh.account_id].filter(Boolean))) {
        await syncMailboxNumbers(accountId);
      }
    }
    // A corrected price is booked in the same action: waiting for the sweep
    // would leave this month's bill claiming the old figure.
    const rent =
      body.monthlyCostCents !== undefined || body.currency !== undefined ? repriceCurrentMonth(fresh) : null;
    logEvent({
      actor: request.account?.email || request.apiKey?.label || 'api',
      action: 'registry.number_updated',
      subject: fresh.e164,
      detail: JSON.stringify(patch),
      ip: request.ip,
    });
    return {
      number: numberView(fresh),
      billing,
      rent: rent
        ? { period: rent.period, amountCents: rent.amount_cents, currency: rent.currency, status: rent.status }
        : null,
    };
  }));

  app.post('/numbers/:id/listings', async (request, reply) => {
    const row = db_.get('SELECT * FROM numbers WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Number not found');
    const result = addListing(row.id, readListing(request.body || {}));
    reply.status(result.created ? 201 : 200);
    return { listing: listingView(result.listing), created: result.created, deduplicated: !result.created };
  });

  app.patch('/listings/:id', async (request) => {
    const row = db_.get('SELECT * FROM listings WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Listing not found');
    const body = request.body || {};
    const patch = {};
    if (body.name !== undefined) {
      patch.name = v.str(body.name, { name: 'name', max: 160 });
      patch.name_norm = normalizeName(patch.name);
    }
    for (const [key, column, max] of [
      ['category', 'category', 80],
      ['address', 'address', 200],
      ['city', 'city', 80],
      ['country', 'country', 2],
      ['languages', 'languages', 200],
      ['tags', 'tags', 200],
    ]) {
      if (body[key] !== undefined) patch[column] = v.str(body[key], { name: key, max, required: false });
    }
    if (body.kind !== undefined) {
      patch.kind = v.oneOf(body.kind, ['person', 'business', 'service', 'government', 'emergency'], 'kind');
    }
    if (body.website !== undefined) patch.website = v.url(body.website);
    if (body.email !== undefined) patch.email = v.email(body.email, { required: false });
    if (!Object.keys(patch).length) throw badRequest('Nothing to update');

    const sets = Object.keys(patch).map((k) => `${k} = ?`).join(', ');
    db_.run(`UPDATE listings SET ${sets}, updated_at = ? WHERE id = ?`, [...Object.values(patch), now(), row.id]);
    logEvent({ actor: request.account?.email || 'api', action: 'registry.listing_updated', subject: row.id, ip: request.ip });
    return { listing: listingView(db_.get('SELECT * FROM listings WHERE id = ?', [row.id])) };
  });

  app.delete('/listings/:id', async (request) => {
    const row = db_.get('SELECT * FROM listings WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Listing not found');
    db_.run('DELETE FROM listings WHERE id = ?', [row.id]);
    logEvent({ actor: request.account?.email || 'api', action: 'registry.listing_deleted', subject: row.id, ip: request.ip });
    return { ok: true };
  });

  app.delete('/numbers/:id', { preHandler: app.requireRole('owner', 'operator') }, withSwitch(async (request) => {
    const row = db_.get('SELECT * FROM numbers WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Number not found');
    db_.tx(() => {
      db_.run('DELETE FROM numbers WHERE id = ?', [row.id]);
    });
    logEvent({ actor: request.account.email, action: 'registry.number_deleted', subject: row.e164, ip: request.ip });
    return { ok: true, deleted: row.e164 };
  }));

  app.post('/numbers/merge', withSwitch(async (request) => {
    const body = request.body || {};
    const into = v.str(body.into, { name: 'into', max: 60 });
    const from = v.str(body.from, { name: 'from', max: 60 });
    const result = mergeNumbers(into, from, request.account?.email || 'api', v.str(body.reason, { name: 'reason', max: 200, required: false }));
    logEvent({ actor: request.account?.email || 'api', action: 'registry.numbers_merged', subject: result.merged, detail: JSON.stringify({ into }), ip: request.ip });
    return { number: numberView(result.into), merged: result.merged };
  }));

  app.post('/numbers/:id/verify', async (request) => {
    const row = db_.get('SELECT * FROM numbers WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Number not found');
    const stamp = now();
    db_.run('UPDATE numbers SET verified_at = ?, trust_score = MIN(100, trust_score + 15), updated_at = ? WHERE id = ?', [
      stamp,
      stamp,
      row.id,
    ]);
    db_.run('UPDATE listings SET verified_at = COALESCE(verified_at, ?), updated_at = ? WHERE number_id = ?', [stamp, stamp, row.id]);
    logEvent({ actor: request.account?.email || 'api', action: 'registry.number_verified', subject: row.e164, ip: request.ip });
    return { number: numberView(db_.get('SELECT * FROM numbers WHERE id = ?', [row.id])) };
  });

  /** Quick check used by the UI before creating a number. */
  app.get('/numbers/lookup/:value', async (request) => {
    const parsed = normalizeNumber(request.params.value);
    if (!parsed.ok) return { found: false, parsed };
    const row = db_.get('SELECT * FROM numbers WHERE e164 = ?', [parsed.e164]);
    return {
      found: !!row,
      parsed,
      number: row ? numberView(row, { listings: listingsFor(row.id).map(listingView) }) : null,
    };
  });
}
