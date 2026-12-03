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

/* ---------- Arsa Tarama: Parsel bazlı bulut yardımcıları ---------- */
function normMahalle(s) {
    return String(s || '')
        .replace(/İ/g, 'i').replace(/I/g, 'i').replace(/ı/g, 'i')
        .replace(/Ğ/g, 'g').replace(/ğ/g, 'g')
        .replace(/Ü/g, 'u').replace(/ü/g, 'u')
        .replace(/Ş/g, 's').replace(/ş/g, 's')
        .replace(/Ö/g, 'o').replace(/ö/g, 'o')
        .replace(/Ç/g, 'c').replace(/ç/g, 'c')
        .toLowerCase().replace(/mahallesi|mah\.?/g, '').replace(/[^a-z0-9]/g, '');
}

function kvkkTemizMi(kayit) {
    const metin = JSON.stringify(kayit || {});
    if (/"(tc|tckn|tcKimlik|malik|malikler|adSoyad)"\s*:/i.test(metin)) return false;
    return true;
}

function arsaKayitDurumu(k) {
    if (!k) return 'eksik';
    if (k.tkgmDurum === 'askida' || k.tkgmDurum === 'tevhid_askida') return 'askida';
    if (k.tkgmDurum === 'yok') return 'yok';
    const bbVar = !!(k.mevcutBina && Array.isArray(k.mevcutBina.bagimsizBolumler) && k.mevcutBina.bagimsizBolumler.length)
        || !!(Array.isArray(k.bbHamSatirlar) && k.bbHamSatirlar.length);
    if (k.bbGuncelleme || bbVar) return 'ok';
    if (k.imar) return 'imar';
    return 'taslak';
}

function arsaKayitBirlestir(eski, yeni) {
    if (!eski) return yeni;
    const eskiDurum = arsaKayitDurumu(eski);
    const yeniDurum = arsaKayitDurumu(yeni);
    // Dolu TKGM (ok) kaydı, sonradan gelen askida/yok/taslak kaydıyla ezilmez
    if (eskiDurum === 'ok' && (yeniDurum === 'askida' || yeniDurum === 'yok' || yeniDurum === 'taslak')) {
        return eski;
    }
    const birlesik = Object.assign({}, eski, yeni);
    const ep = eski.parsel || {};
    const yp = yeni.parsel || {};
    birlesik.parsel = Object.assign({}, ep, yp);
    for (const alan of ['alan', 'nitelik', 'mevkii', 'zeminTip', 'pafta', 'ilce', 'mahalle']) {
        if ((yp[alan] == null || yp[alan] === '') && ep[alan] != null && ep[alan] !== '') {
            birlesik.parsel[alan] = ep[alan];
        }
    }
    if (eski.imar && !yeni.imar) birlesik.imar = eski.imar;
    if (eski.mevcutBina && !yeni.mevcutBina && yeniDurum !== 'askida' && yeniDurum !== 'yok') {
        birlesik.mevcutBina = eski.mevcutBina;
    }
    if (eski.bbHamSatirlar && eski.bbHamSatirlar.length && (!yeni.bbHamSatirlar || !yeni.bbHamSatirlar.length) && yeniDurum !== 'askida' && yeniDurum !== 'yok') {
        birlesik.bbHamSatirlar = eski.bbHamSatirlar;
    }
    if (eski.binalar && eski.binalar.length && (!yeni.binalar || !yeni.binalar.length) && yeniDurum !== 'askida' && yeniDurum !== 'yok') {
        birlesik.binalar = eski.binalar;
    }
    if (yeniDurum === 'ok') {
        delete birlesik.tkgmDurum;
        delete birlesik.tkgmMesaj;
        delete birlesik.tkgmSorguTarihi;
    }
    return birlesik;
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

            // 5. Arsa Tarama: Bulut Durum Özeti
            if (request.method === 'GET' && path === '/api/arsa/durum') {
                const res = await env.MIMZ_DB.prepare(
                    'SELECT paket, durum, COUNT(*) AS adet, MAX(updated_at) AS son_guncelleme FROM arsa_parseller GROUP BY paket, durum'
                ).all();
                const paketler = {};
                for (const r of (res.results || [])) {
                    const p = paketler[r.paket] = paketler[r.paket] || { paket: r.paket, toplam: 0, ok: 0, askida: 0, yok: 0, imar: 0, sonGuncelleme: null };
                    const n = Number(r.adet || 0);
                    p.toplam += n;
                    if (r.durum === 'ok') p.ok += n;
                    else if (r.durum === 'askida') p.askida += n;
                    else if (r.durum === 'yok') p.yok += n;
                    else p.imar += n;
                    if (r.son_guncelleme && (!p.sonGuncelleme || r.son_guncelleme > p.sonGuncelleme)) {
                        p.sonGuncelleme = r.son_guncelleme;
                    }
                }
                return jsonResponse({ ok: true, paketler: Object.values(paketler) });
            }

            // 6. Arsa Tarama: Tamamlanan ID listesi (Opera & CLI hızlı atlama için)
            if (request.method === 'GET' && path === '/api/arsa/tamamlanan') {
                const paket = (url.searchParams.get('paket') || '').trim();
                const mahalle = normMahalle(url.searchParams.get('mahalle') || '');
                let stmt;
                if (paket) {
                    stmt = env.MIMZ_DB.prepare(
                        "SELECT parsel_id, durum, updated_at FROM arsa_parseller WHERE paket = ? AND durum IN ('ok', 'askida', 'yok')"
                    ).bind(paket);
                } else if (mahalle) {
                    stmt = env.MIMZ_DB.prepare(
                        "SELECT parsel_id, durum, updated_at FROM arsa_parseller WHERE mahalle_norm = ? AND durum IN ('ok', 'askida', 'yok')"
                    ).bind(mahalle);
                } else {
                    return jsonResponse({ ok: false, error: 'paket veya mahalle parametresi gerekli.' }, 400);
                }
                const res = await stmt.all();
                const rows = res.results || [];
                const ids = [];
                const okIds = [];
                const askidaIds = [];
                let sonGuncelleme = null;
                for (const r of rows) {
                    ids.push(r.parsel_id);
                    if (r.durum === 'ok') okIds.push(r.parsel_id);
                    else askidaIds.push(r.parsel_id);
                    if (r.updated_at && (!sonGuncelleme || r.updated_at > sonGuncelleme)) sonGuncelleme = r.updated_at;
                }
                return jsonResponse({ ok: true, paket: paket || null, toplam: ids.length, ids, okIds, askidaIds, sonGuncelleme });
            }

            // 7. Arsa Tarama: Paket parsellerini çek (artımlı ?since= veya sayfalı)
            if (request.method === 'GET' && path === '/api/arsa/parseller') {
                const paket = (url.searchParams.get('paket') || '').trim();
                if (!paket) return jsonResponse({ ok: false, error: 'paket parametresi gerekli.' }, 400);
                const since = (url.searchParams.get('since') || '').trim();
                const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit') || 500)));
                const offset = Math.max(0, Number(url.searchParams.get('offset') || 0));

                const res = since
                    ? await env.MIMZ_DB.prepare(
                        'SELECT parsel_id, durum, kayit_json, updated_at FROM arsa_parseller WHERE paket = ? AND updated_at > ? ORDER BY updated_at ASC LIMIT ? OFFSET ?'
                    ).bind(paket, since, limit, offset).all()
                    : await env.MIMZ_DB.prepare(
                        'SELECT parsel_id, durum, kayit_json, updated_at FROM arsa_parseller WHERE paket = ? ORDER BY parsel_id ASC LIMIT ? OFFSET ?'
                    ).bind(paket, limit, offset).all();

                const rows = res.results || [];
                const parseller = [];
                let sonGuncelleme = null;
                for (const r of rows) {
                    try { parseller.push(JSON.parse(r.kayit_json)); } catch (e) {}
                    if (r.updated_at && (!sonGuncelleme || r.updated_at > sonGuncelleme)) sonGuncelleme = r.updated_at;
                }
                return jsonResponse({ ok: true, paket, adet: parseller.length, offset, limit, sonGuncelleme, parseller });
            }

            // 8. Arsa Tarama: Tek veya toplu parsel kaydet (atomik birleştirmeli UPSERT)
            if ((request.method === 'POST' || request.method === 'PUT') && (path === '/api/arsa/parsel' || path === '/api/arsa/parseller')) {
                const body = await request.json();
                const paket = String(body.paket || '').trim();
                if (!paket) return jsonResponse({ ok: false, error: 'paket alanı gerekli.' }, 400);

                const gelen = Array.isArray(body.parseller) ? body.parseller : (body.parsel ? [body.parsel] : []);
                if (!gelen.length) return jsonResponse({ ok: false, error: 'parsel veya parseller[] gerekli.' }, 400);
                if (gelen.length > 50) return jsonResponse({ ok: false, error: 'Tek istekte en fazla 50 parsel gönderilebilir.' }, 400);

                const clientId = String(body.clientId || request.headers.get('X-Client-Id') || '');
                const nowIso = new Date().toISOString();
                const idList = [];
                const temizGelen = [];

                for (const k of gelen) {
                    if (!k || typeof k !== 'object') continue;
                    const pr = k.parsel || {};
                    const pid = String(k.id || (pr.ada && pr.parsel ? `${pr.ada}/${pr.parsel}` : '')).trim();
                    if (!pid || !pid.includes('/')) continue;
                    if (!kvkkTemizMi(k)) {
                        return jsonResponse({ ok: false, error: `KVKK engeli: ${pid} kaydında kişisel veri alanı bulundu.` }, 400);
                    }
                    temizGelen.push({ pid, kayit: Object.assign({}, k, { id: pid }) });
                    idList.push(pid);
                }

                if (!temizGelen.length) return jsonResponse({ ok: false, error: 'Geçerli ada/parsel kaydı yok.' }, 400);

                // Mevcut kayıtları oku ki dolu TKGM kaydı yanlışlıkla ezilmesin
                const placeholders = idList.map(() => '?').join(',');
                const existingRes = await env.MIMZ_DB.prepare(
                    `SELECT parsel_id, kayit_json FROM arsa_parseller WHERE paket = ? AND parsel_id IN (${placeholders})`
                ).bind(paket, ...idList).all();
                const existingMap = new Map();
                for (const r of (existingRes.results || [])) {
                    try { existingMap.set(r.parsel_id, JSON.parse(r.kayit_json)); } catch (e) {}
                }

                const stmts = [];
                for (const { pid, kayit } of temizGelen) {
                    const birlesik = arsaKayitBirlestir(existingMap.get(pid) || null, kayit);
                    const mahNorm = normMahalle((birlesik.parsel && (birlesik.parsel.tkgmMahalle || birlesik.parsel.mahalle)) || '');
                    const durum = arsaKayitDurumu(birlesik);
                    stmts.push(
                        env.MIMZ_DB.prepare(
                            'INSERT OR REPLACE INTO arsa_parseller (paket, parsel_id, mahalle_norm, durum, kayit_json, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
                        ).bind(paket, pid, mahNorm, durum, JSON.stringify(birlesik), clientId, nowIso)
                    );
                }

                await env.MIMZ_DB.batch(stmts);
                return jsonResponse({ ok: true, paket, yazilan: stmts.length, updatedAt: nowIso });
            }

            // 9. Arsa Tarama: Hedef parsel kuyruğunu buluta yükle (paket + kadastro mahalle)
            if ((request.method === 'POST' || request.method === 'PUT') && path === '/api/arsa/kuyruk') {
                const body = await request.json();
                const paket = String(body.paket || '').trim();
                if (!paket) return jsonResponse({ ok: false, error: 'paket alanı gerekli.' }, 400);
                const temizle = Boolean(body.temizle);
                const ogeler = Array.isArray(body.ogeler) ? body.ogeler : [];
                if (ogeler.length > 100) return jsonResponse({ ok: false, error: 'Tek istekte en fazla 100 kuyruk öğesi gönderilebilir.' }, 400);

                const stmts = [];
                if (temizle) {
                    stmts.push(env.MIMZ_DB.prepare('DELETE FROM arsa_kuyruk WHERE paket = ?').bind(paket));
                }
                for (const o of ogeler) {
                    const pid = String((typeof o === 'string' ? o : o && o.id) || '').trim();
                    if (!pid || !pid.includes('/')) continue;
                    const mah = String((typeof o === 'object' && o && o.mahalle) || body.mahalle || '').trim();
                    const sira = Number((typeof o === 'object' && o && o.sira) || 0) || 0;
                    stmts.push(
                        env.MIMZ_DB.prepare(
                            'INSERT OR REPLACE INTO arsa_kuyruk (paket, tkgm_mahalle, mahalle_norm, parsel_id, sira) VALUES (?, ?, ?, ?, ?)'
                        ).bind(paket, mah, normMahalle(mah), pid, sira)
                    );
                }
                if (stmts.length) await env.MIMZ_DB.batch(stmts);
                return jsonResponse({ ok: true, paket, yazilan: ogeler.length });
            }

            // 10. Arsa Tarama: Buluttan otomatik kalan parsel listesini çek (Opera & CLI için)
            if (request.method === 'GET' && path === '/api/arsa/kalan') {
                const paket = (url.searchParams.get('paket') || '').trim();
                const mahalleHam = (url.searchParams.get('mahalle') || '').trim();
                const mahNorm = normMahalle(mahalleHam);
                if (!paket) return jsonResponse({ ok: false, error: 'paket parametresi gerekli.' }, 400);

                // Önce paket+mahalle eşleşmesi dene; mahalle eşleşmezse (ör. belediye adı) tüm paketin kalanını dön
                let rows = [];
                let mahalleFiltreli = false;
                if (mahNorm) {
                    const resMah = await env.MIMZ_DB.prepare(
                        `SELECT k.parsel_id, k.tkgm_mahalle
                         FROM arsa_kuyruk k
                         LEFT JOIN arsa_parseller p
                           ON p.paket = k.paket AND p.parsel_id = k.parsel_id AND p.durum IN ('ok', 'askida', 'yok')
                         WHERE k.paket = ? AND k.mahalle_norm = ? AND p.parsel_id IS NULL
                         ORDER BY k.sira ASC`
                    ).bind(paket, mahNorm).all();
                    const kuyrukVar = await env.MIMZ_DB.prepare(
                        'SELECT COUNT(*) AS cnt FROM arsa_kuyruk WHERE paket = ? AND mahalle_norm = ?'
                    ).bind(paket, mahNorm).first();
                    if (kuyrukVar && Number(kuyrukVar.cnt) > 0) {
                        rows = resMah.results || [];
                        mahalleFiltreli = true;
                    }
                }
                if (!mahalleFiltreli) {
                    const resTum = await env.MIMZ_DB.prepare(
                        `SELECT k.parsel_id, k.tkgm_mahalle
                         FROM arsa_kuyruk k
                         LEFT JOIN arsa_parseller p
                           ON p.paket = k.paket AND p.parsel_id = k.parsel_id AND p.durum IN ('ok', 'askida', 'yok')
                         WHERE k.paket = ? AND p.parsel_id IS NULL
                         ORDER BY k.sira ASC`
                    ).bind(paket).all();
                    rows = resTum.results || [];
                }

                // Mahalle dağılımı özeti (kullanıcıya hangi TKGM mahallesinde kaç parsel kaldığını göstermek için)
                const ozetRes = await env.MIMZ_DB.prepare(
                    `SELECT k.tkgm_mahalle AS mahalle, COUNT(*) AS kalan
                     FROM arsa_kuyruk k
                     LEFT JOIN arsa_parseller p
                       ON p.paket = k.paket AND p.parsel_id = k.parsel_id AND p.durum IN ('ok', 'askida', 'yok')
                     WHERE k.paket = ? AND p.parsel_id IS NULL
                     GROUP BY k.tkgm_mahalle`
                ).bind(paket).all();

                return jsonResponse({
                    ok: true,
                    paket,
                    mahalle: mahalleFiltreli ? mahalleHam : null,
                    kalanSayisi: rows.length,
                    ids: rows.map(r => r.parsel_id),
                    mahalleDagilimi: (ozetRes.results || []).map(x => ({ mahalle: x.mahalle || '', kalan: Number(x.kalan || 0) }))
                });
            }

            return jsonResponse({ ok: false, error: 'Endpoint bulunamadı.' }, 404);
        } catch (err) {
            return jsonResponse({ ok: false, error: err.message || 'Sunucu hatası' }, 500);
        }
    },
};
