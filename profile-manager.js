const fs = require("fs")
const path = require("path")
const { isSafeId, isSafeModFilename, requireId, isInside } = require("./util")

// ===========================================================================
// Profile = eigene Minecraft-Instanz ("Box", wie bei Prism Launcher)
//
//   <userData>/global-profiles/<id>/profile.json   Metadaten (Name, MC-Version, Loader)
//   <userData>/instances/<id>/                     Spielordner des Profils (gameDirectory)
//       mods/ saves/ config/ options.txt ...       -> komplett getrennt von allen anderen Profilen
//       mods/mods-meta.json                        Name/Icon/Projekt-ID der installierten Mods
//       required-mods.json                         Shadow-Client-Paket (fest aktiv, Fabric)
//
// Schwere Daten (Bibliotheken, Assets, Minecraft-Jar) bleiben in versions/<ver>/<loader> und
// werden - wie bei Prism - von allen Instanzen derselben Version/desselben Loaders geteilt.
// Mod-Dateien werden aktiviert/deaktiviert, indem sie zwischen "x.jar" und "x.jar.disabled" wechseln.
// ===========================================================================

function globalProfilesRoot(userDataPath) { return path.join(userDataPath, "global-profiles") }
function profileDir(userDataPath, profileId) { return path.join(globalProfilesRoot(userDataPath), requireId(profileId, "Profil-ID")) }
function activeProfileFile(userDataPath) { return path.join(globalProfilesRoot(userDataPath), "active-profile.txt") }
function instancesRoot(userDataPath) { return path.join(userDataPath, "instances") }
function instanceDir(userDataPath, profileId) { return path.join(instancesRoot(userDataPath), requireId(profileId, "Profil-ID")) }
function instanceModsDir(userDataPath, profileId) { return path.join(instanceDir(userDataPath, profileId), "mods") }

function normalizeLoader(loader) { return ["vanilla", "forge", "neoforge"].includes(loader) ? loader : "fabric" }

function sanitizeId(name) {
    return String(name || "")
        .toLowerCase()
        .replace(/[^a-z0-9-_]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 40) || "profile"
}

// ---------------------------------------------------------------------------
// Pflicht-Mods im gemeinsamen Speicher (versionRoot) - von install-fabric befüllt
// ---------------------------------------------------------------------------
function requiredModsFile(versionRoot) { return path.join(versionRoot, "required-mods.json") }

function getRequiredMods(versionRoot) {
    const file = requiredModsFile(versionRoot)
    if (!fs.existsSync(file)) return []
    try { return JSON.parse(fs.readFileSync(file, "utf8")) } catch (e) { return [] }
}

function markModAsRequired(versionRoot, filename, displayName) {
    const current = getRequiredMods(versionRoot)
    if (current.find(m => m.filename === filename)) return
    current.push({ filename, displayName: displayName || filename })
    fs.writeFileSync(requiredModsFile(versionRoot), JSON.stringify(current, null, 2))
}

const REQUIRED_MOD_PATTERNS = [
    { pattern: /^fabric-api-/i,               displayName: "Fabric API" },
    { pattern: /^cloth-config-/i,             displayName: "Cloth Config API" },
    { pattern: /^fabric-language-kotlin-/i,   displayName: "Fabric Language Kotlin" },
    { pattern: /^shadow-client-mod-/i,        displayName: "Shadow Client Mod" },
    { pattern: /^shadowclient-/i,             displayName: "Shadow Client Mod" },
]

// ---------------------------------------------------------------------------
// Performance Pack: pro Profil an/aus (Standard: an).
// Die Dateien liegen in der Instanz und sind in performance-pack.json vermerkt, damit sie von
// selbst installierten Mods unterschieden werden können.
// ---------------------------------------------------------------------------
function perfPackFile(userDataPath, profileId) { return path.join(instanceDir(userDataPath, profileId), "performance-pack.json") }

function getPerfPack(userDataPath, profileId) {
    try { return JSON.parse(fs.readFileSync(perfPackFile(userDataPath, profileId), "utf8")) } catch (e) { return [] }
}

function setPerfPack(userDataPath, profileId, list) {
    fs.mkdirSync(instanceDir(userDataPath, profileId), { recursive: true })
    fs.writeFileSync(perfPackFile(userDataPath, profileId), JSON.stringify(list, null, 2))
}

// Merkt sich, welche Pack-Mods es für die MC-Version der Instanz nicht gibt (verhindert Modrinth-Abfragen bei jedem Start).
function perfMissingFile(userDataPath, profileId) { return path.join(instanceDir(userDataPath, profileId), "performance-pack-missing.json") }
function getPerfMissing(userDataPath, profileId) {
    try { return JSON.parse(fs.readFileSync(perfMissingFile(userDataPath, profileId), "utf8")) } catch (e) { return null }
}
function setPerfMissing(userDataPath, profileId, data) {
    try {
        fs.mkdirSync(instanceDir(userDataPath, profileId), { recursive: true })
        fs.writeFileSync(perfMissingFile(userDataPath, profileId), JSON.stringify(data))
    } catch (e) {}
}

function isPerfPackEnabled(profile) { return !profile || profile.performancePack !== false }

function setPerfPackEnabled(userDataPath, profileId, enabled) {
    const file = path.join(profileDir(userDataPath, profileId), "profile.json")
    const meta = JSON.parse(fs.readFileSync(file, "utf8"))
    meta.performancePack = !!enabled
    fs.writeFileSync(file, JSON.stringify(meta, null, 2))
    return meta
}

// Löscht die Dateien des Performance Packs aus der Instanz (selbst installierte Mods bleiben).
function removePerfPackFiles(userDataPath, profileId) {
    const list = getPerfPack(userDataPath, profileId)
    if (!list.length) return
    const modsDir = instanceModsDir(userDataPath, profileId)
    const meta = readMeta(userDataPath, profileId)
    let metaChanged = false
    for (const m of list) {
        if (!isSafeModFilename(m.filename)) continue
        for (const suffix of ["", ".disabled"]) {
            try { fs.unlinkSync(path.join(modsDir, m.filename + suffix)) } catch (e) {}
        }
        if (meta[m.filename]) { delete meta[m.filename]; metaChanged = true }
    }
    if (metaChanged) writeMeta(userDataPath, profileId, meta)
    setPerfPack(userDataPath, profileId, [])
    try { fs.unlinkSync(perfMissingFile(userDataPath, profileId)) } catch (e) {}
}

// Altes Performance-Paket: wird nicht mehr installiert und bei bestehenden Installationen entfernt.
const LEGACY_PERFORMANCE_PATTERNS = [
    /^sodium-/i, /^lithium-/i, /^ferritecore-/i, /^entityculling-/i,
    /^moreculling-/i, /^starlight-/i, /^iris-/i,
]
// Alte Shadow-Client-JARs, die ab dieser Version nicht mehr heruntergeladen werden.
// Die Dateinamen werden auch dann erkannt, wenn sie noch nicht in required-mods.json stehen.
const OBSOLETE_PACK_FILES = new Set([
    "shadowclient-1.0.0.jar",
    "shadow-client-mod-1.0.0.jar",
    "shadowclient-1.0.-fixed.jar",
])
const isObsoleteShadowMod = (filename) => {
    const base = String(filename).replace(/\.disabled$/i, "").toLowerCase()
    return OBSOLETE_PACK_FILES.has(base)
}
const isLegacyPerformance = (filename) => {
    const base = String(filename).replace(/\.disabled$/i, "")
    return isObsoleteShadowMod(base) || LEGACY_PERFORMANCE_PATTERNS.some(re => re.test(base))
}

// Entfernt alte Performance-Paket-Dateien und ausdrücklich veraltete Shadow-Client-JARs.
// Bei den Shadow-Client-Dateien wird auch nach verwaisten JARs gesucht, die noch nicht
// in required-mods.json eingetragen wurden. Andere manuell installierte Mods bleiben erhalten.
function removePerformancePack(userDataPath, profile, storeRoot) {
    try {
        if (storeRoot) {
            const storeMods = path.join(storeRoot, "mods")
            const req = getRequiredMods(storeRoot)
            const keep = req.filter(m => !isLegacyPerformance(m.filename))
            let removedStaleShadowJar = false
            if (fs.existsSync(storeMods)) {
                for (const filename of fs.readdirSync(storeMods)) {
                    if (!isObsoleteShadowMod(filename)) continue
                    try { fs.unlinkSync(path.join(storeMods, filename)); removedStaleShadowJar = true } catch (e) {}
                }
            }
            if (keep.length !== req.length || removedStaleShadowJar) {
                for (const m of req) {
                    if (!isLegacyPerformance(m.filename) || !isSafeModFilename(m.filename)) continue
                    for (const suffix of ["", ".disabled"]) {
                        try { fs.unlinkSync(path.join(storeMods, m.filename + suffix)) } catch (e) {}
                    }
                }
                if (keep.length !== req.length) {
                    fs.writeFileSync(requiredModsFile(storeRoot), JSON.stringify(keep, null, 2))
                }
            }
        }

        const list = getInstanceRequired(userDataPath, profile.id)
        const keepInst = list.filter(m => !isLegacyPerformance(m.filename))
        const modsDir = instanceModsDir(userDataPath, profile.id)
        const meta = readMeta(userDataPath, profile.id)
        let metaChanged = false
        let removedStaleShadowJar = false

        if (fs.existsSync(modsDir)) {
            for (const filename of fs.readdirSync(modsDir)) {
                if (!isObsoleteShadowMod(filename)) continue
                const base = filename.replace(/\.disabled$/i, "")
                try { fs.unlinkSync(path.join(modsDir, filename)); removedStaleShadowJar = true } catch (e) {}
                if (meta[base]) { delete meta[base]; metaChanged = true }
            }
        }

        for (const m of list) {
            if (!isLegacyPerformance(m.filename) || !isSafeModFilename(m.filename)) continue
            for (const suffix of ["", ".disabled"]) {
                try { fs.unlinkSync(path.join(modsDir, m.filename + suffix)) } catch (e) {}
            }
            if (meta[m.filename]) { delete meta[m.filename]; metaChanged = true }
        }

        if (metaChanged) writeMeta(userDataPath, profile.id, meta)
        if (keepInst.length !== list.length) setInstanceRequired(userDataPath, profile.id, keepInst)
        // Die lokale Bereinigung kann nötig sein, obwohl die Datei nicht in der Pflichtliste stand.
        if (removedStaleShadowJar) console.log("[PROFILE] Veraltete Shadow-Client-JAR aus Profil entfernt")
    } catch (e) {
        console.error("[PROFILE] Veraltete Mods entfernen fehlgeschlagen:", e.message)
    }
}

function migrateRequiredMods(versionRoot) {
    const modsDir = path.join(versionRoot, "mods")
    if (!fs.existsSync(modsDir)) return
    const existing = getRequiredMods(versionRoot)
    const names = new Set(existing.map(m => m.filename))
    let changed = false
    for (const filename of fs.readdirSync(modsDir)) {
        if (!filename.endsWith(".jar") || names.has(filename)) continue
        const match = REQUIRED_MOD_PATTERNS.find(p => p.pattern.test(filename))
        if (match) { existing.push({ filename, displayName: match.displayName }); names.add(filename); changed = true }
    }
    if (changed) fs.writeFileSync(requiredModsFile(versionRoot), JSON.stringify(existing, null, 2))
}

// ---------------------------------------------------------------------------
// Profile
// ---------------------------------------------------------------------------
function ensureDefaultProfile(userDataPath, defaultMcVersion) {
    const root = globalProfilesRoot(userDataPath)
    fs.mkdirSync(root, { recursive: true })
    const entries = fs.readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory())
    if (entries.length > 0) return

    const dir = profileDir(userDataPath, "default")
    fs.mkdirSync(dir, { recursive: true })
    const meta = { id: "default", name: "Standard", mcVersion: defaultMcVersion, loader: "fabric", createdAt: Date.now(), enabledMods: [] }
    fs.writeFileSync(path.join(dir, "profile.json"), JSON.stringify(meta, null, 2))
    fs.writeFileSync(activeProfileFile(userDataPath), "default")
}

function listProfiles(userDataPath, defaultMcVersion) {
    ensureDefaultProfile(userDataPath, defaultMcVersion)
    const root = globalProfilesRoot(userDataPath)
    return fs.readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory() && isSafeId(e.name)).map(e => {
        try {
            const meta = JSON.parse(fs.readFileSync(path.join(root, e.name, "profile.json"), "utf8"))
            meta.loader = normalizeLoader(meta.loader)
            return meta
        } catch (err) {
            return { id: e.name, name: e.name, mcVersion: defaultMcVersion, loader: "fabric", createdAt: 0, enabledMods: [] }
        }
    }).sort((a, b) => a.createdAt - b.createdAt)
}

function getProfile(userDataPath, profileId) {
    const meta = JSON.parse(fs.readFileSync(path.join(profileDir(userDataPath, profileId), "profile.json"), "utf8"))
    meta.loader = normalizeLoader(meta.loader)
    return meta
}

function getActiveProfileId(userDataPath, defaultMcVersion) {
    ensureDefaultProfile(userDataPath, defaultMcVersion)
    const file = activeProfileFile(userDataPath)
    if (!fs.existsSync(file)) return "default"
    const id = fs.readFileSync(file, "utf8").trim()
    return isSafeId(id) ? id : "default"
}

function setActiveProfileId(userDataPath, profileId) {
    requireId(profileId, "Profil-ID")
    fs.writeFileSync(activeProfileFile(userDataPath), profileId)
}

// Profil für Version + Loader: zuerst das aktive, sonst das erste passende, sonst null.
function getActiveProfileForVersion(userDataPath, mcVersion, loader) {
    loader = normalizeLoader(loader)
    const profiles = listProfiles(userDataPath, mcVersion)
    const activeId = getActiveProfileId(userDataPath, mcVersion)
    const active = profiles.find(p => p.id === activeId)
    if (active && active.mcVersion === mcVersion && active.loader === loader) return active.id
    const matching = profiles.find(p => p.mcVersion === mcVersion && p.loader === loader)
    return matching ? matching.id : null
}

// Profilbild: nur kleine, geprüfte data:-URLs (PNG/JPEG/WEBP) oder ein Preset-Name ("preset:<id>").
function sanitizeProfileIcon(icon) {
    if (icon == null || icon === "") return null
    if (typeof icon !== "string") throw new Error("Ungültiges Profilbild")
    if (/^preset:[a-z0-9-]{1,24}$/.test(icon)) return icon
    if (/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(icon) && icon.length <= 400000) return icon
    throw new Error("Ungültiges Profilbild (nur PNG, JPG oder WEBP bis ca. 300 KB)")
}

function createProfile(userDataPath, name, mcVersion, loader, icon) {
    if (!mcVersion) throw new Error("Für ein neues Profil muss eine Minecraft-Version angegeben werden.")
    name = String(name || "").trim().slice(0, 40)
    if (!name) throw new Error("Profilname fehlt")
    ensureDefaultProfile(userDataPath, mcVersion)
    const id = sanitizeId(name) + "-" + Date.now().toString(36)
    const dir = profileDir(userDataPath, id)
    fs.mkdirSync(dir, { recursive: true })
    const meta = { id, name, mcVersion, loader: normalizeLoader(loader), createdAt: Date.now(), enabledMods: [] }
    const safeIcon = sanitizeProfileIcon(icon)
    if (safeIcon) meta.icon = safeIcon
    fs.writeFileSync(path.join(dir, "profile.json"), JSON.stringify(meta, null, 2))
    fs.mkdirSync(instanceModsDir(userDataPath, id), { recursive: true })
    return meta
}

function deleteProfile(userDataPath, profileId, defaultMcVersion) {
    requireId(profileId, "Profil-ID")
    const profiles = listProfiles(userDataPath, defaultMcVersion)
    if (profiles.length <= 1) throw new Error("Das letzte Profil kann nicht gelöscht werden.")
    const dir = profileDir(userDataPath, profileId)
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true })
    removeInstance(userDataPath, profileId)
    if (getActiveProfileId(userDataPath, defaultMcVersion) === profileId) {
        const remaining = listProfiles(userDataPath, defaultMcVersion)
        setActiveProfileId(userDataPath, remaining[0].id)
    }
}

function renameProfile(userDataPath, profileId, newName) {
    newName = String(newName || "").trim().slice(0, 40)
    if (!newName) throw new Error("Profilname fehlt")
    const metaPath = path.join(profileDir(userDataPath, profileId), "profile.json")
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"))
    meta.name = newName
    fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2))
    return meta
}

function setProfileIcon(userDataPath, profileId, icon) {
    requireId(profileId, "Profil-ID")
    const metaPath = path.join(profileDir(userDataPath, profileId), "profile.json")
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"))
    const safeIcon = sanitizeProfileIcon(icon)
    if (safeIcon) meta.icon = safeIcon; else delete meta.icon
    fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2))
    return meta
}

// ---------------------------------------------------------------------------
// Instanz (Spielordner des Profils)
// ---------------------------------------------------------------------------
function removeInstance(userDataPath, profileId) {
    const dir = instanceDir(userDataPath, profileId)
    if (isInside(instancesRoot(userDataPath), dir) && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true })
}

function readMeta(userDataPath, profileId) {
    const file = path.join(instanceModsDir(userDataPath, profileId), "mods-meta.json")
    try { return JSON.parse(fs.readFileSync(file, "utf8")) } catch (e) { return {} }
}

function writeMeta(userDataPath, profileId, meta) {
    fs.mkdirSync(instanceModsDir(userDataPath, profileId), { recursive: true })
    fs.writeFileSync(path.join(instanceModsDir(userDataPath, profileId), "mods-meta.json"), JSON.stringify(meta, null, 2))
}

function setModMeta(userDataPath, profileId, filename, info) {
    const meta = readMeta(userDataPath, profileId)
    meta[filename] = { ...(meta[filename] || {}), ...info }
    writeMeta(userDataPath, profileId, meta)
}

function instanceRequiredFile(userDataPath, profileId) { return path.join(instanceDir(userDataPath, profileId), "required-mods.json") }

function getInstanceRequired(userDataPath, profileId) {
    try { return JSON.parse(fs.readFileSync(instanceRequiredFile(userDataPath, profileId), "utf8")) } catch (e) { return [] }
}

function setInstanceRequired(userDataPath, profileId, list) {
    fs.writeFileSync(instanceRequiredFile(userDataPath, profileId), JSON.stringify(list, null, 2))
}

// Legt den Instanzordner an. Bei Profilen aus älteren Launcher-Versionen werden die
// bisherigen Mods (aktivierte + Pflicht-Mods) einmalig in die eigene Instanz kopiert.
function ensureInstance(userDataPath, profile, storeRoot) {
    const dir = instanceDir(userDataPath, profile.id)
    const modsDir = path.join(dir, "mods")
    fs.mkdirSync(modsDir, { recursive: true })

    const marker = path.join(dir, ".instance.json")
    if (!fs.existsSync(marker)) {
        let migrated = 0
        try {
            const storeMods = storeRoot ? path.join(storeRoot, "mods") : null
            if (storeMods && fs.existsSync(storeMods)) {
                let storeMeta = {}
                try { storeMeta = JSON.parse(fs.readFileSync(path.join(storeMods, "mods-meta.json"), "utf8")) } catch (e) {}
                const wanted = new Set(profile.enabledMods || [])
                const instMeta = {}
                for (const f of fs.readdirSync(storeMods)) {
                    if (!f.endsWith(".jar") || !isSafeModFilename(f)) continue
                    if (!wanted.has(f)) continue
                    fs.copyFileSync(path.join(storeMods, f), path.join(modsDir, f))
                    if (storeMeta[f]) instMeta[f] = storeMeta[f]
                    migrated++
                }
                if (Object.keys(instMeta).length) fs.writeFileSync(path.join(modsDir, "mods-meta.json"), JSON.stringify(instMeta, null, 2))
            }
        } catch (e) {
            console.error("[INSTANCE] Migration fehlgeschlagen:", e.message)
        }
        fs.writeFileSync(marker, JSON.stringify({ created: Date.now(), migratedMods: migrated }))
    }
    return dir
}

// Kopiert das Shadow-Client-Paket (Shadow Client Mod + Basis-Mods) aus dem gemeinsamen Speicher
// in die Instanz und markiert diese Dateien als "fest aktiv".
function seedRequiredMods(userDataPath, profile, storeRoot) {
    if (profile.loader !== "fabric" || !storeRoot) return
    removePerformancePack(userDataPath, profile, storeRoot)
    migrateRequiredMods(storeRoot)
    const packOn = isPerfPackEnabled(profile)
    const storeMods = path.join(storeRoot, "mods")
    const list = getInstanceRequired(userDataPath, profile.id)
    const known = new Set(list.map(m => m.filename))
    const modsDir = instanceModsDir(userDataPath, profile.id)
    fs.mkdirSync(modsDir, { recursive: true })
    let changed = false
    for (const m of getRequiredMods(storeRoot)) {
        if (!isSafeModFilename(m.filename)) continue
        const src = path.join(storeMods, m.filename)
        const dest = path.join(modsDir, m.filename)
        const off = dest + ".disabled"
        if (!packOn) {
            // Pack aus: Pack-Mods wirklich entfernen (die Kopie im gemeinsamen Speicher bleibt, beim Einschalten wird neu kopiert).
            // Fehlt die Kopie im Speicher, wird nur deaktiviert, damit nichts verloren geht.
            // Fabric API bleibt, solange andere eigene Mods in der Instanz liegen (die brauchen sie evtl.).
            const isFabricApi = /^fabric-api-/i.test(m.filename)
            const othersPresent = isFabricApi && fs.readdirSync(modsDir).some(f => /\.jar$/i.test(f) && f !== m.filename && !REQUIRED_MOD_PATTERNS.some(p => p.pattern.test(f)) && !isLegacyPerformance(f) && !getPerfPack(userDataPath, profile.id).some(pm => pm.filename === f))
            if (othersPresent) continue
            if (fs.existsSync(dest) || fs.existsSync(off)) {
                try {
                    if (fs.existsSync(src)) { fs.rmSync(dest, { force: true }); fs.rmSync(off, { force: true }) }
                    else if (fs.existsSync(dest)) { if (fs.existsSync(off)) fs.unlinkSync(off); fs.renameSync(dest, off) }
                } catch (e) {}
                if (!known.has(m.filename)) { list.push({ filename: m.filename, displayName: m.displayName }); known.add(m.filename); changed = true }
            }
            continue
        }
        if (!fs.existsSync(src) && !fs.existsSync(dest) && !fs.existsSync(off)) continue
        // Hat der Nutzer das Mod bereits manuell aktualisiert (anderer Dateiname, gleiches Muster)? Dann nichts doppelt kopieren.
        const pat = REQUIRED_MOD_PATTERNS.find(p => p.pattern.test(m.filename))
        const hasSibling = pat && fs.readdirSync(modsDir).some(f => f !== m.filename && f.endsWith(".jar") && pat.pattern.test(f))
        if (hasSibling && !known.has(m.filename)) continue
        if (fs.existsSync(off)) {
            // Pack wieder an: deaktivierte Datei zurückholen
            try { if (fs.existsSync(dest)) fs.unlinkSync(off); else fs.renameSync(off, dest) } catch (e) {}
        }
        if (!fs.existsSync(dest) && fs.existsSync(src)) { fs.copyFileSync(src, dest); changed = true }
        if (!known.has(m.filename)) { list.push({ filename: m.filename, displayName: m.displayName }); known.add(m.filename); changed = true }
    }
    if (changed) setInstanceRequired(userDataPath, profile.id, list)
}

function listInstanceMods(userDataPath, profileId) {
    const modsDir = instanceModsDir(userDataPath, profileId)
    if (!fs.existsSync(modsDir)) return { shadowPackage: null, performancePack: null, mods: [] }
    const meta = readMeta(userDataPath, profileId)
    const requiredList = getInstanceRequired(userDataPath, profileId)
    const requiredSet = new Set(requiredList.map(m => m.filename))
    const perfList = getPerfPack(userDataPath, profileId).filter(m => fs.existsSync(path.join(modsDir, m.filename)))
    const perfSet = new Set(perfList.map(m => m.filename))

    const mods = []
    for (const f of fs.readdirSync(modsDir)) {
        if (!/\.jar(\.disabled)?$/i.test(f)) continue
        const enabled = !f.endsWith(".disabled")
        const base = enabled ? f : f.slice(0, -".disabled".length)
        if (requiredSet.has(base) || perfSet.has(base)) continue
        let size = 0
        try { size = fs.statSync(path.join(modsDir, f)).size } catch (e) {}
        const info = meta[base] || {}
        mods.push({ filename: base, size, enabled, displayName: info.name || base, iconUrl: info.iconUrl || null, projectId: info.projectId || null, provider: info.provider || null })
    }
    mods.sort((a, b) => a.displayName.localeCompare(b.displayName))

    const packFiles = requiredList.map(m => {
        const on = path.join(modsDir, m.filename)
        const f = fs.existsSync(on) ? on : (fs.existsSync(on + ".disabled") ? on + ".disabled" : null)
        if (!f) return null
        let size = 0
        try { size = fs.statSync(f).size } catch (e) {}
        return { filename: m.filename, displayName: m.displayName, size }
    }).filter(Boolean)

    let performancePack = null
    try {
        const profile = getProfile(userDataPath, profileId)
        if (profile.loader === "fabric") {
            performancePack = {
                enabled: isPerfPackEnabled(profile),
                mcVersion: profile.mcVersion,
                // Performance-Mods (pro Version geladen) + die Mods des Shadow Client Pakets
                unavailable: (() => { const c = getPerfMissing(userDataPath, profileId); return c && c.mc === profile.mcVersion && Array.isArray(c.names) ? c.names : [] })(),
                files: [
                    ...perfList.map(m => {
                        let size = 0
                        try { size = fs.statSync(path.join(modsDir, m.filename)).size } catch (e) {}
                        return { filename: m.filename, displayName: m.displayName, size }
                    }),
                    ...packFiles
                ]
            }
        }
    } catch (e) {}
    const shadowPackage = null
    return { shadowPackage, performancePack, mods }
}

function countMods(userDataPath, profileId) {
    try {
        const { mods, shadowPackage } = listInstanceMods(userDataPath, profileId)
        return { total: mods.length, enabled: mods.filter(m => m.enabled).length, packageCount: shadowPackage ? shadowPackage.files.length : 0 }
    } catch (e) {
        return { total: 0, enabled: 0, packageCount: 0 }
    }
}

function modPath(userDataPath, profileId, filename, disabled) {
    if (!isSafeModFilename(filename) || /\.disabled$/i.test(filename)) throw new Error("Ungültiger Dateiname")
    const dir = instanceModsDir(userDataPath, profileId)
    const p = path.join(dir, filename + (disabled ? ".disabled" : ""))
    if (!isInside(dir, p)) throw new Error("Ungültiger Pfad")
    return p
}

function setInstanceModEnabled(userDataPath, profileId, filename, enabled) {
    if (getInstanceRequired(userDataPath, profileId).some(m => m.filename === filename)) {
        throw new Error("Dieser Mod gehört zum Shadow Client Paket und kann nicht deaktiviert werden.")
    }
    const on = modPath(userDataPath, profileId, filename, false)
    const off = modPath(userDataPath, profileId, filename, true)
    if (enabled) { if (fs.existsSync(off)) fs.renameSync(off, on) }
    else { if (fs.existsSync(on)) fs.renameSync(on, off) }
}

function deleteInstanceMod(userDataPath, profileId, filename) {
    if (getInstanceRequired(userDataPath, profileId).some(m => m.filename === filename)) {
        throw new Error("Dieser Mod gehört zum Shadow Client Paket und kann nicht gelöscht werden.")
    }
    for (const p of [modPath(userDataPath, profileId, filename, false), modPath(userDataPath, profileId, filename, true)]) {
        if (fs.existsSync(p)) fs.unlinkSync(p)
    }
    const meta = readMeta(userDataPath, profileId)
    if (meta[filename]) { delete meta[filename]; writeMeta(userDataPath, profileId, meta) }
}

function addJarToInstance(userDataPath, profileId, srcPath) {
    const name = path.basename(srcPath)
    if (!isSafeModFilename(name) || /\.disabled$/i.test(name)) throw new Error("Ungültige Datei")
    const dest = modPath(userDataPath, profileId, name, false)
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.copyFileSync(srcPath, dest)
    const off = dest + ".disabled"
    if (fs.existsSync(off)) fs.unlinkSync(off)
    return name
}

// Verhindert doppelte Mods nach einer Installation: Gleiches Modrinth-Projekt oder gleiches Pflicht-Mod-Muster
// (z. B. Fabric API aus dem Shadow Client Paket) wird durch die neue Datei ersetzt, statt zweimal zu existieren.
function replaceDuplicates(userDataPath, profileId, newFile, projectId) {
    const dir = instanceModsDir(userDataPath, profileId)
    const meta = readMeta(userDataPath, profileId)
    let metaChanged = false
    let required = getInstanceRequired(userDataPath, profileId)
    let reqChanged = false

    const files = fs.readdirSync(dir).filter(f => /\.jar(\.disabled)?$/i.test(f))
    const pattern = REQUIRED_MOD_PATTERNS.find(p => p.pattern.test(newFile))
    for (const f of files) {
        const base = f.replace(/\.disabled$/, "")
        if (base === newFile) continue
        const sameProject = projectId && meta[base] && meta[base].projectId === projectId
        const samePattern = pattern && pattern.pattern.test(base)
        if (!sameProject && !samePattern) continue
        try { fs.unlinkSync(path.join(dir, f)) } catch (e) { continue }
        if (meta[base]) { delete meta[base]; metaChanged = true }
        const idx = required.findIndex(m => m.filename === base)
        if (idx >= 0) {
            required[idx] = { filename: newFile, displayName: required[idx].displayName }
            reqChanged = true
        }
    }
    if (metaChanged) writeMeta(userDataPath, profileId, meta)
    if (reqChanged) setInstanceRequired(userDataPath, profileId, required)
}

module.exports = {
    listProfiles, getProfile, getActiveProfileId, getActiveProfileForVersion, setActiveProfileId,
    createProfile, deleteProfile, renameProfile, setProfileIcon, ensureDefaultProfile, normalizeLoader,
    markModAsRequired, getRequiredMods, migrateRequiredMods, removePerformancePack,
    getPerfPack, setPerfPack, getPerfMissing, setPerfMissing, isPerfPackEnabled, setPerfPackEnabled, removePerfPackFiles,
    instanceDir, instanceModsDir, ensureInstance, seedRequiredMods, removeInstance,
    listInstanceMods, countMods, setInstanceModEnabled, deleteInstanceMod, addJarToInstance,
    setModMeta, readMeta, replaceDuplicates, REQUIRED_MOD_PATTERNS
}
