/**
 * MİMZ OFİS - CLOUDFLARE WORKERS + D1 + KV SENKRONİZASYON SUNUCUSU
 */

const CORS_HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Ofis-Key, X-Client-Id',
    'Access-Control-Max-Age': '86400',
};

function jsonResponse(data, status = 200, extraHeaders = {}) {
    return new Response(JSON.stringify(data), {
        status,
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            ...CORS_HEADERS,
            ...extraHeaders,
        },
    });
}

function isAuthorized(request, url, env) {
    const expected = (env.OFIS_API_KEY || '').trim();
    if (!expected) return true;
    const headerKey = (request.headers.get('X-Ofis-Key') || '').trim();
    const queryKey = (url.searchParams.get('key') || '').trim();
    return headerKey === expected || queryKey === expected;
}

let lastDailyBackupDate = '';

async function assembleStateFromD1(env, metaRow = null) {
    let meta = metaRow;
    let projRows;
    let noteRows;

    if (meta && meta.custom_folders !== undefined) {
        const [projRes, noteRes] = await env.MIMZ_DB.batch([
            env.MIMZ_DB.prepare('SELECT data FROM ofis_projects ORDER BY sort_order ASC'),
            env.MIMZ_DB.prepare('SELECT data FROM ofis_notes ORDER BY sort_order ASC'),
        ]);
        projRows = projRes;
        noteRows = noteRes;
    } else {
        const [metaRes, projRes, noteRes] = await env.MIMZ_DB.batch([
            env.MIMZ_DB.prepare('SELECT custom_folders, version, updated_by, updated_at FROM ofis_meta WHERE id = ?').bind('main'),
            env.MIMZ_DB.prepare('SELECT data FROM ofis_projects ORDER BY sort_order ASC'),
            env.MIMZ_DB.prepare('SELECT data FROM ofis_notes ORDER BY sort_order ASC'),
        ]);
        meta = (metaRes.results && metaRes.results[0]) || null;
        projRows = projRes;
        noteRows = noteRes;
    }

    if (!meta) {
        return {
            version: 0,
            projects: [],
            officeNotes: [],
            customFolders: [],
            updatedBy: '',
            updatedAt: null,
        };
    }

    const projects = (projRows.results || []).map(r => JSON.parse(r.data));
    const officeNotes = (noteRows.results || []).map(r => JSON.parse(r.data));
    const customFolders = JSON.parse(meta.custom_folders || '[]');

    return {
        version: Number(meta.version || 1),
        projects,
        officeNotes,
        customFolders,
        updatedBy: meta.updated_by || '',
        updatedAt: meta.updated_at || null,
    };
}

async function updateKvSnapshots(env, stateObj) {
    if (!env.MIMZ_KV) return;
    try {
        const serialized = JSON.stringify(stateObj);
        await env.MIMZ_KV.put('state:latest', serialized);
        const today = new Date().toISOString().slice(0, 10);
        if (lastDailyBackupDate !== today) {
            const backupKey = `backup:${today}`;
            const existingBackup = await env.MIMZ_KV.get(backupKey);
            if (!existingBackup) {
                await env.MIMZ_KV.put(backupKey, serialized, {
                    expirationTtl: 60 * 60 * 24 * 60, // 60 gün günlük yedek sakla
                });
            }
            lastDailyBackupDate = today;
        }
    } catch (e) {
        console.warn('KV snapshot uyarısı (D1 sağlam):', e.message);
    }
}

export default {
    async fetch(request, env, ctx) {
        if (request.method === 'OPTIONS') {
            return new Response(null, { status: 204, headers: CORS_HEADERS });
        }

        const url = new URL(request.url);
        const path = url.pathname;

        try {
            // 1. Genel Sağlık Kontrolü (Public - hassas içerik döndürmez)
            if (request.method === 'GET' && (path === '/' || path === '/api/health')) {
                const [metaRes, projCountRes, noteCountRes] = await env.MIMZ_DB.batch([
                    env.MIMZ_DB.prepare('SELECT version, updated_at, custom_folders FROM ofis_meta WHERE id = ?').bind('main'),
                    env.MIMZ_DB.prepare('SELECT COUNT(*) AS cnt FROM ofis_projects'),
                    env.MIMZ_DB.prepare('SELECT COUNT(*) AS cnt FROM ofis_notes'),
                ]);
                const meta = (metaRes.results && metaRes.results[0]) || null;
                const projCountRow = (projCountRes.results && projCountRes.results[0]) || null;
                const noteCountRow = (noteCountRes.results && noteCountRes.results[0]) || null;
                const customFolders = meta ? JSON.parse(meta.custom_folders || '[]') : [];

                return jsonResponse({
                    ok: true,
                    service: 'mimz-ofis-sync',
                    storage: 'Cloudflare D1 + KV',
                    version: meta ? Number(meta.version) : 0,
                    projectCount: projCountRow ? Number(projCountRow.cnt) : 0,
                    noteCount: noteCountRow ? Number(noteCountRow.cnt) : 0,
                    folderCount: customFolders.length,
                    updatedAt: meta ? meta.updated_at : null,
                });
            }

            // Bundan sonraki endpointler X-Ofis-Key gerektirir
            if (!isAuthorized(request, url, env)) {
                return jsonResponse({ ok: false, error: 'Yetkisiz erişim (Geçersiz Ofis Erişim Anahtarı).' }, 401);
            }

            // 2. Durumu Getir (Sadece değiştiyse tam veri döndürür)
            if (request.method === 'GET' && path === '/api/state') {
                const sinceParam = url.searchParams.get('since');
                const meta = await env.MIMZ_DB
                    .prepare('SELECT version, updated_by, updated_at FROM ofis_meta WHERE id = ?')
                    .bind('main')
                    .first();

                if (!meta) {
                    return jsonResponse({
                        ok: true,
                        changed: true,
                        version: 0,
                        projects: [],
                        officeNotes: [],
                        customFolders: [],
                        updatedBy: '',
                        updatedAt: null,
                    });
                }

                const serverVersion = Number(meta.version || 1);
                if (sinceParam !== null && sinceParam !== '' && Number(sinceParam) === serverVersion) {
                    return jsonResponse({
                        ok: true,
                        changed: false,
                        version: serverVersion,
                        updatedBy: meta.updated_by || '',
                        updatedAt: meta.updated_at || null,
                    });
                }

                // Önce KV önbelleğinden sürüm eşleşmesi ile hızlı okuma dene
                if (env.MIMZ_KV) {
                    try {
                        const cached = await env.MIMZ_KV.get('state:latest', 'json');
                        if (cached && Number(cached.version) === serverVersion) {
                            return jsonResponse({
                                ok: true,
                                changed: true,
                                source: 'kv',
                                ...cached,
                            });
                        }
                    } catch (e) {}
                }

                // KV boşsa veya sürüm gerideyse D1'den tek batch'te oku ve KV'yi tazele
                const assembled = await assembleStateFromD1(env);
                ctx.waitUntil(updateKvSnapshots(env, assembled));

                return jsonResponse({
                    ok: true,
                    changed: true,
                    source: 'd1',
                    ...assembled,
                });
            }

            // 3. Durumu Kaydet (D1'e atomik ve fark-bazlı yazım + KV snapshot)
            if ((request.method === 'PUT' || request.method === 'POST') && path === '/api/state') {
                const body = await request.json();
                const projects = Array.isArray(body.projects) ? body.projects : null;
                const officeNotes = Array.isArray(body.officeNotes) ? body.officeNotes : null;
                const customFolders = Array.isArray(body.customFolders) ? body.customFolders : [];
                const clientId = String(body.clientId || request.headers.get('X-Client-Id') || '');
                const allowEmpty = Boolean(body.allowEmpty);

                if (!projects || !officeNotes) {
                    return jsonResponse({ ok: false, error: 'Geçersiz veri formatı.' }, 400);
                }

                const [existingProjRes, existingNoteRes, metaRes] = await env.MIMZ_DB.batch([
                    env.MIMZ_DB.prepare('SELECT id, sort_order, data FROM ofis_projects'),
                    env.MIMZ_DB.prepare('SELECT id, sort_order, data FROM ofis_notes'),
                    env.MIMZ_DB.prepare('SELECT version FROM ofis_meta WHERE id = ?').bind('main'),
                ]);
                const meta = (metaRes.results && metaRes.results[0]) || null;

                const existingProjs = existingProjRes.results || [];
                const existingNotes = existingNoteRes.results || [];

                if (projects.length === 0 && existingProjs.length > 0 && !allowEmpty) {
                    return jsonResponse({
                        ok: false,
                        error: 'Güvenlik: Boş proje listesi mevcut bulut verisinin üzerine yazılamaz.',
                    }, 400);
                }

                const nowIso = new Date().toISOString();
                const newVersion = (meta ? Number(meta.version) : 0) + 1;
                const stmts = [];

                // Meta güncelle
                stmts.push(
                    env.MIMZ_DB
                        .prepare('INSERT OR REPLACE INTO ofis_meta (id, custom_folders, version, updated_by, updated_at) VALUES (?, ?, ?, ?, ?)')
                        .bind('main', JSON.stringify(customFolders), newVersion, clientId, nowIso)
                );

                // Projeler fark analizi
                const existingProjMap = new Map(existingProjs.map(r => [String(r.id), r]));
                const incomingProjIds = new Set();
                projects.forEach((proj, idx) => {
                    const pid = String(proj.id);
                    incomingProjIds.add(pid);
                    const serialized = JSON.stringify(proj);
                    const prev = existingProjMap.get(pid);
                    if (!prev || prev.sort_order !== idx || prev.data !== serialized) {
                        stmts.push(
                            env.MIMZ_DB
                                .prepare('INSERT OR REPLACE INTO ofis_projects (id, sort_order, data, updated_at) VALUES (?, ?, ?, ?)')
                                .bind(pid, idx, serialized, nowIso)
                        );
                    }
                });
                for (const prevId of existingProjMap.keys()) {
                    if (!incomingProjIds.has(prevId)) {
                        stmts.push(env.MIMZ_DB.prepare('DELETE FROM ofis_projects WHERE id = ?').bind(prevId));
                    }
                }

                // Ofis Notları fark analizi
                const existingNoteMap = new Map(existingNotes.map(r => [String(r.id), r]));
                const incomingNoteIds = new Set();
                officeNotes.forEach((note, idx) => {
                    const nid = String(note.id);
                    incomingNoteIds.add(nid);
                    const serialized = JSON.stringify(note);
                    const prev = existingNoteMap.get(nid);
                    if (!prev || prev.sort_order !== idx || prev.data !== serialized) {
                        stmts.push(
                            env.MIMZ_DB
                                .prepare('INSERT OR REPLACE INTO ofis_notes (id, sort_order, data, updated_at) VALUES (?, ?, ?, ?)')
                                .bind(nid, idx, serialized, nowIso)
                        );
                    }
                });
                for (const prevId of existingNoteMap.keys()) {
                    if (!incomingNoteIds.has(prevId)) {
                        stmts.push(env.MIMZ_DB.prepare('DELETE FROM ofis_notes WHERE id = ?').bind(prevId));
                    }
                }

                await env.MIMZ_DB.batch(stmts);

                const fullState = {
                    version: newVersion,
                    projects,
                    officeNotes,
                    customFolders,
                    updatedBy: clientId,
                    updatedAt: nowIso,
                };
                ctx.waitUntil(updateKvSnapshots(env, fullState));

                return jsonResponse({
                    ok: true,
                    version: newVersion,
                    updatedAt: nowIso,
                    updatedBy: clientId,
                    writtenStatements: stmts.length,
                });
            }

            // 4. Anlık Yedek İndirme & Günlük KV Yedeklerini Listeleme
            if (request.method === 'GET' && path === '/api/backup') {
                const state = await assembleStateFromD1(env);
                const dateStr = new Date().toISOString().slice(0, 10);
                return new Response(JSON.stringify({ ...state, exportedAt: new Date().toISOString() }, null, 2), {
                    status: 200,
                    headers: {
                        'Content-Type': 'application/json; charset=utf-8',
                        'Content-Disposition': `attachment; filename="mimz_ofis_yedek_${dateStr}.json"`,
                        ...CORS_HEADERS,
                    },
                });
            }

            if (request.method === 'GET' && path === '/api/backups') {
                const dateParam = url.searchParams.get('date');
                if (dateParam && env.MIMZ_KV) {
                    const snap = await env.MIMZ_KV.get(`backup:${dateParam}`, 'json');
                    if (!snap) return jsonResponse({ ok: false, error: 'Bu tarihe ait KV yedeği bulunamadı.' }, 404);
                    return jsonResponse({ ok: true, date: dateParam, data: snap });
                }
                const list = env.MIMZ_KV ? await env.MIMZ_KV.list({ prefix: 'backup:' }) : { keys: [] };
                return jsonResponse({
                    ok: true,
                    backups: (list.keys || []).map(k => k.name.replace('backup:', '')),
                });
            }

            return jsonResponse({ ok: false, error: 'Endpoint bulunamadı.' }, 404);
        } catch (err) {
            return jsonResponse({ ok: false, error: err.message || 'Sunucu hatası' }, 500);
        }
    },
};
