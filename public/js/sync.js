/* ===== MİMZ OFİS - CLOUDFLARE WORKERS (D1 + KV) & YEREL AĞ SENKRONİZASYONU ===== */
const myClientId = 'usr_' + Date.now().toString(36) + '_' + Math.random().toString(36).substring(2, 6);
const isGitHubPages = (typeof window !== 'undefined' && window.location && window.location.hostname.endsWith('github.io'));
const isServerHosted = (window.location.protocol === 'http:' || window.location.protocol === 'https:') && !isGitHubPages;

let syncWs = null;
let syncSaveTimeout = null;
let isSyncConnected = false;
let serverInfo = null;
let hasPendingSyncChange = false;
let wsReconnectTimeout = null;
let wsReconnectAttempts = 0;
let wsListenersAttached = false;

// Cloudflare D1 + KV Senkronizasyon Durumu
let isCloudActive = false;
let cloudServerVersion = 0;
let cloudPollTimeout = null;
let isSavingToCloud = false;
let pendingCloudSave = false;
let lastLocalSaveAt = 0;
let cloudListenersAttached = false;

let lastNetBadgeStatus = null;
let lastNetBadgeText = null;
let lastUserActivityAt = Date.now();
let lastActivityStampAt = 0;
let syncWindowFocused = typeof document !== 'undefined' && typeof document.hasFocus === 'function' ? document.hasFocus() : true;
let isPollingCloud = false;
let lastCloudPollAt = 0;
let cloudConsecutiveErrors = 0;

function recordSyncActivity() {
    const now = Date.now();
    if ((now - lastActivityStampAt) < 2000) return;
    lastActivityStampAt = now;
    lastUserActivityAt = now;
}

function updateNetworkBadge(status, text) {
    if (lastNetBadgeStatus === status && lastNetBadgeText === text) return;
    lastNetBadgeStatus = status;
    lastNetBadgeText = text;
    const dot = document.getElementById('net-dot');
    const label = document.getElementById('net-status-text');
    if (dot) dot.className = 'net-dot ' + status;
    if (label) label.textContent = text;
}

function switchNetTab(tab) {
    const btnCloud = document.getElementById('tab-btn-cloud');
    const btnLan = document.getElementById('tab-btn-lan');
    const contentCloud = document.getElementById('net-tab-cloud-content');
    const contentLan = document.getElementById('net-tab-lan-content');

    if (tab === 'cloud') {
        if (btnCloud) btnCloud.classList.add('active');
        if (btnLan) btnLan.classList.remove('active');
        if (contentCloud) contentCloud.style.display = 'flex';
        if (contentLan) contentLan.style.display = 'none';
    } else {
        if (btnCloud) btnCloud.classList.remove('active');
        if (btnLan) btnLan.classList.add('active');
        if (contentCloud) contentCloud.style.display = 'none';
        if (contentLan) contentLan.style.display = 'flex';
    }
}

/* ===== CLOUDFLARE BULUT YÖNETİMİ ===== */
function getCloudCredentials() {
    let url = (localStorage.getItem('mimzCloudUrl') || '').trim();
    let key = (localStorage.getItem('mimzCloudKey') || '').trim();
    if ((!url || !key) && window.CLOUD_CONFIG) {
        if (!url && window.CLOUD_CONFIG.workerUrl) url = window.CLOUD_CONFIG.workerUrl.trim();
        if (!key && window.CLOUD_CONFIG.apiKey) key = window.CLOUD_CONFIG.apiKey.trim();
    }
    url = url.replace(/\/+$/, '');
    return { url, key };
}

async function cloudRequest(path, options = {}) {
    const { url, key } = getCloudCredentials();
    if (!url) throw new Error('Cloudflare Worker URL tanımlı değil.');
    const headers = {
        'X-Client-Id': myClientId,
        ...(key ? { 'X-Ofis-Key': key } : {}),
        ...(options.headers || {}),
    };
    const res = await fetch(url + path, {
        ...options,
        headers,
        cache: 'no-store',
    });
    const text = await res.text();
    let data = {};
    try {
        data = text ? JSON.parse(text) : {};
    } catch (e) {
        throw new Error('Sunucu geçersiz yanıt döndürdü (HTTP ' + res.status + ').');
    }
    if (!res.ok || data.ok === false) {
        throw new Error(data.error || ('HTTP ' + res.status));
    }
    return data;
}

function applyRemoteCloudState(data, showNotification = false) {
    if (!data) return;
    if (Array.isArray(data.projects)) {
        projects = data.projects;
        projects.forEach((p, idx) => {
            const isDummy = p.tasks && p.tasks.length === 5 && p.tasks[0].text === 'KAT PLANLARINA SIVALAR';
            if (isDummy && typeof createRuhsatProject === 'function') {
                projects[idx] = createRuhsatProject(p.metadata);
            }
        });
        localStorage.setItem('mimzProjects', JSON.stringify(projects));
    }
    if (Array.isArray(data.officeNotes)) {
        officeNotes = data.officeNotes;
        localStorage.setItem('mimzOfficeNotes', JSON.stringify(officeNotes));
    }
    if (Array.isArray(data.customFolders)) {
        customFolders = data.customFolders.map(f => (f || '').trim()).filter(Boolean);
        localStorage.setItem('mimzCustomFolders', JSON.stringify(customFolders));
    }
    if (typeof data.version === 'number') {
        cloudServerVersion = data.version;
    }

    if (typeof extractAndRegisterKnownFolders === 'function') {
        extractAndRegisterKnownFolders(false);
    }
    refreshAllViews();
    if (typeof renderOfficeNotes === 'function') renderOfficeNotes(true);

    if (showNotification) {
        showToast('Bulut: Ekip arkadaşınızın değişikliği eşitlendi.', 'info');
    }
}

async function initCloudSync() {
    const statusInd = document.getElementById('cloud-status-indicator');
    const urlInput = document.getElementById('cloud-url-input');
    const keyInput = document.getElementById('cloud-key-input');

    const { url, key } = getCloudCredentials();
    if (urlInput) urlInput.value = url;
    if (keyInput) keyInput.value = key;

    if (!url || !key) {
        if (statusInd) {
            statusInd.textContent = 'Bağlı Değil (Worker URL ve Anahtar girin)';
            statusInd.style.color = '#ff9f43';
        }
        return false;
    }

    try {
        if (statusInd) {
            statusInd.textContent = 'Cloudflare D1/KV bağlanıyor...';
            statusInd.style.color = '#70a1ff';
        }

        const data = await cloudRequest('/api/state');
        const hasRemoteData =
            (Array.isArray(data.projects) && data.projects.length > 0) ||
            (Array.isArray(data.officeNotes) && data.officeNotes.length > 0);

        if (hasRemoteData) {
            applyRemoteCloudState(data, false);
        } else {
            await uploadLocalDataToCloud(false);
        }

        isCloudActive = true;
        updateNetworkBadge('online', '🟢 Cloudflare Bulut Canlı');
        if (statusInd) {
            statusInd.textContent = '🟢 Bağlı (Cloudflare D1 + KV · Canlı Eşitleniyor)';
            statusInd.style.color = '#2ed573';
        }

        startCloudPolling();
        return true;
    } catch (err) {
        console.error('Cloudflare bağlantı hatası:', err);
        isCloudActive = false;
        if (statusInd) {
            statusInd.textContent = 'Bağlantı hatası: ' + err.message;
            statusInd.style.color = '#ff4757';
        }
        updateNetworkBadge('offline', '🟠 Bulut Bağlantı Hatası (Tıklayın)');
        return false;
    }
}

function getAdaptiveCloudPollInterval() {
    if (cloudConsecutiveErrors > 0) {
        return Math.min(60000, 8000 * Math.pow(2, cloudConsecutiveErrors - 1));
    }
    if (!syncWindowFocused) return 45000;
    const idleMs = Date.now() - lastUserActivityAt;
    if (idleMs > 300000) return 45000; // >5 dk hareketsiz
    if (idleMs > 60000) return 20000;  // 1-5 dk hareketsiz
    return 8000;                        // aktif çalışma
}

function scheduleNextCloudPoll() {
    if (cloudPollTimeout) {
        clearTimeout(cloudPollTimeout);
        cloudPollTimeout = null;
    }
    if (!isCloudActive) return;
    if (document.visibilityState === 'hidden') return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    const intervalMs = getAdaptiveCloudPollInterval();
    cloudPollTimeout = setTimeout(pollCloudChanges, intervalMs);
}

function requestImmediateCloudPoll() {
    if (!isCloudActive) return;
    if (document.visibilityState === 'hidden') return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    if (isPollingCloud) return;
    const elapsed = Date.now() - lastCloudPollAt;
    if (elapsed < 3000) {
        if (!cloudPollTimeout) scheduleNextCloudPoll();
        return;
    }
    pollCloudChanges();
}

async function pollCloudChanges() {
    if (!isCloudActive) return;
    if (document.visibilityState === 'hidden') return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    if (isPollingCloud) return;

    // Aktif yerel kaydetme sürerken uzak veriyi üzerine yazma
    if (isSavingToCloud || pendingCloudSave || (Date.now() - lastLocalSaveAt < 1800)) {
        scheduleNextCloudPoll();
        return;
    }

    isPollingCloud = true;
    lastCloudPollAt = Date.now();
    try {
        const res = await cloudRequest('/api/state?since=' + encodeURIComponent(cloudServerVersion));
        cloudConsecutiveErrors = 0;
        if (res.changed && typeof res.version === 'number' && res.version > cloudServerVersion) {
            if (res.updatedBy && res.updatedBy === myClientId) {
                cloudServerVersion = res.version;
            } else {
                applyRemoteCloudState(res, true);
            }
        }
        updateNetworkBadge('online', '🟢 Cloudflare Bulut Canlı');
    } catch (err) {
        cloudConsecutiveErrors++;
        console.warn('Cloudflare senkronizasyon kontrol uyarısı:', err.message);
        updateNetworkBadge('offline', '🟠 Bulut Tekrar Deneniyor...');
    } finally {
        isPollingCloud = false;
        scheduleNextCloudPoll();
    }
}

function startCloudPolling() {
    if (!cloudListenersAttached) {
        cloudListenersAttached = true;
        ['pointerdown', 'keydown', 'mousemove', 'touchstart'].forEach((evt) => {
            window.addEventListener(evt, recordSyncActivity, { passive: true });
        });
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'hidden') {
                stopCloudPolling();
                flushPendingSyncChange();
            } else if (isCloudActive) {
                recordSyncActivity();
                requestImmediateCloudPoll();
            }
        });
        window.addEventListener('focus', () => {
            syncWindowFocused = true;
            recordSyncActivity();
            if (isCloudActive) requestImmediateCloudPoll();
        });
        window.addEventListener('blur', () => {
            syncWindowFocused = false;
        });
        window.addEventListener('online', () => {
            cloudConsecutiveErrors = 0;
            if (isCloudActive) {
                updateNetworkBadge('online', '🟢 Cloudflare Bulut Canlı');
                if (hasPendingSyncChange) flushPendingSyncChange();
                requestImmediateCloudPoll();
            }
        });
        window.addEventListener('offline', () => {
            stopCloudPolling();
            if (isCloudActive) {
                updateNetworkBadge('offline', '🟠 Çevrimdışı (Yerel Kayıt Aktif)');
            }
        });
    }
    scheduleNextCloudPoll();
}

function stopCloudPolling() {
    if (cloudPollTimeout) {
        clearTimeout(cloudPollTimeout);
        cloudPollTimeout = null;
    }
}

async function saveAndConnectCloud() {
    const urlInput = document.getElementById('cloud-url-input');
    const keyInput = document.getElementById('cloud-key-input');
    const url = (urlInput ? urlInput.value : '').trim().replace(/\/+$/, '');
    const key = (keyInput ? keyInput.value : '').trim();

    if (!url || !key) {
        alert('Lütfen hem Cloudflare Worker Adresi hem de Ofis Erişim Anahtarı alanlarını doldurun.');
        return;
    }

    localStorage.setItem('mimzCloudUrl', url);
    localStorage.setItem('mimzCloudKey', key);
    showToast('Bilgiler kaydedildi, Cloudflare bulutuna bağlanılıyor...', 'info');

    const success = await initCloudSync();
    if (success) {
        showToast('✅ Cloudflare D1 + KV bulut veritabanına bağlandı!', 'info');
    }
}

async function flushCloudSave(retryOnErr = true) {
    if (!isCloudActive) return;
    if (isSavingToCloud) {
        pendingCloudSave = true;
        return;
    }

    isSavingToCloud = true;
    pendingCloudSave = false;
    lastLocalSaveAt = Date.now();

    try {
        const res = await cloudRequest('/api/state', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                projects,
                officeNotes,
                customFolders,
                clientId: myClientId,
            }),
        });
        if (typeof res.version === 'number') {
            cloudServerVersion = res.version;
        }
        updateNetworkBadge('online', '🟢 Cloudflare Bulut Canlı');
    } catch (err) {
        console.error('Cloudflare kaydetme hatası:', err.message);
        updateNetworkBadge('offline', '🟠 Bulut Kayıt Bekliyor...');
        if (retryOnErr) {
            setTimeout(() => flushCloudSave(false), 3000);
        }
    } finally {
        isSavingToCloud = false;
        if (pendingCloudSave) {
            flushCloudSave(true);
        }
    }
}

async function uploadLocalDataToCloud(showAlert = true) {
    const { url, key } = getCloudCredentials();
    if (!url || !key) {
        alert('Önce Cloudflare Worker URL ve Anahtar bilgilerinizi kaydedip bağlanmalısınız.');
        return;
    }
    if (showAlert && !confirm('Bu tarayıcıdaki mevcut yerel projeler, notlar ve klasörler Cloudflare bulut veritabanına yüklenecektir. Devam edilsin mi?')) return;

    try {
        const res = await cloudRequest('/api/state', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                projects,
                officeNotes,
                customFolders,
                clientId: myClientId,
                allowEmpty: true,
            }),
        });
        if (typeof res.version === 'number') {
            cloudServerVersion = res.version;
        }
        if (showAlert) {
            showToast('✅ Yerel veriler ve klasörler Cloudflare bulutuna yüklendi!', 'info');
        }
    } catch (e) {
        if (showAlert) alert('Yükleme hatası: ' + e.message);
        else console.error('Cloudflare ilk yükleme hatası:', e.message);
    }
}

function disconnectCloud() {
    if (!confirm('Özel Cloudflare bağlantı bilgileri bu tarayıcıdan temizlenecek (varsayılan yapılandırma varsa tekrar bağlanır). Onaylıyor musunuz?')) return;
    localStorage.removeItem('mimzCloudUrl');
    localStorage.removeItem('mimzCloudKey');
    stopCloudPolling();
    isCloudActive = false;
    cloudServerVersion = 0;

    const urlInput = document.getElementById('cloud-url-input');
    const keyInput = document.getElementById('cloud-key-input');
    if (urlInput) urlInput.value = '';
    if (keyInput) keyInput.value = '';

    const statusInd = document.getElementById('cloud-status-indicator');
    if (statusInd) {
        statusInd.textContent = 'Bağlantı sıfırlandı.';
        statusInd.style.color = '#ff9f43';
    }
    initSyncEngine();
    showToast('Bulut bağlantısı sıfırlandı.');
}

/* ===== BİRLEŞİK DEĞİŞİKLİK BİLDİRİMİ ===== */
function executeServerSync() {
    hasPendingSyncChange = false;
    if (syncSaveTimeout) {
        clearTimeout(syncSaveTimeout);
        syncSaveTimeout = null;
    }
    if (isCloudActive) {
        if (typeof navigator === 'undefined' || navigator.onLine !== false) {
            flushCloudSave(true);
        } else {
            hasPendingSyncChange = true;
        }
    }

    if (isServerHosted) {
        const payload = { projects, officeNotes, customFolders };
        if (syncWs && syncWs.readyState === WebSocket.OPEN) {
            syncWs.send(JSON.stringify({
                type: 'SAVE_STATE',
                clientId: myClientId,
                data: payload
            }));
        } else if (serverInfo) {
            fetch('/api/save', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    projects: projects,
                    officeNotes: officeNotes,
                    customFolders: customFolders,
                    senderId: myClientId
                })
            }).catch(() => {});
        }
    }
}

function flushPendingSyncChange() {
    if (!hasPendingSyncChange && !syncSaveTimeout) return;
    executeServerSync();
}

function notifyServerStateChange() {
    lastLocalSaveAt = Date.now();
    hasPendingSyncChange = true;
    if (syncSaveTimeout) clearTimeout(syncSaveTimeout);
    syncSaveTimeout = setTimeout(() => {
        syncSaveTimeout = null;
        executeServerSync();
    }, 700);
}

/* ===== SENKRONİZASYON MOTORU BAŞLATICI ===== */
async function initSyncEngine() {
    const cloudConnected = await initCloudSync();
    if (cloudConnected) return;

    if (isServerHosted) {
        const hasNodeServer = await fetchServerInfo();
        if (hasNodeServer) {
            attachWsLifecycleListeners();
            connectWebSocket();
        }
    } else if (!isCloudActive) {
        updateNetworkBadge('local', 'Bulut / Ağ Ayarları (Tıklayın)');
    }
}

function attachWsLifecycleListeners() {
    if (wsListenersAttached) return;
    wsListenersAttached = true;
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') {
            flushPendingSyncChange();
            if (wsReconnectTimeout) {
                clearTimeout(wsReconnectTimeout);
                wsReconnectTimeout = null;
            }
        } else if (!isCloudActive && isServerHosted && serverInfo) {
            if (!syncWs || (syncWs.readyState !== WebSocket.OPEN && syncWs.readyState !== WebSocket.CONNECTING)) {
                wsReconnectAttempts = 0;
                connectWebSocket();
            }
        }
    });
    window.addEventListener('online', () => {
        if (!isCloudActive && isServerHosted && serverInfo) {
            if (!syncWs || (syncWs.readyState !== WebSocket.OPEN && syncWs.readyState !== WebSocket.CONNECTING)) {
                wsReconnectAttempts = 0;
                connectWebSocket();
            }
        }
    });
}

function scheduleWsReconnect() {
    if (wsReconnectTimeout) return;
    if (document.visibilityState === 'hidden') return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    const delay = Math.min(30000, 3000 * Math.pow(2, wsReconnectAttempts));
    wsReconnectAttempts = Math.min(wsReconnectAttempts + 1, 5);
    wsReconnectTimeout = setTimeout(() => {
        wsReconnectTimeout = null;
        connectWebSocket();
    }, delay);
}

async function fetchServerInfo() {
    try {
        const r = await fetch('/api/info');
        if (!r.ok) return false;
        const data = await r.json();
        serverInfo = data;
        renderNetworkIpList();
        return true;
    } catch (e) {
        return false;
    }
}

function connectWebSocket() {
    if (syncWs && (syncWs.readyState === WebSocket.OPEN || syncWs.readyState === WebSocket.CONNECTING)) {
        return;
    }
    if (document.visibilityState === 'hidden') return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;

    const wsProto = window.location.protocol === 'https:' ? 'wss://' : 'ws://';
    const wsUrl = wsProto + window.location.host;

    updateNetworkBadge('offline', 'Ağa Bağlanıyor...');

    try {
        syncWs = new WebSocket(wsUrl);
    } catch (e) {
        updateNetworkBadge('offline', 'Bağlantı Hatası');
        scheduleWsReconnect();
        return;
    }

    syncWs.onopen = () => {
        isSyncConnected = true;
        wsReconnectAttempts = 0;
        if (wsReconnectTimeout) {
            clearTimeout(wsReconnectTimeout);
            wsReconnectTimeout = null;
        }
        syncWs.send(JSON.stringify({ type: 'IDENTIFY', clientId: myClientId }));
        updateNetworkBadge('online', 'Ağda Canlı');
    };

    syncWs.onmessage = (event) => {
        try {
            const msg = JSON.parse(event.data);
            if (msg.type === 'INIT') {
                if (msg.data && Array.isArray(msg.data.projects)) {
                    checkLocalStorageMigration(msg.data);
                    projects = msg.data.projects;
                    officeNotes = Array.isArray(msg.data.officeNotes) ? msg.data.officeNotes : [];
                    if (Array.isArray(msg.data.customFolders)) {
                        customFolders = msg.data.customFolders;
                        localStorage.setItem('mimzCustomFolders', JSON.stringify(customFolders));
                    }
                    localStorage.setItem('mimzProjects', JSON.stringify(projects));
                    localStorage.setItem('mimzOfficeNotes', JSON.stringify(officeNotes));
                    if (typeof extractAndRegisterKnownFolders === 'function') {
                        extractAndRegisterKnownFolders(false);
                    }
                    refreshAllViews();
                    if (typeof renderOfficeNotes === 'function') renderOfficeNotes(true);
                }
            } else if (msg.type === 'REMOTE_UPDATE') {
                if (msg.senderId === myClientId) return;
                if (msg.data) {
                    projects = msg.data.projects || [];
                    officeNotes = msg.data.officeNotes || [];
                    if (Array.isArray(msg.data.customFolders)) {
                        customFolders = msg.data.customFolders;
                        localStorage.setItem('mimzCustomFolders', JSON.stringify(customFolders));
                    }
                    localStorage.setItem('mimzProjects', JSON.stringify(projects));
                    localStorage.setItem('mimzOfficeNotes', JSON.stringify(officeNotes));
                    if (typeof extractAndRegisterKnownFolders === 'function') {
                        extractAndRegisterKnownFolders(false);
                    }
                    refreshAllViews();
                    if (typeof renderOfficeNotes === 'function') renderOfficeNotes(true);
                    showToast('Ortak Çalışma: Ekip arkadaşınız değişiklik yaptı.', 'info');
                }
            } else if (msg.type === 'CLIENT_COUNT') {
                if (msg.count > 1) {
                    updateNetworkBadge('online', `Ağda Canlı (${msg.count} Kullanıcı)`);
                } else {
                    updateNetworkBadge('online', 'Ağda Canlı (1 Kullanıcı)');
                }
            }
        } catch (err) {
            console.error('Senkronizasyon hatası:', err);
        }
    };

    syncWs.onclose = () => {
        isSyncConnected = false;
        updateNetworkBadge('offline', 'Bağlantı Kesildi (Yeniden deneniyor...)');
        scheduleWsReconnect();
    };

    syncWs.onerror = () => {
        try { syncWs.close(); } catch (e) {}
    };
}

function checkLocalStorageMigration(serverData) {
    try {
        const localP = JSON.parse(localStorage.getItem('mimzProjects') || '[]');
        const localN = JSON.parse(localStorage.getItem('mimzOfficeNotes') || '[]');
        if (localP.length > 1 && serverData.projects.length <= 1) {
            fetch('/api/migrate', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ projects: localP, officeNotes: localN })
            }).then(r => r.json()).then(res => {
                if (res.success) {
                    showToast('Önceki yerel verileriniz sunucuya aktarıldı!', 'info');
                }
            }).catch(() => {});
        }
    } catch (e) {}
}

function renderNetworkIpList() {
    const list = document.getElementById('network-ip-list');
    if (!list) return;
    if (!isServerHosted || !serverInfo) {
        list.innerHTML = `
            <div style="background:rgba(255,165,0,0.15); border:1px solid rgba(255,165,0,0.3); padding:12px; border-radius:10px; font-size:0.88rem;">
                ⚠️ <b>Şu anda yerel dosya (file://) veya GitHub Pages modundasınız.</b><br>
                Ofisteki arkadaşlarınızla doğrudan internet üzerinden çalışmak için lütfen yukarıdaki <b>☁️ Cloudflare Bulut</b> sekmesini kullanın.
            </div>
        `;
        return;
    }

    const port = (serverInfo && serverInfo.port) || window.location.port || 3000;
    const ips = (serverInfo && serverInfo.ips) || [];
    let html = '';

    html += `
        <div class="net-ip-box">
            <div>
                <div style="font-size:0.75rem; opacity:0.7; font-weight:700;">BU BİLGİSAYAR</div>
                <div class="net-ip-text">http://localhost:${port}</div>
            </div>
            <button class="btn-copy" onclick="copyToClipboard('http://localhost:${port}', this)">Kopyala</button>
        </div>
    `;

    ips.forEach(ip => {
        const url = `http://${ip.address}:${port}`;
        html += `
            <div class="net-ip-box">
                <div>
                    <div style="font-size:0.75rem; opacity:0.7; font-weight:700;">OFİS AĞINDAKİ ARKADAŞLARINIZ İÇİN (${ip.name})</div>
                    <div class="net-ip-text">${url}</div>
                </div>
                <button class="btn-copy" onclick="copyToClipboard('${url}', this)">Kopyala</button>
            </div>
        `;
    });

    if (ips.length === 0) {
        const currentUrl = window.location.origin;
        html += `
            <div class="net-ip-box">
                <div>
                    <div style="font-size:0.75rem; opacity:0.7; font-weight:700;">AĞ BAĞLANTISI</div>
                    <div class="net-ip-text">${currentUrl}</div>
                </div>
                <button class="btn-copy" onclick="copyToClipboard('${currentUrl}', this)">Kopyala</button>
            </div>
        `;
    }

    list.innerHTML = html;
}

function copyToClipboard(text, btnEl) {
    navigator.clipboard.writeText(text).then(() => {
        const old = btnEl.textContent;
        btnEl.textContent = 'Kopyalandı! ✓';
        btnEl.style.backgroundColor = '#2ed573';
        setTimeout(() => {
            btnEl.textContent = old;
            btnEl.style.removeProperty('background-color');
        }, 1500);
        showToast('Bağlantı linki panoya kopyalandı.');
    }).catch(() => {
        prompt('Bağlantı adresi:', text);
    });
}

function openNetworkModal() {
    renderNetworkIpList();
    const { url, key } = getCloudCredentials();
    const urlInput = document.getElementById('cloud-url-input');
    const keyInput = document.getElementById('cloud-key-input');
    if (urlInput) urlInput.value = url;
    if (keyInput) keyInput.value = key;
    document.getElementById('network-modal-overlay').style.display = 'flex';
    if (typeof syncSparkleModalState === 'function') syncSparkleModalState();
    if (!isCloudActive) {
        initCloudSync();
    }
}

function closeNetworkModal(e) {
    if (!e || e.target === document.getElementById('network-modal-overlay') || e.type === 'click') {
        document.getElementById('network-modal-overlay').style.display = 'none';
        if (typeof syncSparkleModalState === 'function') syncSparkleModalState();
    }
}

function exportDatabaseJson() {
    const data = {
        projects: projects,
        officeNotes: officeNotes,
        customFolders: customFolders,
        exportedAt: new Date().toISOString()
    };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `ofis_proje_yedek_${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    showToast('Veritabanı yedeği indirildi.');
}

function triggerJsonImport() {
    const inp = document.getElementById('json-import-input');
    if (inp) {
        inp.value = '';
        inp.click();
    }
}

function handleJsonImport(e) {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async (event) => {
        try {
            const parsed = JSON.parse(event.target.result);
            let importedProjects = null;
            let importedNotes = null;
            let importedFolders = null;
            if (Array.isArray(parsed)) {
                importedProjects = parsed;
            } else if (parsed && typeof parsed === 'object') {
                importedProjects = parsed.projects || parsed.mimzProjects || null;
                importedNotes = parsed.officeNotes || parsed.office_notes || parsed.mimzOfficeNotes || null;
                importedFolders = parsed.customFolders || parsed.custom_folders || parsed.mimzCustomFolders || null;
            }

            if (!importedProjects && !importedNotes) {
                alert('Geçersiz yedek dosyası formatı.');
                return;
            }

            if (confirm('Yedek dosyasındaki veriler içe aktarılacak ve mevcut verileriniz güncellenecektir. Onaylıyor musunuz?')) {
                if (importedFolders && Array.isArray(importedFolders)) {
                    customFolders = importedFolders;
                    saveCustomFolders();
                }
                if (importedProjects && Array.isArray(importedProjects)) {
                    projects = importedProjects;
                    saveProjects();
                }
                if (importedNotes && Array.isArray(importedNotes)) {
                    officeNotes = importedNotes;
                    saveOfficeNotes();
                }
                if (typeof extractAndRegisterKnownFolders === 'function') {
                    extractAndRegisterKnownFolders(false);
                }
                refreshAllViews();
                if (typeof renderOfficeNotes === 'function') renderOfficeNotes();

                if (isCloudActive) {
                    await uploadLocalDataToCloud(false);
                    showToast('✅ Veriler yüklendi ve Cloudflare bulutuna eşitlendi!', 'info');
                } else {
                    showToast('✅ Veriler başarıyla içe aktarıldı!', 'info');
                }
            }
        } catch (err) {
            alert('Dosya okunamadı veya JSON formatı hatalı: ' + err.message);
        }
    };
    reader.readAsText(file);
}

function migrateLocalToRemote(force = false) {
    if (!confirm('Bu tarayıcıdaki yerel veriler sunucudaki ortak veritabanına yüklenecektir. Devam edilsin mi?')) return;
    const localP = JSON.parse(localStorage.getItem('mimzProjects') || '[]');
    const localN = JSON.parse(localStorage.getItem('mimzOfficeNotes') || '[]');
    const localF = JSON.parse(localStorage.getItem('mimzCustomFolders') || '[]');
    fetch('/api/migrate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projects: localP, officeNotes: localN, customFolders: localF, force: force })
    }).then(r => r.json()).then(res => {
        if (res.success) {
            showToast('Veriler sunucuya aktarıldı!', 'info');
            setTimeout(() => window.location.reload(), 800);
        } else {
            showToast('Aktarım yapılamadı: ' + res.message, 'info');
        }
    }).catch(e => {
        showToast('Hata: ' + e.message, 'info');
    });
}
