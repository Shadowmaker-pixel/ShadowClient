// Custom Capes. Zwei Sorten:
//   1. Capes für alle: Der Besitzer lädt sie auf den Cape-Server, jeder kann sich eins aussuchen. Alle mit Shadow Client
//      sehen es dann. Was der Launcher schon geladen hat, liegt als Kopie in <userData>/custom-capes/gallery, damit
//      Anziehen sofort geht.
//   2. Eigene Bilder: liegen in <userData>/custom-capes und bleiben auf diesem PC, nur der Spieler selbst sieht sie.
// Eigene Schilde (Sorte 2) liegen genauso in custom-capes/shields; dafür bekommen die Funktionen shields(ud) statt ud.
// Schilde, Accessoires und Auras für alle kommen vom zweiten Server (COSMETICS). Seine Liste liegt als Kopie in
// custom-capes/cosmetics.json, die Dateien in custom-capes/cosmetics; die Mod benutzt dieselben. Zehn Auras stecken schon in
// Launcher (assets/cosmetics) und Mod. custom-capes/looks.json: getragene Accessoires und Aura und was der Server davon weiß.
// custom-capes/favorites.json: Favoriten je Tab, auch die Mod liest und schreibt sie.
// Animierte Capes haben neben <name>.png (erstes Bild) noch <name>.anim.png mit allen Bildern untereinander.
// Im Spiel liest die Shadow-Client-Mod index.json und die Bilder selbst und
// schreibt eine neue Wahl genauso hinein. Deshalb hier nichts davon im Speicher merken.
const fs = require("fs")
const path = require("path")
const crypto = require("crypto")

const MAX_BYTES = 5 * 1024 * 1024
const MAX_CAPES = 60
const MAX_FRAMES = 64
const MAX_COPIES = 200 * 1024 * 1024 // so viel Platz dürfen die Kopien der Server-Capes belegen
const ID = /^[a-f0-9]{16}$/      // eigenes Bild
const HASH = /^[a-f0-9]{64}$/    // Cape vom Server
const UUID = /^[a-f0-9]{32}$/
const SERVER = "https://sh-update.lima-city.ch/capes/"
const COSMETICS = "https://sh-update.lima-city.ch/cosmetics/"
const SERVER_DOWN = "Der Cape-Server antwortet gerade nicht."
const GONE = "Dieses Cape gibt es nicht mehr."
const SHIELD_GONE = "Diesen Schild gibt es nicht mehr."
const READY = path.join(__dirname, "assets", "cosmetics")
const AURAS = JSON.parse(fs.readFileSync(path.join(READY, "auras.json"), "utf8"))
const KINDS = ["capes", "shields", "accessories", "auras"]
const FAVORITE = (id) => ID.test(id) || HASH.test(id) || AURAS.some(c => c.id === id)
const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const shields = (ud) => ({ dir: path.join(ud, "custom-capes", "shields") })
const folder = (ud) => ud.dir || path.join(ud, "custom-capes")
const file = (ud, id) => path.join(folder(ud), HASH.test(id) ? "gallery" : "", id + ".png")
const animFile = (ud, id) => file(ud, id).replace(/\.png$/, ".anim.png")
const cleanName = (name) => String(name || "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, 40) || "Cape"
// Bilder je Durchlauf und Dauer je Bild; {} bei einem normalen Cape
const timing = (c) => (Number.isInteger(c.frames) && c.frames > 1 && c.frames <= MAX_FRAMES ? { frames: c.frames, ms: Math.min(Math.max(Math.round(c.ms) || 100, 40), 5000) } : {})

function read(ud) {
    let data = null
    try { data = JSON.parse(fs.readFileSync(path.join(folder(ud), "index.json"), "utf8")) } catch (_) {}
    data = data && typeof data === "object" ? data : {}
    const usable = (c) => fs.existsSync(file(ud, c.id)) && (!timing(c).frames || fs.existsSync(animFile(ud, c.id)))
    const clean = (c) => ({ id: c.id, name: cleanName(c.name), ...timing(c) })
    const items = (Array.isArray(data.items) ? data.items : []).filter(c => c && ID.test(c.id) && usable(c)).map(clean)
    // gallery: das zuletzt gewählte Cape vom Server; online: Konten, bei denen die anderen gerade ein Cape sehen
    const gallery = data.gallery && HASH.test(data.gallery.id) && usable(data.gallery) ? clean(data.gallery) : null
    const online = data.online && typeof data.online === "object" && !Array.isArray(data.online) ? data.online : {}
    const known = items.some(c => c.id === data.active) || (ud.dir && cosmetics(ud.dir).shields.some(c => c.id === data.active)) || (gallery && gallery.id === data.active)
    return { items, active: known ? data.active : null, gallery, online }
}

function write(ud, data, name = "index.json") {
    fs.mkdirSync(folder(ud), { recursive: true })
    const target = path.join(folder(ud), name)
    fs.writeFileSync(target + ".tmp", JSON.stringify(data, null, 2))
    fs.renameSync(target + ".tmp", target)
}

// Cape-Textur: PNG mit 64×32 Pixeln oder einem ganzen Vielfachen davon.
function checkPng(png) {
    if (png.length > MAX_BYTES) throw new Error("Das Bild ist zu groß.")
    if (png.length < 33 || !png.subarray(0, 8).equals(PNG_HEAD)) throw new Error("Das ist kein gültiges Bild.")
    const w = png.readUInt32BE(16), h = png.readUInt32BE(20)
    if (w !== h * 2 || w % 64 !== 0 || w < 64 || w > 2048) throw new Error("Das Bild hat kein passendes Format.")
}

// Animation: alle Bilder untereinander, jedes so groß wie eine Cape-Textur
function checkStrip(png, frames) {
    if (png.length > MAX_BYTES) throw new Error("Das Bild ist zu groß.")
    if (png.length < 33 || !png.subarray(0, 8).equals(PNG_HEAD)) throw new Error("Das ist kein gültiges Bild.")
    const w = png.readUInt32BE(16), h = png.readUInt32BE(20)
    if (h !== w / 2 * frames || w % 64 !== 0 || w < 64 || w > 2048 || h > 16384) throw new Error("Das Bild hat kein passendes Format.")
}

const plainUuid = (uuid) => {
    const id = String(uuid || "").replace(/-/g, "").toLowerCase()
    return UUID.test(id) ? id : null
}
const sha256 = (...buffers) => buffers.reduce((h, b) => h.update(b), crypto.createHash("sha256")).digest("hex")
const dataUrl = (target) => "data:image/png;base64," + fs.readFileSync(target).toString("base64")
const withImages = (ud, c) => ({ ...c, dataUrl: dataUrl(file(ud, c.id)), animUrl: c.frames ? dataUrl(animFile(ud, c.id)) : null })

function list(ud) {
    const data = read(ud)
    const worn = data.gallery && data.gallery.id === data.active ? withImages(ud, data.gallery) : null
    return { active: data.active, worn, items: data.items.map(c => withImages(ud, c)), known: ud.dir ? [] : knownCatalog(ud) }
}

function fromDataUrl(value) {
    const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(typeof value === "string" && value.length < MAX_BYTES * 1.4 ? value : "")
    if (!m) throw new Error("Das ist kein gültiges Bild.")
    return Buffer.from(m[1], "base64")
}

function add(ud, { name, dataUrl: still, animUrl, frames, ms }) {
    const png = fromDataUrl(still)
    checkPng(png)
    const info = animUrl ? timing({ frames, ms }) : {}
    const strip = info.frames ? fromDataUrl(animUrl) : null
    if (strip) checkStrip(strip, info.frames)
    const data = read(ud)
    if (data.items.length >= MAX_CAPES) throw new Error(ud.dir ? "Du hast schon sehr viele Schilde. Lösche zuerst einen." : "Du hast schon sehr viele Capes. Lösche zuerst eins.")
    const id = crypto.randomBytes(8).toString("hex")
    fs.mkdirSync(folder(ud), { recursive: true })
    fs.writeFileSync(file(ud, id), png)
    if (strip) fs.writeFileSync(animFile(ud, id), strip)
    data.items.push({ id, name: cleanName(name || (ud.dir ? "Schild" : "")), ...info })
    write(ud, data)
    return id
}

// Klickt man schnell mehrere Capes an, gilt das letzte: Ein älterer Download darf es nicht mehr überschreiben.
let choice = 0, choosing = Promise.resolve()
function activate(ud, id) {
    const run = activateNow(ud, id, ++choice)
    choosing = run.catch(() => {})
    return run
}
async function activateNow(ud, id, mine) {
    const cape = id !== null && HASH.test(id) ? await fetchGalleryCape(ud, id) : null
    if (mine !== choice) return
    const data = read(ud)
    if (cape) data.gallery = cape
    if (id !== null && !data.items.some(c => c.id === id) && !(data.gallery && data.gallery.id === id)) throw new Error(GONE)
    data.active = id
    write(ud, data)
}

// Schild wählen: eigenes Bild oder einer vom Server
function chooseShield(ud, id) {
    const data = read(ud)
    if (id !== null && ![...data.items, ...cosmetics(ud.dir).shields].some(c => c.id === id)) throw new Error(SHIELD_GONE)
    write(ud, { ...data, active: id })
    if (id && HASH.test(id)) prefetch(ud.dir, "shields", id)
}

function favorites(ud) {
    let data = null
    try { data = JSON.parse(fs.readFileSync(path.join(folder(ud), "favorites.json"), "utf8")) } catch (_) {}
    const ids = (kind) => (data && Array.isArray(data[kind]) ? data[kind] : []).filter(FAVORITE)
    return { ...(data && typeof data === "object" && !Array.isArray(data) ? data : {}), ...Object.fromEntries(KINDS.map(kind => [kind, ids(kind)])) }
}

function setFavorite(ud, kind, id, on) {
    if (!KINDS.includes(kind) || !FAVORITE(id)) throw new Error("Ungültige Anfrage")
    const data = favorites(ud)
    data[kind] = data[kind].filter(old => old !== id)
    if (on) data[kind].push(id)
    write(ud, data, "favorites.json")
    return data
}

// Schilde, Accessoires und Auras für alle, wie zuletzt vom Server geladen. where: Ordner custom-capes oder einer darin
const SLOTS = ["head", "face", "back"]
const rootOf = (where) => path.basename(where) === "shields" ? path.dirname(where) : where
function tidyCosmetics(data) {
    const items = (kind, more) => (data && Array.isArray(data[kind]) ? data[kind] : []).filter(c => c && HASH.test(c.id)).map(c => ({ id: c.id, name: cleanName(c.name), ...more(c) }))
    // model: 3D-Schild (.shc statt Schild-Bild), moving: bewegt sich
    const moving = (c) => c.moving === true ? { moving: true } : {}
    return { v: 1, shields: items("shields", c => c.model === true ? { model: true, ...moving(c) } : timing(c)), accessories: items("accessories", c => ({ slot: c.slot, ...moving(c) })).filter(c => SLOTS.includes(c.slot)), auras: items("auras", () => ({})) }
}
function cosmetics(where) {
    try { return tidyCosmetics(JSON.parse(fs.readFileSync(path.join(rootOf(where), "cosmetics.json"), "utf8"))) } catch (_) { return tidyCosmetics(null) }
}
let auraPictures = null
function shop(ud) {
    auraPictures = auraPictures || AURAS.map(c => ({ ...c, dataUrl: dataUrl(path.join(READY, "auras", c.id + ".png")) }))
    const { shields, accessories, auras } = cosmetics(folder(ud))
    return { shields, accessories, auras: [...auraPictures, ...auras] }
}
async function refreshCosmetics(ud) {
    // 404: Den Server gibt es noch nicht, dann bleibt alles, wie es ist
    const found = await downloadJson("gallery.json", COSMETICS)
    if (!found) return shop(ud)
    const list = tidyCosmetics(found), before = cosmetics(folder(ud)), mine = looks(ud)
    // Neue Fassung eines Teils (gleicher Name, andere Kennung): Wer die alte trägt, trägt ab jetzt die neue
    const newest = (kind, id) => {
        const old = before[kind].find(c => c.id === id)
        return !old || list[kind].some(c => c.id === id) ? id : (list[kind].find(c => c.name === old.name) || old).id
    }
    const accessories = mine.accessories.map(id => newest("accessories", id)), aura = newest("auras", mine.aura)
    write(ud, list, "cosmetics.json")
    if (aura !== mine.aura || accessories.some((id, i) => id !== mine.accessories[i])) write(ud, { ...mine, accessories, aura }, "looks.json")
    const worn = [...looks(ud).accessories, looks(ud).aura, read(shields(ud)).active]
    tidyCopies(path.join(folder(ud), "cosmetics"), /^[a-f0-9]{64}(\.anim)?\.(png|shc)$/, id => [list.shields, list.accessories, list.auras].some(l => l.some(c => c.id === id)), worn)
    return shop(ud)
}

// Datei vom Server oder aus der Kopie: .png (Bild), .anim.png (animierter Schild), .shc (Accessoire, 3D-Schild oder Aura)
const fetching = new Map()
function cosmeticFile(ud, id, end) {
    if (!HASH.test(id) || ![".png", ".anim.png", ".shc"].includes(end)) return Promise.reject(new Error("Ungültige Anfrage"))
    const key = id + end
    if (!fetching.has(key)) fetching.set(key, loadCosmeticFile(path.join(folder(ud), "cosmetics", key), id, end).finally(() => fetching.delete(key)))
    return fetching.get(key)
}
async function loadCosmeticFile(copy, id, end) {
    const intact = (data) => data.length <= MAX_BYTES && (end === ".shc" ? sha256(data) === id : data.length > 33 && data.subarray(0, 8).equals(PNG_HEAD))
    try {
        const data = await fs.promises.readFile(copy)
        if (intact(data)) return data
    } catch (_) {}
    const data = await download("files/" + id + end, COSMETICS)
    if (!data || !intact(data)) throw new Error(SERVER_DOWN)
    try {
        await fs.promises.mkdir(path.dirname(copy), { recursive: true })
        await fs.promises.writeFile(copy + ".tmp", data)
        await fs.promises.rename(copy + ".tmp", copy)
    } catch (e) { console.warn("[COSMETICS] Kopie nicht gespeichert:", e.message) }
    return data
}
// Lädt schon einmal, was das Spiel gleich braucht. Klappt es nicht, holt es sich die Mod selbst.
function prefetch(root, kind, id) {
    const shield = kind === "shields" ? cosmetics(root).shields.find(c => c.id === id) || {} : { model: true }
    const ends = shield.model ? [".shc"] : shield.frames ? [".png", ".anim.png"] : [".png"]
    for (const end of ends) cosmeticFile({ dir: rootOf(root) }, id, end).catch(() => {})
}

// Accessoires (je eins für Kopf, Gesicht und Rücken) und Aura; die Mod schreibt im Spiel dieselbe Datei
function looks(ud) {
    let data = null
    try { data = JSON.parse(fs.readFileSync(path.join(folder(ud), "looks.json"), "utf8")) } catch (_) {}
    data = data && typeof data === "object" && !Array.isArray(data) ? data : {}
    const all = cosmetics(folder(ud)), slotOf = (id) => (all.accessories.find(c => c.id === id) || {}).slot
    const worn = (Array.isArray(data.accessories) ? data.accessories : []).filter((id, i, ids) => slotOf(id) && ids.findIndex(o => slotOf(o) === slotOf(id)) === i)
    const online = data.online && typeof data.online === "object" && !Array.isArray(data.online) ? data.online : {}
    return { ...data, accessories: worn, aura: [...AURAS, ...all.auras].some(c => c.id === data.aura) ? data.aura : "", online }
}

// Anziehen; was am selben Platz sitzt, wird ersetzt. on = false zieht aus.
function wearLook(ud, kind, id, on) {
    const all = cosmetics(folder(ud)), slotOf = (x) => (all.accessories.find(c => c.id === x) || {}).slot
    if (!(kind === "auras" ? [...AURAS, ...all.auras] : kind === "accessories" ? all.accessories : []).some(c => c.id === id)) throw new Error("Ungültige Anfrage")
    const data = looks(ud)
    if (kind === "auras") data.aura = on ? id : data.aura === id ? "" : data.aura
    else data.accessories = [...data.accessories.filter(o => slotOf(o) !== slotOf(id) || (!on && o !== id)), ...(on ? [id] : [])]
    write(ud, data, "looks.json")
    if (on && HASH.test(id)) prefetch(folder(ud), kind, id)
    return data
}

function remove(ud, id) {
    if (!ID.test(id)) throw new Error(ud.dir ? SHIELD_GONE : GONE)
    const data = read(ud)
    data.items = data.items.filter(c => c.id !== id)
    if (data.active === id) data.active = null
    write(ud, data)
    fs.rmSync(file(ud, id), { force: true })
    fs.rmSync(animFile(ud, id), { force: true })
}

async function request(url, options, offline = SERVER_DOWN) {
    try { return await fetch(url, { ...options, redirect: "error", signal: AbortSignal.timeout(30000) }) } catch (_) { throw new Error(offline) }
}
async function download(name, server = SERVER) {
    const res = await request(server + name, { cache: "no-cache" })
    if (res.status === 404) return null
    if (!res.ok) throw new Error(SERVER_DOWN)
    let body = null
    try { body = Buffer.from(await res.arrayBuffer()) } catch (_) { throw new Error(SERVER_DOWN) }
    return body
}
async function downloadJson(name, server) {
    const body = await download(name, server)
    if (!body) return null
    try { return JSON.parse(body.toString("utf8")) } catch (_) { throw new Error(SERVER_DOWN) }
}

// Die Capes für alle, neueste zuerst. Ein getragenes, das es nicht mehr gibt, wird ausgezogen.
let catalog = new Map(), catalogRead = false
const tidyList = (capes) => (Array.isArray(capes) ? capes : []).filter(c => c && HASH.test(c.id)).map(c => ({ id: c.id, name: cleanName(c.name), ...timing(c) }))
const catalogFile = (ud) => path.join(folder(ud), "catalog.json")
// Die Liste vom letzten Mal: so ist der Tab sofort voll, während die neue Liste noch lädt.
function knownCatalog(ud) {
    if (!catalogRead) {
        catalogRead = true
        try { catalog = new Map(tidyList(JSON.parse(fs.readFileSync(catalogFile(ud), "utf8"))).map(c => [c.id, c])) } catch (_) {}
    }
    return [...catalog.values()]
}
async function gallery(ud) {
    const data = await downloadJson("gallery.json")
    const capes = tidyList(data && data.capes)
    catalog = new Map(capes.map(c => [c.id, c]))
    catalogRead = true
    const mine = read(ud)
    if (mine.active && HASH.test(mine.active) && !catalog.has(mine.active)) write(ud, { ...mine, active: null })
    try {
        fs.mkdirSync(folder(ud), { recursive: true })
        fs.writeFileSync(catalogFile(ud), JSON.stringify(capes))
    } catch (_) {}
    tidyCopies(path.join(folder(ud), "gallery"), /^[a-f0-9]{64}(\.anim)?\.png$/, id => catalog.has(id), [(read(ud).gallery || {}).id])
    return capes
}

// Bild eines Capes für alle; anim = alle Bilder der Animation untereinander
const loading = new Map()
function image(ud, id, anim) {
    if (!HASH.test(id)) return Promise.reject(new Error(GONE))
    const key = id + (anim ? "+" : "")
    if (!loading.has(key)) loading.set(key, loadImage(ud, id, anim).finally(() => loading.delete(key)))
    return loading.get(key)
}
async function loadImage(ud, id, anim) {
    const check = (png) => { if (anim) checkStrip(png, (catalog.get(id) || {}).frames); else checkPng(png) }
    const copy = anim ? animFile(ud, id) : file(ud, id)
    try {
        const png = await fs.promises.readFile(copy)
        check(png)
        return png
    } catch (_) {}
    const png = await download((anim ? "anim/" : "img/") + id + ".png")
    if (!png) throw new Error(GONE)
    check(png)
    try {
        await fs.promises.mkdir(path.dirname(copy), { recursive: true })
        await fs.promises.writeFile(copy + ".tmp", png)
        await fs.promises.rename(copy + ".tmp", copy)
    } catch (e) { console.warn("[CAPES] Kopie nicht gespeichert:", e.message) }
    return png
}

// Räumt Kopien weg: was es auf dem Server nicht mehr gibt, und die ältesten, wenn es zu viel wird. Das getragene bleibt.
function tidyCopies(dir, pattern, exists, worn) {
    let names = []
    try { names = fs.readdirSync(dir) } catch (_) { return }
    const files = []
    for (const name of names) {
        const id = name.slice(0, 64)
        if (!pattern.test(name) || worn.includes(id)) continue
        try {
            if (!exists(id)) fs.rmSync(path.join(dir, name), { force: true })
            else files.push({ name, ...(({ size, mtimeMs }) => ({ size, mtimeMs }))(fs.statSync(path.join(dir, name))) })
        } catch (_) {}
    }
    let left = MAX_COPIES
    for (const f of files.sort((a, b) => b.mtimeMs - a.mtimeMs)) {
        left -= f.size
        if (left < 0) try { fs.rmSync(path.join(dir, f.name), { force: true }) } catch (_) {}
    }
}

async function fetchGalleryCape(ud, id) {
    const before = read(ud)
    if (before.gallery && before.gallery.id === id) return before.gallery
    knownCatalog(ud)
    if (!catalog.has(id)) await gallery(ud)
    const cape = catalog.get(id)
    if (!cape) throw new Error(GONE)
    // Passt eine Kopie nicht zum Cape (kaputte Datei), wird sie einmal neu geladen
    for (let again = false; ; again = true) {
        const [png, strip] = await Promise.all([image(ud, id), cape.frames ? image(ud, id, true) : null])
        if ((strip ? sha256(png, strip) : sha256(png)) === id) return cape
        fs.rmSync(file(ud, id), { force: true })
        fs.rmSync(animFile(ud, id), { force: true })
        if (again) throw new Error(SERVER_DOWN)
    }
}

// Sagt dem Cape-Server, welches Cape dieses Konto trägt. Dass das Konto wirklich dem Spieler gehört, bestätigt Mojang:
// Der Login-Schlüssel geht nur an Mojang, der Cape-Server bekommt Name, Einmal-Code und das gewählte Cape.
// Wer nie ein Cape für alle getragen hat, löst keine Anfrage aus. Es läuft immer nur ein Abgleich, auch zusammen mit
// syncCosmetics: Mojang merkt sich je Konto nur die letzte Anmeldung.
// quick: direkt nach dem Umziehen. Dann weiß der Launcher, dass sich etwas geändert hat, und fragt nicht erst die Liste ab.
let lastSync = Promise.resolve()
function inTurn(job) {
    const next = lastSync.catch(() => {}).then(job)
    lastSync = next
    return next
}
const told = new Map()   // Konto -> Cape, das der Server in dieser Sitzung bestätigt hat
function sync(ud, account, quick = false) {
    return inTurn(() => syncNow(ud, account || {}, quick))
}
async function ask(server, params, options) {
    const res = await request(server + "api.php?" + new URLSearchParams(params), options)
    if (res.status === 404) throw Object.assign(new Error(SERVER_DOWN), { missing: true })
    let data = null
    try { data = await res.json() } catch (_) {}
    if (!data || typeof data.success !== "boolean") throw new Error(SERVER_DOWN)
    if (!data.success) throw new Error(String(data.error || SERVER_DOWN).slice(0, 140))
    return data
}
// Holt einen Einmal-Code und meldet sich damit bei Mojang an
async function prove(server, prefix, id, accessToken) {
    const { nonce } = await ask(server, { do: "challenge" })
    if (typeof nonce !== "string" || nonce.length > 200) throw new Error(SERVER_DOWN)
    const serverId = crypto.createHash("sha1").update(prefix + nonce).digest("hex")
    const join = await request("https://sessionserver.mojang.com/session/minecraft/join", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accessToken, selectedProfile: id, serverId })
    }, "Mojang ist gerade nicht erreichbar.")
    if (!join.ok) throw new Error("Mojang konnte dein Konto nicht bestätigen.")
    return nonce
}

// Dasselbe für Schild, Accessoires und Aura, alles in einer Meldung. Eigene Schilde bleiben auf diesem PC.
// looks.json merkt sich je Konto, was der Server zuletzt erfahren hat; ohne Änderung gibt es keine Anfrage.
function syncCosmetics(ud, account) {
    return inTurn(() => syncCosmeticsNow(ud, account || {}))
}
async function syncCosmeticsNow(ud, { uuid, name, accessToken }) {
    const id = plainUuid(uuid)
    if (!id || !/^[A-Za-z0-9_]{1,16}$/.test(String(name)) || typeof accessToken !== "string") throw new Error("Bitte zuerst anmelden")
    const { accessories, aura, online } = looks(ud), active = read(shields(ud)).active, shield = active && HASH.test(active) ? active : ""
    const now = [shield, accessories.join(","), aura].join("|")
    if ((online[id] || "||") === now) return
    let nonce = ""
    try { nonce = await prove(COSMETICS, "shadow-client-cosmetics|", id, accessToken) } catch (e) {
        if (e.missing) return // Diesen Server gibt es noch nicht: Man sieht die Sachen dann nur selbst
        throw e
    }
    await ask(COSMETICS, { do: "wear", name, nonce, shield, accessories: accessories.join(","), aura }, { method: "POST" })
    const data = looks(ud)
    write(ud, { ...data, online: { ...data.online, [id]: now } }, "looks.json")
}

async function syncNow(ud, { uuid, name, accessToken }, quick) {
    const id = plainUuid(uuid)
    if (!id || !/^[A-Za-z0-9_]{1,16}$/.test(String(name)) || typeof accessToken !== "string") throw new Error("Bitte zuerst anmelden")
    const before = read(ud)
    const cape = before.active && HASH.test(before.active) ? before.active : null
    if (!cape && !before.online[id]) return
    const remember = (on) => {
        const data = read(ud)
        if (on) data.online[id] = true
        else delete data.online[id]
        write(ud, data)
    }
    // Im Spiel kann inzwischen ein anderes Cape gemeldet worden sein: dann beim Server nachsehen
    if (quick && !played) {
        if (told.has(id) && told.get(id) === cape) return
    } else {
        const worn = await downloadJson("list.json")
        if (((worn && worn.capes && worn.capes[id]) || null) === cape) { told.set(id, cape); remember(!!cape); return }
    }

    const nonce = await prove(SERVER, "shadow-client-cape|", id, accessToken)
    remember(true)
    told.delete(id)
    const reply = await ask(SERVER, { do: "wear", name, nonce, cape: cape || "" }, { method: "POST" })
    if ((reply.cape || null) !== cape) throw new Error(SERVER_DOWN)
    told.set(id, cape)
    if (!cape) remember(false)
}

// Startet man das Spiel direkt nach dem Klick, darf ein laufender Download noch kurz fertig werden.
let played = false
const changedInGame = () => { played = true }
const settled = () => Promise.race([choosing, new Promise(done => setTimeout(done, 5000))])

module.exports = { shop, refreshCosmetics, cosmeticFile, syncCosmetics, COSMETICS, looks, wearLook, shields, chooseShield, favorites, setFavorite, list, add, activate, settled, changedInGame, remove, gallery, image, sync, folder, SERVER }
