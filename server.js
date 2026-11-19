const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const zlib = require('zlib');
const express = require('express');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = process.env.PORT || 3000;
const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'database.json');
const BACKUP_FILE = path.join(DATA_DIR, 'database.backup.json');

const SAVE_DEBOUNCE_MS = 400;
const BACKUP_THROTTLE_MS = 5 * 60 * 1000;
const IP_CACHE_TTL_MS = 60 * 1000;

// data dizinini oluştur
if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
}

// Varsayılan başlangıç verisi
function getDefaultData() {
    try {
        if (fs.existsSync(DB_FILE)) {
            const raw = fs.readFileSync(DB_FILE, 'utf8');
            const parsed = JSON.parse(raw);
            if (parsed && Array.isArray(parsed.projects) && parsed.projects.length > 0) {
                return parsed;
            }
        }
    } catch (e) {}

    return {
        projects: [],
        officeNotes: [],
        customFolders: [],
        lastUpdated: Date.now()
    };
}

// Veritabanı okuma
function loadDatabase() {
    try {
        if (fs.existsSync(DB_FILE)) {
            const raw = fs.readFileSync(DB_FILE, 'utf8');
            const parsed = JSON.parse(raw);
            if (parsed && Array.isArray(parsed.projects)) {
                if (!Array.isArray(parsed.officeNotes)) parsed.officeNotes = [];
                if (!Array.isArray(parsed.customFolders)) parsed.customFolders = [];
                return parsed;
            }
        }
    } catch (err) {
        console.error('Veritabanı okuma hatası, yedek kontrol ediliyor:', err.message);
        if (fs.existsSync(BACKUP_FILE)) {
            try {
                const bRaw = fs.readFileSync(BACKUP_FILE, 'utf8');
                return JSON.parse(bRaw);
            } catch (bErr) {
                console.error('Yedek okuma hatası:', bErr.message);
            }
        }
    }
    const initData = getDefaultData();
    saveDatabaseSync(initData);
    return initData;
}

// Senkron güvenli yazım (yalnızca ilk kurulum ve kapanış flush'ında kullanılır)
function saveDatabaseSync(data) {
    try {
        data.lastUpdated = Date.now();
        const jsonStr = JSON.stringify(data);
        if (fs.existsSync(DB_FILE)) {
            try {
                fs.copyFileSync(DB_FILE, BACKUP_FILE);
            } catch (e) {}
        }
        const tempFile = DB_FILE + '.tmp';
        fs.writeFileSync(tempFile, jsonStr, 'utf8');
        fs.renameSync(tempFile, DB_FILE);
    } catch (err) {
        console.error('Senkron veritabanı yazma hatası:', err);
    }
}

// Asenkron, birleştirilmiş (debounced) ve seri hale getirilmiş atomik disk kaydı
let saveDebounceTimer = null;
let hasDirtyData = false;
let isWritingAsync = false;
let pendingAsyncWrite = false;
let lastBackupAt = 0;

async function performAsyncDatabaseWrite() {
    if (isWritingAsync) {
        pendingAsyncWrite = true;
        return;
    }
    isWritingAsync = true;
    hasDirtyData = false;

    try {
        const snapshot = currentData;
        const jsonStr = JSON.stringify(snapshot);
        const now = Date.now();

        if ((now - lastBackupAt) >= BACKUP_THROTTLE_MS) {
            try {
                await fs.promises.access(DB_FILE);
                await fs.promises.copyFile(DB_FILE, BACKUP_FILE);
                lastBackupAt = now;
            } catch (e) {}
        }

        const tempFile = DB_FILE + '.tmp';
        await fs.promises.writeFile(tempFile, jsonStr, 'utf8');
        await fs.promises.rename(tempFile, DB_FILE);
    } catch (err) {
        console.error('Asenkron veritabanı yazma hatası:', err);
    } finally {
        isWritingAsync = false;
        if (pendingAsyncWrite || hasDirtyData) {
            pendingAsyncWrite = false;
            performAsyncDatabaseWrite();
        }
    }
}

function saveDatabase(data) {
    currentData = data;
    currentData.lastUpdated = Date.now();
    hasDirtyData = true;
    if (saveDebounceTimer) clearTimeout(saveDebounceTimer);
    saveDebounceTimer = setTimeout(() => {
        saveDebounceTimer = null;
        performAsyncDatabaseWrite();
    }, SAVE_DEBOUNCE_MS);
}

// Bellekteki güncel veri
let currentData = loadDatabase();

// Yerel IP adreslerini bul (60 saniye önbellekli)
let cachedIps = null;
let cachedIpsAt = 0;

function getLocalIpAddresses() {
    const now = Date.now();
    if (cachedIps && (now - cachedIpsAt) < IP_CACHE_TTL_MS) {
        return cachedIps;
    }
    const interfaces = os.networkInterfaces();
    const addresses = [];
    for (const name of Object.keys(interfaces)) {
        for (const iface of interfaces[name]) {
            if (iface.family === 'IPv4' && !iface.internal) {
                addresses.push({ name, address: iface.address });
            }
        }
    }
    cachedIps = addresses;
    cachedIpsAt = now;
    return addresses;
}

// Dahili Gzip Sıkıştırma Katmanı (JSON API + Statik Metin Dosyaları)
function isCompressibleContentType(ct) {
    if (!ct) return false;
    return /^(text\/|application\/(javascript|json)|image\/svg\+xml)/i.test(String(ct));
}

function gzipCompressionMiddleware(req, res, next) {
    if (req.method !== 'GET') return next();
    const acceptEncoding = req.headers['accept-encoding'] || '';
    if (!/\bgzip\b/i.test(acceptEncoding)) return next();

    const origWriteHead = res.writeHead;
    const origWrite = res.write;
    const origEnd = res.end;

    let decided = false;
    let gzipStream = null;
    let closed = false;

    res.on('close', () => {
        closed = true;
        if (gzipStream) {
            try { gzipStream.destroy(); } catch (e) {}
            gzipStream = null;
        }
    });

    function decideCompression(firstChunkLength, isDirectEnd) {
        if (decided) return;
        decided = true;

        if (res.statusCode !== 200 || res.getHeader('Content-Encoding')) return;
        const ct = res.getHeader('Content-Type');
        if (!isCompressibleContentType(ct)) return;
        if (isDirectEnd && firstChunkLength < 256) return;

        res.removeHeader('Content-Length');
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Vary', 'Accept-Encoding');

        gzipStream = zlib.createGzip({ level: 6 });
        gzipStream.on('data', (chunk) => {
            if (!closed) origWrite.call(res, chunk);
        });
        gzipStream.on('drain', () => {
            if (!closed) res.emit('drain');
        });
        gzipStream.on('end', () => {
            if (!closed) origEnd.call(res);
        });
        gzipStream.on('error', () => {
            if (!closed) origEnd.call(res);
        });
    }

    res.writeHead = function (statusCode, statusMessage, headers) {
        let hdrs = headers;
        let msg = statusMessage;
        if (typeof statusMessage === 'object' && statusMessage !== null) {
            hdrs = statusMessage;
            msg = undefined;
        }
        if (hdrs) {
            for (const k of Object.keys(hdrs)) {
                res.setHeader(k, hdrs[k]);
            }
        }
        res.statusCode = statusCode;
        decideCompression(Infinity, false);
        if (msg !== undefined) {
            return origWriteHead.call(res, res.statusCode, msg);
        }
        return origWriteHead.call(res, res.statusCode);
    };

    res.write = function (chunk, encoding, cb) {
        const len = chunk ? Buffer.byteLength(chunk, typeof encoding === 'string' ? encoding : 'utf8') : 0;
        decideCompression(len, false);
        if (gzipStream) {
            return gzipStream.write(chunk, encoding, cb);
        }
        return origWrite.call(res, chunk, encoding, cb);
    };

    res.end = function (chunk, encoding, cb) {
        let dataChunk = chunk;
        let dataEnc = encoding;
        let callback = cb;
        if (typeof chunk === 'function') {
            callback = chunk;
            dataChunk = undefined;
            dataEnc = undefined;
        } else if (typeof encoding === 'function') {
            callback = encoding;
            dataEnc = undefined;
        }

        const len = dataChunk ? Buffer.byteLength(dataChunk, typeof dataEnc === 'string' ? dataEnc : 'utf8') : 0;
        decideCompression(len, true);
        if (gzipStream) {
            if (callback) res.once('finish', callback);
            if (dataChunk !== undefined) {
                gzipStream.end(dataChunk, dataEnc);
            } else {
                gzipStream.end();
            }
            return res;
        }
        return origEnd.call(res, chunk, encoding, cb);
    };

    next();
}

// Express Uygulaması
const app = express();
app.use(gzipCompressionMiddleware);
app.use(express.json({ limit: '50mb' }));

// CORS izinleri (farklı port veya cihazlardan erişim için)
app.use((req, res, next) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept');
    if (req.method === 'OPTIONS') return res.sendStatus(200);
    next();
});

// Statik dosyaları sun (public dizini ve proje kök dizini)
const staticOptions = {
    etag: true,
    maxAge: '1h',
    setHeaders: (res, filePath) => {
        if (filePath.endsWith('.html')) {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        }
    }
};
app.use(express.static(path.join(__dirname, 'public'), staticOptions));
app.use(express.static(__dirname, staticOptions));

// API: Güncel veriyi getir
app.get('/api/data', (req, res) => {
    res.json({
        success: true,
        data: currentData,
        serverTime: Date.now()
    });
});

// API: Veri kaydet ve yayınla
app.post('/api/save', (req, res) => {
    const { projects, officeNotes, customFolders, senderId } = req.body;
    if (!Array.isArray(projects) || !Array.isArray(officeNotes)) {
        return res.status(400).json({ success: false, message: 'Geçersiz veri formatı.' });
    }

    currentData.projects = projects;
    currentData.officeNotes = officeNotes;
    if (Array.isArray(customFolders)) currentData.customFolders = customFolders;
    saveDatabase(currentData);

    // Tüm istemcilere anlık bildir
    broadcastUpdate(senderId);

    res.json({ success: true, lastUpdated: currentData.lastUpdated });
});

// API: İstemcinin yerel verisini aktar (Migrate)
app.post('/api/migrate', (req, res) => {
    const { projects, officeNotes, customFolders, force } = req.body;
    // Eğer sunucu veritabanı boşsa ya da force istenmişse içeri al
    if (force || currentData.projects.length <= 1) {
        if (Array.isArray(projects) && projects.length > 0) currentData.projects = projects;
        if (Array.isArray(officeNotes) && officeNotes.length > 0) currentData.officeNotes = officeNotes;
        if (Array.isArray(customFolders) && customFolders.length > 0) currentData.customFolders = customFolders;
        saveDatabase(currentData);
        broadcastUpdate();
        return res.json({ success: true, message: 'Veriler sunucuya aktarıldı.' });
    }
    res.json({ success: false, message: 'Sunucuda zaten mevcut veri var.' });
});

// API: Ağ ve sunucu bilgisi
app.get('/api/info', (req, res) => {
    res.json({
        port: PORT,
        ips: getLocalIpAddresses(),
        clientCount: wss ? wss.clients.size : 0
    });
});

// HTTP ve WebSocket Sunucusu
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

function broadcastUpdate(excludeSenderId = null) {
    const recipients = [];
    wss.clients.forEach(client => {
        if (client.readyState === WebSocket.OPEN && (!excludeSenderId || client._clientId !== excludeSenderId)) {
            recipients.push(client);
        }
    });
    if (recipients.length === 0) return;

    const payload = JSON.stringify({
        type: 'REMOTE_UPDATE',
        senderId: excludeSenderId,
        data: {
            projects: currentData.projects,
            officeNotes: currentData.officeNotes,
            customFolders: currentData.customFolders || [],
            lastUpdated: currentData.lastUpdated
        }
    });

    for (let i = 0; i < recipients.length; i++) {
        recipients[i].send(payload);
    }
}

let heartbeatInterval = null;

function ensureHeartbeatActive() {
    if (heartbeatInterval || wss.clients.size === 0) return;
    heartbeatInterval = setInterval(() => {
        if (wss.clients.size === 0) {
            stopHeartbeat();
            return;
        }
        wss.clients.forEach(ws => {
            if (!ws.isAlive) return ws.terminate();
            ws.isAlive = false;
            ws.ping();
        });
    }, 25000);
}

function stopHeartbeat() {
    if (heartbeatInterval) {
        clearInterval(heartbeatInterval);
        heartbeatInterval = null;
    }
}

wss.on('connection', (ws, req) => {
    // İstemciye hoş geldin ve ilk veriyi gönder
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ensureHeartbeatActive();

    ws.send(JSON.stringify({
        type: 'INIT',
        data: {
            projects: currentData.projects,
            officeNotes: currentData.officeNotes,
            customFolders: currentData.customFolders || [],
            lastUpdated: currentData.lastUpdated
        }
    }));

    ws.on('message', (message) => {
        try {
            const parsed = JSON.parse(message.toString());
            if (parsed.type === 'IDENTIFY') {
                ws._clientId = parsed.clientId;
            } else if (parsed.type === 'SAVE_STATE') {
                if (parsed.data) {
                    if (Array.isArray(parsed.data.projects)) currentData.projects = parsed.data.projects;
                    if (Array.isArray(parsed.data.officeNotes)) currentData.officeNotes = parsed.data.officeNotes;
                    if (Array.isArray(parsed.data.customFolders)) currentData.customFolders = parsed.data.customFolders;
                    saveDatabase(currentData);
                    broadcastUpdate(parsed.clientId);
                }
            }
        } catch (e) {
            console.error('WS mesaj hatası:', e);
        }
    });

    ws.on('close', () => {
        if (wss.clients.size === 0) stopHeartbeat();
        broadcastClientCount();
    });

    broadcastClientCount();
});

function broadcastClientCount() {
    if (wss.clients.size === 0) return;
    const msg = JSON.stringify({
        type: 'CLIENT_COUNT',
        count: wss.clients.size
    });
    wss.clients.forEach(c => {
        if (c.readyState === WebSocket.OPEN) c.send(msg);
    });
}

wss.on('close', stopHeartbeat);

function gracefulShutdown() {
    if (saveDebounceTimer) {
        clearTimeout(saveDebounceTimer);
        saveDebounceTimer = null;
    }
    if (hasDirtyData || pendingAsyncWrite) {
        hasDirtyData = false;
        pendingAsyncWrite = false;
        saveDatabaseSync(currentData);
    }
    stopHeartbeat();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 500).unref();
}

process.on('SIGINT', gracefulShutdown);
process.on('SIGTERM', gracefulShutdown);

// Sunucuyu başlat
server.listen(PORT, '0.0.0.0', () => {
    const ips = getLocalIpAddresses();
    console.log('\n==================================================================');
    console.log('   MİMARİ PROJE & OFİS GÖREV ARŞİVİ - MERKEZİ AĞ SUNUCUSU');
    console.log('==================================================================');
    console.log(` * Bu Bilgisayardan Giriş : http://localhost:${PORT}`);
    if (ips.length > 0) {
        console.log('\n * Aynı Wi-Fi/Ağdaki Çalışma Arkadaşlarınız İçin Bağlantı Linkleri:');
        ips.forEach(ip => {
            console.log(`   👉 http://${ip.address}:${PORT}  (${ip.name})`);
        });
    } else {
        console.log(` * Ağ IP adresi bulunamadı, localhost:${PORT} üzerinden çalışıyor.`);
    }
    console.log(`\n * Veritabanı Klasörü      : ${DB_FILE}`);
    console.log('==================================================================\n');
});
