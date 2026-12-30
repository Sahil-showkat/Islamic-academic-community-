// Cloudflare Worker for Islamic Academic Community (IAC)
// Supports:
//  - /api/live-meetings (GET)
//  - /api/admin/live-meetings (POST)
//  - /api/admin/live-meetings/delete (POST)
//  - /api/register-member (POST)
//  - /api/member-cards (GET)
//  - /api/admin/members (GET)
//  - /api/admin/delete-members (POST)
//  - /api/admin/reset-all (POST)
//  - /api/reviews (GET, POST)
//  - /api/admin/reviews (GET)
//  - /api/admin/reviews/delete (POST) & DELETE /api/admin/reviews/:id

const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store'
};

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: JSON_HEADERS });
}

function isAuthorized(request, env) {
  const expected = (env && env.ADMIN_KEY) || '';
  if (!expected) return false;
  const headerKey = request.headers.get('x-admin-key') || '';
  const auth = request.headers.get('authorization') || '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  return headerKey === expected || bearer === expected;
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

async function readJsonList(kv, key) {
  if (!kv) return [];
  const raw = await kv.get(key);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function writeJsonList(kv, key, list) {
  if (!kv) return;
  await kv.put(key, JSON.stringify(list));
}

async function getMemberRegistry(kv) {
  if (!kv) return { seq: 0, members: {} };
  const raw = await kv.get('member_registry');
  if (!raw) return { seq: 0, members: {} };
  try {
    const parsed = JSON.parse(raw);
    return {
      seq: Number.isFinite(parsed.seq) ? parsed.seq : 0,
      members: parsed.members && typeof parsed.members === 'object' ? parsed.members : {}
    };
  } catch {
    return { seq: 0, members: {} };
  }
}

async function saveMemberRegistry(kv, registry) {
  if (!kv) return;
  await kv.put('member_registry', JSON.stringify(registry));
}

function formatMemberId(seq) {
  return 'IAC-2026-' + String(seq).padStart(3, '0');
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const kv = env.IAC_KV || env.KV || null;

    // --- Live Meetings ---
    if (pathname === '/api/live-meetings' && request.method === 'GET') {
      const meetings = await readJsonList(kv, 'live_meetings');
      return jsonResponse({ meetings });
    }

    if (pathname === '/api/admin/live-meetings' && request.method === 'POST') {
      if (!isAuthorized(request, env)) return jsonResponse({ error: 'Unauthorized' }, 401);
      const body = await request.json().catch(() => ({}));
      const title = String(body.title || '').trim();
      const targetUrl = String(body.url || '').trim();
      const platform = String(body.platform || 'Online Meet').trim();
      const time = String(body.time || '').trim();
      if (!title || !targetUrl) {
        return jsonResponse({ error: 'Title and URL are required.' }, 400);
      }
      const meetings = await readJsonList(kv, 'live_meetings');
      const item = {
        id: 'meet_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
        title,
        url: targetUrl,
        platform,
        time,
        createdAt: new Date().toISOString()
      };
      meetings.unshift(item);
      await writeJsonList(kv, 'live_meetings', meetings);
      return jsonResponse({ ok: true, meeting: item, meetings });
    }

    if (pathname === '/api/admin/live-meetings/delete' && request.method === 'POST') {
      if (!isAuthorized(request, env)) return jsonResponse({ error: 'Unauthorized' }, 401);
      const body = await request.json().catch(() => ({}));
      const id = String(body.id || '').trim();
      if (!id) return jsonResponse({ error: 'Meeting id is required.' }, 400);
      const meetings = await readJsonList(kv, 'live_meetings');
      const filtered = meetings.filter((m) => m.id !== id);
      await writeJsonList(kv, 'live_meetings', filtered);
      return jsonResponse({ ok: true, meetings: filtered });
    }

    // --- Members & ID Cards ---
    if (pathname === '/api/member-cards' && request.method === 'GET') {
      const email = normalizeEmail(url.searchParams.get('email'));
      if (!email) return jsonResponse({ error: 'Email is required.' }, 400);
      const registry = await getMemberRegistry(kv);
      const member = registry.members[email] || null;
      return jsonResponse({ member });
    }

    if (pathname === '/api/register-member' && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const name = String(body.name || '').trim();
      const email = normalizeEmail(body.email);
      const incomingAreas = Array.isArray(body.areas) && body.areas.length
        ? body.areas.map(a => String(a || '').trim()).filter(Boolean)
        : (body.contribution_area ? [String(body.contribution_area).trim()].filter(Boolean) : ['General Assembly']);

      if (!name || !email) {
        return jsonResponse({ error: 'Name and email are required.' }, 400);
      }

      const registry = await getMemberRegistry(kv);
      let entry = registry.members[email];
      if (!entry) {
        registry.seq += 1;
        entry = {
          id: formatMemberId(registry.seq),
          email,
          name,
          areas: [],
          roles: {}
        };
      }

      if (!Array.isArray(entry.areas)) entry.areas = [];
      if (!entry.roles || typeof entry.roles !== 'object') entry.roles = {};

      entry.name = name;
      const issuedAt = new Date().toISOString().slice(0, 10);
      for (const areaLabel of incomingAreas) {
        const areaKey = areaLabel.toLowerCase();
        if (!entry.areas.includes(areaKey)) {
          entry.areas.push(areaKey);
        }
        entry.roles[areaKey] = {
          name,
          areaLabel,
          email,
          issuedAt
        };
      }

      registry.members[email] = entry;
      await saveMemberRegistry(kv, registry);

      return jsonResponse({ ok: true, id: entry.id, member: entry });
    }

    if (pathname === '/api/admin/members' && request.method === 'GET') {
      if (!isAuthorized(request, env)) return jsonResponse({ error: 'Unauthorized' }, 401);
      const registry = await getMemberRegistry(kv);
      const members = Object.values(registry.members);
      return jsonResponse({
        members,
        nextId: formatMemberId(registry.seq + 1)
      });
    }

    if (pathname === '/api/admin/delete-members' && request.method === 'POST') {
      if (!isAuthorized(request, env)) return jsonResponse({ error: 'Unauthorized' }, 401);
      const body = await request.json().catch(() => ({}));
      const emails = Array.isArray(body.emails) ? body.emails.map(normalizeEmail) : [];
      const registry = await getMemberRegistry(kv);
      for (const em of emails) {
        delete registry.members[em];
      }
      await saveMemberRegistry(kv, registry);
      return jsonResponse({ ok: true, deletedCount: emails.length });
    }

    if (pathname === '/api/admin/reset-all' && request.method === 'POST') {
      if (!isAuthorized(request, env)) return jsonResponse({ error: 'Unauthorized' }, 401);
      await saveMemberRegistry(kv, { seq: 0, members: {} });
      return jsonResponse({ ok: true, nextId: formatMemberId(1) });
    }

    // --- Website Reviews & Admin Moderation Delete ---
    if (pathname === '/api/reviews' && request.method === 'GET') {
      const reviews = await readJsonList(kv, 'website_reviews');
      const visible = reviews.filter((r) => !r.deleted);
      return jsonResponse({ reviews: visible });
    }

    if (pathname === '/api/reviews' && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const name = String(body.name || body.author || '').trim() || 'Anonymous';
      const ratingRaw = Number(body.rating);
      const rating = Number.isFinite(ratingRaw) ? Math.min(5, Math.max(1, Math.round(ratingRaw))) : 5;
      const comment = String(body.comment || '').trim();
      if (!comment) {
        return jsonResponse({ error: 'Review comment is required.' }, 400);
      }
      const reviews = await readJsonList(kv, 'website_reviews');
      const review = {
        id: 'rev_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
        name,
        author: name,
        rating,
        comment,
        createdAt: new Date().toISOString().slice(0, 10),
        deleted: false
      };
      reviews.unshift(review);
      await writeJsonList(kv, 'website_reviews', reviews);
      const visible = reviews.filter((r) => !r.deleted);
      return jsonResponse({ ok: true, review, reviews: visible }, 201);
    }

    if (pathname === '/api/admin/reviews' && request.method === 'GET') {
      if (!isAuthorized(request, env)) return jsonResponse({ error: 'Unauthorized' }, 401);
      const reviews = await readJsonList(kv, 'website_reviews');
      return jsonResponse({ reviews: reviews.filter((r) => !r.deleted) });
    }

    const reviewIdMatch = pathname.match(/^\/api\/admin\/reviews\/([^/]+)$/);
    if (reviewIdMatch && request.method === 'DELETE') {
      if (!isAuthorized(request, env)) return jsonResponse({ error: 'Unauthorized' }, 401);
      const id = decodeURIComponent(reviewIdMatch[1]);
      const reviews = await readJsonList(kv, 'website_reviews');
      const idx = reviews.findIndex((r) => r.id === id && !r.deleted);
      if (idx === -1) return jsonResponse({ error: 'Review not found.' }, 404);
      reviews.splice(idx, 1);
      await writeJsonList(kv, 'website_reviews', reviews);
      return jsonResponse({ ok: true, deletedId: id });
    }

    if (pathname === '/api/admin/reviews/delete' && request.method === 'POST') {
      if (!isAuthorized(request, env)) return jsonResponse({ error: 'Unauthorized' }, 401);
      const body = await request.json().catch(() => ({}));
      const id = String(body.id || '').trim();
      if (!id) return jsonResponse({ error: 'Review id is required.' }, 400);
      const reviews = await readJsonList(kv, 'website_reviews');
      const next = reviews.filter((r) => r.id !== id);
      if (next.length === reviews.length) {
        return jsonResponse({ error: 'Review not found.' }, 404);
      }
      await writeJsonList(kv, 'website_reviews', next);
      return jsonResponse({ ok: true, deletedId: id });
    }

    return jsonResponse({ error: 'Not found' }, 404);
  }
};
