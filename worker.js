// Cloudflare Worker: R2 upload + shared KV member ID registry + Admin Delete for IAC
const ALLOWED_EXTS = new Set(['pdf', 'docx', 'epub', 'txt']);
const MAX_BYTES = 100 * 1024 * 1024; // 100 MB
const SEQ_KEY = 'member:seq:2026';

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin || '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, x-admin-key, Authorization',
  };
}

function json(data, status = 200, origin = '*') {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...corsHeaders(origin),
    },
  });
}

function sanitize(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function normalizeArea(area) {
  return String(area || '').trim().toLowerCase();
}

function formatMemberId(seq) {
  return `IAC-2026-${String(seq).padStart(3, '0')}`;
}

async function allocateGlobalMemberId(kv) {
  const raw = await kv.get(SEQ_KEY);
  const current = parseInt(raw || '0', 10);
  const next = Number.isFinite(current) && current >= 0 ? current + 1 : 1;
  await kv.put(SEQ_KEY, String(next));
  return formatMemberId(next);
}

function checkAdminAuth(request, env) {
  if (!env.ADMIN_KEY) {
    return { ok: false, status: 503, error: 'ADMIN_KEY secret is not configured in Cloudflare.' };
  }
  const headerKey = request.headers.get('x-admin-key') || '';
  const authHeader = request.headers.get('Authorization') || '';
  const bearerKey = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const provided = (headerKey || bearerKey).trim();
  if (!provided || provided !== String(env.ADMIN_KEY)) {
    return { ok: false, status: 401, error: 'Invalid admin password.' };
  }
  return { ok: true };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '*';

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    // Shared cross-device member registration (email -> permanent ID, multi-role reuse)
    if (url.pathname === '/api/register-member' && request.method === 'POST') {
      if (!env.IAC_REGISTRY) {
        return json({ error: 'KV namespace IAC_REGISTRY is not bound.' }, 503, origin);
      }
      try {
        const body = await request.json();
        const name = String(body.name || '').trim();
        const email = normalizeEmail(body.email);
        const area = String(body.contribution_area || body.area || '').trim();
        const areaKey = normalizeArea(area);

        if (!name || !email || !areaKey) {
          return json({ error: 'Name, email, and contribution area are required.' }, 400, origin);
        }

        const memberKey = `member:email:${email}`;
        let record = await env.IAC_REGISTRY.get(memberKey, { type: 'json' });

        if (!record) {
          const id = await allocateGlobalMemberId(env.IAC_REGISTRY);
          record = {
            id,
            email,
            name,
            areas: [],
            roles: {},
            createdAt: new Date().toISOString().slice(0, 10),
          };
        }

        if (record.areas.includes(areaKey)) {
          return json(
            {
              error: `You have already registered with ${email} for ${area} (ID: ${record.id}).`,
              alreadyInArea: true,
              member: record,
            },
            409,
            origin
          );
        }

        record.name = name;
        record.areas.push(areaKey);
        record.roles[areaKey] = {
          name,
          areaLabel: area,
          email,
          issuedAt: new Date().toISOString().slice(0, 10),
        };

        await env.IAC_REGISTRY.put(memberKey, JSON.stringify(record));
        return json({ ok: true, id: record.id, member: record }, 200, origin);
      } catch (err) {
        return json({ error: 'Failed to register member ID.' }, 500, origin);
      }
    }

    // Lookup all cards tied to an email across devices
    if (url.pathname === '/api/member-cards' && request.method === 'GET') {
      if (!env.IAC_REGISTRY) {
        return json({ error: 'KV namespace IAC_REGISTRY is not bound.' }, 503, origin);
      }
      const email = normalizeEmail(url.searchParams.get('email'));
      if (!email) {
        return json({ error: 'Email query parameter is required.' }, 400, origin);
      }
      const memberKey = `member:email:${email}`;
      const record = await env.IAC_REGISTRY.get(memberKey, { type: 'json' });
      if (!record) {
        return json({ ok: true, member: null }, 200, origin);
      }
      return json({ ok: true, member: record }, 200, origin);
    }

    // ---------------- ADMIN ENDPOINTS (Password-Protected) ----------------
    if (url.pathname === '/api/admin/members' && request.method === 'GET') {
      if (!env.IAC_REGISTRY) {
        return json({ error: 'KV namespace IAC_REGISTRY is not bound.' }, 503, origin);
      }
      const auth = checkAdminAuth(request, env);
      if (!auth.ok) return json({ error: auth.error }, auth.status, origin);

      try {
        const members = [];
        let cursor = undefined;
        do {
          const listRes = await env.IAC_REGISTRY.list({ prefix: 'member:email:', cursor });
          for (const key of listRes.keys) {
            const rec = await env.IAC_REGISTRY.get(key.name, { type: 'json' });
            if (rec) members.push(rec);
          }
          cursor = listRes.list_complete ? undefined : listRes.cursor;
        } while (cursor);

        members.sort((a, b) => String(a.id || '').localeCompare(String(b.id || '')));
        const rawSeq = await env.IAC_REGISTRY.get(SEQ_KEY);
        const seq = parseInt(rawSeq || '0', 10);
        const nextSeq = Number.isFinite(seq) && seq >= 0 ? seq + 1 : 1;

        return json({ ok: true, members, nextId: formatMemberId(nextSeq) }, 200, origin);
      } catch (err) {
        return json({ error: 'Failed to list global registrations.' }, 500, origin);
      }
    }

    if (url.pathname === '/api/admin/delete-members' && request.method === 'POST') {
      if (!env.IAC_REGISTRY) {
        return json({ error: 'KV namespace IAC_REGISTRY is not bound.' }, 503, origin);
      }
      const auth = checkAdminAuth(request, env);
      if (!auth.ok) return json({ error: auth.error }, auth.status, origin);

      try {
        const body = await request.json();
        const emails = Array.isArray(body.emails) ? body.emails : [];
        const normalized = emails.map(normalizeEmail).filter(Boolean);
        if (!normalized.length) {
          return json({ error: 'Provide at least one email to delete.' }, 400, origin);
        }

        for (const email of normalized) {
          await env.IAC_REGISTRY.delete(`member:email:${email}`);
        }

        // If no members remain, reset global counter to 0
        const remaining = await env.IAC_REGISTRY.list({ prefix: 'member:email:', limit: 1 });
        if (!remaining.keys.length) {
          await env.IAC_REGISTRY.delete(SEQ_KEY);
        }

        return json({ ok: true, deleted: normalized }, 200, origin);
      } catch (err) {
        return json({ error: 'Failed to delete selected members.' }, 500, origin);
      }
    }

    if (url.pathname === '/api/admin/reset-all' && request.method === 'POST') {
      if (!env.IAC_REGISTRY) {
        return json({ error: 'KV namespace IAC_REGISTRY is not bound.' }, 503, origin);
      }
      const auth = checkAdminAuth(request, env);
      if (!auth.ok) return json({ error: auth.error }, auth.status, origin);

      try {
        let deletedCount = 0;
        let cursor = undefined;
        do {
          const listRes = await env.IAC_REGISTRY.list({ prefix: 'member:email:', cursor });
          for (const key of listRes.keys) {
            await env.IAC_REGISTRY.delete(key.name);
            deletedCount++;
          }
          cursor = listRes.list_complete ? undefined : listRes.cursor;
        } while (cursor);

        await env.IAC_REGISTRY.delete(SEQ_KEY);
        return json({ ok: true, deletedCount, nextId: formatMemberId(1) }, 200, origin);
      } catch (err) {
        return json({ error: 'Failed to reset global registry.' }, 500, origin);
      }
    }

    if (url.pathname === '/upload' && request.method === 'POST') {
      try {
        const formData = await request.formData();
        const discipline = (formData.get('discipline') || '').toString().trim();
        const file = formData.get('file');

        if (!discipline) {
          return json({ error: 'Field / discipline is required.' }, 400, origin);
        }
        if (!file || typeof file === 'string') {
          return json({ error: 'A valid file is required.' }, 400, origin);
        }

        const ext = (file.name.split('.').pop() || '').toLowerCase();
        if (!ALLOWED_EXTS.has(ext)) {
          return json({ error: 'Unsupported file type. Allowed: PDF, DOCX, EPUB, TXT.' }, 400, origin);
        }
        if (file.size > MAX_BYTES) {
          return json({ error: 'File exceeds the 100 MB limit.' }, 413, origin);
        }

        const uploadId = `IAC-${Date.now()}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
        const safeDiscipline = sanitize(discipline) || 'general';
        const safeName = sanitize(file.name) || `submission.${ext}`;
        const key = `${safeDiscipline}/${uploadId}-${safeName}`;

        await env.IAC_UPLOADS.put(key, file.stream(), {
          httpMetadata: {
            contentType: file.type || 'application/octet-stream',
          },
          customMetadata: {
            uploadId,
            discipline,
            originalName: file.name,
            uploadedAt: new Date().toISOString(),
          },
        });

        // Optional: notify Formspree if FORMSPREE_ENDPOINT is configured
        if (env.FORMSPREE_ENDPOINT) {
          fetch(env.FORMSPREE_ENDPOINT, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({
              _subject: `New IAC Work Upload: ${file.name}`,
              uploadId,
              discipline,
              fileName: file.name,
              sizeMB: (file.size / (1024 * 1024)).toFixed(2),
              r2Key: key,
            }),
          }).catch(() => {});
        }

        return json({ ok: true, id: uploadId, key }, 200, origin);
      } catch (err) {
        return json({ error: 'Upload processing failed.' }, 500, origin);
      }
    }

    // --------------------------------------------------------------
    // Live Meetings (Google Meet, Zoom, etc.) — Shared Cloudflare KV
    // --------------------------------------------------------------
    const MEETINGS_KEY = 'live_meetings:list';

    if (url.pathname === '/api/live-meetings' && request.method === 'GET') {
      if (!env.IAC_REGISTRY) {
        return json({ meetings: [] }, 200, origin);
      }
      const raw = await env.IAC_REGISTRY.get(MEETINGS_KEY);
      let meetings = [];
      try {
        const parsed = raw ? JSON.parse(raw) : [];
        meetings = Array.isArray(parsed) ? parsed : [];
      } catch (e) {
        meetings = [];
      }
      return json({ meetings }, 200, origin);
    }

    if (url.pathname === '/api/admin/live-meetings' && request.method === 'POST') {
      const auth = checkAdminAuth(request, env);
      if (!auth.ok) return json({ error: auth.error }, auth.status, origin);
      if (!env.IAC_REGISTRY) {
        return json({ error: 'IAC_REGISTRY KV is not configured.' }, 500, origin);
      }
      let body = {};
      try {
        body = await request.json();
      } catch (e) {
        return json({ error: 'Invalid JSON body.' }, 400, origin);
      }
      const title = String(body.title || '').trim().slice(0, 120);
      const urlStr = String(body.url || '').trim();
      const platform = String(body.platform || 'Online Meet').trim().slice(0, 40);
      const timeNote = String(body.time || '').trim().slice(0, 80);

      if (!title || !urlStr) {
        return json({ error: 'Title and meeting link are required.' }, 400, origin);
      }
      if (!/^https?:\/\//i.test(urlStr)) {
        return json({ error: 'Meeting link must start with https:// or http://.' }, 400, origin);
      }

      const raw = await env.IAC_REGISTRY.get(MEETINGS_KEY);
      let meetings = [];
      try {
        const parsed = raw ? JSON.parse(raw) : [];
        meetings = Array.isArray(parsed) ? parsed : [];
      } catch (e) {
        meetings = [];
      }

      const meeting = {
        id: 'meet-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
        title,
        url: urlStr,
        platform,
        time: timeNote,
        createdAt: new Date().toISOString()
      };
      meetings.unshift(meeting);
      await env.IAC_REGISTRY.put(MEETINGS_KEY, JSON.stringify(meetings));
      return json({ ok: true, meeting, meetings }, 200, origin);
    }

    if (url.pathname === '/api/admin/live-meetings/delete' && request.method === 'POST') {
      const auth = checkAdminAuth(request, env);
      if (!auth.ok) return json({ error: auth.error }, auth.status, origin);
      if (!env.IAC_REGISTRY) {
        return json({ error: 'IAC_REGISTRY KV is not configured.' }, 500, origin);
      }
      let body = {};
      try {
        body = await request.json();
      } catch (e) {
        return json({ error: 'Invalid JSON body.' }, 400, origin);
      }
      const id = String(body.id || '').trim();
      if (!id) {
        return json({ error: 'Meeting ID is required.' }, 400, origin);
      }

      const raw = await env.IAC_REGISTRY.get(MEETINGS_KEY);
      let meetings = [];
      try {
        const parsed = raw ? JSON.parse(raw) : [];
        meetings = Array.isArray(parsed) ? parsed : [];
      } catch (e) {
        meetings = [];
      }
      const filtered = meetings.filter(m => m && m.id !== id);
      await env.IAC_REGISTRY.put(MEETINGS_KEY, JSON.stringify(filtered));
      return json({ ok: true, meetings: filtered }, 200, origin);
    }

    // Serve static assets when deployed together with the HTML site
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response('Not Found', { status: 404 });
  },
};
