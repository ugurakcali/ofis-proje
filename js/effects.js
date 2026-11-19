/* ===== MİMZ OFİS - DÜŞÜK GÜÇLÜ PARILTI & SPARKLE FİZİK MOTORU (EKO OPTİMİZASYONLU) ===== */
const sparkleCanvas = document.getElementById('sparkle-canvas');
const sparkleCtx = sparkleCanvas ? sparkleCanvas.getContext('2d', { alpha: true }) : null;

let modalOverlayEl = null;
let noteModalOverlayEl = null;
let netModalOverlayEl = null;

function getModalOverlays() {
    if (!modalOverlayEl) modalOverlayEl = document.getElementById('modal-overlay');
    if (!noteModalOverlayEl) noteModalOverlayEl = document.getElementById('note-modal-overlay');
    if (!netModalOverlayEl) netModalOverlayEl = document.getElementById('network-modal-overlay');
}

function getInitialEffectsPreference() {
    try {
        const saved = localStorage.getItem('mimzEffectsEnabled');
        if (saved === '0') return false;
        if (saved === '1') return true;
        if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
            return false;
        }
    } catch (e) {}
    return true;
}

let effectsEnabled = getInitialEffectsPreference();
let isEffectsInitialized = false;
let sparkleParticles = [];
let ambientDustParticles = [];
let rafId = null;
let lastFrameTime = 0;
let lastRenderTick = 0;
let lastUserActivityTime = performance.now();
let windowFocused = typeof document !== 'undefined' && typeof document.hasFocus === 'function' ? document.hasFocus() : true;

let lastMouseX = typeof window !== 'undefined' ? window.innerWidth / 2 : 0;
let lastMouseY = typeof window !== 'undefined' ? window.innerHeight / 2 : 0;
let lastTrailTime = 0;
let lastTrailX = -9999;
let lastTrailY = -9999;
let resizeDebounceTimer = null;

const MAX_SPARKLE_PARTICLES = 70;
const IDLE_SLEEP_MS = 12000;
const AMBIENT_FRAME_INTERVAL_MS = 50; // 20 FPS
const BURST_FRAME_INTERVAL_MS = 33;   // 30 FPS

// Önceden çizilmiş offscreen sprite önbelleği (döngü içinde sıfır gölge filtresi veya save/restore maliyeti)
let spriteCache = null;

function createOffscreenSprite(size, drawFn) {
    const c = document.createElement('canvas');
    c.width = size;
    c.height = size;
    const ctx = c.getContext('2d');
    if (ctx) drawFn(ctx, size / 2, size / 2, size);
    return c;
}

function drawStarPath(ctx, cx, cy, outerR, innerR) {
    ctx.beginPath();
    ctx.moveTo(cx, cy - outerR);
    ctx.lineTo(cx + innerR, cy - innerR);
    ctx.lineTo(cx + outerR, cy);
    ctx.lineTo(cx + innerR, cy + innerR);
    ctx.lineTo(cx, cy + outerR);
    ctx.lineTo(cx - innerR, cy + innerR);
    ctx.lineTo(cx - outerR, cy);
    ctx.lineTo(cx - innerR, cy - innerR);
    ctx.closePath();
}

function ensureSpriteCache() {
    if (spriteCache) return spriteCache;
    const S = 32;

    const dustSprite = createOffscreenSprite(S, (ctx, cx, cy, size) => {
        const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, size * 0.45);
        grad.addColorStop(0, 'rgba(255, 255, 255, 1)');
        grad.addColorStop(0.45, 'rgba(245, 250, 255, 0.7)');
        grad.addColorStop(1, 'rgba(255, 255, 255, 0)');
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(cx, cy, size * 0.45, 0, Math.PI * 2);
        ctx.fill();
    });

    const starSpriteWhite = createOffscreenSprite(S, (ctx, cx, cy, size) => {
        const glow = ctx.createRadialGradient(cx, cy, 0, cx, cy, size * 0.48);
        glow.addColorStop(0, 'rgba(255, 255, 255, 0.75)');
        glow.addColorStop(0.45, 'rgba(240, 248, 255, 0.28)');
        glow.addColorStop(1, 'rgba(255, 255, 255, 0)');
        ctx.fillStyle = glow;
        ctx.beginPath();
        ctx.arc(cx, cy, size * 0.48, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = 'rgba(255, 255, 255, 0.98)';
        drawStarPath(ctx, cx, cy, size * 0.42, size * 0.09);
        ctx.fill();
    });

    const starSpriteWarm = createOffscreenSprite(S, (ctx, cx, cy, size) => {
        const glow = ctx.createRadialGradient(cx, cy, 0, cx, cy, size * 0.48);
        glow.addColorStop(0, 'rgba(255, 250, 235, 0.75)');
        glow.addColorStop(0.45, 'rgba(255, 246, 224, 0.25)');
        glow.addColorStop(1, 'rgba(255, 250, 235, 0)');
        ctx.fillStyle = glow;
        ctx.beginPath();
        ctx.arc(cx, cy, size * 0.48, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = 'rgba(255, 250, 235, 0.98)';
        drawStarPath(ctx, cx, cy, size * 0.42, size * 0.09);
        ctx.fill();
    });

    spriteCache = { dustSprite, starSpriteWhite, starSpriteWarm };
    return spriteCache;
}

function isMobileScreen() {
    return window.innerWidth <= 768 || (window.matchMedia && window.matchMedia('(max-width: 768px)').matches);
}

function isWritingModalOpen() {
    getModalOverlays();
    if (modalOverlayEl && modalOverlayEl.style.display === 'flex') return true;
    if (noteModalOverlayEl && noteModalOverlayEl.style.display === 'flex') return true;
    if (netModalOverlayEl && netModalOverlayEl.style.display === 'flex') return true;
    return false;
}

function canAnimateEffects() {
    if (!effectsEnabled || !sparkleCanvas || !sparkleCtx) return false;
    if (isMobileScreen()) return false;
    if (document.hidden || !windowFocused) return false;
    if (isWritingModalOpen()) return false;
    return true;
}

function stopSparkleLoop() {
    if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
    }
}

function clearSparkleCanvas() {
    if (!sparkleCtx || !sparkleCanvas) return;
    sparkleCtx.globalAlpha = 1;
    sparkleCtx.clearRect(0, 0, sparkleCanvas.width, sparkleCanvas.height);
}

function syncEffectsUiState() {
    if (typeof document === 'undefined') return;
    document.body.classList.toggle('eco-mode', !effectsEnabled);
    const btn = document.getElementById('effects-toggle-btn');
    if (btn) {
        btn.classList.toggle('effects-off', !effectsEnabled);
        btn.title = effectsEnabled
            ? 'Arka Plan Efektleri Açık (Eko Modu Açmak İçin Tıklayın)'
            : 'Eko Mod Aktif: Efektler Kapalı (Açmak İçin Tıklayın)';
        btn.setAttribute('aria-pressed', effectsEnabled ? 'true' : 'false');
    }
}

function resizeSparkleCanvas() {
    if (!sparkleCanvas || !sparkleCtx) return;
    if (!effectsEnabled || isMobileScreen()) {
        sparkleCanvas.style.display = 'none';
        stopSparkleLoop();
        return;
    }
    sparkleCanvas.style.display = 'block';
    // DPR=1: gereksiz 4x piksel doldurma yükünü engeller
    const w = Math.max(1, Math.floor(window.innerWidth));
    const h = Math.max(1, Math.floor(window.innerHeight));
    if (sparkleCanvas.width !== w || sparkleCanvas.height !== h) {
        sparkleCanvas.width = w;
        sparkleCanvas.height = h;
        sparkleCanvas.style.width = w + 'px';
        sparkleCanvas.style.height = h + 'px';
    }
    sparkleCtx.setTransform(1, 0, 0, 1, 0, 0);
}

class SparkleParticle {
    constructor(x, y, options = {}) {
        this.x = x;
        this.y = y;
        this.type = options.type || (Math.random() < 0.45 ? 'star' : 'dust');

        const speed = options.speed !== undefined ? options.speed : (0.6 + Math.random() * 2.5);
        const angle = options.angle !== undefined ? options.angle : (Math.random() * Math.PI * 2);
        this.vx = options.vx !== undefined ? options.vx : Math.cos(angle) * speed;
        this.vy = options.vy !== undefined ? options.vy : Math.sin(angle) * speed;

        this.friction = options.friction !== undefined ? options.friction : 0.94;
        this.gravity = options.gravity !== undefined ? options.gravity : 0.04;

        this.maxSize = options.size || (this.type === 'star' ? (4.5 + Math.random() * 4.5) : (2.5 + Math.random() * 3.0));
        this.size = this.maxSize;
        this.maxLife = options.life || (24 + Math.random() * 28);
        this.life = this.maxLife;
        this.twinklePhase = Math.random() * Math.PI * 2;
        this.twinkleSpeed = 0.16 + Math.random() * 0.25;
        this.warm = Math.random() >= 0.75;
    }

    update(dtScale) {
        const frictionPow = Math.pow(this.friction, dtScale);
        this.x += this.vx * dtScale;
        this.y += this.vy * dtScale;
        this.vx *= frictionPow;
        this.vy = this.vy * frictionPow + this.gravity * dtScale;
        this.life -= dtScale;

        if (this.life <= 0) return false;
        this.size = this.maxSize * (this.life / this.maxLife);
        return this.size > 0.2;
    }

    draw(ctx, sprites) {
        const progress = this.life / this.maxLife;
        const shimmer = 0.65 + 0.35 * Math.sin(this.twinklePhase + (this.maxLife - this.life) * this.twinkleSpeed);
        const alpha = Math.min(1, Math.max(0, progress * shimmer));
        if (alpha <= 0.01) return;

        const sprite = this.type === 'star'
            ? (this.warm ? sprites.starSpriteWarm : sprites.starSpriteWhite)
            : sprites.dustSprite;
        const drawSize = this.type === 'star' ? this.size * 2.8 : this.size * 2.4;
        const half = drawSize * 0.5;
        ctx.globalAlpha = alpha;
        ctx.drawImage(sprite, this.x - half, this.y - half, drawSize, drawSize);
    }
}

class AmbientDustParticle {
    constructor() {
        this.reset(true);
    }

    reset(initial) {
        const w = window.innerWidth || 1280;
        const h = window.innerHeight || 720;
        this.x = Math.random() * w;
        this.y = initial ? Math.random() * h : h + 8;
        this.size = 1.6 + Math.random() * 2.6;
        this.speedY = -(0.08 + Math.random() * 0.24);
        this.speedX = (Math.random() - 0.5) * 0.12;
        this.driftPhase = Math.random() * Math.PI * 2;
        this.driftSpeed = 0.008 + Math.random() * 0.012;
        this.driftAmp = 0.12 + Math.random() * 0.28;
        this.baseAlpha = 0.2 + Math.random() * 0.42;
        this.twinklePhase = Math.random() * Math.PI * 2;
        this.twinkleSpeed = 0.018 + Math.random() * 0.03;
        this.isStar = Math.random() < 0.22;
        this.warm = Math.random() >= 0.78;
    }

    update(dtScale) {
        const w = window.innerWidth || 1280;
        this.driftPhase += this.driftSpeed * dtScale;
        this.twinklePhase += this.twinkleSpeed * dtScale;
        this.x += (this.speedX + Math.sin(this.driftPhase) * this.driftAmp * 0.05) * dtScale;
        this.y += this.speedY * dtScale;
        if (this.y < -10 || this.x < -10 || this.x > w + 10) {
            this.reset(false);
        }
    }

    draw(ctx, sprites) {
        const shimmer = 0.45 + 0.55 * Math.sin(this.twinklePhase);
        const alpha = this.baseAlpha * shimmer;
        if (alpha <= 0.02) return;

        const sprite = this.isStar
            ? (this.warm ? sprites.starSpriteWarm : sprites.starSpriteWhite)
            : sprites.dustSprite;
        const drawSize = this.isStar ? this.size * 3.4 : this.size * 2.4;
        const half = drawSize * 0.5;
        ctx.globalAlpha = alpha;
        ctx.drawImage(sprite, this.x - half, this.y - half, drawSize, drawSize);
    }
}

function getTargetAmbientCount() {
    const area = (window.innerWidth || 1280) * (window.innerHeight || 720);
    return Math.min(65, Math.max(25, Math.round(area / 30000)));
}

function initAmbientDust() {
    if (!effectsEnabled || isMobileScreen()) {
        ambientDustParticles = [];
        return;
    }
    const target = getTargetAmbientCount();
    if (ambientDustParticles.length === target) return;
    ambientDustParticles = [];
    for (let i = 0; i < target; i++) {
        ambientDustParticles.push(new AmbientDustParticle());
    }
}

function markSparkleActivity() {
    lastUserActivityTime = performance.now();
    if (canAnimateEffects() && rafId === null) {
        startSparkleLoopIfNeeded();
    }
}

function startSparkleLoopIfNeeded() {
    if (!canAnimateEffects()) {
        stopSparkleLoop();
        return;
    }
    if (rafId === null) {
        lastFrameTime = performance.now();
        lastRenderTick = 0;
        rafId = requestAnimationFrame(sparkleAnimationStep);
    }
}

function sparkleAnimationStep(now) {
    rafId = null;
    if (!canAnimateEffects()) {
        if (isWritingModalOpen()) {
            sparkleParticles.length = 0;
            clearSparkleCanvas();
        }
        return;
    }

    const hasActiveBursts = sparkleParticles.length > 0;
    const minInterval = hasActiveBursts ? BURST_FRAME_INTERVAL_MS : AMBIENT_FRAME_INTERVAL_MS;

    // 12 sn hareketsizlikte rAF döngüsünü tamamen durdur (0% CPU/GPU)
    if (!hasActiveBursts && (now - lastUserActivityTime) > IDLE_SLEEP_MS) {
        return;
    }

    if (lastRenderTick > 0 && (now - lastRenderTick) < minInterval) {
        rafId = requestAnimationFrame(sparkleAnimationStep);
        return;
    }

    const rawDt = lastRenderTick > 0 ? (now - lastRenderTick) : minInterval;
    const clampedDt = Math.min(100, Math.max(8, rawDt));
    const dtScale = clampedDt / 16.6667; // 60Hz referans ölçeği
    lastRenderTick = now;
    lastFrameTime = now;

    const sprites = ensureSpriteCache();
    sparkleCtx.globalAlpha = 1;
    sparkleCtx.clearRect(0, 0, sparkleCanvas.width, sparkleCanvas.height);

    for (let i = 0; i < ambientDustParticles.length; i++) {
        const d = ambientDustParticles[i];
        d.update(dtScale);
        d.draw(sparkleCtx, sprites);
    }

    // O(1) swap-pop ile ölü parçacıkları temizle
    let i = sparkleParticles.length - 1;
    while (i >= 0) {
        const p = sparkleParticles[i];
        if (p.update(dtScale)) {
            p.draw(sparkleCtx, sprites);
        } else {
            const lastIdx = sparkleParticles.length - 1;
            if (i !== lastIdx) {
                sparkleParticles[i] = sparkleParticles[lastIdx];
            }
            sparkleParticles.pop();
        }
        i--;
    }

    sparkleCtx.globalAlpha = 1;
    rafId = requestAnimationFrame(sparkleAnimationStep);
}

function spawnSparkle(x, y, options = {}) {
    if (!canAnimateEffects()) return;
    if (sparkleParticles.length >= MAX_SPARKLE_PARTICLES) {
        // En eski birkaç parçacığı hızlıca düşür
        sparkleParticles.splice(0, sparkleParticles.length - MAX_SPARKLE_PARTICLES + 1);
    }
    sparkleParticles.push(new SparkleParticle(x, y, options));
    lastUserActivityTime = performance.now();
    startSparkleLoopIfNeeded();
}

function triggerSparkleBurst(x, y, count = 16, options = {}) {
    if (!canAnimateEffects()) return;
    const originX = (x !== undefined && x !== null) ? x : lastMouseX;
    const originY = (y !== undefined && y !== null) ? y : lastMouseY;
    const baseSpeed = options.burstSpeed || 4.0;
    const cappedCount = Math.min(Number(count) || 12, 18);

    for (let i = 0; i < cappedCount; i++) {
        const angle = Math.random() * Math.PI * 2;
        const speed = (0.3 + Math.random() * 0.9) * baseSpeed;
        const isStar = Math.random() < 0.45;
        spawnSparkle(originX, originY, {
            type: isStar ? 'star' : 'dust',
            size: isStar ? (4.0 + Math.random() * 4.2) : (2.2 + Math.random() * 2.8),
            vx: Math.cos(angle) * speed,
            vy: Math.sin(angle) * speed,
            friction: 0.93,
            gravity: 0.05,
            life: 24 + Math.random() * 26
        });
    }
}

function triggerFrameSparkle(el, count = 14) {
    if (!canAnimateEffects()) return;
    if (!el || !el.getBoundingClientRect) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const perimeter = 2 * (rect.width + rect.height);
    const cappedCount = Math.min(Number(count) || 12, 16);

    for (let i = 0; i < cappedCount; i++) {
        const distance = (i / cappedCount) * perimeter + Math.random() * 6;
        let px, py;
        if (distance < rect.width) {
            px = rect.left + distance; py = rect.top;
        } else if (distance < rect.width + rect.height) {
            px = rect.right; py = rect.top + (distance - rect.width);
        } else if (distance < rect.width * 2 + rect.height) {
            px = rect.right - (distance - rect.width - rect.height); py = rect.bottom;
        } else {
            px = rect.left; py = rect.bottom - (distance - rect.width * 2 - rect.height);
        }
        spawnSparkle(px + (Math.random() - 0.5) * 6, py + (Math.random() - 0.5) * 6, {
            type: Math.random() < 0.5 ? 'star' : 'dust',
            size: 2.2 + Math.random() * 3.0,
            vx: (Math.random() - 0.5) * 0.7,
            vy: (Math.random() - 0.5) * 0.7 - 0.15,
            friction: 0.95,
            gravity: 0.015,
            life: 26 + Math.random() * 24
        });
    }
}

function triggerSparkleBurstOnAction(source = null) {
    if (!canAnimateEffects()) return;
    let burstX = lastMouseX;
    let burstY = lastMouseY;

    if (source && source.getBoundingClientRect) {
        const rect = source.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
            burstX = rect.left + rect.width / 2;
            burstY = rect.top + rect.height / 2;
        }
    } else if (document.activeElement && document.activeElement !== document.body && document.activeElement.getBoundingClientRect) {
        const rect = document.activeElement.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
            burstX = rect.left + rect.width / 2;
            burstY = rect.top + rect.height / 2;
        }
    }
    triggerSparkleBurst(burstX, burstY, 14, { burstSpeed: 4.0 });
}

function syncSparkleModalState() {
    if (isWritingModalOpen()) {
        sparkleParticles.length = 0;
        stopSparkleLoop();
        clearSparkleCanvas();
    } else {
        markSparkleActivity();
    }
}

function toggleVisualEffects() {
    effectsEnabled = !effectsEnabled;
    try {
        localStorage.setItem('mimzEffectsEnabled', effectsEnabled ? '1' : '0');
    } catch (e) {}

    syncEffectsUiState();

    if (!effectsEnabled) {
        sparkleParticles.length = 0;
        ambientDustParticles = [];
        stopSparkleLoop();
        clearSparkleCanvas();
        if (sparkleCanvas) sparkleCanvas.style.display = 'none';
        if (typeof showToast === 'function') {
            showToast('Eko Mod aktif: Arka plan efektleri kapatıldı.', 'info');
        }
    } else {
        resizeSparkleCanvas();
        initAmbientDust();
        lastUserActivityTime = performance.now();
        startSparkleLoopIfNeeded();
        if (typeof showToast === 'function') {
            showToast('Arka plan parıltı efektleri (optimize mod) açıldı.', 'info');
        }
    }
}

function initEffectsEngine() {
    if (isEffectsInitialized) {
        syncEffectsUiState();
        resizeSparkleCanvas();
        if (effectsEnabled && ambientDustParticles.length === 0) {
            initAmbientDust();
        }
        startSparkleLoopIfNeeded();
        return;
    }
    isEffectsInitialized = true;

    getModalOverlays();
    syncEffectsUiState();
    resizeSparkleCanvas();
    initAmbientDust();
    lastUserActivityTime = performance.now();
    startSparkleLoopIfNeeded();

    window.addEventListener('resize', () => {
        if (resizeDebounceTimer) clearTimeout(resizeDebounceTimer);
        resizeDebounceTimer = setTimeout(() => {
            resizeSparkleCanvas();
            initAmbientDust();
            if (canAnimateEffects()) startSparkleLoopIfNeeded();
        }, 150);
    }, { passive: true });

    document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
            stopSparkleLoop();
        } else {
            lastUserActivityTime = performance.now();
            startSparkleLoopIfNeeded();
        }
    });

    window.addEventListener('blur', () => {
        windowFocused = false;
        stopSparkleLoop();
    });

    window.addEventListener('focus', () => {
        windowFocused = true;
        lastUserActivityTime = performance.now();
        startSparkleLoopIfNeeded();
    });

    ['pointerdown', 'keydown', 'wheel', 'touchstart'].forEach((evt) => {
        window.addEventListener(evt, markSparkleActivity, { passive: true });
    });

    window.addEventListener('mousemove', (e) => {
        if (!canAnimateEffects()) return;
        lastMouseX = e.clientX;
        lastMouseY = e.clientY;
        lastUserActivityTime = performance.now();
        if (rafId === null) startSparkleLoopIfNeeded();

        const now = performance.now();
        if ((now - lastTrailTime) < 65) return;
        const dx = e.clientX - lastTrailX;
        const dy = e.clientY - lastTrailY;
        if ((dx * dx + dy * dy) < 36) return; // En az 6px hareket şartı

        lastTrailTime = now;
        lastTrailX = e.clientX;
        lastTrailY = e.clientY;

        spawnSparkle(e.clientX, e.clientY, {
            type: Math.random() < 0.4 ? 'star' : 'dust',
            size: 2.5 + Math.random() * 3.0,
            vx: (Math.random() - 0.5) * 0.9,
            vy: (Math.random() - 0.5) * 0.9 + 0.2,
            gravity: 0.03,
            friction: 0.95,
            life: 20 + Math.random() * 18
        });
    }, { passive: true });

    document.addEventListener('click', (e) => {
        if (!canAnimateEffects()) return;
        if (e.target && e.target.closest && e.target.closest('#modal-content, .note-modal-box, .net-modal-box')) {
            return;
        }
        const folderCard = e.target.closest('.project-card, .project-folder-badge, .filter-tab, .btn-back, .desktop-folder-card');
        if (folderCard) {
            triggerSparkleBurst(e.clientX, e.clientY, 16, { burstSpeed: 4.5 });
            triggerFrameSparkle(folderCard, 12);
            return;
        }
        const taskItemEl = e.target.closest('.task-item');
        if (taskItemEl) {
            triggerSparkleBurst(e.clientX, e.clientY, 14, { burstSpeed: 4.0 });
            triggerFrameSparkle(taskItemEl, 14);
            return;
        }
        const interactive = e.target.closest('button, input[type="checkbox"], .color-dot, .btn-task-action, .task-drag-handle, .task-checkbox, .card-pip-btn');
        if (interactive) {
            triggerSparkleBurst(e.clientX, e.clientY, 12, { burstSpeed: 3.5 });
        }
    }, true);
}
