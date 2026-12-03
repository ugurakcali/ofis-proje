-- MİMZ OFİS - CLOUDFLARE D1 VERİTABANI ŞEMASI

CREATE TABLE IF NOT EXISTS ofis_meta (
    id TEXT PRIMARY KEY,
    custom_folders TEXT NOT NULL DEFAULT '[]',
    version INTEGER NOT NULL DEFAULT 1,
    updated_by TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ofis_projects (
    id TEXT PRIMARY KEY,
    sort_order INTEGER NOT NULL DEFAULT 0,
    data TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ofis_notes (
    id TEXT PRIMARY KEY,
    sort_order INTEGER NOT NULL DEFAULT 0,
    data TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

-- Arsa Tarama: Parsel bazlı bulut senkronizasyonu (ofis_projects / ofis_notes'tan tamamen ayrı)
CREATE TABLE IF NOT EXISTS arsa_parseller (
    paket TEXT NOT NULL,
    parsel_id TEXT NOT NULL,
    mahalle_norm TEXT NOT NULL DEFAULT '',
    durum TEXT NOT NULL DEFAULT 'ok',
    kayit_json TEXT NOT NULL,
    updated_by TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL,
    PRIMARY KEY (paket, parsel_id)
);

CREATE INDEX IF NOT EXISTS idx_arsa_paket_updated ON arsa_parseller (paket, updated_at);
CREATE INDEX IF NOT EXISTS idx_arsa_mahalle ON arsa_parseller (mahalle_norm, parsel_id);

-- Arsa Tarama: Buluttan otomatik çekilecek hedef parsel kuyruğu
CREATE TABLE IF NOT EXISTS arsa_kuyruk (
    paket TEXT NOT NULL,
    tkgm_mahalle TEXT NOT NULL DEFAULT '',
    mahalle_norm TEXT NOT NULL DEFAULT '',
    parsel_id TEXT NOT NULL,
    sira INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (paket, parsel_id)
);

CREATE INDEX IF NOT EXISTS idx_arsa_kuyruk_mah ON arsa_kuyruk (paket, mahalle_norm, sira);
