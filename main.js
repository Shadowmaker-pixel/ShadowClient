const { app, BrowserWindow, ipcMain, shell, session, dialog, nativeImage } = require("electron")

const path = require("path")
const fs = require("fs")
const https = require("https")
const os = require("os")
const { spawn } = require("child_process")
require("./appimage").prepareEnv(app.getPath("userData"))
// Windows: damit Taskleiste und Benachrichtigungen zum installierten Launcher gehören
if (process.platform === "win32") app.setAppUserModelId("com.shadowclient.launcher")

// Schwere Module (Minecraft-Launcher-Core, Microsoft-Login) erst beim ersten Gebrauch laden,
// damit das Fenster schneller erscheint.
function Client(...args) { require("./fast-launch"); const { Client: C } = require("minecraft-launcher-core"); return new C(...args) }
// Nicht abgefangene Promise-Fehler nur protokollieren (verhindert stille Abstürze/Fehlerdialoge)
process.on("unhandledRejection", (reason) => { try { console.error("[unhandledRejection]", reason && reason.message ? reason.message : reason) } catch (_) {} })
const microsoftLogin = (...args) => require("./login").microsoftLogin(...args)
const clearAuthCache = (...args) => require("./login").clearAuthCache(...args)
// Tokens dürfen nie im Log landen (MCLC gibt im Debug-Output die komplette Startzeile aus).
const redact = (text) => String(text)
    .replace(/(--accessToken\s+)\S+/gi, "$1[REDACTED]")
    .replace(/(--uuid\s+)\S+/gi, "$1[REDACTED]")
    .replace(/eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, "[REDACTED_TOKEN]")
const { ensureJava, ensureJavaMajor, gameJava, requiredJavaMajor, getInstalledJavaPath, checkSystemJava } = require("./java-manager")
const profileManager = require("./profile-manager")
const { isSafeId, isSafeVersion, isSafeModFilename, requireId } = require("./util")
const secureStore = require("./secure-store")
const customCapes = require("./custom-capes")
const registerServers = require("./servers")
const neoforge = require("./neoforge")
const registerExaroton = require("./exaroton")
const { checkSystemRequirements } = require("./system-check")
const wine = require("./wine")
wine.prepare(app)

// Radeon RX 9000 (RDNA 4, Navi 48/44) unter Linux: Mit dem Chromium dieser Electron-Version blitzen beim Neuzeichnen
// kleine Punkte auf. Dort zeichnet der Launcher sein Fenster ohne GPU. Minecraft selbst ist davon nicht betroffen.
// Zum Vergleichen: SHADOW_GPU=1 schaltet die GPU wieder ein, SHADOW_GPU=0 schaltet sie überall aus.
function needsSoftwareRendering() {
    if (process.env.SHADOW_GPU === "1") return false
    if (process.env.SHADOW_GPU === "0") return true
    if (wine.active) return true
    if (process.platform !== "linux") return false
    try {
        return fs.readdirSync("/sys/class/drm").filter(name => /^card\d+$/.test(name)).some(name => {
            const read = file => fs.readFileSync(path.join("/sys/class/drm", name, "device", file), "utf8").trim().toLowerCase()
            try { return read("vendor") === "0x1002" && /^0x(755|759)/.test(read("device")) } catch (_) { return false }
        })
    } catch (_) { return false }
}
const softwareRendering = needsSoftwareRendering()
if (softwareRendering) {
    // Nur das Fenster selbst; WebGL (3D-Skin-Editor) läuft weiter über die Grafikkarte.
    app.commandLine.appendSwitch("disable-gpu-compositing")
    app.commandLine.appendSwitch("disable-gpu-rasterization")
    // Wine: Das Bild der Grafikkarte kommt aus einem zweiten Prozess und wächst nicht mit, wenn das Fenster ins Vollbild
    // geht. Es bleibt klein stehen, der Rest ist schwarz. Deshalb dort ganz ohne GPU und alles in einem Prozess.
    if (wine.active) {
        app.disableHardwareAcceleration()
        app.commandLine.appendSwitch("in-process-gpu")
    }
}
console.log("[Shadow Client] Version " + app.getVersion() + ", Fenster-Grafik: " + (softwareRendering ? "ohne GPU" : "mit GPU"))

let mainWindow
let updateProgressWindow = null

// Zwei gleichzeitig laufende Launcher würden sich Konten und Profile gegenseitig überschreiben.
// Ein zweiter Start holt deshalb nur das vorhandene Fenster nach vorne.
const isPrimaryInstance = app.requestSingleInstanceLock()
if (!isPrimaryInstance) app.quit()
app.on("second-instance", () => {
    try {
        if (!mainWindow || mainWindow.isDestroyed()) return
        if (mainWindow.isMinimized()) mainWindow.restore()
        mainWindow.show(); mainWindow.focus()
    } catch (_) {}
})

// Minecraft und Downloads laufen weiter, auch wenn das Fenster schon geschlossen ist.
// Ein send() an ein zerstörtes Fenster würde sonst den Hauptprozess abstürzen lassen.
function sendToUi(channel, ...args) {
    try {
        if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) mainWindow.webContents.send(channel, ...args)
    } catch (_) {}
}
let selectedRam = "4G"
let shadowConnectProcess = null

// Startet unter Linux einen kleinen, leeren Hintergrundprozess als Startsignal
// für die Shadow-Client-Mod. Der Prozess führt keine Aktionen aus und wartet nur.
function findShadowConnectExecutable() {
    const candidates = [
        process.resourcesPath && path.join(process.resourcesPath, "shadowclient-connect"),
        path.join(path.dirname(process.execPath), "shadowclient-connect"),
        path.join(app.getAppPath(), "shadowclient-connect"),
        path.join(__dirname, "shadowclient-connect")
    ].filter(Boolean)

    for (const candidate of candidates) {
        try {
            const stat = fs.statSync(candidate)
            if (!stat.isFile()) continue
            try {
                fs.accessSync(candidate, fs.constants.X_OK)
                return candidate
            } catch (_) {
                // ZIPs or manual copies can lose the executable bit. Repair only this
                // bundled helper, then verify access again before trying to launch it.
                if (process.platform === "linux") {
                    try {
                        fs.chmodSync(candidate, 0o755)
                        fs.accessSync(candidate, fs.constants.X_OK)
                        console.warn(`[SHADOW-CONNECT] Executable permission restored: ${candidate}`)
                        return candidate
                    } catch (repairError) {
                        console.warn(`[SHADOW-CONNECT] Could not repair permissions for ${candidate}: ${repairError.message}`)
                    }
                }
            }
        } catch (_) {}
    }
    return null
}

// Eingebaute Shadow-Client-Mod für Fabric (Teil des Performance Packs): je Minecraft-Version eine eigene Jar.
const CLIENT_CORE_JARS = {
    "1.20.1": "shadowclient-core.jar",
    "1.20.2": "shadowclient-core-1.20.2.jar",
    "1.20.3": "shadowclient-core-1.20.3.jar",
    "1.20.4": "shadowclient-core-1.20.4.jar",
    "1.20.5": "shadowclient-core-1.20.5.jar",
    "1.20.6": "shadowclient-core-1.20.6.jar",
    "1.21": "shadowclient-core-1.21.jar",
    "1.21.1": "shadowclient-core-1.21.1.jar",
    "1.21.2": "shadowclient-core-1.21.2.jar",
    "1.21.3": "shadowclient-core-1.21.3.jar",
    "1.21.4": "shadowclient-core-1.21.4.jar",
    "1.21.5": "shadowclient-core-1.21.5.jar",
    "1.21.6": "shadowclient-core-1.21.6.jar",
    "1.21.7": "shadowclient-core-1.21.7.jar",
    "1.21.8": "shadowclient-core-1.21.8.jar",
    "1.21.9": "shadowclient-core-1.21.9.jar",
    "1.21.10": "shadowclient-core-1.21.10.jar",
    "1.21.11": "shadowclient-core-1.21.11.jar",
    // Eine Jar für die ganze 26.1-Reihe
    "26.1": "shadowclient-core-26.1.jar",
    "26.1.1": "shadowclient-core-26.1.jar",
    "26.1.2": "shadowclient-core-26.1.jar",
    "26.2": "shadowclient-core-26.2.jar",
    "26.3": "shadowclient-core-26.3.jar",
    // Eine Jar für 26.4 und 26.4.1
    "26.4": "shadowclient-core-26.4.jar",
    "26.4.1": "shadowclient-core-26.4.jar"
}
const MOD_LANGUAGES = ["en", "de", "es", "fr", "ru", "it", "pl", "uk"]
// Wird per -Dfabric.addMods geladen und liegt deshalb NICHT im mods-Ordner des Profils.
function findClientCoreJar(mcVersion) {
    return findClientJar(Object.hasOwn(CLIENT_CORE_JARS, mcVersion) ? CLIENT_CORE_JARS[mcVersion] : null)
}
function findClientJar(name) {
    if (!name) return null
    const candidates = [
        process.resourcesPath && path.join(process.resourcesPath, "client", name),
        path.join(__dirname, "client", name)
    ].filter(Boolean)
    for (const candidate of candidates) {
        try { if (fs.statSync(candidate).isFile()) return require("./appimage").keep(candidate, app.getPath("userData")) } catch (_) {}
    }
    return null
}

async function startShadowConnect() {
    // Diese Begleitprozess-Lösung ist für Linux vorgesehen.
    if (process.platform !== "linux") return { success: true, skipped: true }

    if (shadowConnectProcess && shadowConnectProcess.exitCode === null && shadowConnectProcess.signalCode === null) {
        return { success: true, alreadyRunning: true }
    }

    const executablePath = findShadowConnectExecutable()
    if (!executablePath) {
        return { success: false, reason: "shadowclient-connect-Datei fehlt oder ist nicht ausführbar" }
    }

    return await new Promise((resolve) => {
        let settled = false
        const child = spawn(executablePath, [], {
            cwd: path.dirname(executablePath),
            detached: true,
            stdio: "ignore"
        })
        shadowConnectProcess = child

        child.once("spawn", () => {
            child.unref()
            settled = true
            console.log(`[SHADOW-CONNECT] Hintergrundprozess gestartet (PID ${child.pid})`)
            resolve({ success: true, pid: child.pid })
        })

        child.once("error", (err) => {
            if (shadowConnectProcess === child) shadowConnectProcess = null
            console.error("[SHADOW-CONNECT] Start fehlgeschlagen:", err.message)
            if (!settled) {
                settled = true
                resolve({ success: false, reason: err.message })
            }
        })

        child.once("exit", () => {
            if (shadowConnectProcess === child) shadowConnectProcess = null
        })
    })
}

function stopShadowConnect() {
    const child = shadowConnectProcess
    shadowConnectProcess = null
    if (child && child.exitCode === null && child.signalCode === null) {
        try { child.kill("SIGTERM") } catch (_) {}
    }
}

const accountsFile = path.join(app.getPath("userData"), "accounts.json")
let serverManager = null

// Basis-Mods für Fabric. Die Shadow-Client-Mod selbst wird absichtlich nicht geladen,
// bis die neue, bestätigte Mod-Datei/URL eingetragen wird.
const BASE_MODS = [
    { name: "Fabric API",       id: "P7dR8mSH" },
    { name: "Cloth Config API", id: "9s6osm5g" },
    { name: "Fabric Language Kotlin", id: "Ha28R6CL" },
]

const MOD_LOADERS = ["fabric", "forge", "neoforge"]
const ALL_TYPES = ["vanilla", ...MOD_LOADERS]

function typeToFolder(type) {
    return MOD_LOADERS.includes(type) ? type : "vanilla"
}

function getVersionRoot(version, type) {
    if(!isSafeVersion(version) || !ALL_TYPES.includes(type)) throw new Error("Ungültige Version")
    return path.join(app.getPath("userData"), "versions", version, type)
}

// Legt für eine MC-Version immer versions/<version>/{vanilla,fabric,forge,neoforge} an
// (Loader zusätzlich mit mods-Ordner), damit nie ein Ordner fehlt.
function ensureVersionFolders(version) {
    if(!version || typeof version !== "string" || !/^[0-9][0-9a-zA-Z._-]*$/.test(version)) return
    for(const type of ALL_TYPES) {
        try {
            const root = getVersionRoot(version, type)
            fs.mkdirSync(root, { recursive: true })
            if(type !== "vanilla") fs.mkdirSync(path.join(root, "mods"), { recursive: true })
        } catch(e) {
            console.error(`[FOLDER] ${version}/${type} konnte nicht erstellt werden:`, e.message)
        }
    }
}

ipcMain.handle("ensure-version-folders", (event, versions) => {
    if(Array.isArray(versions)) versions.forEach(ensureVersionFolders)
    return { success: true }
})

// Konten werden auf der Platte verschlüsselt gespeichert (Betriebssystem-Schlüsselbund via safeStorage).
// Die Entschlüsselung (Betriebssystem-Schlüsselbund) kann einige Sekunden dauern -> nur einmal machen
// und das Ergebnis im Speicher halten. Aufrufer bekommen Kopien.
let accountsCache = null

function loadAccounts(){
    if(accountsCache) return accountsCache.map(a => ({ ...a }))
    try {
        if(!fs.existsSync(accountsFile)) return []
        const list = JSON.parse(fs.readFileSync(accountsFile, "utf8"))
        accountsCache = list.map(a => ({ ...a, access_token: secureStore.decrypt(a.access_token) }))
        return accountsCache.map(a => ({ ...a }))
    } catch(e) {
        console.error("[ACCOUNTS] Laden fehlgeschlagen:", e.message)
        return []
    }
}

function saveAccounts(accounts){
    const encrypted = accounts.map(a => ({ ...a, access_token: secureStore.encrypt(a.access_token) }))
    secureStore.writePrivateFile(accountsFile, JSON.stringify(encrypted, null, 2))
    accountsCache = accounts.map(a => ({ ...a }))
}

const ALLOWED_EXTERNAL_HOSTS = ["minecraft.net", "www.minecraft.net", "modrinth.com", "exaroton.com", "www.exaroton.com", "github.com", "microsoft.com", "login.live.com", "www.microsoft.com", "forms.monday.com"]

function isAllowedExternal(url) {
    try {
        const u = new URL(url)
        return u.protocol === "https:" && ALLOWED_EXTERNAL_HOSTS.some(h => u.hostname === h || u.hostname.endsWith("." + h))
    } catch(e) { return false }
}

function getCustomAppIcon() {
    // Drop icon.png, icon.jpg or icon.jpeg into ./app-icon. Runtime window/taskbar icon updates on next launch.
    const userIconDir = path.join(app.getPath("userData"), "app-icon")
    try { fs.mkdirSync(userIconDir, { recursive: true }) } catch (_) {}
    const iconDirs = [userIconDir, path.join(__dirname, "app-icon")]
    const candidates = ["icon.png", "icon.jpg", "icon.jpeg", "app.png", "app.jpg", "app.jpeg"]
    for (const iconDir of iconDirs) for (const name of candidates) {
        const file = path.join(iconDir, name)
        try {
            if (!fs.statSync(file).isFile()) continue
            const icon = nativeImage.createFromPath(file)
            if (icon && !icon.isEmpty()) return icon
        } catch (_) {}
    }
    return undefined
}

let userUiScale = 1
let applyZoomRef = null
function createWindow(){
    const customIcon = getCustomAppIcon()
    mainWindow = new BrowserWindow({
        ...(customIcon ? { icon: customIcon } : {}),
        width: 1200,
        height: 800,
        minWidth: 640,
        minHeight: 400,
        resizable: true,
        fullscreen: true,
        autoHideMenuBar: true,
        backgroundColor: "#05050a",
        webPreferences: {
            preload: path.join(__dirname, "preload.js"),
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            webSecurity: true,
            allowRunningInsecureContent: false,
            spellcheck: false,
            ...(wine.active ? { backgroundThrottling: false } : {})
        }
    })
    wine.watch(mainWindow)
    // Stürzt die Seite ab, bliebe das Fenster schwarz: neu laden, höchstens dreimal in einer Minute
    let crashes = []
    mainWindow.webContents.on("render-process-gone", (event, details) => {
        if (details.reason === "clean-exit" || mainWindow.isDestroyed()) return
        crashes = [...crashes.filter(at => Date.now() - at < 60000), Date.now()]
        console.error("[SEITE] abgestürzt:", details.reason, details.exitCode)
        if (crashes.length <= 3) setTimeout(() => { if (!mainWindow.isDestroyed()) mainWindow.webContents.reload() }, 300)
    })

    // Das UI darf weder zu fremden Seiten navigieren noch neue Fenster öffnen.
    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
        if(isAllowedExternal(url)) shell.openExternal(url)
        return { action: "deny" }
    })
    mainWindow.webContents.on("will-navigate", (event) => event.preventDefault())
    session.defaultSession.setPermissionRequestHandler((wc, permission, cb) => cb(false))

    // Automatische UI-Skalierung: Wird das Fenster kleiner als das Layout-Maß, schrumpft die ganze Oberfläche
    // mit, statt riesig/abgeschnitten zu wirken. Im Vollbild bzw. bei großen Fenstern bleibt sie bei 100 %.
    const UI_BASE_W = 1280, UI_BASE_H = 760
    let zoomTimer = null
    const applyAutoZoom = () => {
        try {
            if(!mainWindow || mainWindow.isDestroyed()) return
            const [w, h] = mainWindow.getContentSize()
            if(!w || !h) return
            const z = Math.round(Math.max(0.5, Math.min(1.6, Math.min(1, w / UI_BASE_W, h / UI_BASE_H) * userUiScale)) * 100) / 100
            if(Math.abs(mainWindow.webContents.getZoomFactor() - z) > 0.001) mainWindow.webContents.setZoomFactor(z)
        } catch (_) {}
    }
    const scheduleAutoZoom = () => { clearTimeout(zoomTimer); zoomTimer = setTimeout(applyAutoZoom, 40) }
    ;["resize", "maximize", "unmaximize", "enter-full-screen", "leave-full-screen", "restore"].forEach(ev => mainWindow.on(ev, scheduleAutoZoom))
    // Windows: nach dem Wechsel ins Vollbild oder zurück einmal alles neu zeichnen, damit kein altes Bild stehen bleibt
    if (process.platform === "win32") ["enter-full-screen", "leave-full-screen", "maximize", "unmaximize", "restore"].forEach(ev => mainWindow.on(ev, () => {
        for (const wait of [120, 500]) setTimeout(() => { try { if (!mainWindow.isDestroyed()) mainWindow.webContents.invalidate() } catch (_) {} }, wait)
    }))
    applyZoomRef = applyAutoZoom
    mainWindow.webContents.on("did-finish-load", applyAutoZoom)
    mainWindow.webContents.on("zoom-changed", (e) => e.preventDefault && e.preventDefault())

    mainWindow.loadFile(path.join(__dirname, "index.html"), softwareRendering ? { query: { soft: "1" } } : undefined)
}


// Anmeldeseiten: Der Launcher startet im Vollbild und würde den Browser verdecken.
// Deshalb Vollbild kurz verlassen und das Fenster minimieren; nach der Anmeldung wird alles wiederhergestellt.
let _hiddenForBrowser = null
// Platz machen für Browser oder Spiel. In Wine nur das Vollbild verlassen: Manche Fenstermanager (z. B. Hyprland)
// minimieren nicht mit, dann stünde ein schwarzes Fenster da, das niemand zurückholen kann.
let wineLeftFullScreen = false
function stepAside() {
    if (!wine.active) return mainWindow.minimize()
    if (mainWindow.isFullScreen()) { wineLeftFullScreen = true; mainWindow.setFullScreen(false) }
}
function stepBack() {
    if (mainWindow.isMinimized() || !wine.active) mainWindow.restore()
    if (wineLeftFullScreen) { wineLeftFullScreen = false; mainWindow.setFullScreen(true) }
}
function yieldToBrowser() {
    try {
        if(!mainWindow || mainWindow.isDestroyed() || _hiddenForBrowser) return
        _hiddenForBrowser = { full: mainWindow.isFullScreen() }
        if(_hiddenForBrowser.full) mainWindow.setFullScreen(false)
        setTimeout(() => { try { if(_hiddenForBrowser && mainWindow && !mainWindow.isDestroyed()) stepAside() } catch(_) {} }, 350)
    } catch(_) { _hiddenForBrowser = null }
}
function restoreFromBrowser() {
    try {
        const st = _hiddenForBrowser; _hiddenForBrowser = null
        if(!st || !mainWindow || mainWindow.isDestroyed()) return
        if(mainWindow.isMinimized()) mainWindow.restore()
        if(st.full) mainWindow.setFullScreen(true)
        mainWindow.show(); mainWindow.focus()
    } catch(_) {}
}

// Allgemeine Launcher-Einstellungen (Fenstermodus, UI-Größe, Datenordner)
ipcMain.handle("app:set-ui-scale", (event, v) => {
    const n = Number(v)
    if(!isFinite(n)) return false
    userUiScale = Math.max(0.7, Math.min(1.5, n))
    try { if(applyZoomRef) applyZoomRef() } catch(_) {}
    return true
})
ipcMain.handle("app:set-fullscreen", (event, on) => {
    try { if(mainWindow && !mainWindow.isDestroyed()) { mainWindow.setFullScreen(!!on); return true } } catch(_) {}
    return false
})
ipcMain.handle("app:open-data-folder", async () => {
    try { const err = await shell.openPath(app.getPath("userData")); return { success: !err, error: err || null } } catch(e) { return { success: false, error: String(e.message || e) } }
})

ipcMain.handle("open-external", async (event, url) => {
    if(!isAllowedExternal(url)) return { success: false, error: "URL nicht erlaubt" }
    try {
        const target = new URL(url)
        if(/(^|\.)(microsoft\.com|live\.com|microsoftonline\.com)$/.test(target.hostname)) yieldToBrowser()
        await shell.openExternal(target.toString())
        wine.log("Browser geöffnet")
        return { success: true }
    } catch(err) {
        console.error("[OPEN-EXTERNAL] Browser konnte nicht geöffnet werden:", err.message)
        return { success: false, error: String(err.message || err) }
    }
})


// ═════════════════════════════════════════════════════════════════════════════
// HYTALE — Funktionen des Orbis Launchers, direkt in den Shadow Client integriert
// (Hytale-Login per OAuth/PKCE, Versionsliste, Download + Butler-Installation, Spielstart)
// Die Oberfläche liegt in index.html (Seite hinter den Flammen). Alle Daten liegen
// getrennt in <userData>/hytale/. Linux (Start-Skript + /proc) und Windows (HytaleClient.exe direkt).
// ═════════════════════════════════════════════════════════════════════════════
const hytale = (() => {
    const crypto = require("crypto")
    const http = require("http")
    const { pipeline } = require("stream/promises")
    const { Readable, Transform } = require("stream")
    const { execFile } = require("child_process")
    const fsp = fs.promises

    const WINDOWS = process.platform === "win32"
    const SUPPORTED = process.platform === "linux" || WINDOWS
    const PLATFORM = { os: WINDOWS ? "windows" : "linux", arch: "amd64" }
    const AUTH_URL = "https://oauth.accounts.hytale.com/oauth2/auth"
    const TOKEN_URL = "https://oauth.accounts.hytale.com/oauth2/token"
    const LAUNCHER_DATA_URL = "https://account-data.hytale.com/my-account/get-launcher-data"
    const SESSION_URL = "https://sessions.hytale.com/game-session/new"
    const PATCHES_API_BASE = "https://account-data.hytale.com/patches"
    const LAUNCHER_INFO_URL = "https://launcher.hytale.com/version/release/launcher.json"
    const BROTH_URL = "https://broth.itch.zone/butler/{os}-{arch}/LATEST/archive/default"
    const CLIENT_ID = "hytale-launcher"
    const REDIRECT_URI = "https://accounts.hytale.com/consent/client"
    const SCOPES = "openid offline auth:launcher"
    const LOGIN_TIMEOUT_MS = 15 * 60 * 1000
    const BRANCHES = { release: "release" } // Pre-Release wird nicht mehr angeboten

    const dataDir = () => { const d = path.join(app.getPath("userData"), "hytale"); fs.mkdirSync(d, { recursive: true }); return d }
    const installRoot = () => path.join(dataDir(), "versions")
    const sendUI = (channel, payload) => { if (mainWindow && !mainWindow.isDestroyed()) sendToUi(channel, payload) }
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    const validVersionId = (v) => typeof v === "string" && /^\d+$/.test(v)

    // ── Header, die den offiziellen Launcher identifizieren ───────────────────
    let launcherVersion = null, launcherVersionAt = 0, launcherVersionInFlight = null
    async function getLauncherVersion() {
        if (launcherVersion && Date.now() - launcherVersionAt < 6 * 3600 * 1000) return launcherVersion
        if (launcherVersionInFlight) return launcherVersionInFlight
        launcherVersionInFlight = (async () => {
            try {
                const res = await fetch(LAUNCHER_INFO_URL)
                if (!res.ok) return launcherVersion || "unknown"
                const json = await res.json()
                const v = json.version ?? json.launcher_version ?? json.build ?? json.id
                if (v) { launcherVersion = String(v); launcherVersionAt = Date.now() }
                return launcherVersion || "unknown"
            } catch (e) { return launcherVersion || "unknown" }
            finally { launcherVersionInFlight = null }
        })()
        return launcherVersionInFlight
    }
    async function officialHeaders() {
        const v = await getLauncherVersion()
        return { "User-Agent": `hytale-launcher/${v}`, "x-hytale-launcher-version": v, "x-hytale-launcher-branch": "release" }
    }

    // ── Konto / Session (Tokens verschlüsselt über secure-store) ──────────────
    const authFile = () => path.join(dataDir(), "auth.json")
    const SECRET_FIELDS = ["accessToken", "refreshToken", "sessionToken", "identityToken"]
    let session = null
    function loadSession() {
        try {
            const s = JSON.parse(fs.readFileSync(authFile(), "utf8"))
            for (const f of SECRET_FIELDS) if (typeof s[f] === "string") s[f] = secureStore.decrypt(s[f])
            if (s && s.accessToken && s.profile && s.profile.uuid) return s
        } catch (e) {}
        return null
    }
    function saveSession(s) {
        session = s
        try {
            if (!s) { try { fs.unlinkSync(authFile()) } catch (e) {} }
            else {
                const copy = { ...s }
                for (const f of SECRET_FIELDS) if (typeof copy[f] === "string") copy[f] = secureStore.encrypt(copy[f])
                secureStore.writePrivateFile(authFile(), JSON.stringify(copy))
            }
        } catch (e) { console.warn("[hytale] Session konnte nicht gespeichert werden:", e.message) }
        sendUI("hytale:session", publicSession())
    }
    function publicSession() { return session ? { loggedIn: true, username: session.profile.username, uuid: session.profile.uuid } : { loggedIn: false } }

    const b64url = (buf) => buf.toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_")
    function randomState(n) {
        const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567", bytes = crypto.randomBytes(n)
        let out = ""; for (let i = 0; i < n; i++) out += chars[bytes[i] % chars.length]; return out
    }

    let callbackServer = null, pendingResolve = null, pendingReject = null, loginTimer = null
    function stopCallbackServer() {
        if (callbackServer) { try { callbackServer.close() } catch (e) {} callbackServer = null }
        if (loginTimer) { clearTimeout(loginTimer); loginTimer = null }
        pendingResolve = null; pendingReject = null
    }
    function startCallbackServer(expectedState) {
        return new Promise((resolve, reject) => {
            const server = http.createServer((req, res) => {
                const url = new URL(req.url, "http://127.0.0.1")
                const code = url.searchParams.get("code")
                const error = url.searchParams.get("error")
                const raw = url.searchParams.get("state")
                let returned = null
                try { returned = JSON.parse(Buffer.from(raw ?? "", "base64").toString("utf8")).state } catch (e) {}
                res.setHeader("Content-Type", "text/html; charset=utf-8")
                // redirect_uri liegt bei Hytale; bei abweichendem state nur warnen — PKCE bleibt der eigentliche Schutz.
                if ((code || error) && raw && returned !== expectedState) console.warn("[hytale] OAuth state mismatch — PKCE greift weiterhin")
                if (code) { res.end("<html><body><h1>Anmeldung erfolgreich</h1><p>Du kannst dieses Fenster schließen und zum Shadow Client zurückkehren.</p></body></html>"); pendingResolve && pendingResolve(code) }
                else if (error) { res.end("<html><body><h1>Anmeldung fehlgeschlagen</h1></body></html>"); pendingReject && pendingReject(new Error("OAuth-Fehler: " + error)) }
                else res.end("<html><body><h1>Warte auf Autorisierung…</h1></body></html>")
            })
            server.on("error", reject)
            server.listen(0, "127.0.0.1", () => {
                callbackServer = server
                const waitForCode = new Promise((res, rej) => {
                    pendingResolve = res; pendingReject = rej
                    loginTimer = setTimeout(() => rej(new Error("Login-Timeout: keine Antwort erhalten")), LOGIN_TIMEOUT_MS)
                })
                resolve({ port: server.address().port, waitForCode })
            })
        })
    }

    async function postForm(url, params) {
        const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(params) })
        const json = await res.json().catch(() => ({}))
        return { res, json }
    }
    async function fetchProfile(accessToken) {
        const res = await fetch(`${LAUNCHER_DATA_URL}?client_id=${CLIENT_ID}`, { headers: { Authorization: `Bearer ${accessToken}`, ...(await officialHeaders()) } })
        const json = await res.json().catch(() => ({}))
        if (!res.ok) throw new Error(`Profil konnte nicht geladen werden (${res.status})`)
        if (!json.profiles || !json.profiles.length) throw new Error("Kein Spielprofil in diesem Hytale-Account gefunden")
        return { username: json.profiles[0].username, uuid: json.profiles[0].uuid }
    }
    async function createGameSession(accessToken, uuid) {
        try {
            const res = await fetch(SESSION_URL, { method: "POST", headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json", ...(await officialHeaders()) }, body: JSON.stringify({ uuid }) })
            return res.ok ? await res.json() : null
        } catch (e) { return null }
    }

    async function login() {
        wine.log("Hytale-Anmeldung: gestartet")
        stopCallbackServer()
        try {
            const verifier = b64url(crypto.randomBytes(32))
            const challenge = b64url(crypto.createHash("sha256").update(verifier).digest())
            const expectedState = randomState(26)
            const { port, waitForCode } = await startCallbackServer(expectedState)
            const state = Buffer.from(JSON.stringify({ state: expectedState, port })).toString("base64")
            const u = new URL(AUTH_URL)
            u.searchParams.set("access_type", "offline"); u.searchParams.set("client_id", CLIENT_ID)
            u.searchParams.set("code_challenge", challenge); u.searchParams.set("code_challenge_method", "S256")
            u.searchParams.set("redirect_uri", REDIRECT_URI); u.searchParams.set("response_type", "code")
            u.searchParams.set("scope", SCOPES); u.searchParams.set("state", state)
            yieldToBrowser()
            await shell.openExternal(u.toString())
            const code = await waitForCode
            stopCallbackServer()
            const { res, json } = await postForm(TOKEN_URL, { grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI, client_id: CLIENT_ID, code_verifier: verifier })
            if (!res.ok) throw new Error(`Token-Austausch fehlgeschlagen (${res.status})`)
            const profile = await fetchProfile(json.access_token)
            const gs = await createGameSession(json.access_token, profile.uuid)
            saveSession({
                accessToken: json.access_token, refreshToken: json.refresh_token, expiresAt: Date.now() + json.expires_in * 1000,
                sessionToken: (gs && gs.sessionToken) || "", identityToken: (gs && gs.identityToken) || "",
                profile: { username: profile.username, uuid: profile.uuid }
            })
            return { ok: true }
        } catch (err) {
            stopCallbackServer()
            return { ok: false, error: err.message }
        } finally { restoreFromBrowser() }
    }
    function cancelLogin() { if (pendingReject) pendingReject(new Error("Anmeldung abgebrochen")) }

    async function refreshToken() {
        if (!session || !session.refreshToken) return false
        try {
            const { res, json } = await postForm(TOKEN_URL, { grant_type: "refresh_token", refresh_token: session.refreshToken, client_id: CLIENT_ID })
            if (!res.ok) { saveSession(null); return false }
            saveSession({ ...session, accessToken: json.access_token, refreshToken: json.refresh_token || session.refreshToken, expiresAt: Date.now() + json.expires_in * 1000 })
            return true
        } catch (e) { return false }
    }
    async function getValidAccessToken() {
        if (!session) return null
        if (session.expiresAt - Date.now() > 60000) return session.accessToken
        return (await refreshToken()) ? session.accessToken : null
    }
    // Game-Session-Tokens laufen unabhängig ab → vor jedem Start erneuern.
    async function getFreshLaunchSession() {
        const token = await getValidAccessToken()
        if (!token || !session) return null
        const gs = await createGameSession(token, session.profile.uuid)
        if (gs) saveSession({ ...session, sessionToken: gs.sessionToken, identityToken: gs.identityToken })
        return session
    }

    // ── Hytale-Versionen: öffentliche Namen statt interner Build-IDs ─────────
    // Zuletzt bestätigter Stand. Das Pre-Release-Suffix darf auch eine Unterversion
    // enthalten (z. B. "8.0 Pre 4.1").
    const KNOWN_LATEST = {
        release: { major: 8, minor: 3, patch: null, pre: null },
        "pre-release": { major: 8, minor: 0, patch: null, pre: "4.1" }
    }
    const NEWS_URLS = { release: "https://hytale.com/news/game-updates", "pre-release": "https://hytale.com/news/pre-release-patch-notes" }
    const compareParts = (a, b) => {
        const aa = String(a ?? "0").split(".").map(Number), bb = String(b ?? "0").split(".").map(Number)
        for (let i = 0; i < Math.max(aa.length, bb.length); i++) {
            const diff = (aa[i] || 0) - (bb[i] || 0)
            if (diff) return diff
        }
        return 0
    }
    const cmpVer = (a, b) => {
        for (const key of ["major", "minor", "patch"]) {
            const diff = Number(a[key] ?? 0) - Number(b[key] ?? 0)
            if (diff) return diff
        }
        if (a.pre == null && b.pre != null) return 1
        if (a.pre != null && b.pre == null) return -1
        return compareParts(a.pre, b.pre)
    }
    const fmtNumber = (v) => `${v.major}.${v.minor}${v.patch != null && Number(v.patch) !== 0 ? `.${v.patch}` : ""}`
    function fmtDisplay(v, branch) {
        const base = fmtNumber(v)
        return branch === "pre-release" ? `${base} Pre${v.pre != null ? ` ${v.pre}` : ""}` : base
    }
    function extractLatestVersion(html, branch) {
        let source = String(html || "")
        if (branch !== "pre-release") source = source.replace(/<a\b[^>]*>[\s\S]*?<\/a>/gi, m => (/pre-?release/i.test(m) ? " " : m))
        const text = source.replace(/<[^>]+>/g, " ")
        const candidates = []
        if (branch === "pre-release") {
            const pattern = /\b(\d{1,2})\.(\d{1,2})(?:\.(\d{1,2}))?\s*[-\s]?pre(?:[-\s]?release)?\s*(\d{1,2}(?:\.\d{1,2})?)\b/gi
            for (const m of text.matchAll(pattern)) candidates.push({ major: +m[1], minor: +m[2], patch: m[3] == null ? null : +m[3], pre: m[4] })
        } else {
            // Hytale schreibt "0.8.3", im Launcher heißt dieselbe Version "8.3".
            const pattern = /\b0\.(\d{1,2})\.(\d{1,2})\b/g
            for (const m of text.matchAll(pattern)) candidates.push({ major: +m[1], minor: +m[2], patch: null, pre: null })
        }
        return candidates.length ? candidates.reduce((a, b) => (cmpVer(b, a) > 0 ? b : a)) : null
    }
    const labelsFile = () => path.join(dataDir(), "version-labels.json")
    let labels = null
    const loadLabels = () => { if (!labels) { try { labels = JSON.parse(fs.readFileSync(labelsFile(), "utf8")); if (!labels || typeof labels !== "object" || Array.isArray(labels)) labels = {} } catch (e) { labels = {} } } return labels }
    const setLabel = (branch, id, entry) => { loadLabels()[`${branch}:${id}`] = { ...entry, branch, buildId: String(id), savedAt: Date.now() }; try { fs.writeFileSync(labelsFile(), JSON.stringify(labels, null, 2)) } catch (e) {} }
    const blogCache = new Map(), blogFailUntil = new Map()
    async function latestFromBlog(branch) {
        const cached = blogCache.get(branch)
        if (cached && Date.now() - cached.at < 3600 * 1000) return cached.parsed
        if (blogFailUntil.get(branch) > Date.now()) return cached ? cached.parsed : null
        try {
            const res = await fetch(NEWS_URLS[branch], { headers: { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36", Accept: "text/html" } })
            if (!res.ok) throw new Error("HTTP " + res.status)
            const parsed = extractLatestVersion(await res.text(), branch)
            blogCache.set(branch, { at: Date.now(), parsed })
            return parsed
        } catch (e) {
            blogFailUntil.set(branch, Date.now() + 10 * 60 * 1000)
            return cached ? cached.parsed : null
        }
    }
    async function resolveLabel(branch, buildId) {
        if (branch === "release") {
            const known = releaseNameFor(buildId)
            if (known) return { display: known, source: "table" }
            // Neuer als die Tabelle: Name von hytale.com. Steht dort noch nichts Neueres, lieber die
            // Build-Nummer zeigen als einen falschen Versionsnamen.
            const news = await latestFromBlog(branch).catch(() => null)
            if (news && cmpVer(news, KNOWN_LATEST.release) > 0) {
                const display = fmtDisplay(news, branch)
                setLabel(branch, buildId, { display, number: display, source: "blog" })
                return { display, source: "blog" }
            }
            const saved = loadLabels()[`${branch}:${buildId}`]
            return saved && saved.source === "blog" ? { display: saved.display, source: "stored" } : { display: `Build ${buildId}`, source: "fallback" }
        }
        const stored = loadLabels()[`${branch}:${buildId}`]
        const baseline = KNOWN_LATEST[branch] || null
        // Ein gespeicherter alter Fallback darf ein aktuelles Versionslabel nicht
        // überschreiben. Der frühere "hasBaselineClaim"-Check ließ alle späteren
        // Builds desselben Branches fälschlich als "Build <ID>" erscheinen.
        if (stored && !baseline && stored.display && !/^Build\s+\d+$/i.test(stored.display)) {
            return { display: stored.display, source: "stored" }
        }
        const scraped = await latestFromBlog(branch).catch(() => null)
        let chosen = null, source = "fallback"
        if (scraped && (!baseline || cmpVer(scraped, baseline) > 0)) { chosen = scraped; source = "blog" }
        else if (baseline) { chosen = baseline; source = "baseline" }
        else if (stored && stored.display && !/^Build\s+\d+$/i.test(stored.display)) {
            return { display: stored.display, source: "stored" }
        }
        if (!chosen) return { display: `Build ${buildId}`, source: "fallback" }
        const display = fmtDisplay(chosen, branch)
        setLabel(branch, buildId, { display, number: fmtNumber(chosen), source })
        return { display, source }
    }

    // ── Patches-API (mit Cache, Request-Lock und 429-Cooldown) ────────────────
    const patchesCache = new Map(), inFlight = new Map()
    let cooldownUntil = 0
    async function fetchLatestStep(branch) {
        const cached = patchesCache.get(branch)
        if (cached && Date.now() - cached.at < 15 * 60 * 1000) return cached.step
        if (inFlight.has(branch)) return inFlight.get(branch)
        const p = doFetchLatestStep(branch).finally(() => inFlight.delete(branch))
        inFlight.set(branch, p)
        return p
    }
    async function doFetchLatestStep(branch) {
        if (Date.now() < cooldownUntil) {
            const c = patchesCache.get(branch); if (c) return c.step
            throw new Error(`Kurzzeitig gedrosselt (Rate-Limit) — bitte in ${Math.ceil((cooldownUntil - Date.now()) / 1000)}s erneut versuchen`)
        }
        const token = await getValidAccessToken()
        if (!token) throw new Error("Nicht angemeldet — bitte zuerst mit Hytale anmelden")
        const res = await fetch(`${PATCHES_API_BASE}/${PLATFORM.os}/${PLATFORM.arch}/${branch}/0`, { headers: { Authorization: `Bearer ${token}`, ...(await officialHeaders()) } })
        if (res.status === 429) {
            const ra = res.headers.get("retry-after")
            const ms = ra ? (Number.isNaN(Number(ra)) ? Math.max(0, new Date(ra).getTime() - Date.now()) : Number(ra) * 1000) : 0
            cooldownUntil = Date.now() + Math.max(ms, 2 * 60 * 1000)
            const stale = patchesCache.get(branch); if (stale) return stale.step
            throw new Error(`Rate-Limit erreicht (HTTP 429) für "${branch}" — bitte in ${Math.ceil((cooldownUntil - Date.now()) / 1000)}s erneut versuchen.`)
        }
        if (!res.ok) {
            const body = await res.text().catch(() => "")
            throw new Error(`Patches-API antwortete mit HTTP ${res.status} für "${branch}"${body && !body.trim().startsWith("<") ? ": " + body.slice(0, 200) : ""}`)
        }
        const data = await res.json()
        if (!data.steps || !data.steps.length) { patchesCache.set(branch, { at: Date.now(), step: null }); return null }
        const step = data.steps.reduce((l, s) => (!l || s.to > l.to ? s : l), null)
        patchesCache.set(branch, { at: Date.now(), step })
        return step
    }
    const PWR_URL_RE = /^(.*\/)(\d+)(\.pwr)(\?.*)?$/
    const pwrUrlFor = (template, id) => { const m = PWR_URL_RE.exec(String(template || "")); return m ? `${m[1]}${id}${m[3]}${m[4] || ""}` : null }
    // Öffentliche Versionsnamen der Release-Builds: Build N ist der N-te Eintrag ("0.8.3" -> "8.3").
    // 4.1 hatte keinen eigenen Release-Build und fehlt deshalb.
    const RELEASE_NAMES = ["0.0", "0.1", "0.2", "1.0", "2.0", "2.1", "2.2", "2.3", "3.0", "3.1", "3.2", "4.0",
        "5.0", "5.1", "5.2", "5.3", "5.4", "5.5", "5.6", "5.7", "5.8", "5.9",
        "6.0", "6.1", "6.2", "6.3", "6.4", "6.5", "6.6", "6.7", "6.8",
        "7.0", "7.1", "7.2", "7.3", "7.4", "7.5", "7.6", "7.7",
        "8.0", "8.1", "8.2", "8.3"]
    const releaseNameFor = (build) => RELEASE_NAMES[Number(build) - 1] || null
    // Hytale bietet nur den neuesten Build zum Download an; ältere stehen nur noch in der Liste, wenn sie installiert sind.
    async function listAvailableVersions() {
        const step = await fetchLatestStep("release")
        if (!step) return []
        const id = String(step.to)
        return [{ id, label: (await resolveLabel("release", id)).display, channel: "release", latest: true }]
    }
    async function getDownloadManifest(versionId) {
        const step = await fetchLatestStep("release")
        if (!step) throw new Error("Keine Release-Version gefunden")
        if (String(step.to) === versionId) {
            const r = await resolveLabel("release", versionId)
            const slug = r.display.toLowerCase().replace(/[^a-z0-9.]+/g, "-").replace(/^-+|-+$/g, "")
            return { versionId, url: step.pwr, fileName: r.source === "fallback" ? `build-${versionId}.pwr` : `hytale-${slug}.pwr` }
        }
        const url = pwrUrlFor(step.pwr, versionId)
        if (!url || !(Number(versionId) >= 1 && Number(versionId) < Number(step.to))) throw new Error("Diese Version ist nicht verfügbar")
        return { versionId, url, fileName: `build-${versionId}.pwr` }
    }
    function invalidateCache() { patchesCache.clear(); blogCache.clear(); blogFailUntil.clear() }

    // ── Butler (itch.io) wendet die .pwr-Patchdatei an ────────────────────────
    const butlerDir = () => path.join(dataDir(), "Butler")
    const butlerPath = () => path.join(butlerDir(), WINDOWS ? "butler.exe" : "butler")
    async function butlerWorks(p) {
        try {
            try { await fsp.access(p, fs.constants.X_OK) } catch (e) { await fsp.chmod(p, 0o755) }
            return await new Promise(resolve => {
                const child = spawn(p, ["version"], { stdio: "ignore", windowsHide: true })
                const t = setTimeout(() => { child.kill(); resolve(false) }, 10000)
                child.once("exit", code => { clearTimeout(t); resolve(code === 0) })
                child.once("error", () => { clearTimeout(t); resolve(false) })
            })
        } catch (e) { return false }
    }
    async function ensureButler(onProgress) {
        await fsp.mkdir(butlerDir(), { recursive: true })
        const bp = butlerPath()
        if (fs.existsSync(bp)) {
            if (await butlerWorks(bp)) return bp
            await fsp.rm(butlerDir(), { recursive: true, force: true }).catch(() => {})
            await fsp.mkdir(butlerDir(), { recursive: true })
        }
        onProgress && onProgress(0, "Lade Butler herunter…")
        const url = BROTH_URL.replace("{os}", PLATFORM.os).replace("{arch}", !WINDOWS && process.arch === "arm64" ? "arm64" : "amd64")
        const res = await fetch(url)
        if (!res.ok || !res.body) throw new Error("Butler-Download fehlgeschlagen: HTTP " + res.status)
        const zipPath = path.join(dataDir(), "butler.zip")
        await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(zipPath))
        onProgress && onProgress(80, "Entpacke Butler…")
        const AdmZip = require("adm-zip")
        new AdmZip(zipPath).extractAllTo(butlerDir(), true)
        await fsp.rm(zipPath, { force: true }).catch(() => {})
        await fsp.chmod(bp, 0o755)
        if (!(await butlerWorks(bp))) throw new Error("Butler wurde heruntergeladen, funktioniert aber nicht")
        return bp
    }
    async function applyPwr(pwrPath, targetDir, onProgress, signal) {
        const bp = await ensureButler((pct, msg) => onProgress(Math.round(pct * 0.1), msg))
        const staging = path.join(targetDir, "staging-temp")
        await fsp.rm(staging, { recursive: true, force: true }).catch(() => {})
        await fsp.mkdir(staging, { recursive: true })
        onProgress(10, "Installiere Spieldateien…")
        await new Promise((resolve, reject) => {
            const child = spawn(bp, ["apply", "--staging-dir", staging, pwrPath, targetDir], { cwd: targetDir, stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
            if (signal) { const onAbort = () => child.kill(); signal.addEventListener("abort", onAbort, { once: true }); child.once("exit", () => signal.removeEventListener("abort", onAbort)) }
            let last = 10
            const parse = (chunk) => { const m = chunk.toString().match(/(\d+(?:\.\d+)?)%/); if (m) { const mapped = 10 + Math.round(Number(m[1]) * 0.85); if (mapped > last) { last = mapped; onProgress(mapped, "Installiere Spieldateien…") } } }
            child.stdout.on("data", parse); child.stderr.on("data", parse)
            child.once("error", reject)
            child.once("exit", code => code === 0 ? resolve() : reject(new Error(`Butler apply fehlgeschlagen (Exit-Code ${code})`)))
        })
        await fsp.rm(staging, { recursive: true, force: true }).catch(() => {})
        onProgress(100, "Installation abgeschlossen")
    }

    // ── Download-Verwaltung (Pause / Fortsetzen / Abbrechen) ──────────────────
    const jobs = new Map()
    // Verschiebt "userdata" (Welten, Einstellungen) in die neue Version. Hat die schon eigene Daten, wird
    // stattdessen ein Backup neben den Versionen angelegt. false = nichts löschen.
    async function keepUserData(oldId, newDir) {
        const from = path.join(installRoot(), oldId, "userdata"), to = path.join(newDir, "userdata")
        const isEmpty = async (dir) => { try { return !(await fsp.readdir(dir)).length } catch (e) { if (e.code === "ENOENT") return true; throw e } }
        try {
            if (await isEmpty(from)) return true
            if (await isEmpty(to)) {
                await fsp.rm(to, { recursive: true, force: true })
                await fsp.rename(from, to)
            } else await fsp.rename(from, path.join(dataDir(), `userdata-backup-${oldId}-${Date.now()}`))
            return true
        } catch (e) {
            console.warn("[hytale] Spieldaten konnten nicht übernommen werden, alte Version bleibt erhalten:", e.message)
            return false
        }
    }
    async function downloadVersion(versionId) {
        if (jobs.has(versionId)) return
        const job = { cancelled: false, paused: false, abort: new AbortController() }
        jobs.set(versionId, job)
        const destDir = path.join(installRoot(), versionId)
        let downloaded = 0, total = 0, partFile = null
        try {
            const manifest = await getDownloadManifest(versionId)
            await fsp.mkdir(destDir, { recursive: true })
            const dest = path.join(destDir, manifest.fileName), part = dest + ".part"
            partFile = part
            const res = await fetch(manifest.url, { signal: job.abort.signal })
            if (!res.ok) throw new Error(res.status === 404 || res.status === 403 || res.status === 410 ? "Diese Version wird von Hytale nicht (mehr) zum Download angeboten." : `Download fehlgeschlagen: HTTP ${res.status}`)
            total = Number(res.headers.get("content-length") ?? 0)
            let lastEmit = 0
            const gate = new Transform({
                async transform(chunk, enc, cb) {
                    while (job.paused && !job.cancelled) await sleep(250)
                    if (job.cancelled) return cb(new Error("cancelled"))
                    downloaded += chunk.length
                    const now = Date.now()
                    if (now - lastEmit > 150) { lastEmit = now; sendUI("hytale:progress", { versionId, downloadedBytes: downloaded, totalBytes: total, percent: total > 0 ? downloaded / total : 0 }) }
                    cb(null, chunk)
                }
            })
            await pipeline(Readable.fromWeb(res.body), gate, fs.createWriteStream(part))
            if (job.cancelled) { await fsp.rm(part, { force: true }).catch(() => {}); return }
            await fsp.rename(part, dest)
            sendUI("hytale:progress", { versionId, downloadedBytes: downloaded, totalBytes: total, percent: 1, phase: "installing", phasePercent: 0, phaseMessage: "Installiere Spieldateien…" })
            await applyPwr(dest, destDir, (pct, msg) => sendUI("hytale:progress", { versionId, downloadedBytes: downloaded, totalBytes: total, percent: 1, phase: "installing", phasePercent: pct, phaseMessage: msg }), job.abort.signal)
            await fsp.unlink(dest).catch(() => {})
            if (job.cancelled) return
            // Nur eine Hytale-Version behalten: zuvor installierte andere Versionen entfernen (nie eine laufende)
            try {
                const older = (await fsp.readdir(installRoot())).sort((a, b) => Number(b) - Number(a))
                for (const d of older) {
                    if (d === versionId || !validVersionId(d) || running.has(d) || jobs.has(d)) continue
                    if (!(await isInstalled(d))) continue
                    // Welten und Einstellungen liegen im Versionsordner: erst übernehmen, sonst die alte Version behalten.
                    if (await keepUserData(d, destDir)) await fsp.rm(path.join(installRoot(), d), { recursive: true, force: true }).catch(() => {})
                }
            } catch (e) {}
            sendUI("hytale:complete", { versionId })
        } catch (err) {
            if (!job.cancelled) sendUI("hytale:error", { versionId, error: err.message })
            if (partFile && job.cancelled) fsp.rm(partFile, { force: true }).catch(() => {})
        } finally { jobs.delete(versionId) }
    }

    // ── Spielstart + Prozessüberwachung ───────────────────────────────────────
    const running = new Map()
    let pollTimer = null
    let minimizedByHytale = false
    let minimizeOnLaunch = true
    const quoteArg = (v) => `"${String(v ?? "").replace(/(["\\$`])/g, "\\$1")}"`
    async function isExecutable(p) {
        try { await fsp.access(p, fs.constants.F_OK); try { await fsp.access(p, fs.constants.X_OK) } catch (e) { await fsp.chmod(p, 0o755) } return true } catch (e) { return false }
    }
    async function resolveExecutable(clientDir) {
        for (const name of WINDOWS ? ["HytaleClient.exe"] : ["HytaleClient", "HytaleClient.x86_64", "HytaleClient.bin"]) { const c = path.join(clientDir, name); if (await isExecutable(c)) return c }
        throw new Error(`Keine ausführbare Datei "HytaleClient" in "${clientDir}" gefunden — Installation unvollständig, bitte neu herunterladen.`)
    }
    async function isInstalled(versionId) { try { await resolveExecutable(path.join(installRoot(), versionId, "Client")); return true } catch (e) { return false } }
    async function resolveJava() {
        // Unter Windows ist Java selten schon da: Der Launcher holt es selbst, wie für Minecraft.
        if (WINDOWS) return (await ensureJavaMajor(25, app.getPath("userData"))).javaPath
        const candidates = ["java"]
        if (process.env.JAVA_HOME) candidates.unshift(path.join(process.env.JAVA_HOME, "bin", "java"))
        for (const c of candidates) {
            if (path.isAbsolute(c)) { try { await fsp.access(c, fs.constants.X_OK); return c } catch (e) { continue } }
            try { const out = await new Promise((res, rej) => execFile("which", [c], (e, so) => e ? rej(e) : res(so))); if (out.trim()) return out.trim() } catch (e) {}
        }
        throw new Error('Keine Java-Laufzeit gefunden. Hytale braucht Java — bitte JRE/JDK installieren (z. B. "sudo pacman -S jdk-openjdk") oder JAVA_HOME setzen.')
    }
    async function launch(versionId) {
        if (running.has(versionId)) throw new Error(`Version ${versionId} läuft bereits`)
        const installDir = path.join(installRoot(), versionId)
        const clientDir = path.join(installDir, "Client")
        const exe = await resolveExecutable(clientDir)
        const javaPath = await resolveJava()
        const s = await getFreshLaunchSession()
        if (!s) throw new Error("Nicht angemeldet — bitte zuerst mit Hytale anmelden")
        const userDir = path.join(installDir, "userdata")
        await fsp.mkdir(userDir, { recursive: true })
        const online = !!s.identityToken && !!s.sessionToken
        const args = ["--app-dir", installDir, "--user-dir", userDir, "--java-exec", javaPath, "--name", s.profile.username]
        if (online) args.push("--auth-mode", "authenticated", "--uuid", s.profile.uuid, "--identity-token", s.identityToken, "--session-token", s.sessionToken)
        else args.push("--auth-mode", "offline", "--uuid", s.profile.uuid)
        const child = WINDOWS ? spawn(exe, args, { cwd: clientDir, detached: true, stdio: "ignore" }) : await spawnLinux(exe, args, clientDir)
        const spawnError = await new Promise(resolve => { child.once("error", e => resolve(e)); setImmediate(() => resolve(null)) })
        if (spawnError) throw new Error("Spiel konnte nicht gestartet werden: " + spawnError.message)
        child.unref()
        running.set(versionId, { pid: child.pid, child, confirmed: false })
        sendUI("hytale:running", { versionId, running: true })
        if (!pollTimer) pollTimer = setInterval(poll, 1500)
        return { pid: child.pid }
    }
    async function spawnLinux(exe, args, clientDir) {
        // Das Script enthält die Tokens im Klartext (der Client erwartet sie als CLI-Argumente),
        // liegt in einem 0700-Ordner und löscht sich selbst vor dem exec.
        const script = `#!/bin/bash\nset -e\nexport LD_LIBRARY_PATH="${clientDir}:$LD_LIBRARY_PATH"\nrm -f -- "$0"\nexec "${exe}" ${args.map(quoteArg).join(" ")}\n`
        const scriptDir = await fsp.mkdtemp(path.join(os.tmpdir(), "shadow-hytale-launch-"))
        const scriptPath = path.join(scriptDir, "launch.sh")
        await fsp.writeFile(scriptPath, script, { mode: 0o700 })
        return spawn("/bin/bash", [scriptPath], { cwd: clientDir, detached: true, stdio: "ignore" })
    }
    async function pidAlive({ pid, child }) {
        if (WINDOWS) return child.exitCode === null && child.signalCode === null
        try { const st = await fsp.readFile(`/proc/${pid}/status`, "utf8"); const m = st.match(/^State:\s+(\w)/m); return !(m && (m[1] === "Z" || m[1] === "X")) } catch (e) { return false }
    }
    async function poll() {
        for (const [versionId, info] of running.entries()) {
            if (!(await pidAlive(info))) {
                running.delete(versionId)
                sendUI("hytale:running", { versionId, running: false })
                if (!running.size && minimizedByHytale && mainWindow && !mainWindow.isDestroyed()) { minimizedByHytale = false; stepBack(); mainWindow.focus() }
                continue
            }
            if (!info.confirmed) {
                info.confirmed = true
                if (minimizeOnLaunch && mainWindow && !mainWindow.isDestroyed() && !mainWindow.isMinimized()) { stepAside(); minimizedByHytale = true }
            }
        }
        if (!running.size && pollTimer) { clearInterval(pollTimer); pollTimer = null }
    }

    // ── IPC ───────────────────────────────────────────────────────────────────
    function register() {
        const guard = (handler) => async (event, ...args) => {
            if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) throw new Error("Nicht erlaubt")
            if (!SUPPORTED) throw new Error("Hytale wird aktuell nur unter Linux unterstützt.")
            return handler(...args)
        }
        ipcMain.handle("hytale:supported", () => SUPPORTED)
        ipcMain.handle("hytale:get-session", guard(async () => { if (!session) session = loadSession(); return publicSession() }))
        ipcMain.handle("hytale:login", guard(() => login()))
        ipcMain.handle("hytale:cancel-login", guard(() => { cancelLogin(); return { ok: true } }))
        ipcMain.handle("hytale:logout", guard(async () => { saveSession(null); invalidateCache(); return { ok: true } }))
        ipcMain.handle("hytale:list-versions", guard(async (force) => {
            if (force) invalidateCache()
            const online = await listAvailableVersions()
            const known = new Set(online.map(v => v.id))
            const extras = []
            let dirs = []
            try { dirs = await fsp.readdir(installRoot()) } catch (e) {}
            for (const name of dirs) {
                if (!/^\d+$/.test(name) || known.has(name) || !(await isInstalled(name))) continue
                const label = (await resolveLabel("release", name)).display
                extras.push({ id: name, label, channel: "installed" })
            }
            extras.sort((a, b) => Number(b.id) - Number(a.id))
            const all = [...online, ...extras]
            const installed = {}
            for (const v of all) installed[v.id] = await isInstalled(v.id)
            return { versions: all, installed, running: [...running.keys()].filter(id => all.some(v => String(v.id) === String(id))) }
        }))
        ipcMain.handle("hytale:download", guard((versionId) => { if (!validVersionId(versionId)) throw new Error("Ungültige Version"); downloadVersion(versionId); return { ok: true } }))
        ipcMain.handle("hytale:pause", guard((versionId) => { const j = jobs.get(versionId); if (j) j.paused = true; return { ok: true } }))
        ipcMain.handle("hytale:resume", guard((versionId) => { const j = jobs.get(versionId); if (j) j.paused = false; return { ok: true } }))
        ipcMain.handle("hytale:cancel", guard((versionId) => { const j = jobs.get(versionId); if (j) { j.cancelled = true; j.paused = false; j.abort.abort() } return { ok: true } }))
        ipcMain.handle("hytale:open-folder", guard(async (versionId) => {
            const dir = validVersionId(versionId) ? path.join(installRoot(), versionId) : installRoot()
            await fsp.mkdir(dir, { recursive: true })
            const err = await shell.openPath(dir)
            return { ok: !err, error: err || null }
        }))
        ipcMain.handle("hytale:launch", guard(async (versionId, opts) => {
            if (!validVersionId(versionId)) throw new Error("Ungültige Version")
            minimizeOnLaunch = !(opts && opts.minimizeOnLaunch === false)
            return launch(versionId)
        }))
    }

    return { register }
})()

// ── Shadow Client website updater (sh-update.lima-city.ch) ─────────────────────
// The key must match UPDATE_API_KEY in the website's config.php.
// It is kept in the main process, never exposed to the renderer process.
const UPDATE_API_BASE = "https://sh-update.lima-city.ch/api.php"
// Der Schlüssel steht nicht im Quellcode, sondern in update-key.txt (oder in SHADOW_UPDATE_KEY). Ohne ihn läuft alles außer der Update-Suche.
const UPDATE_API_KEY = (() => {
    if (process.env.SHADOW_UPDATE_KEY) return process.env.SHADOW_UPDATE_KEY.trim()
    try { return fs.readFileSync(path.join(__dirname, "update-key.txt"), "utf8").trim() } catch (_) { return "" }
})()
let launcherUpdateCheckPromise = null
let launcherDownloadedFile = null
let launcherUpdateStatusSnapshot = { state: "idle", message: "Updates werden beim Start automatisch geprüft." }
function emitLauncherUpdateStatus(state, extra = {}) {
    launcherUpdateStatusSnapshot = { state, ...extra }
    for (const target of [mainWindow, updateProgressWindow]) {
        if (!target || target.isDestroyed()) continue
        try { target.webContents.send("app-update-status", launcherUpdateStatusSnapshot) } catch (_) {}
    }
}
function createUpdateProgressWindow() {
    if (updateProgressWindow && !updateProgressWindow.isDestroyed()) {
        updateProgressWindow.show()
        updateProgressWindow.focus()
        return updateProgressWindow
    }
    const iconPath = path.join(__dirname, "app-icon", "icon.png")
    updateProgressWindow = new BrowserWindow({
        width: 430,
        height: 218,
        minWidth: 430,
        maxWidth: 430,
        minHeight: 218,
        maxHeight: 218,
        resizable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        closable: false,
        frame: false,
        alwaysOnTop: true,
        center: true,
        show: false,
        autoHideMenuBar: true,
        backgroundColor: "#090d14",
        ...(fs.existsSync(iconPath) ? { icon: iconPath } : {}),
        webPreferences: {
            preload: path.join(__dirname, "preload.js"),
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            webSecurity: true,
            spellcheck: false
        }
    })
    updateProgressWindow.on("closed", () => { updateProgressWindow = null })
    updateProgressWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }))
    updateProgressWindow.webContents.on("will-navigate", event => event.preventDefault())
    updateProgressWindow.once("ready-to-show", () => {
        if (updateProgressWindow && !updateProgressWindow.isDestroyed()) updateProgressWindow.show()
    })
    updateProgressWindow.loadFile(path.join(__dirname, "update-progress.html"))
    return updateProgressWindow
}
function compareLauncherVersions(left, right) {
    const parse = value => {
        const match = String(value || "").trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/)
        if (!match) throw new Error(`Ungültige Versionsnummer: ${value}`)
        return { core: match.slice(1, 4).map(Number), pre: match[4] ? match[4].split(".") : null }
    }
    const a = parse(left), b = parse(right)
    for (let i = 0; i < 3; i++) {
        if (a.core[i] !== b.core[i]) return a.core[i] > b.core[i] ? 1 : -1
    }
    if (!a.pre && !b.pre) return 0
    if (!a.pre) return 1
    if (!b.pre) return -1
    const length = Math.max(a.pre.length, b.pre.length)
    for (let i = 0; i < length; i++) {
        if (a.pre[i] === undefined) return -1
        if (b.pre[i] === undefined) return 1
        if (a.pre[i] === b.pre[i]) continue
        const an = /^\d+$/.test(a.pre[i]), bn = /^\d+$/.test(b.pre[i])
        if (an && bn) return Number(a.pre[i]) > Number(b.pre[i]) ? 1 : -1
        if (an !== bn) return an ? -1 : 1
        return a.pre[i] > b.pre[i] ? 1 : -1
    }
    return 0
}
function getLauncherUpdatePlatform() {
    if (process.platform === "win32") return "win32"
    if (process.platform === "linux") {
        return process.env.APPIMAGE ? "linux-appimage" : "linux-deb"
    }
    return process.platform
}
function requestShadowUpdateInfo(platform) {
    return new Promise((resolve, reject) => {
        const target = new URL(`${UPDATE_API_BASE}?action=check&platform=${encodeURIComponent(platform)}`)
        const req = https.get(target, {
            headers: { "X-Update-Key": UPDATE_API_KEY, "Accept": "application/json", "User-Agent": `ShadowClient/${app.getVersion()}` },
            timeout: 15000
        }, response => {
            let raw = ""
            response.setEncoding("utf8")
            response.on("data", chunk => {
                raw += chunk
                if (raw.length > 100000) req.destroy(new Error("Update-Antwort ist zu groß."))
            })
            response.on("end", () => {
                if ((response.statusCode || 0) < 200 || (response.statusCode || 0) >= 300) {
                    return reject(new Error(`Update-Server antwortet mit HTTP ${response.statusCode || "?"}.`))
                }
                try {
                    const data = JSON.parse(raw)
                    if (!data || data.success !== true) throw new Error(data?.error || "Ungültige Antwort vom Update-Server.")
                    resolve(data)
                } catch (error) { reject(error) }
            })
        })
        req.on("timeout", () => req.destroy(new Error("Zeitüberschreitung beim Update-Server.")))
        req.on("error", reject)
    })
}
function isDropboxHost(hostname) {
    const host = String(hostname || "").toLowerCase()
    return host === "dropbox.com" || host.endsWith(".dropbox.com") || host === "dropboxusercontent.com" || host.endsWith(".dropboxusercontent.com")
}
function updateFilename(headers, finalUrl, version, platform) {
    // Keep the real filename and extension supplied by the file host. Updates
    // may intentionally be any file type (JAR, ZIP, PDF, AppImage, etc.).
    const disposition = String(headers?.["content-disposition"] || "")
    const mime = String(headers?.["content-type"] || "").split(";")[0].toLowerCase()
    const mimeExtensions = {
        "application/java-archive": ".jar",
        "application/zip": ".zip",
        "application/pdf": ".pdf",
        "image/png": ".png",
        "image/jpeg": ".jpg",
        "image/webp": ".webp",
        "text/plain": ".txt",
        "text/html": ".html",
        "application/json": ".json",
        "application/x-debian-package": ".deb",
        "application/x-msdownload": ".exe"
    }
    let candidate = ""
    const extended = disposition.match(/filename\*\s*=\s*([^;]+)/i)
    if (extended) {
        let value = extended[1].trim().replace(/^"|"$/g, "")
        value = value.replace(/^UTF-8''/i, "")
        try { candidate = decodeURIComponent(value) } catch (_) { candidate = value }
    }
    if (!candidate) {
        const regular = disposition.match(/filename\s*=\s*(?:"([^"]+)"|([^;]+))/i)
        if (regular) candidate = String(regular[1] || regular[2] || "").trim()
    }
    if (!candidate) {
        try {
            const pathname = new URL(finalUrl).pathname
            candidate = decodeURIComponent(pathname.split("/").filter(Boolean).pop() || "")
        } catch (_) {}
    }
    // Never trust path segments or Windows-special characters from a remote filename.
    candidate = String(candidate || "")
        .replace(/\\/g, "/")
        .split("/").pop()
        .replace(/[\u0000-\u001f\u007f]/g, "")
        .replace(/[<>:"|?*]/g, "_")
        .trim()
        .replace(/[. ]+$/g, "")
        .slice(0, 180)
    if (!candidate || candidate === "." || candidate === "..") {
        const safeVersion = String(version || app.getVersion()).replace(/[^0-9A-Za-z.-]/g, "_")
        candidate = `Shadow-Client-Download-${safeVersion}`
    }
    // If the host only exposes an opaque URL token as the filename, infer a
    // familiar extension from MIME; otherwise retain it as a generic download.
    if (!path.extname(candidate)) candidate += mimeExtensions[mime] || ".download"
    return candidate
}
function getUniqueDownloadPath(directory, fileName) {
    const parsed = path.parse(fileName)
    let candidate = path.join(directory, fileName)
    let suffix = 2
    while (fs.existsSync(candidate) || fs.existsSync(`${candidate}.part`)) {
        candidate = path.join(directory, `${parsed.name} (${suffix++})${parsed.ext}`)
    }
    return candidate
}
function downloadShadowUpdate(url, version, platform, onProgress) {
    return new Promise((resolve, reject) => {
        const partPathHolder = { value: null }
        const cleanup = () => { if (partPathHolder.value) { try { fs.unlinkSync(partPathHolder.value) } catch (_) {} } }
        const requestUrl = (rawUrl, redirects = 0) => {
            let target
            try { target = new URL(rawUrl) } catch (_) { return reject(new Error("Ungültiger Download-Link.")) }
            if (target.protocol !== "https:") return reject(new Error("Der Download muss über HTTPS erfolgen."))
            if (redirects > 6) return reject(new Error("Zu viele Weiterleitungen beim Dropbox-Download."))
            if (redirects > 0 && !isDropboxHost(target.hostname)) return reject(new Error("Dropbox hat auf eine nicht erlaubte Download-Adresse weitergeleitet."))
            const headers = { "User-Agent": `ShadowClient/${app.getVersion()}`, "Accept": "*/*" }
            if (target.hostname.toLowerCase() === "sh-update.lima-city.ch") headers["X-Update-Key"] = UPDATE_API_KEY
            const req = https.get(target, { headers, timeout: 30000 }, response => {
                const status = response.statusCode || 0
                if ([301, 302, 303, 307, 308].includes(status)) {
                    const location = response.headers.location
                    response.resume()
                    if (!location) return reject(new Error("Download-Server lieferte eine Weiterleitung ohne Ziel."))
                    const next = new URL(location, target).toString()
                    return requestUrl(next, redirects + 1)
                }
                if (status !== 200) {
                    response.resume()
                    return reject(new Error(`Datei-Download fehlgeschlagen (HTTP ${status}).`))
                }
                // Do not restrict MIME type or extension: any file is downloadable.
                const fileName = updateFilename(response.headers, target.toString(), version, platform)
                const downloadsDir = app.getPath("downloads")
                let destination
                let partPath
                const total = Number(response.headers["content-length"]) || 0
                let received = 0
                try {
                    fs.mkdirSync(downloadsDir, { recursive: true })
                    destination = getUniqueDownloadPath(downloadsDir, fileName)
                    partPath = `${destination}.part`
                    partPathHolder.value = partPath
                } catch (error) { response.resume(); return reject(error) }
                const output = fs.createWriteStream(partPath, { flags: "wx" })
                response.on("data", chunk => {
                    received += chunk.length
                    if (total > 0) onProgress(Math.min(100, received / total * 100))
                })
                response.on("aborted", () => { output.destroy(); cleanup(); reject(new Error("Der Datei-Download wurde vorzeitig abgebrochen.")) })
                response.on("error", error => { output.destroy(); cleanup(); reject(error) })
                output.on("error", error => { response.destroy(); cleanup(); reject(error) })
                output.on("finish", async () => {
                    try {
                        if (total > 0 && received !== total) throw new Error("Die heruntergeladene Datei ist unvollständig.")
                        await fs.promises.rename(partPath, destination)
                        partPathHolder.value = null
                        resolve({ filePath: destination, fileName: path.basename(destination), contentType: String(response.headers["content-type"] || "application/octet-stream") })
                    } catch (error) { cleanup(); reject(error) }
                })
                response.pipe(output)
            })
            req.on("timeout", () => req.destroy(new Error("Zeitüberschreitung beim Herunterladen der Datei.")))
            req.on("error", error => { cleanup(); reject(error) })
        }
        requestUrl(url)
    })
}
function getAutoInstallKind(filePath, platform) {
    // Downloads of all types are kept. Auto-install is deliberately limited to
    // known launcher installer formats so a JAR/ZIP/PDF can never replace or run
    // as the installed Shadow Client binary.
    const extension = path.extname(filePath).toLowerCase()
    let header
    let fd
    try {
        fd = fs.openSync(filePath, "r")
        header = Buffer.alloc(8)
        const count = fs.readSync(fd, header, 0, header.length, 0)
        if (platform === "win32" && extension === ".exe" && count >= 2 && header[0] === 0x4d && header[1] === 0x5a) return "windows-exe"
        if (platform === "linux-appimage" && extension === ".appimage" && count >= 4 && header.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) return "linux-appimage"
        if (platform === "linux-deb" && extension === ".deb" && count >= 8 && header.subarray(0, 8).toString("ascii") === "!<arch>\n") return "linux-deb"
        return null
    } catch (_) {
        return null
    } finally {
        if (fd !== undefined) { try { fs.closeSync(fd) } catch (_) {} }
    }
}
function spawnDetachedUpdater(command, args, options = {}) {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true, ...options })
        child.once("error", reject)
        child.once("spawn", () => { child.unref(); resolve(child) })
    })
}
function startWindowsUpdate(installerPath) {
    const targetExe = app.getPath("exe")
    const scriptPath = path.join(app.getPath("temp"), `shadow-client-updater-${process.pid}.ps1`)
    const script = String.raw`param([string]$Installer, [string]$TargetExe, [int]$ParentPid)
$ErrorActionPreference = 'Stop'
$Log = Join-Path $env:TEMP 'shadow-client-updater.log'
try {
    while (Get-Process -Id $ParentPid -ErrorAction SilentlyContinue) { Start-Sleep -Milliseconds 500 }
    $Process = Start-Process -FilePath $Installer -ArgumentList '/S' -Wait -PassThru
    if ($Process.ExitCode -ne 0) { throw "Setup wurde mit Exit-Code $($Process.ExitCode) beendet." }
    Start-Sleep -Milliseconds 800
    if (-not (Test-Path -LiteralPath $TargetExe)) { throw 'Der aktualisierte Launcher wurde am Installationsort nicht gefunden.' }
    Start-Process -FilePath $TargetExe
    Remove-Item -LiteralPath $Installer -Force -ErrorAction SilentlyContinue
    Set-Content -LiteralPath $Log -Value 'Update erfolgreich installiert.' -Encoding UTF8
} catch {
    Set-Content -LiteralPath $Log -Value ("Update fehlgeschlagen: " + $_.Exception.Message) -Encoding UTF8
    try { Add-Type -AssemblyName PresentationFramework; [System.Windows.MessageBox]::Show(('Shadow Client konnte nicht automatisch aktualisiert werden: ' + $_.Exception.Message), 'Shadow Client Update', 'OK', 'Error') | Out-Null } catch {}
}
Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue
`
    // Mit BOM, sonst liest die PowerShell von Windows Umlaute falsch
    fs.writeFileSync(scriptPath, "\ufeff" + script, { encoding: "utf8", mode: 0o600 })
    return spawnDetachedUpdater("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath, installerPath, targetExe, String(process.pid)])
}
function startLinuxAppImageUpdate(downloadPath) {
    const configuredPath = process.env.APPIMAGE
    if (!configuredPath) throw new Error("Der Launcher wurde nicht als AppImage gestartet. Für diese Installation wird ein Linux-.deb-Update benötigt.")
    if (!fs.existsSync(configuredPath)) throw new Error("Das aktuell verwendete AppImage wurde nicht gefunden.")
    const targetPath = fs.realpathSync(configuredPath)
    const targetDir = path.dirname(targetPath)
    fs.accessSync(targetDir, fs.constants.W_OK)
    const scriptPath = path.join(app.getPath("temp"), `shadow-client-updater-${process.pid}.sh`)
    const script = `#!/bin/sh
set -u
DOWNLOAD="$1"
TARGET="$2"
PARENT_PID="$3"
LOG="${path.join(os.tmpdir(), `shadow-client-updater-${process.pid}.log`)}"
while kill -0 "$PARENT_PID" 2>/dev/null; do sleep 0.5; done
TARGET_DIR=$(dirname "$TARGET")
TEMP_FILE="$TARGET_DIR/.shadow-client-update-$$.AppImage"
fail_update() {
  echo "$1" > "$LOG"
  if command -v notify-send >/dev/null 2>&1; then notify-send 'Shadow Client Update' "$1"; fi
  rm -f -- "$TEMP_FILE"
  exit 1
}
if ! cp -- "$DOWNLOAD" "$TEMP_FILE"; then fail_update 'Die neue AppImage-Datei konnte nicht kopiert werden.'; fi
if ! chmod 755 "$TEMP_FILE"; then fail_update 'Das Ausführungsrecht für das neue AppImage konnte nicht gesetzt werden.'; fi
if ! mv -f -- "$TEMP_FILE" "$TARGET"; then fail_update 'Das alte AppImage konnte nicht ersetzt werden. Prüfe die Ordnerrechte.'; fi
rm -f -- "$DOWNLOAD"
echo 'Update erfolgreich installiert.' > "$LOG"
nohup "$TARGET" >/dev/null 2>&1 </dev/null &
rm -f -- "$0"
`
    fs.writeFileSync(scriptPath, script, { encoding: "utf8", mode: 0o700 })
    return spawnDetachedUpdater("/bin/sh", [scriptPath, downloadPath, targetPath, String(process.pid)])
}
function startLinuxDebUpdate(downloadPath) {
    const executablePath = app.getPath("exe")
    const pkexecPath = ["/usr/bin/pkexec", "/bin/pkexec"].find(candidate => fs.existsSync(candidate))
    if (!pkexecPath) throw new Error("pkexec fehlt. Installiere/aktiviere PolicyKit, um .deb-Updates automatisch mit Systemrechten installieren zu können.")
    const scriptPath = path.join(app.getPath("temp"), `shadow-client-updater-${process.pid}.sh`)
    const logPath = path.join(os.tmpdir(), `shadow-client-updater-${process.pid}.log`)
    const script = `#!/bin/sh
set -u
DEB="$1"
EXECUTABLE="$2"
PARENT_PID="$3"
LOG="$4"
while kill -0 "$PARENT_PID" 2>/dev/null; do sleep 0.5; done
if "${pkexecPath}" /usr/bin/dpkg -i "$DEB" >> "$LOG" 2>&1; then
  rm -f -- "$DEB"
  echo 'Update erfolgreich installiert.' >> "$LOG"
  nohup "$EXECUTABLE" >/dev/null 2>&1 </dev/null &
else
  STATUS=$?
  echo "Installation abgebrochen oder fehlgeschlagen (Exit-Code $STATUS)." >> "$LOG"
  if command -v notify-send >/dev/null 2>&1; then notify-send 'Shadow Client Update' 'Installation fehlgeschlagen oder wurde abgebrochen. Bitte prüfe die Update-Datei und versuche es erneut.'; fi
fi
rm -f -- "$0"
`
    fs.writeFileSync(scriptPath, script, { encoding: "utf8", mode: 0o700 })
    return spawnDetachedUpdater("/bin/sh", [scriptPath, downloadPath, executablePath, String(process.pid), logPath])
}
async function installDownloadedShadowUpdate(version) {
    if (!launcherDownloadedFile || !fs.existsSync(launcherDownloadedFile)) throw new Error("Die heruntergeladene Update-Datei wurde nicht gefunden.")
    const platform = getLauncherUpdatePlatform()
    const installKind = getAutoInstallKind(launcherDownloadedFile, platform)
    if (!installKind) throw new Error("Diese Datei wurde heruntergeladen, ist aber kein unterstütztes Shadow-Client-Installationspaket.")
    emitLauncherUpdateStatus("installing", { version, message: `Version ${version} wird installiert. Shadow Client startet anschließend neu.` })
    if (installKind === "windows-exe") await startWindowsUpdate(launcherDownloadedFile)
    else if (installKind === "linux-appimage") await startLinuxAppImageUpdate(launcherDownloadedFile)
    else if (installKind === "linux-deb") await startLinuxDebUpdate(launcherDownloadedFile)
    emitLauncherUpdateStatus("restarting", { message: "Update vorbereitet. Shadow Client wird neu gestartet …" })
    setTimeout(() => app.quit(), 350)
    return { success: true, message: "Update wird installiert. Shadow Client startet automatisch mit der neuen Version." }
}
let launcherPendingUpdate = null
let launcherInstallPromise = null
async function checkLauncherUpdate() {
    if (!app.isPackaged) return { state: "unconfigured", message: "Update-Prüfungen sind nur in einer installierten Launcher-Version aktiv." }
    if (launcherUpdateCheckPromise) return launcherUpdateCheckPromise
    launcherUpdateCheckPromise = (async () => {
        try {
            launcherPendingUpdate = null
            launcherDownloadedFile = null
            const platform = getLauncherUpdatePlatform()
            if (!["win32", "linux-appimage", "linux-deb"].includes(platform)) {
                const message = `Automatische Updates werden auf ${platform} nicht unterstützt.`
                emitLauncherUpdateStatus("unsupported", { message })
                return { state: "unsupported", message }
            }
            emitLauncherUpdateStatus("checking")
            const data = await requestShadowUpdateInfo(platform)
            const remoteVersion = String(data.version || "").trim()
            const localVersion = app.getVersion()
            const comparison = compareLauncherVersions(remoteVersion, localVersion)
            if (comparison <= 0) {
                emitLauncherUpdateStatus("current", { version: localVersion })
                return { state: "current", message: "Shadow Client ist aktuell." }
            }
            if (!data.download_available) throw new Error(`Version ${remoteVersion} ist verfügbar, aber auf der Website fehlt der Download-Link für ${platform}.`)
            launcherPendingUpdate = { version: remoteVersion, platform }
            const message = `Version ${remoteVersion} gefunden. Klicke auf „Update installieren“, um fortzufahren.`
            emitLauncherUpdateStatus("available", { version: remoteVersion, platform, message })
            return { state: "available", version: remoteVersion, message }
        } catch (error) {
            console.error("[UPDATER]", error?.stack || error)
            emitLauncherUpdateStatus("error", { message: error.message || "Updateprüfung fehlgeschlagen." })
            return { state: "error", message: error.message || "Updateprüfung fehlgeschlagen." }
        } finally { launcherUpdateCheckPromise = null }
    })()
    return launcherUpdateCheckPromise
}
async function installLauncherUpdate() {
    if (launcherInstallPromise) return launcherInstallPromise
    if (!launcherPendingUpdate) return { state: "error", message: "Es wurde kein verfügbares Update gefunden. Bitte zuerst erneut suchen." }
    launcherInstallPromise = (async () => {
        const pending = { ...launcherPendingUpdate }
        try {
            createUpdateProgressWindow()
            if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide()
            emitLauncherUpdateStatus("downloading", { version: pending.version, platform: pending.platform, percent: 0, message: "Update wird heruntergeladen …" })
            const downloaded = await downloadShadowUpdate(`${UPDATE_API_BASE}?action=download&platform=${encodeURIComponent(pending.platform)}`, pending.version, pending.platform, percent => {
                emitLauncherUpdateStatus("downloading", { version: pending.version, platform: pending.platform, percent, message: "Update wird heruntergeladen …" })
            })
            launcherDownloadedFile = downloaded.filePath
            const installKind = getAutoInstallKind(launcherDownloadedFile, pending.platform)
            if (!installKind) {
                launcherPendingUpdate = null
                const message = `„${downloaded.fileName}“ wurde vollständig heruntergeladen. Dieser Dateityp wird nicht automatisch installiert, bleibt aber in deinem Downloads-Ordner.`
                emitLauncherUpdateStatus("downloaded_file", { version: pending.version, platform: pending.platform, percent: 100, fileName: downloaded.fileName, message })
                return { state: "downloaded_file", fileName: downloaded.fileName, message }
            }
            emitLauncherUpdateStatus("downloaded", { version: pending.version, percent: 100, fileName: downloaded.fileName, message: "Download abgeschlossen. Installation wird vorbereitet …" })
            const installed = await installDownloadedShadowUpdate(pending.version)
            return { state: "restarting", message: installed.message }
        } catch (error) {
            console.error("[UPDATER]", error?.stack || error)
            // Keep completed downloads in the Downloads folder even if automatic
            // installation fails, so the user can inspect/use the original file.
            emitLauncherUpdateStatus("error", { version: pending.version, fileName: launcherDownloadedFile ? path.basename(launcherDownloadedFile) : undefined, message: error.message || "Updateinstallation fehlgeschlagen." })
            return { state: "error", message: error.message || "Updateinstallation fehlgeschlagen." }
        } finally { launcherInstallPromise = null }
    })()
    return launcherInstallPromise
}
ipcMain.handle("get-app-version", () => app.getVersion())
ipcMain.handle("check-app-update", () => checkLauncherUpdate())
ipcMain.handle("install-app-update", () => installLauncherUpdate())
ipcMain.handle("get-app-update-status", () => ({ ...launcherUpdateStatusSnapshot }))
ipcMain.handle("reveal-downloaded-update", (event) => {
    if (!updateProgressWindow || updateProgressWindow.isDestroyed() || event.sender.id !== updateProgressWindow.webContents.id) return { success: false, error: "Nicht erlaubt." }
    if (!launcherDownloadedFile || !fs.existsSync(launcherDownloadedFile)) return { success: false, error: "Die heruntergeladene Datei wurde nicht gefunden." }
    shell.showItemInFolder(launcherDownloadedFile)
    return { success: true }
})
ipcMain.handle("close-update-progress", (event) => {
    if (updateProgressWindow && !updateProgressWindow.isDestroyed() && event.sender.id === updateProgressWindow.webContents.id) {
        updateProgressWindow.close()
        if (mainWindow && !mainWindow.isDestroyed()) { mainWindow.show(); mainWindow.focus() }
        return { success: true }
    }
    return { success: false }
})

app.whenReady().then(() => {
    if (!isPrimaryInstance) return
    createWindow()
    // Beim ersten vollständig geladenen UI automatisch nach Updates suchen.
    // Der Check läuft im Hintergrund und blockiert den Launcher-Start nicht.
    if (app.isPackaged && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.once("did-finish-load", () => {
            setTimeout(() => {
                if (app.isReady()) checkLauncherUpdate().catch(() => {})
            }, 1200)
        })
    }
    hytale.register()
    setImmediate(() => { try { loadAccounts() } catch(e) {} })
    serverManager = registerServers({ ipcMain, app, getWindow: () => mainWindow, ensureJava, shell })
    registerExaroton({ ipcMain, app })
})

// Beim Beenden laufende Minecraft-Server sauber herunterfahren
let quitting = false
app.on("before-quit", (event) => {
    stopShadowConnect()
    activePlaytimeFlushes.forEach(flush => flush())
    if(quitting || !serverManager) return
    event.preventDefault()
    quitting = true
    serverManager.stopAll().finally(() => app.quit())
})

app.on("window-all-closed", () => {
    if(process.platform !== "darwin") app.quit()
})

// Eingebauter Arbeitsspeicher in GB, auf die übliche Riegelgröße gerundet (das System meldet etwas weniger).
ipcMain.handle("get-system-ram", () => {
    const gb = os.totalmem() / 1024 ** 3
    return [4, 6, 8, 12, 16, 24, 32, 48, 64, 96, 128].find(size => gb <= size && gb > size * 0.88) || Math.round(gb)
})

ipcMain.on("update-ram", (event, ram) => {
    const n = parseInt(ram, 10)
    if(n >= 1 && n <= 64) selectedRam = n + "G"
})

function publicAccount(a) {
    return { name: a.name, uuid: a.uuid, access_token: a.access_token, client_token: a.client_token || "ShadowClient", savedAt: a.savedAt }
}

// Mehrere Konten: Jedes Konto hat seinen eigenen Auth-Cache (authKey), damit sich die
// Microsoft-Anmeldungen nicht gegenseitig überschreiben. Das erste Konto behält den alten Schlüssel.
ipcMain.handle("login", async (event, opts) => {
    wine.log("Anmeldung: gestartet")
    let loginSucceeded = false
    let temporaryAuthKey = null
    try {
        let accounts = loadAccounts()
        const addAccount = !!(opts && opts.addAccount)
        if(addAccount && accounts.length) temporaryAuthKey = "ShadowClient-" + Date.now().toString(36)
        const authKey = accounts.length === 0 ? "ShadowClient" : (temporaryAuthKey || accounts[0].authKey || "ShadowClient")
        const session = await microsoftLogin(authKey, false, (info) => {
            if(!info.userCode) return
            wine.log("Anmeldung: Code da")
            // Seite mit vorausgefülltem Code öffnen (spart das Eintippen)
            try {
                const u = new URL(info.verificationUri)
                if(/(^|\.)microsoft\.com$/.test(u.hostname) && u.pathname.replace(/\/$/, "") === "/link") {
                    u.searchParams.set("otc", info.userCode)
                    info = { ...info, verificationUri: u.toString() }
                }
            } catch(e) {}
            // Nur den vorausgefüllten Link an die UI reichen. Der Browser öffnet sich
            // ausschließlich nach einem bewussten Klick auf „Browser öffnen“.
            sendToUi("login-code", info)
        })
        // Die Anmeldung kann Minuten dauern: Kontoliste neu lesen, damit zwischenzeitliche Änderungen erhalten bleiben.
        accounts = loadAccounts()
        const existing = accounts.find(a => a.uuid === session.profile.id)
        if(!existing){
            accounts.push({
                name: session.profile.name,
                uuid: session.profile.id,
                access_token: session.token,
                client_token: "ShadowClient",
                authKey,
                savedAt: Date.now()
            })
        } else {
            // Sonst bleibt nach einem erneuten Login der abgelaufene alte Token gespeichert.
            existing.name = session.profile.name
            existing.access_token = session.token
            existing.savedAt = Date.now()
            // Den frischen Schlüssel übernehmen: der alte Refresh-Token kann abgelaufen sein.
            const oldKey = existing.authKey
            existing.authKey = authKey
            if(oldKey && oldKey !== authKey && !accounts.some(a => a !== existing && (a.authKey || "ShadowClient") === oldKey)) clearAuthCache(oldKey)
        }
        saveAccounts(accounts)
        loginSucceeded = true
        return { success: true, name: session.profile.name, uuid: session.profile.id, access_token: session.token, client_token: "ShadowClient" }
    } catch(err) {
        console.log("[AUTH] Login fehlgeschlagen:", err.message)
        if(temporaryAuthKey) clearAuthCache(temporaryAuthKey)
        return { success: false, error: err.message }
    } finally {
        wine.log("Anmeldung:", loginSucceeded ? "fertig" : "nicht geklappt")
        restoreFromBrowser()
        sendToUi("login-code-close", { success: loginSucceeded })
    }
})

// Entfernt ein Konto (uuid) samt Auth-Cache; ohne uuid werden alle Konten entfernt.
ipcMain.handle("logout", async (event, uuid) => {
    try {
        let accounts = loadAccounts()
        if(uuid) {
            const acc = accounts.find(a => a.uuid === uuid)
            if(acc) clearAuthCache(acc.authKey || "ShadowClient")
            accounts = accounts.filter(a => a.uuid !== uuid)
            saveAccounts(accounts)
        } else {
            clearAuthCache()
            if(fs.existsSync(accountsFile)) fs.unlinkSync(accountsFile)
            accountsCache = null
            accounts = []
        }
        return { success: true, accounts: accounts.map(publicAccount) }
    } catch(err) {
        console.error("Logout Fehler:", err)
        return { success: false }
    }
})

ipcMain.handle("get-accounts", () => loadAccounts().map(publicAccount))

// Microsoft/Minecraft-Tokens laufen nach ca. 24h ab. Vor dem Spielstart still erneuern
// (nutzt den gecachten Refresh-Token; bei Problemen bleibt der alte Token einfach bestehen).
ipcMain.handle("refresh-session", async (event, { uuid, force, quick } = {}) => {
    try {
        const accounts = loadAccounts()
        const acc = accounts.find(a => a.uuid === uuid) || accounts[0]
        if(!acc) return { success: false }
        const ageH = (Date.now() - (acc.savedAt || 0)) / 3600000
        // Beim Spielstart (quick) reicht das vorhandene Token, solange es noch sicher gilt (24 Stunden). Erneuert wird im Hintergrund.
        if(!force && ageH < (quick ? 21 : 12)) return { success: true, refreshed: false, access_token: acc.access_token }

        const session = await Promise.race([
            microsoftLogin(acc.authKey || "ShadowClient", !!force),
            new Promise((_, rej) => setTimeout(() => rej(new Error("Zeitüberschreitung")), 20000))
        ])
        if(session.profile.id !== acc.uuid) return { success: false }
        // Während der Erneuerung kann ein Konto entfernt/hinzugefügt worden sein: nie die alte Liste zurückschreiben.
        const current = loadAccounts()
        const target = current.find(a => a.uuid === acc.uuid)
        if(!target) return { success: false }
        target.access_token = session.token
        target.savedAt = Date.now()
        saveAccounts(current)
        return { success: true, refreshed: true, access_token: target.access_token }
    } catch(err) {
        console.log("[AUTH] Token-Erneuerung nicht möglich:", err.message)
        return { success: false }
    }
})


function javaPreferenceFile() { return path.join(app.getPath("userData"), "shadow-java-preference.json") }
function readJavaPreference() {
    try {
        const data = JSON.parse(fs.readFileSync(javaPreferenceFile(), "utf8"))
        return typeof data.javaPath === "string" ? data.javaPath : null
    } catch (_) { return null }
}
function findJavaExecutableInFolder(root) {
    const candidates = [
        path.join(root, "bin", "java"), path.join(root, "bin", "java.exe"),
        path.join(root, "Contents", "Home", "bin", "java"), path.join(root, "Contents", "Home", "bin", "java.exe"),
        path.join(root, "jre", "bin", "java"), path.join(root, "jre", "bin", "java.exe"),
        path.join(root, "java"), path.join(root, "java.exe")
    ]
    for (const file of candidates) { try { if (fs.statSync(file).isFile()) return file } catch (_) {} }
    // Some distributions nest the runtime one or two levels below the selected directory.
    const queue = [{ dir: root, depth: 0 }]; let scanned = 0
    while (queue.length && scanned < 1200) {
        const current = queue.shift(); if (current.depth >= 4) continue
        let entries = []; try { entries = fs.readdirSync(current.dir, { withFileTypes: true }) } catch (_) { continue }
        for (const entry of entries) {
            if (++scanned > 1200) break
            const full = path.join(current.dir, entry.name)
            if (entry.isDirectory() && !entry.isSymbolicLink() && ![".git", "node_modules", "lib", "legal", "include", "man"].includes(entry.name.toLowerCase())) queue.push({ dir: full, depth: current.depth + 1 })
            else if (entry.isFile() && /^java(\.exe)?$/i.test(entry.name) && path.basename(path.dirname(full)).toLowerCase() === "bin") return full
        }
    }
    return null
}
ipcMain.handle("java:get-preference", async () => {
    const javaPath = readJavaPreference()
    let exists = false
    try { exists = !!javaPath && fs.statSync(javaPath).isFile() } catch (_) {}
    return { success: true, javaPath, exists }
})
ipcMain.handle("java:choose-folder", async () => {
    try {
        const picked = await dialog.showOpenDialog(mainWindow, { title: "Java-Installationsordner auswählen", properties: ["openDirectory"] })
        if (picked.canceled || !picked.filePaths || !picked.filePaths[0]) return { success: false, cancelled: true }
        const folder = path.resolve(picked.filePaths[0])
        const javaPath = findJavaExecutableInFolder(folder)
        if (!javaPath) throw new Error("In diesem Ordner wurde keine Java-Datei gefunden. Wähle den JDK-/JRE-Ordner, der bin/java oder bin/java.exe enthält.")
        if (process.platform !== "win32") { try { fs.accessSync(javaPath, fs.constants.X_OK) } catch (_) { throw new Error("Die gefundene Java-Datei ist nicht ausführbar. Prüfe Dateiberechtigungen oder wähle eine andere Installation.") } }
        fs.writeFileSync(javaPreferenceFile(), JSON.stringify({ javaPath, selectedFolder: folder, savedAt: Date.now() }, null, 2), { mode: 0o600 })
        return { success: true, javaPath }
    } catch (err) { return { success: false, error: err.message } }
})
ipcMain.handle("java:clear-preference", async () => {
    try { fs.rmSync(javaPreferenceFile(), { force: true }); return { success: true } }
    catch (err) { return { success: false, error: err.message } }
})

function queryMinecraftServerStatus(address) {
    return new Promise((resolve, reject) => {
        const target = `https://api.mcsrvstat.us/3/${encodeURIComponent(address)}`
        const req = https.get(target, { headers: { "User-Agent": "ShadowClient/1.2 server-status" }, timeout: 5000 }, res => {
            let body = ""
            res.setEncoding("utf8")
            res.on("data", chunk => { body += chunk; if (body.length > 1_500_000) req.destroy(new Error("Server-Status-Antwort zu groß")) })
            res.on("end", () => { try { resolve(JSON.parse(body)) } catch (_) { reject(new Error("Ungültige Server-Status-Antwort")) } })
        })
        req.on("timeout", () => req.destroy(new Error("Zeitüberschreitung beim Server-Status")))
        req.on("error", reject)
    })
}
ipcMain.handle("server:status-query", async (_event, { ip } = {}) => {
    try {
        if (typeof ip !== "string" || !ip.trim() || ip.length > 255 || !/^[a-zA-Z0-9._:\-\[\]]+$/.test(ip) || ip.includes("..")) throw new Error("Ungültige Server-Adresse")
        const data = await queryMinecraftServerStatus(ip.trim())
        const icon = typeof data.icon === "string" && /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(data.icon) && data.icon.length < 1_400_000 ? data.icon : null
        const version = typeof data.version === "string" ? data.version.slice(0, 100) : (data.version && typeof data.version.name === "string" ? data.version.name.slice(0, 100) : null)
        return { success: true, online: data.online === true, version, protocol: data.protocol || null, icon, players: data.players && Number.isFinite(Number(data.players.online)) ? { online: Number(data.players.online), max: Number(data.players.max) || 0 } : null }
    } catch (err) { return { success: false, error: err.message, online: null, version: null, icon: null } }
})

ipcMain.handle("java:get-status", async (event, { mcVersion } = {}) => {
    try {
        if (!isSafeVersion(mcVersion)) throw new Error("Ungültige Minecraft-Version")
        const major = requiredJavaMajor(mcVersion)
        const ud = app.getPath("userData")
        const managedPath = getInstalledJavaPath(ud, major)
        const systemPath = await checkSystemJava(major)
        return { success: true, mcVersion, requiredMajor: major, managedPath, systemAvailable: !!systemPath, ready: !!managedPath || !!systemPath }
    } catch (err) { return { success: false, error: err.message } }
})

ipcMain.handle("java:ensure", async (event, { mcVersion } = {}) => {
    try {
        if (!isSafeVersion(mcVersion)) throw new Error("Ungültige Minecraft-Version")
        const result = await ensureJava(mcVersion, app.getPath("userData"), (message, percent) => {
            if (event.sender && !event.sender.isDestroyed()) event.sender.send("java-progress", { mcVersion, message, percent })
        })
        return { success: true, ...result }
    } catch (err) { return { success: false, error: err.message } }
})

ipcMain.handle("check-system-requirements", async () => {
    try {
        return await checkSystemRequirements()
    } catch(err) {
        console.error("[SYSTEM] Prüfung fehlgeschlagen:", err)
        return { needsFuse: false, isAppImage: false }
    }
})

ipcMain.handle("remove-account", (event, uuid) => {
    let accounts = loadAccounts()
    const acc = accounts.find(a => a.uuid === uuid)
    if(acc) clearAuthCache(acc.authKey || "ShadowClient")
    accounts = accounts.filter(a => a.uuid !== uuid)
    saveAccounts(accounts)
    return accounts.map(publicAccount)
})

function loaderOf(loader) {
    return MOD_LOADERS.includes(loader) ? loader : "fabric"
}

function profileLoaderOf(loader) {
    return ALL_TYPES.includes(loader) ? loader : "fabric"
}

const LOADER_LABELS = { fabric: "Fabric", forge: "Forge", neoforge: "NeoForge" }
// Namen in Modpack-Dateien (.mrpack)
const PACK_LOADER_KEYS = { fabric: "fabric-loader", forge: "forge", neoforge: "neoforge" }
// Unter diesen Loadern stehen passende Mods auf Modrinth
const modrinthLoaders = (loader, mcVersion) => loader === "neoforge" ? neoforge.modrinthLoaders(mcVersion) : [loader]

// Lädt die neueste passende Version eines Modrinth-Projekts für MC-Version + Loader.
// Bei Forge und NeoForge werden zusätzlich alle als "required" markierten Abhängigkeiten mitinstalliert
// (bei Fabric kommen die Basis-Mods wie Fabric API schon über das Shadow Client Paket).
async function installModrinthProject(projectId, version, loader, modsDir, depth, seen, preferRelease, withDeps, versionId) {
    if(seen.has(projectId)) return null
    seen.add(projectId)

    const params = new URLSearchParams()
    params.set("game_versions", JSON.stringify([version]))
    params.set("loaders", JSON.stringify(modrinthLoaders(loader, version)))
    const raw = await httpsGet(`https://api.modrinth.com/v2/project/${projectId}/version?${params.toString()}`)
    const versions = JSON.parse(raw)
    if(!versions || versions.length === 0) return { error: `Keine kompatible ${LOADER_LABELS[loader] || loader}-Version für MC ${version} gefunden` }

    const latest = (versionId && versions.find(v => v.id === versionId)) || (preferRelease && versions.find(v => v.version_type === "release")) || versions[0]
    const file = latest.files.find(f => f.primary) || latest.files[0]
    if(!file) return { error: "Keine Datei gefunden" }

    if(!isSafeModFilename(file.filename) || !/\.jar$/i.test(file.filename) || !isSafeModpackDownloadUrl(file.url)) return { error: "Unsichere Modrinth-Datei" }
    const destPath = path.join(modsDir, file.filename)
    const fresh = !fs.existsSync(destPath)
    if(fresh) {
        await downloadFile(file.url, destPath, file.hashes)
    }

    // Name/Icon/projectId cachen (auch für Abhängigkeiten), damit die Mod-Liste hübsch bleibt
    try {
        const metaFile = path.join(modsDir, "mods-meta.json")
        const meta = fs.existsSync(metaFile) ? JSON.parse(fs.readFileSync(metaFile, "utf8")) : {}
        let project = null
        if(!meta[file.filename] || !meta[file.filename].projectId || !meta[file.filename].name) {
            try { project = JSON.parse(await httpsGet(`https://api.modrinth.com/v2/project/${projectId}`)) } catch (_) {}
        }
        meta[file.filename] = {
            ...(meta[file.filename] || {}),
            name: (project && project.title) || (meta[file.filename] && meta[file.filename].name) || file.filename,
            iconUrl: (project && project.icon_url) || (meta[file.filename] && meta[file.filename].iconUrl) || null,
            projectId,
            versionId: latest.id || null,
            versionNumber: latest.version_number || null
        }
        fs.writeFileSync(metaFile, JSON.stringify(meta, null, 2))
    } catch(e) { console.log("[MOD] Meta-Fetch fehlgeschlagen:", e.message) }

    const installedFiles = [file.filename]
    const installed = [{ filename: file.filename, projectId, fresh }]
    if((loader !== "fabric" || withDeps) && depth < 3) {
        for(const dep of (latest.dependencies || [])) {
            if(dep.dependency_type !== "required" || !dep.project_id) continue
            // Fabric API kommt über das Shadow Client Paket
            if(withDeps && dep.project_id === FABRIC_API_ID) continue
            try {
                // Abhängigkeit schon vorhanden (z. B. Moonlight Lib durch ein anderes Mod)? Dann nichts doppelt laden.
                if(withDeps && modsDirHasProject(modsDir, dep.project_id)) continue
                const res = await installModrinthProject(dep.project_id, version, loader, modsDir, depth + 1, seen, preferRelease, withDeps)
                if(res && res.files) { installedFiles.push(...res.files); if(res.installed) installed.push(...res.installed.map(i => ({ ...i, dep: true }))) }
                else if(res && res.error) console.log(`[MOD] Abhängigkeit ${dep.project_id}: ${res.error}`)
            } catch(e) {
                console.log(`[MOD] Abhängigkeit ${dep.project_id} fehlgeschlagen:`, e.message)
            }
        }
    }
    return { files: installedFiles, installed, file }
}

const FABRIC_API_ID = "P7dR8mSH"

// Gibt es in modsDir schon eine Datei, die laut mods-meta.json zu diesem Modrinth-Projekt gehört?
function modsDirHasProject(modsDir, projectId) {
    try {
        const meta = JSON.parse(fs.readFileSync(path.join(modsDir, "mods-meta.json"), "utf8"))
        return Object.keys(meta).some(f => meta[f] && meta[f].projectId === projectId &&
            (fs.existsSync(path.join(modsDir, f)) || fs.existsSync(path.join(modsDir, f + ".disabled"))))
    } catch(e) { return false }
}

const MODRINTH_ID = /^[A-Za-z0-9_-]{2,40}$/

// Indium ist nur mit älteren Sodium-Versionen sinnvoll. Ab Minecraft 1.21 verwendet
// Sodium 0.6+ bereits die Fabric Rendering API selbst; Indium ist damit inkompatibel.
function indiumCompatibleWithPack(mcVersion) {
    const match = String(mcVersion || "").match(/^1\.(\d+)(?:\.|$)/)
    return !!match && Number(match[1]) <= 20
}

// Performance Pack (Name bleibt unverändert): installiert für jede Fabric-Version die passenden Performance-Mods.
// Reihenfolge = Installationsreihenfolge. "pattern" erkennt auch manuell abgelegte JARs (gleiches Mod nicht doppelt laden).
// Stand der Verfügbarkeit (Modrinth): siehe README-Hinweis in der Übergabe; fehlende Versionen werden zur Laufzeit übersprungen.
const PERF_PACK_REV = 7
const PERF_PACK = [
    { name: "Clumps",                  id: "Wnxd13zP", pattern: /^clumps(?:-|$)/i },
    // Fabric API ist zusätzlich Teil des festen Fabric-Basispakets. Die vorhandene Instanz-JAR
    // wird erkannt und nicht ein zweites Mal heruntergeladen.
    { name: "Fabric API",              id: "P7dR8mSH", pattern: /^fabric-api-/i },
    { name: "FerriteCore",              id: "uXXizFIs", pattern: /^ferritecore(?:-|$)/i },
    { name: "Indium",                   id: "Orvt0mRa", pattern: /^indium(?:-|$)/i },
    { name: "Iris",                     id: "YL57xq9U", pattern: /^iris(?:-|$)/i },
    { name: "Lithium",                  id: "gvQqBUqZ", pattern: /^lithium(?:-|$)/i },
    { name: "Memory Leak Fix",          id: "NRjRiSSD", pattern: /^memoryleakfix/i },
    { name: "ModernFix",                id: "nmDcB62a", pattern: /^modernfix/i },
    { name: "Sodium",                  id: "AANobbMI", pattern: /^sodium/i },
]
const PERF_IDS = new Set(PERF_PACK.map(m => m.id))
// Aus dem Pack entfernte Mods (inkl. Moonlight Lib, das nur Fast Paintings brauchte): werden bei bestehenden Instanzen aufgeräumt.
// Lithium (gvQqBUqZ) ist Teil des aktuellen Packs und darf hier nicht als entfernt geführt werden.
const PERF_REMOVED_IDS = new Set(["kCpssoSb", "z3TzcquW", "FsoeTIV0", "GiriLmaY", "LVTZtqlk", "VdINCTcD", "twkfQtEc", "AVq17PqV", "GNxdLCoP", "NNAgCjsB", "QdG47OkI", "RSeLon5O", "wnEe9KBa"])
const perfSyncing = new Map() // Profil-ID -> laufender Abgleich

function mod_matches(m, base, meta) { return m.pattern.test(base) || !!(meta[base] && meta[base].projectId === m.id) }

function readModsMeta(modsDir) {
    try { return JSON.parse(fs.readFileSync(path.join(modsDir, "mods-meta.json"), "utf8")) } catch(e) { return {} }
}

// Räumt Duplikate auf, bevor etwas installiert wird:
//  - doppelte Einträge in performance-pack.json
//  - mehrere vom Pack installierte JARs desselben Mods (alte Version bleibt liegen) -> nur die neueste bleibt
//  - Pack-JAR, obwohl der Nutzer dasselbe Mod selbst installiert hat -> Pack-JAR wird entfernt, die Nutzer-Datei gewinnt
// Selbst installierte Mods werden nie gelöscht. Gibt die bereinigte Liste zurück.
function dedupePerfPack(ud, profile, modsDir, list) {
    const meta = readModsMeta(modsDir)
    let metaChanged = false
    const exists = f => fs.existsSync(path.join(modsDir, f)) || fs.existsSync(path.join(modsDir, f + ".disabled"))
    const mtime = f => { try { return fs.statSync(path.join(modsDir, fs.existsSync(path.join(modsDir, f)) ? f : f + ".disabled")).mtimeMs } catch(e) { return 0 } }
    const removeFile = f => {
        for(const suffix of ["", ".disabled"]) { try { fs.unlinkSync(path.join(modsDir, f + suffix)) } catch(e) {} }
        if(meta[f]) { delete meta[f]; metaChanged = true }
    }
    // gleiche Datei doppelt gelistet
    const seenFiles = new Set()
    list = list.filter(e => e && e.filename && exists(e.filename) && !seenFiles.has(e.filename) && seenFiles.add(e.filename))

    // entfernte Pack-Mods samt Abhängigkeiten löschen (nur Dateien, die das Pack selbst installiert hat)
    for(const e of list) { if(PERF_REMOVED_IDS.has(e.projectId)) removeFile(e.filename) }
    list = list.filter(e => !PERF_REMOVED_IDS.has(e.projectId))

    const ownedNames = new Set(list.map(e => e.filename))
    const allJars = fs.readdirSync(modsDir).filter(f => /\.jar(\.disabled)?$/i.test(f)).map(f => f.replace(/\.disabled$/i, ""))
    for(const mod of PERF_PACK) {
        const matches = [...new Set(allJars)].filter(f => (meta[f] && meta[f].projectId === mod.id) || mod.pattern.test(f))
        const owned = matches.filter(f => ownedNames.has(f))
        const foreign = matches.filter(f => !ownedNames.has(f))
        if(foreign.length) {
            // Nutzer-Version hat Vorrang
            owned.forEach(removeFile)
            list = list.filter(e => !owned.includes(e.filename))
        } else if(owned.length > 1) {
            owned.sort((a, b) => mtime(b) - mtime(a))
            owned.slice(1).forEach(removeFile)
            list = list.filter(e => !owned.slice(1).includes(e.filename))
        }
    }
    if(metaChanged) { try { fs.writeFileSync(path.join(modsDir, "mods-meta.json"), JSON.stringify(meta, null, 2)) } catch(e) {} }
    return list
}

// Bis Rev 6 standen bei Iris und Indium die IDs von Mod Menu und AppleSkin. Die beiden Mods bleiben, heißen aber richtig.
const PERF_MISLABELED = { mOgUt4GM: "Mod Menu", EsAfCjCV: "AppleSkin" }

function readFabricMeta(file) {
    try {
        const AdmZip = require("adm-zip")
        // Manche Mods haben echte Zeilenumbrüche in Texten, das mag JSON.parse nicht
        return JSON.parse(new AdmZip(file).readAsText("fabric.mod.json").replace(/[\r\n\t]+/g, " "))
    } catch(e) { return null }
}

// Versteht die Versionsangaben aus fabric.mod.json: "*", "0.5.x", "0.5.11", "~0.5.11", "^1.2", ">=1.0 <2.0", Liste = eines davon
function versionMatches(version, rule) {
    if(rule == null) return true
    if(Array.isArray(rule)) return rule.some(r => versionMatches(version, r))
    const nums = v => String(v).split(/[+-]/)[0].split(".").map(n => /^\d+$/.test(n) ? Number(n) : null)
    const have = nums(version).map(n => n || 0)
    const compare = want => {
        for(let i = 0; i < Math.max(have.length, want.length); i++) {
            const d = (have[i] || 0) - (want[i] || 0)
            if(d) return d
        }
        return 0
    }
    return String(rule).trim().split(/\s+/).every(part => {
        const [, op, raw] = part.match(/^(>=|<=|>|<|=|~|\^)?(.*)$/)
        if(raw === "*" || raw === "") return true
        const want = nums(raw)
        if(op === ">=") return compare(want) >= 0
        if(op === "<=") return compare(want) <= 0
        if(op === ">") return compare(want) > 0
        if(op === "<") return compare(want) < 0
        if(op === "~") return compare(want) >= 0 && have[0] === want[0] && (have[1] || 0) === (want[1] || 0)
        if(op === "^") return compare(want) >= 0 && have[0] === want[0]
        return want.includes(null) ? want.slice(0, want.indexOf(null)).every((n, i) => (have[i] || 0) === n) : compare(want) === 0
    })
}

// Ältere Add-on-Versionen, die ihr Sodium nicht selbst nennen, aber im Spiel mit dem genannten Sodium geprüft sind.
const TESTED_ADDONS = { "1.20.5": { Iris: { id: "BvVRER1H", sodium: "0.5.8" } } }

// Sucht zu einem vorhandenen Sodium eine ältere passende Version von Iris oder Indium.
async function olderAddonIds(mod, mcVersion, sodiumVersion) {
    const known = TESTED_ADDONS[mcVersion] && TESTED_ADDONS[mcVersion][mod.name]
    if(known && String(sodiumVersion).split("+")[0] === known.sodium) return [{ id: known.id, tested: true }]
    const params = new URLSearchParams({ game_versions: JSON.stringify([mcVersion]), loaders: JSON.stringify(["fabric"]) })
    const versions = JSON.parse(await httpsGet(`https://api.modrinth.com/v2/project/${mod.id}/version?${params.toString()}`))
    return versions.filter(v => v.version_type === "release").slice(1, 6).map(v => ({ id: v.id, tested: false }))
}

// Neueste fertige Version des Add-ons und die Sodium-Version, die sie fest verlangt; null, wenn sie keine nennt.
async function pinnedSodium(mod, sodium, mcVersion) {
    const params = new URLSearchParams({ game_versions: JSON.stringify([mcVersion]), loaders: JSON.stringify(["fabric"]) })
    const versions = JSON.parse(await httpsGet(`https://api.modrinth.com/v2/project/${mod.id}/version?${params.toString()}`))
    const addon = versions.find(v => v.version_type === "release")
    const dep = addon && (addon.dependencies || []).find(d => d.project_id === sodium.id && d.dependency_type === "required" && d.version_id)
    return dep ? { addon: addon.id, sodium: dep.version_id } : null
}

// Iris und Indium starten nur mit dem passenden Sodium, sonst bricht Fabric den Start ab. Passt es nicht, wird Sodium
// aktualisiert; hilft das nicht, wird eine ältere Version des Add-ons gesucht, sonst bleibt es weg. Selbst installierte Dateien werden nie angefasst.
async function matchSodiumAddons(profile, modsDir, list, result, newMissing) {
    const sodium = PERF_PACK.find(m => m.name === "Sodium")
    const jarOf = mod => {
        const meta = readModsMeta(modsDir)
        return fs.readdirSync(modsDir).find(f => /\.jar$/i.test(f) && mod_matches(mod, f, meta))
    }
    const owned = f => list.some(e => e.filename === f)
    const drop = f => {
        const meta = readModsMeta(modsDir)
        try { fs.unlinkSync(path.join(modsDir, f)) } catch(e) {}
        if(meta[f]) { delete meta[f]; try { fs.writeFileSync(path.join(modsDir, "mods-meta.json"), JSON.stringify(meta, null, 2)) } catch(e) {} }
        list = list.filter(e => e.filename !== f)
    }
    const fits = mod => {
        const addonJar = jarOf(mod), sodiumJar = jarOf(sodium)
        if(!addonJar) return true
        if(!sodiumJar) return false
        const a = readFabricMeta(path.join(modsDir, addonJar)), s = readFabricMeta(path.join(modsDir, sodiumJar))
        if(!a || !s) return true
        const broken = s.breaks && s.breaks[a.id]
        return versionMatches(s.version, a.depends && a.depends.sodium) && !(broken && versionMatches(a.version, broken))
    }

    for(const name of ["Iris", "Indium"]) {
        const mod = PERF_PACK.find(m => m.name === name)
        const jar = jarOf(mod)
        if(!jar || !owned(jar) || fits(mod)) continue
        const old = jarOf(sodium)
        if(old && owned(old)) {
            try {
                const res = await installModrinthProject(sodium.id, profile.mcVersion, "fabric", modsDir, 0, new Set(), true, true)
                if(res && res.file && res.file.filename !== old) {
                    drop(old)
                    list.push({ filename: res.file.filename, displayName: sodium.name, projectId: sodium.id })
                }
            } catch(e) { console.log("[PERF] Sodium-Update fehlgeschlagen:", e.message) }
        }
        if(!fits(mod) && jarOf(sodium)) {
            const s = readFabricMeta(path.join(modsDir, jarOf(sodium)))
            try {
                for(const older of await olderAddonIds(mod, profile.mcVersion, s && s.version)) {
                    const res = await installModrinthProject(mod.id, profile.mcVersion, "fabric", modsDir, 0, new Set(), true, false, older.id)
                    const file = res && res.file && res.file.filename
                    if(!file || file === jar) continue
                    const a = readFabricMeta(path.join(modsDir, file))
                    if(jarOf(mod) && list.some(e => e.filename === jar)) drop(jar)
                    if(a && (older.tested || (a.depends && a.depends.sodium)) && fits(mod)) {
                        list.push({ filename: file, displayName: mod.name, projectId: mod.id })
                        break
                    }
                    drop(file)
                }
            } catch(e) { console.log(`[PERF] Ältere ${name}-Version nicht ladbar:`, e.message) }
        }
        // Letzter Versuch: genau das Sodium, das das Add-on bei Modrinth selbst als Voraussetzung nennt (z. B. Iris auf 1.21.2)
        const current = jarOf(sodium)
        if((!jarOf(mod) || !fits(mod)) && (!current || owned(current))) {
            try {
                const wanted = await pinnedSodium(mod, sodium, profile.mcVersion)
                if(wanted) {
                    const s = await installModrinthProject(sodium.id, profile.mcVersion, "fabric", modsDir, 0, new Set(), true, false, wanted.sodium)
                    const a = await installModrinthProject(mod.id, profile.mcVersion, "fabric", modsDir, 0, new Set(), true, false, wanted.addon)
                    if(s && s.file && a && a.file) {
                        if(current && current !== s.file.filename) drop(current)
                        for(const [m, r] of [[sodium, s], [mod, a]])
                            if(!owned(r.file.filename)) list.push({ filename: r.file.filename, displayName: m.name, projectId: m.id })
                    }
                }
            } catch(e) { console.log(`[PERF] Passendes Sodium für ${name} nicht ladbar:`, e.message) }
        }
        if(!jarOf(mod) || !fits(mod)) {
            console.log(`[PERF] ${name} passt nicht zum vorhandenen Sodium und wird ausgelassen`)
            if(jarOf(mod)) drop(jarOf(mod))
            result.missing.push(name)
            newMissing.push(name)
        }
    }
    return list
}

// Stellt sicher, dass das Performance Pack zum Profil passt:
//  - aus  -> Pack-Dateien werden entfernt
//  - an   -> fehlende Mods werden für die MC-Version des Profils geladen (vorhandene bleiben, kein Re-Download)
// Hat der Nutzer ein Mod selbst installiert, wird nichts doppelt geladen.
// Für Mods ohne passende Version wird das Ergebnis pro Instanz zwischengespeichert (7 Tage), damit der Start nicht
// bei jedem Mal erneut Modrinth abfragt.
// Gibt { missing: [Namen ohne passende Version], error } zurück; wirft nie.
function syncPerformancePack(ud, profile, onStatus) {
    if(!perfSyncing.has(profile.id)) {
        perfSyncing.set(profile.id, runPerformancePackSync(ud, profile, onStatus).finally(() => perfSyncing.delete(profile.id)))
    }
    return perfSyncing.get(profile.id)
}

// Zustand des Mods-Ordners: Ist er seit dem letzten Abgleich gleich geblieben, gibt es nichts zu tun.
function perfPackState(ud, profile) {
    try { return [profile.mcVersion, PERF_PACK_REV, ...fs.readdirSync(profileManager.instanceModsDir(ud, profile.id)).filter(f => /\.jar(\.disabled)?$/i.test(f)).sort()].join("|") } catch(e) { return null }
}
// "fertig": sofort starten. "alt": auch, aber nach dem Spielen im Hintergrund nach neuen Mods sehen. null: jetzt abgleichen.
function perfPackReady(ud, profile) {
    const last = profileManager.getPerfMissing(ud, profile.id)
    if(!last || !last.state || last.state !== perfPackState(ud, profile)) return null
    const age = Date.now() - last.at
    // Zuletzt ohne Internet: gleich wieder versuchen, nur nicht bei zwei Starts direkt hintereinander.
    if(last.failed) return age < 2 * 60 * 1000 && profileManager.getPerfPack(ud, profile.id).length ? "fertig" : null
    return age < 7 * 24 * 3600 * 1000 ? "fertig" : "alt"
}

async function runPerformancePackSync(ud, profile, onStatus) {
    const result = { missing: [], error: null }
    if(profile.loader !== "fabric") return result
    try {
        if(!profileManager.isPerfPackEnabled(profile)) {
            profileManager.removePerfPackFiles(ud, profile.id)
            return result
        }
        const modsDir = profileManager.instanceModsDir(ud, profile.id)
        fs.mkdirSync(modsDir, { recursive: true })
        let list = profileManager.getPerfPack(ud, profile.id)
        list = dedupePerfPack(ud, profile, modsDir, list)
        for(const e of list) { if(PERF_MISLABELED[e.projectId]) e.displayName = PERF_MISLABELED[e.projectId] }
        const files = () => fs.readdirSync(modsDir).filter(f => /\.jar(\.disabled)?$/i.test(f))

        const cache = profileManager.getPerfMissing(ud, profile.id)
        const cacheValid = cache && !cache.failed && cache.mc === profile.mcVersion && cache.rev === PERF_PACK_REV && (Date.now() - cache.at) < 7 * 24 * 3600 * 1000
        const knownMissing = new Set(cacheValid ? cache.names : [])
        const newMissing = []

        for(const mod of PERF_PACK) {
            // Auf neueren Minecraft-Versionen eine vom Pack installierte Indium-JAR entfernen,
            // statt Sodium 0.6+ mit dem inkompatiblen Add-on zusammen zu starten.
            if(mod.id === "Orvt0mRa" && !indiumCompatibleWithPack(profile.mcVersion)) {
                const ownedIndium = list.filter(e => e && e.filename && (e.projectId === mod.id || mod.pattern.test(e.filename)))
                const meta = readModsMeta(modsDir)
                let metaChanged = false
                for(const entry of ownedIndium) {
                    for(const suffix of ["", ".disabled"]) { try { fs.unlinkSync(path.join(modsDir, entry.filename + suffix)) } catch(e) {} }
                    if(meta[entry.filename]) { delete meta[entry.filename]; metaChanged = true }
                }
                if(metaChanged) { try { fs.writeFileSync(path.join(modsDir, "mods-meta.json"), JSON.stringify(meta, null, 2)) } catch(e) {} }
                if(ownedIndium.length) list = list.filter(e => !ownedIndium.includes(e))
                result.missing.push(mod.name)
                newMissing.push(mod.name)
                console.log(`[PERF] Indium übersprungen: mit Sodium 0.6+ für MC ${profile.mcVersion} inkompatibel`)
                continue
            }
            const meta = readModsMeta(modsDir)
            const present = files().some(f => { const b = f.replace(/\.disabled$/i, ""); return mod.pattern.test(b) || (meta[b] && meta[b].projectId === mod.id) })
            if(present) continue
            if(knownMissing.has(mod.name)) { result.missing.push(mod.name); newMissing.push(mod.name); continue }
            if(onStatus) onStatus(`Installiere ${mod.name} für MC ${profile.mcVersion}...`)
            try {
                const res = await installModrinthProject(mod.id, profile.mcVersion, "fabric", modsDir, 0, new Set(), true, true)
                if(!res || res.error) {
                    console.log(`[PERF] ${mod.name}: ${(res && res.error) || "nicht verfügbar"}`)
                    result.missing.push(mod.name)
                    newMissing.push(mod.name)
                    continue
                }
                for(const inst of (res.installed || [])) {
                    if(list.some(e => e.filename === inst.filename)) continue
                    // Abhängigkeiten nur eintragen, wenn das Pack sie neu geladen hat (nie Dateien des Nutzers übernehmen)
                    if(inst.dep && !inst.fresh) continue
                    list.push({ filename: inst.filename, displayName: inst.dep ? (readModsMeta(modsDir)[inst.filename] || {}).name || inst.filename : mod.name, projectId: inst.projectId, ...(inst.dep ? { dep: true } : {}) })
                }
                console.log(`[PERF] ${mod.name} installiert (${res.file.filename}) für MC ${profile.mcVersion}`)
            } catch(e) {
                console.error(`[PERF] ${mod.name} fehlgeschlagen:`, e.message)
                result.error = e.message
            }
        }
        list = await matchSodiumAddons(profile, modsDir, list, result, newMissing)
        profileManager.setPerfPack(ud, profile.id, list)
        // Nur echte "gibt es nicht"-Ergebnisse cachen, keine Netzwerkfehler
        profileManager.setPerfMissing(ud, profile.id, { mc: profile.mcVersion, rev: PERF_PACK_REV, at: Date.now(), names: result.error ? [] : newMissing, failed: !!result.error, state: perfPackState(ud, profile) })
    } catch(e) {
        console.error("[PERF] Sync fehlgeschlagen:", e.message)
        result.error = e.message
    }
    return result
}

// Profil -> (Version, Loader, gemeinsamer Speicher). Jedes Profil hat eine eigene Instanz (Spielordner).
function profileContext(profileId) {
    const ud = app.getPath("userData")
    const profile = profileManager.getProfile(ud, requireId(profileId, "Profil-ID"))
    if(!isSafeVersion(profile.mcVersion)) throw new Error("Ungültige Version im Profil")
    const loader = profileLoaderOf(profile.loader)
    ensureVersionFolders(profile.mcVersion)
    const storeRoot = getVersionRoot(profile.mcVersion, loader)
    profileManager.ensureInstance(ud, profile, storeRoot)
    return { ud, profile, loader, storeRoot }
}


// ---------------------------------------------------------------------------
// Modpack Import/Export (.mrpack) – Profile werden niemals überschrieben.
// Archiveinträge werden einzeln und mit Pfadprüfung geschrieben (kein blindes ZIP-Extract).
// ---------------------------------------------------------------------------
const OBSOLETE_SHADOW_PACK_FILES = new Set([
    "shadowclient-1.0.0.jar",
    "shadow-client-mod-1.0.0.jar",
    "shadowclient-1.0.-fixed.jar"
])

function isObsoleteShadowPackFile(filename) {
    return OBSOLETE_SHADOW_PACK_FILES.has(path.basename(String(filename || "")).replace(/\.disabled$/i, "").toLowerCase())
}

function safeModpackRelativePath(raw) {
    if (typeof raw !== "string" || !raw || raw.includes("\0")) throw new Error("Ungültiger Dateipfad im Modpack")
    const normalized = raw.replace(/\\/g, "/")
    if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) throw new Error("Absoluter Pfad im Modpack wurde blockiert")
    const parts = normalized.split("/").filter(part => part && part !== ".")
    if (!parts.length || parts.some(part => part === "..")) throw new Error("Unsicherer Pfad im Modpack")
    const rel = parts.join(path.sep)
    // Compare the canonicalized path: a prefix such as ./ must not bypass protected paths.
    const lower = parts.join("/").toLowerCase()
    if ([".instance.json", "profile.json", "accounts.json", "required-mods.json", "performance-pack.json", "performance-pack-missing.json", "mods/mods-meta.json"].includes(lower)) {
        throw new Error("Das Modpack versucht eine geschützte Launcher-Datei zu überschreiben")
    }
    if (parts[0].startsWith(".") && ![".config"].includes(parts[0])) throw new Error("Versteckte Launcher-Datei im Modpack wurde blockiert")
    return rel
}

function isSafeModpackDownloadUrl(raw) {
    try {
        const u = new URL(String(raw || ""))
        if (u.protocol !== "https:" || u.username || u.password) return false
        const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "")
        if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return false
        const ipVersion = require("net").isIP(host)
        if (ipVersion === 4) {
            const octets = host.split(".").map(Number)
            const [a, b] = octets
            if (a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) ||
                (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
                (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19))) return false
        } else if (ipVersion === 6) {
            const normalized = host.toLowerCase()
            if (normalized === "::" || normalized === "::1" || normalized.startsWith("fc") ||
                normalized.startsWith("fd") || normalized.startsWith("fe8") || normalized.startsWith("fe9") ||
                normalized.startsWith("fea") || normalized.startsWith("feb") || normalized.startsWith("::ffff:")) return false
        }
        return true
    } catch (_) { return false }
}

function getLimitedHttpsBuffer(rawUrl, maxBytes = 250 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
        const request = (url, hops) => {
            if (hops > 8) return reject(new Error("Zu viele Weiterleitungen beim Modpack-Download"))
            if (!isSafeModpackDownloadUrl(url)) return reject(new Error("Unsichere Download-URL im Modpack"))
            const req = https.get(url, { headers: { "User-Agent": "ShadowClient/1.6 (Modpack Import)" } }, res => {
                if (REDIRECT_CODES.includes(res.statusCode) && res.headers.location) {
                    res.resume()
                    return request(resolveRedirect(url, res.headers.location), hops + 1)
                }
                if (res.statusCode !== 200) {
                    res.resume()
                    return reject(new Error(`Modpack-Datei konnte nicht geladen werden (HTTP ${res.statusCode})`))
                }
                const chunks = []
                let total = 0
                res.on("data", chunk => {
                    total += chunk.length
                    if (total > maxBytes) {
                        req.destroy(new Error(`Modpack-Datei ist größer als das sichere Importlimit (${Math.floor(maxBytes / 1024 / 1024)} MB pro Datei).`))
                        return
                    }
                    chunks.push(chunk)
                })
                res.on("end", () => resolve(Buffer.concat(chunks)))
                res.on("error", reject)
            })
            req.setTimeout(45000, () => req.destroy(new Error("Zeitüberschreitung beim Modpack-Download")))
            req.on("error", reject)
        }
        request(rawUrl, 0)
    })
}

function hashBuffer(buffer, algorithm) {
    return require("crypto").createHash(algorithm).update(buffer).digest("hex")
}

function verifyModpackHashes(buffer, hashes) {
    if (!hashes || typeof hashes !== "object") return true
    if (hashes.sha512 && hashBuffer(buffer, "sha512").toLowerCase() !== String(hashes.sha512).toLowerCase()) return false
    if (hashes.sha1 && hashBuffer(buffer, "sha1").toLowerCase() !== String(hashes.sha1).toLowerCase()) return false
    return true
}

function isInsideResolved(baseDir, targetPath) {
    const rel = path.relative(path.resolve(baseDir), path.resolve(targetPath))
    return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel)
}

function archiveEntries(zip) {
    const entries = zip.getEntries()
    if (entries.length > 10000) throw new Error("Das Modpack enthält zu viele Archiveinträge (Limit: 10.000).")
    let total = 0
    for (const entry of entries) {
        if (entry.isDirectory) continue
        const size = Number(entry.header && entry.header.size || 0)
        if (size > 250 * 1024 * 1024) throw new Error("Eine Datei im Modpack überschreitet 250 MB.")
        total += size
        if (total > 1024 * 1024 * 1024) throw new Error("Das entpackte Modpack überschreitet das sichere Importlimit von 1 GB.")
    }
    return entries
}

async function resolveLoaderVersionForPack(mcVersion, loader) {
    try {
        if (loader === "fabric") {
            const list = JSON.parse(await httpsGet(`https://meta.fabricmc.net/v2/versions/loader/${encodeURIComponent(mcVersion)}`))
            return list && list[0] && list[0].loader && list[0].loader.version || null
        }
        if (loader === "forge") {
            const data = JSON.parse(await httpsGet("https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json"))
            const promotions = data.promos || {}
            const value = promotions[`${mcVersion}-recommended`] || promotions[`${mcVersion}-latest`]
            return value || null
        }
        if (loader === "neoforge") {
            const found = neoforge.find(getVersionRoot(mcVersion, loader), mcVersion)
            if (found) return found.loaderVersion
            const v = (await neoforge.latest()).get(mcVersion)
            return v ? v.version : null
        }
    } catch (e) { console.warn("[MODPACK] Loader-Version konnte nicht abgefragt werden:", e.message) }
    return null
}

async function importModpackArchive(archivePath, fallback = {}) {
    const AdmZip = require("adm-zip")
    const zip = new AdmZip(archivePath)
    const entries = archiveEntries(zip)
    const byName = new Map(entries.map(entry => [entry.entryName.replace(/\\/g, "/"), entry]))
    const manifestEntry = byName.get("modrinth.index.json")
    if (!manifestEntry) throw new Error("Diese Datei enthält kein Modrinth-Modpack (modrinth.index.json fehlt). Unterstützt werden .mrpack-Dateien und passende Modpack-ZIPs.")

    let manifest
    try { manifest = JSON.parse(manifestEntry.getData().toString("utf8")) } catch (_) { throw new Error("Die Modpack-Metadaten sind beschädigt.") }
    if (manifest.formatVersion !== 1 || manifest.game !== "minecraft" || !manifest.dependencies || !isSafeVersion(String(manifest.dependencies.minecraft || ""))) {
        throw new Error("Das Modpack verwendet ein nicht unterstütztes oder ungültiges Format.")
    }
    const deps = manifest.dependencies
    const summaryLoader = /(?:^|[·| ])(fabric|forge|neoforge)(?:$|[·| ])/i.exec(String(manifest.summary || ""))
    let loader = deps["fabric-loader"] ? "fabric" : deps.neoforge ? "neoforge" : (deps.forge ? "forge" : (MOD_LOADERS.includes(fallback.loader) ? fallback.loader : (summaryLoader ? summaryLoader[1].toLowerCase() : "fabric")))
    if (deps["quilt-loader"] || deps.quilt) throw new Error("Dieses Modpack verwendet Quilt. Der Launcher unterstützt Fabric, Forge und NeoForge.")
    const mcVersion = String(deps.minecraft)
    const requestedName = String((fallback.forceName && fallback.name) || manifest.name || fallback.name || "Importiertes Modpack").replace(/[\\/:*?"<>|]/g, "-").trim().slice(0, 40) || "Importiertes Modpack"
    const loaderVersion = String(deps[PACK_LOADER_KEYS[loader]] || "")
    const ud = app.getPath("userData")
    let created = null
    try {
        ensureVersionFolders(mcVersion)
        created = profileManager.createProfile(ud, requestedName, mcVersion, loader)
        const profileFile = path.join(ud, "global-profiles", created.id, "profile.json")
        if (loaderVersion && fs.existsSync(profileFile)) {
            const profileMeta = JSON.parse(fs.readFileSync(profileFile, "utf8"))
            profileMeta.loaderVersion = loaderVersion
            fs.writeFileSync(profileFile, JSON.stringify(profileMeta, null, 2))
        }
        const instance = profileManager.instanceDir(ud, created.id)
        const writeRelative = (relative, data) => {
            const rel = safeModpackRelativePath(relative)
            const dest = path.resolve(instance, rel)
            if (!isInsideResolved(instance, dest)) throw new Error("Unsicherer Dateipfad im Modpack")
            fs.mkdirSync(path.dirname(dest), { recursive: true })
            fs.writeFileSync(dest, data)
        }

        // Overrides werden zuerst geschrieben; indizierte, geprüfte Mod-Dateien ersetzen sie danach.
        for (const entry of entries) {
            if (entry.isDirectory) continue
            const name = entry.entryName.replace(/\\/g, "/")
            let relative = null
            if (name.startsWith("overrides/")) relative = name.slice("overrides/".length)
            else if (name.startsWith("client-overrides/")) relative = name.slice("client-overrides/".length)
            if (!relative) continue
            const safeRelative = safeModpackRelativePath(relative)
            if (/^mods\//i.test(safeRelative) && isObsoleteShadowPackFile(path.basename(safeRelative))) continue
            writeRelative(safeRelative, entry.getData())
        }

        const manifestFiles = Array.isArray(manifest.files) ? manifest.files : []
        if (manifestFiles.length > 3000) throw new Error("Das Modpack enthält zu viele Downloads (Limit: 3.000 Dateien).")
        let downloaded = 0
        let totalDownloadedBytes = 0
        const manifestPaths = new Set()
        // Erst alle Einträge prüfen (bevor etwas geladen wird), dann mit sechs Verbindungen herunterladen.
        const jobs = []
        for (const file of manifestFiles) {
            if (!file || (file.env && file.env.client === "unsupported")) continue
            const relative = safeModpackRelativePath(file.path)
            const canonicalPath = relative.replace(/\\/g, "/").toLowerCase()
            if (manifestPaths.has(canonicalPath)) throw new Error(`Doppelter Dateipfad im Modpack: ${path.basename(relative)}`)
            manifestPaths.add(canonicalPath)
            if (!file.hashes || (!file.hashes.sha1 && !file.hashes.sha512)) throw new Error(`Für ${path.basename(relative)} fehlen Prüfsummen; Import wurde aus Sicherheitsgründen abgebrochen.`)
            if (/^mods[\\/]/i.test(relative) && isObsoleteShadowPackFile(path.basename(relative))) continue
            if (file.fileSize && Number(file.fileSize) > 250 * 1024 * 1024) throw new Error(`Datei ist zu groß: ${path.basename(relative)}`)
            const urls = Array.isArray(file.downloads) ? file.downloads.filter(isSafeModpackDownloadUrl) : []
            if (!urls.length) throw new Error(`Keine sichere Download-URL für ${path.basename(relative)} vorhanden.`)
            jobs.push({ file, relative, urls })
        }
        const metaFile = path.join(instance, "mods", "mods-meta.json")
        let modsMeta = {}
        try { modsMeta = JSON.parse(fs.readFileSync(metaFile, "utf8")) } catch (_) {}
        let nextJob = 0, aborted = false
        const worker = async () => {
            while (!aborted && nextJob < jobs.length) {
                const { file, relative, urls } = jobs[nextJob++]
                let buffer = null
                let lastError = null
                for (const url of urls.slice(0, 3)) {
                    try {
                        buffer = await getLimitedHttpsBuffer(url)
                        if (!verifyModpackHashes(buffer, file.hashes)) throw new Error(`Hash-Prüfung fehlgeschlagen: ${path.basename(relative)}`)
                        if (file.fileSize && buffer.length !== Number(file.fileSize)) throw new Error(`Dateigröße stimmt nicht: ${path.basename(relative)}`)
                        break
                    } catch (e) { lastError = e; buffer = null }
                }
                if (aborted) return
                if (!buffer) throw lastError || new Error(`Download fehlgeschlagen: ${path.basename(relative)}`)
                totalDownloadedBytes += buffer.length
                if (totalDownloadedBytes > 1024 * 1024 * 1024) throw new Error("Die heruntergeladenen Modpack-Dateien überschreiten das sichere Gesamtlimit von 1 GB.")
                writeRelative(relative, buffer)
                if (/^mods[\\/].+\.jar$/i.test(relative)) {
                    const baseName = path.basename(relative)
                    if (!modsMeta[baseName]) {
                        const match = urls[0].match(/\/data\/([A-Za-z0-9_-]{2,40})\/versions\//)
                        const projectId = match && MODRINTH_ID.test(match[1]) ? match[1] : null
                        modsMeta[baseName] = { name: baseName.replace(/\.jar$/i, ""), importedFromModrinth: true, ...(projectId ? { projectId } : {}) }
                    }
                }
                downloaded++
            }
        }
        // Bei einem Fehler auf alle laufenden Downloads warten, bevor das unfertige Profil gelöscht wird.
        const results = await Promise.allSettled(Array.from({ length: 6 }, () => worker().catch(e => { aborted = true; throw e })))
        const failed = results.find(r => r.status === "rejected")
        if (failed) throw failed.reason
        if (Object.keys(modsMeta).length) {
            fs.mkdirSync(path.dirname(metaFile), { recursive: true })
            fs.writeFileSync(metaFile, JSON.stringify(modsMeta, null, 2))
        }
        created.loader = loader
        created.mcVersion = mcVersion
        profileManager.setActiveProfileId(ud, created.id)
        return { success: true, profile: { ...created, loaderVersion }, downloaded, name: requestedName }
    } catch (err) {
        if (created) {
            try {
                const profiles = profileManager.listProfiles(ud, mcVersion)
                if (profiles.length > 1) profileManager.deleteProfile(ud, created.id, mcVersion)
            } catch (_) {}
        }
        throw err
    }
}

async function importProfileZipArchive(archivePath) {
    const AdmZip = require("adm-zip")
    const zip = new AdmZip(archivePath)
    const entries = archiveEntries(zip)
    const byName = new Map(entries.map(entry => [entry.entryName.replace(/\\/g, "/"), entry]))
    const metaEntry = byName.get("shadow-client-profile.json")
    if (!metaEntry) {
        if (byName.has("modrinth.index.json")) return importModpackArchive(archivePath, {})
        throw new Error("Diese ZIP ist kein Shadow-Profil-Export. Wähle einen Shadow-ZIP-Export oder Modrinth .mrpack.")
    }
    let meta
    try { meta = JSON.parse(metaEntry.getData().toString("utf8")) } catch (_) { throw new Error("Die Profil-Metadaten in der ZIP sind beschädigt.") }
    if (meta.formatVersion !== 1 || meta.game !== "minecraft" || !isSafeVersion(String(meta.mcVersion || ""))) throw new Error("Das Profil-ZIP verwendet ein ungültiges oder nicht unterstütztes Format.")
    const loader = profileLoaderOf(meta.loader)
    const name = String(meta.name || "Importiertes Profil").replace(/[\\/:*?"<>|]/g, "-").trim().slice(0, 40) || "Importiertes Profil"
    const ud = app.getPath("userData")
    let created = null
    try {
        ensureVersionFolders(meta.mcVersion)
        created = profileManager.createProfile(ud, name, meta.mcVersion, loader)
        const profileFile = path.join(ud, "global-profiles", created.id, "profile.json")
        const profileMeta = { ...created, loaderVersion: typeof meta.loaderVersion === "string" ? meta.loaderVersion : undefined }
        fs.writeFileSync(profileFile, JSON.stringify(profileMeta, null, 2))
        const instance = profileManager.instanceDir(ud, created.id)
        for (const entry of entries) {
            if (entry.isDirectory) continue
            const raw = entry.entryName.replace(/\\/g, "/")
            if (raw === "shadow-client-profile.json") continue
            if (raw === "" || raw.startsWith("/") || /^[a-zA-Z]:/.test(raw) || raw.includes("\0")) throw new Error("Unsicherer Pfad im Profil-ZIP")
            const parts = raw.split("/").filter(part => part && part !== ".")
            if (!parts.length || parts.some(part => part === "..")) throw new Error("Unsicherer Pfad im Profil-ZIP")
            const canonical = parts.join("/").toLowerCase()
            if (["accounts.json", "global-profiles", "active-profile.txt", "profile.json"].includes(canonical)) throw new Error("Das Archiv versucht, Launcher-Kontodaten zu überschreiben.")
            const dest = path.resolve(instance, ...parts)
            if (!isInsideResolved(instance, dest)) throw new Error("Unsicherer Pfad im Profil-ZIP")
            fs.mkdirSync(path.dirname(dest), { recursive: true })
            fs.writeFileSync(dest, entry.getData())
        }
        profileManager.setActiveProfileId(ud, created.id)
        return { success: true, profile: profileManager.getProfile(ud, created.id), downloaded: entries.length }
    } catch (err) {
        if (created) {
            try { fs.rmSync(profileManager.profileDir ? profileManager.profileDir(ud, created.id) : path.join(ud, "global-profiles", created.id), { recursive: true, force: true }) } catch (_) {}
            try { profileManager.removeInstance(ud, created.id) } catch (_) {}
        }
        throw err
    }
}

ipcMain.handle("import-modpack", async (event, fallback = {}) => {
    try {
        const format = fallback && fallback.format === "zip" ? "zip" : "mrpack"
        const picked = await dialog.showOpenDialog(mainWindow, {
            title: format === "zip" ? "Shadow-Profil-ZIP importieren" : "Modrinth-Modpack importieren",
            properties: ["openFile"],
            filters: [{ name: format === "zip" ? "Shadow Profile ZIP" : "Modrinth Modpack", extensions: format === "zip" ? ["zip"] : ["mrpack"] }]
        })
        if (picked.canceled || !picked.filePaths || !picked.filePaths[0]) return { success: false, cancelled: true }
        const result = format === "zip" ? await importProfileZipArchive(picked.filePaths[0]) : await importModpackArchive(picked.filePaths[0], fallback)
        return result
    } catch (err) {
        console.error("[MODPACK] Import fehlgeschlagen:", err)
        return { success: false, error: err.message }
    }
})

const CURATED_MODPACKS = Object.freeze({
    "lightning": {
        name: "Lightning",
        url: "https://www.dropbox.com/scl/fi/e1q11fmxy6zsre4al6bkh/Lightning.mrpack?rlkey=p1k48mh3rih5sqvp0z6p0tnym&st=m03o404m&dl=1"
    },
    "minecraft-premium": {
        name: "Minecraft Premium",
        url: "https://www.dropbox.com/scl/fi/xe1h6m2upvwzmltdebtg8/Mincraft-Premium.mrpack?rlkey=90dtra1amyasnt6meq9irkyxx&st=8kwcaijx&dl=1"
    }
});

// Feste, vom Launcher gepflegte Modpack-Auswahl. Der Renderer darf keine beliebigen URLs
// übergeben; die MRPACK-Dateien werden beim Klick geladen und durch denselben sicheren
// Importer wie lokale Modrinth-Packs verarbeitet.
ipcMain.handle("install-curated-modpack", async (event, { packId } = {}) => {
    let tempDir = null;
    try {
        if (typeof packId !== "string" || !Object.prototype.hasOwnProperty.call(CURATED_MODPACKS, packId)) {
            throw new Error("Unbekanntes Shadow-Modpack.");
        }
        const pack = CURATED_MODPACKS[packId];
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "shadow-curated-pack-"));
        const tempPack = path.join(tempDir, "curated.mrpack");
        const buffer = await getLimitedHttpsBuffer(pack.url, 300 * 1024 * 1024);
        fs.writeFileSync(tempPack, buffer);

        const result = await importModpackArchive(tempPack, { name: pack.name, forceName: true });
        if (!result || !result.success || !result.profile || !result.profile.id) return result;

        // Quelle des Profils markieren, damit der Launcher die Herkunft später erkennen kann.
        const profileFile = path.join(app.getPath("userData"), "global-profiles", result.profile.id, "profile.json");
        try {
            const metadata = JSON.parse(fs.readFileSync(profileFile, "utf8"));
            metadata.curatedPackId = packId;
            fs.writeFileSync(profileFile, JSON.stringify(metadata, null, 2));
        } catch (metadataError) {
            console.warn("[MODPACK] Curated-Pack-Metadaten konnten nicht gespeichert werden:", metadataError.message);
        }
        result.profile.curatedPackId = packId;
        return result;
    } catch (err) {
        console.error("[MODPACK] Curated-Pack-Installation fehlgeschlagen:", err);
        return { success: false, error: err.message || "Modpack-Installation fehlgeschlagen" };
    } finally {
        if (tempDir) {
            try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (_) {}
        }
    }
});

ipcMain.handle("install-modpack-modrinth", async (event, { projectId, preferredVersion, preferredLoader } = {}) => {
    let tempDir = null
    try {
        if (typeof projectId !== "string" || !MODRINTH_ID.test(projectId)) throw new Error("Ungültige Modrinth-Projekt-ID")
        const version = isSafeVersion(preferredVersion) ? preferredVersion : null
        const loader = loaderOf(preferredLoader)
        const params = new URLSearchParams()
        if (version) params.set("game_versions", JSON.stringify([version]))
        params.set("loaders", JSON.stringify([loader]))
        const versions = JSON.parse(await httpsGet(`https://api.modrinth.com/v2/project/${projectId}/version?${params.toString()}`))
        const compatible = (Array.isArray(versions) ? versions : []).find(v =>
            (!version || (v.game_versions || []).includes(version)) &&
            (v.loaders || []).includes(loader) && Array.isArray(v.files) && v.files.some(f => /\.mrpack$/i.test(f.filename || ""))
        )
        if (!compatible) throw new Error(`Kein Modpack-Release für Minecraft ${version || "passend"} mit ${LOADER_LABELS[loader]} gefunden.`)
        const packFile = compatible.files.find(f => f.primary && /\.mrpack$/i.test(f.filename || "")) || compatible.files.find(f => /\.mrpack$/i.test(f.filename || ""))
        if (!packFile || !isSafeModpackDownloadUrl(packFile.url)) throw new Error("Modrinth hat keine sichere Modpack-Datei geliefert.")
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "shadow-modpack-"))
        const tempPack = path.join(tempDir, "download.mrpack")
        const buffer = await getLimitedHttpsBuffer(packFile.url, 300 * 1024 * 1024)
        fs.writeFileSync(tempPack, buffer)
        const result = await importModpackArchive(tempPack, { name: compatible.name, loader })
        return { ...result, versionNumber: compatible.version_number }
    } catch (err) {
        console.error("[MODPACK] Modrinth-Installation fehlgeschlagen:", err)
        return { success: false, error: err.message }
    } finally {
        if (tempDir) { try { fs.rmSync(tempDir, { recursive: true, force: true }) } catch (_) {} }
    }
})

ipcMain.handle("export-modpack", async (event, { profileId } = {}) => {
    try {
        const AdmZip = require("adm-zip")
        const { ud, profile, loader } = profileContext(profileId)
        const instance = profileManager.instanceDir(ud, profile.id)
        const modsDir = profileManager.instanceModsDir(ud, profile.id)
        const defaultName = `${String(profile.name || "Minecraft-Modpack").replace(/[\\/:*?"<>|]/g, "-")}.mrpack`
        const picked = await dialog.showSaveDialog(mainWindow, {
            title: "Modpack exportieren",
            defaultPath: path.join(app.getPath("downloads"), defaultName),
            buttonLabel: "Modpack exportieren",
            filters: [{ name: "Modrinth Modpack", extensions: ["mrpack"] }]
        })
        if (picked.canceled || !picked.filePath) return { success: false, cancelled: true }

        const dependencies = { minecraft: profile.mcVersion }
        const loaderVersion = profile.loaderVersion || await resolveLoaderVersionForPack(profile.mcVersion, loader)
        if (loaderVersion && PACK_LOADER_KEYS[loader]) dependencies[PACK_LOADER_KEYS[loader]] = loaderVersion
        const manifest = {
            formatVersion: 1,
            game: "minecraft",
            versionId: `${profile.id}-${Date.now().toString(36)}`.slice(0, 64),
            name: String(profile.name || "Minecraft Modpack").slice(0, 64),
            summary: `Exportiert mit Shadow Client · Minecraft ${profile.mcVersion} · ${loader}`.slice(0, 256),
            files: [],
            dependencies
        }
        const zip = new AdmZip()
        const meta = profileManager.readMeta(ud, profile.id)
        const jarNames = fs.existsSync(modsDir) ? fs.readdirSync(modsDir).filter(f => /^.+\.jar$/i.test(f) && !isObsoleteShadowPackFile(f)) : []
        const pending = []
        for (const filename of jarNames) {
            const fullPath = path.join(modsDir, filename)
            if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) continue
            const projectId = meta[filename] && meta[filename].projectId
            pending.push({ filename, fullPath, projectId: typeof projectId === "string" && MODRINTH_ID.test(projectId) ? projectId : null })
        }
        // Nur exakt zur installierten Datei passende Modrinth-Versionen referenzieren.
        // Nicht eindeutig auflösbare lokale JARs werden im overrides-Ordner mitgespeichert.
        for (let i = 0; i < pending.length; i += 4) {
            await Promise.all(pending.slice(i, i + 4).map(async item => {
                let remoteFile = null
                if (item.projectId) {
                    try {
                        const qp = new URLSearchParams()
                        qp.set("game_versions", JSON.stringify([profile.mcVersion]))
                        qp.set("loaders", JSON.stringify(modrinthLoaders(loader, profile.mcVersion)))
                        const versions = JSON.parse(await httpsGet(`https://api.modrinth.com/v2/project/${item.projectId}/version?${qp.toString()}`))
                        for (const v of (Array.isArray(versions) ? versions : [])) {
                            const match = (v.files || []).find(f => f.filename === item.filename && isSafeModpackDownloadUrl(f.url))
                            if (match) { remoteFile = match; break }
                        }
                    } catch (e) { console.warn(`[MODPACK] ${item.filename} wird lokal gebündelt:`, e.message) }
                }
                if (remoteFile) {
                    const data = fs.readFileSync(item.fullPath)
                    const localSha1 = hashBuffer(data, "sha1")
                    const localSha512 = hashBuffer(data, "sha512")
                    const remoteHashes = remoteFile.hashes || {}
                    const sameRemoteBytes = (!remoteHashes.sha1 || String(remoteHashes.sha1).toLowerCase() === localSha1) &&
                        (!remoteHashes.sha512 || String(remoteHashes.sha512).toLowerCase() === localSha512)
                    if (sameRemoteBytes) {
                        manifest.files.push({
                            path: `mods/${item.filename}`,
                            hashes: { sha1: localSha1, sha512: localSha512 },
                            env: { client: "required", server: "optional" },
                            downloads: [remoteFile.url],
                            fileSize: data.length
                        })
                    } else {
                        zip.addLocalFile(item.fullPath, "overrides/mods", item.filename)
                    }
                } else {
                    zip.addLocalFile(item.fullPath, "overrides/mods", item.filename)
                }
            }))
        }
        manifest.files.sort((a, b) => a.path.localeCompare(b.path))
        const overrideDirs = new Set(["config", "resourcepacks", "shaderpacks", "datapacks", "defaultconfigs", "kubejs", "scripts"])
        const includeRootFiles = new Set(["options.txt", "optionsof.txt", "servers.dat"])
        function addOverridesRecursive(dir, relative) {
            if (!fs.existsSync(dir)) return
            for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
                if (item.name.startsWith(".") || item.name === "mods") continue
                const abs = path.join(dir, item.name)
                const rel = relative ? `${relative}/${item.name}` : item.name
                if (item.isDirectory()) {
                    if (!relative && !overrideDirs.has(item.name)) continue
                    addOverridesRecursive(abs, rel)
                } else if (item.isFile()) {
                    zip.addLocalFile(abs, `overrides/${relative || ""}`, item.name)
                }
            }
        }
        for (const dirName of overrideDirs) addOverridesRecursive(path.join(instance, dirName), dirName)
        for (const filename of includeRootFiles) {
            const abs = path.join(instance, filename)
            if (fs.existsSync(abs) && fs.statSync(abs).isFile()) zip.addLocalFile(abs, "overrides", filename)
        }
        zip.addFile("modrinth.index.json", Buffer.from(JSON.stringify(manifest, null, 2), "utf8"))
        const targetPath = picked.filePath.toLowerCase().endsWith(".mrpack") ? picked.filePath : `${picked.filePath}.mrpack`
        zip.writeZip(targetPath)
        return { success: true, path: targetPath, files: manifest.files.length, bundled: pending.length - manifest.files.length }
    } catch (err) {
        console.error("[MODPACK] Export fehlgeschlagen:", err)
        return { success: false, error: err.message }
    }
})

ipcMain.handle("export-profile-zip", async (event, { profileId } = {}) => {
    try {
        const AdmZip = require("adm-zip")
        const { ud, profile } = profileContext(profileId)
        const instance = profileManager.instanceDir(ud, profile.id)
        const defaultName = `${String(profile.name || "Minecraft-Profil").replace(/[\\/:*?"<>|]/g, "-")}.zip`
        const picked = await dialog.showSaveDialog(mainWindow, {
            title: "Shadow-Profil als ZIP exportieren",
            defaultPath: path.join(app.getPath("downloads"), defaultName),
            buttonLabel: "ZIP exportieren",
            filters: [{ name: "Shadow Profile ZIP", extensions: ["zip"] }]
        })
        if (picked.canceled || !picked.filePath) return { success: false, cancelled: true }
        const zip = new AdmZip()
        function addFiles(dir, relative = "") {
            if (!fs.existsSync(dir)) return
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                if (entry.name === "shadow-client-profile.json") continue
                const abs = path.join(dir, entry.name)
                const rel = relative ? `${relative}/${entry.name}` : entry.name
                let st
                try { st = fs.lstatSync(abs) } catch (_) { continue }
                if (st.isSymbolicLink()) continue
                if (st.isDirectory()) addFiles(abs, rel)
                else if (st.isFile()) zip.addLocalFile(abs, relative || "")
            }
        }
        addFiles(instance)
        zip.addFile("shadow-client-profile.json", Buffer.from(JSON.stringify({ formatVersion: 1, game: "minecraft", name: profile.name, mcVersion: profile.mcVersion, loader: profile.loader, loaderVersion: profile.loaderVersion || null }, null, 2), "utf8"))
        const target = picked.filePath.toLowerCase().endsWith(".zip") ? picked.filePath : `${picked.filePath}.zip`
        zip.writeZip(target)
        return { success: true, path: target }
    } catch (err) {
        console.error("[PROFILE] ZIP-Export fehlgeschlagen:", err)
        return { success: false, error: err.message }
    }
})

ipcMain.handle("install-mod", async (event, { projectId, modName, profileId }) => {
    try {
        if(typeof projectId !== "string" || !MODRINTH_ID.test(projectId)) return { success: false, error: "Ungültige Projekt-ID" }
        const { ud, profile, loader } = profileContext(profileId)
        if (loader === "vanilla") return { success: false, error: "Vanilla lädt keine Mods. Erstelle dafür ein Fabric-, Forge- oder NeoForge-Profil." }
        const modsDir = profileManager.instanceModsDir(ud, profile.id)

        const result = await installModrinthProject(projectId, profile.mcVersion, loader, modsDir, 0, new Set())
        if(!result || result.error) {
            return { success: false, error: (result && result.error) || "Installation fehlgeschlagen" }
        }

        // Keine Beschränkungen mehr (auch Sodium & Co. sind installierbar). Damit es keine doppelten Mods
        // gibt, wird eine ältere Datei desselben Projekts durch die neue ersetzt (auch im Shadow Client Paket).
        const meta = profileManager.readMeta(ud, profile.id)
        for(const f of result.files) {
            profileManager.replaceDuplicates(ud, profile.id, f, meta[f] && meta[f].projectId)
        }
        console.log(`[MOD] Installiert: ${modName} (${result.file.filename}) in Profil ${profile.name}`)
        return { success: true, files: result.files }
    } catch(err) {
        console.error("[MOD] Fehler:", err)
        return { success: false, error: err.message }
    }
})

// ===== Resource Packs & Shader (landen im Ordner der Profil-Instanz) =====
const ASSET_KINDS = { resourcepack: "resourcepacks", shader: "shaderpacks" }
const isSafeAssetFilename = (n) => typeof n === "string" && n.length > 0 && n.length <= 200 && n === path.basename(n) &&
    !n.includes("..") && !n.startsWith(".") && /^[^\\/:*?"<>|\x00-\x1f]+\.zip$/i.test(n)
function assetDir(kind, profileId) {
    if(!Object.prototype.hasOwnProperty.call(ASSET_KINDS, kind)) throw new Error("Unbekannter Pack-Typ")
    const { ud, profile } = profileContext(profileId)
    const dir = path.join(profileManager.instanceDir(ud, profile.id), ASSET_KINDS[kind])
    fs.mkdirSync(dir, { recursive: true })
    return { dir, profile }
}
const readAssetMeta = (dir) => { try { const m = JSON.parse(fs.readFileSync(path.join(dir, "assets-meta.json"), "utf8")); return (m && typeof m === "object") ? m : {} } catch (_) { return {} } }
const writeAssetMeta = (dir, meta) => { try { fs.writeFileSync(path.join(dir, "assets-meta.json"), JSON.stringify(meta, null, 2)) } catch (_) {} }

ipcMain.handle("list-assets", (event, { profileId, kind } = {}) => {
    try {
        const { dir } = assetDir(kind, profileId)
        const meta = readAssetMeta(dir)
        const items = fs.readdirSync(dir).filter(f => isSafeAssetFilename(f)).map(f => {
            let size = 0; try { size = fs.statSync(path.join(dir, f)).size } catch (_) {}
            const m = meta[f] || {}
            return { filename: f, size, name: m.name || f.replace(/\.zip$/i, ""), iconUrl: m.iconUrl || null, projectId: m.projectId || null }
        })
        return { success: true, items }
    } catch(err) { return { success: false, error: err.message, items: [] } }
})

ipcMain.handle("install-asset", async (event, { projectId, kind, profileId } = {}) => {
    try {
        if(typeof projectId !== "string" || !MODRINTH_ID.test(projectId)) return { success: false, error: "Ungültige Projekt-ID" }
        const { dir, profile } = assetDir(kind, profileId)
        const params = new URLSearchParams()
        params.set("game_versions", JSON.stringify([profile.mcVersion]))
        const versions = JSON.parse(await httpsGet(`https://api.modrinth.com/v2/project/${projectId}/version?${params.toString()}`))
        if(!Array.isArray(versions) || versions.length === 0) return { success: false, error: `Keine Version für Minecraft ${profile.mcVersion} gefunden` }
        const latest = versions.find(v => v.version_type === "release") || versions[0]
        const file = (latest.files || []).find(f => f.primary && /\.zip$/i.test(f.filename)) || (latest.files || []).find(f => /\.zip$/i.test(f.filename))
        if(!file) return { success: false, error: "Keine ZIP-Datei in dieser Version gefunden" }
        if(!isSafeAssetFilename(file.filename) || !isSafeModpackDownloadUrl(file.url)) return { success: false, error: "Unsichere Modrinth-Datei" }
        const dest = path.join(dir, file.filename)
        if(!fs.existsSync(dest)) await downloadFile(file.url, dest, file.hashes)
        let project = null
        try { project = JSON.parse(await httpsGet(`https://api.modrinth.com/v2/project/${projectId}`)) } catch (_) {}
        const meta = readAssetMeta(dir)
        meta[file.filename] = { name: (project && project.title) || file.filename, iconUrl: (project && project.icon_url) || null, projectId, versionNumber: latest.version_number || null }
        writeAssetMeta(dir, meta)
        console.log(`[ASSET] ${kind} installiert: ${file.filename} in Profil ${profile.name}`)
        return { success: true, filename: file.filename }
    } catch(err) {
        console.error("[ASSET] Fehler:", err)
        return { success: false, error: err.message }
    }
})

ipcMain.handle("delete-asset", (event, { profileId, kind, filename } = {}) => {
    try {
        if(!isSafeAssetFilename(filename)) return { success: false, error: "Ungültiger Dateiname" }
        const { dir } = assetDir(kind, profileId)
        const target = path.join(dir, filename)
        if(path.dirname(path.resolve(target)) !== path.resolve(dir)) return { success: false, error: "Ungültiger Pfad" }
        if(fs.existsSync(target)) fs.unlinkSync(target)
        const meta = readAssetMeta(dir); if(meta[filename]) { delete meta[filename]; writeAssetMeta(dir, meta) }
        return { success: true }
    } catch(err) { return { success: false, error: err.message } }
})

ipcMain.handle("open-asset-folder", (event, { profileId, kind } = {}) => {
    try { const { dir } = assetDir(kind, profileId); shell.openPath(dir); return { success: true } }
    catch(err) { return { success: false, error: err.message } }
})

// ===== Mod-Profile (jedes Profil = eigene Minecraft-Instanz) =====

ipcMain.handle("get-profiles", (event, { defaultVersion } = {}) => {
    try {
        const ud = app.getPath("userData")
        const version = isSafeVersion(defaultVersion) ? defaultVersion : "1.21.11"
        const profiles = profileManager.listProfiles(ud, version).map(p => {
            const c = profileManager.countMods(ud, p.id)
            return { ...p, modCount: c.total, enabledCount: c.enabled, packageCount: c.packageCount }
        })
        return { success: true, profiles, activeProfileId: profileManager.getActiveProfileId(ud, version) }
    } catch(err) {
        console.error("[PROFILE] Fehler beim Laden:", err)
        return { success: false, error: err.message, profiles: [], activeProfileId: null }
    }
})

ipcMain.handle("create-profile", (event, { name, mcVersion, loader, icon } = {}) => {
    try {
        if(!isSafeVersion(mcVersion)) throw new Error("Ungültige Minecraft-Version")
        ensureVersionFolders(mcVersion)
        const profile = profileManager.createProfile(app.getPath("userData"), name, mcVersion, profileLoaderOf(loader), icon)
        return { success: true, profile }
    } catch(err) {
        return { success: false, error: err.message }
    }
})

ipcMain.handle("set-profile-icon", (event, { profileId, icon } = {}) => {
    try {
        return { success: true, profile: profileManager.setProfileIcon(app.getPath("userData"), profileId, icon) }
    } catch(err) {
        return { success: false, error: err.message }
    }
})

ipcMain.handle("rename-profile", (event, { profileId, name } = {}) => {
    try {
        return { success: true, profile: profileManager.renameProfile(app.getPath("userData"), profileId, name) }
    } catch(err) {
        return { success: false, error: err.message }
    }
})

// Löscht das Profil UND seine Instanz (Mods, Welten, Einstellungen dieses Profils).
ipcMain.handle("delete-profile", (event, { profileId, defaultVersion } = {}) => {
    try {
        profileManager.deleteProfile(app.getPath("userData"), profileId, isSafeVersion(defaultVersion) ? defaultVersion : "1.21.11")
        return { success: true }
    } catch(err) {
        return { success: false, error: err.message }
    }
})

ipcMain.handle("set-active-profile", (event, { profileId } = {}) => {
    try {
        profileManager.setActiveProfileId(app.getPath("userData"), profileId)
        return { success: true }
    } catch(err) {
        return { success: false, error: err.message }
    }
})

// Startet fn(id) für alle ids mit höchstens "limit" gleichzeitigen Aufrufen; liefert Map id -> Promise.
function limitedLookups(ids, limit, fn) {
    const result = new Map(), queue = []
    let active = 0
    const next = () => {
        while (active < limit && queue.length) {
            const job = queue.shift()
            active++
            fn(job.id).then(job.resolve, job.reject).finally(() => { active--; next() })
        }
    }
    for (const id of ids) {
        const p = new Promise((resolve, reject) => queue.push({ id, resolve, reject }))
        p.catch(() => {}) // Fehler werden beim jeweiligen await behandelt
        result.set(id, p)
    }
    next()
    return result
}

const activeProfileModUpdateRuns = new Set();
ipcMain.handle("check-update-profile-mods", async (event, { profileId } = {}) => {
    const runKey = String(profileId || "");
    if (!runKey) return { success: false, error: "Kein Profil für die Update-Prüfung ausgewählt." };
    // Protect the mods folder from overlapping checks caused by repeated clicks or duplicate IPC calls.
    if (activeProfileModUpdateRuns.has(runKey)) {
        return { success: false, alreadyRunning: true, error: "Für dieses Profil läuft bereits eine Update-Prüfung." };
    }
    activeProfileModUpdateRuns.add(runKey);
    const emit = (filename, status, message) => {
        try { if (event.sender && !event.sender.isDestroyed()) event.sender.send("profile-update-progress", { profileId, filename, status, message }) } catch (_) {}
    }
    try {
        const { ud, profile, loader } = profileContext(profileId)
        if (loader === "vanilla") return { success: false, error: "Vanilla-Profile können keine Mods aktualisieren." }
        const modsDir = profileManager.instanceModsDir(ud, profile.id)
        const metaFile = path.join(modsDir, "mods-meta.json")
        const meta = profileManager.readMeta(ud, profile.id)
        const list = profileManager.listInstanceMods(ud, profile.id).mods
        const result = { checked: 0, updated: 0, current: 0, skipped: 0, failed: 0, details: [] }
        const seenProjects = new Set()
        // Versionslisten vorab mit begrenzter Parallelität laden; geprüft und ersetzt wird weiterhin der Reihe nach.
        const lookupQuery = new URLSearchParams()
        lookupQuery.set("game_versions", JSON.stringify([profile.mcVersion]))
        const wantedLoaders = modrinthLoaders(loader, profile.mcVersion)
        lookupQuery.set("loaders", JSON.stringify(wantedLoaders))
        const lookupIds = [...new Set(list.slice(0, 500).map(mod => (meta[mod.filename] && meta[mod.filename].projectId) || mod.projectId).filter(id => id && MODRINTH_ID.test(String(id))))]
        const lookups = limitedLookups(lookupIds, 6, id => httpsGet(`https://api.modrinth.com/v2/project/${id}/version?${lookupQuery.toString()}`))
        for (const mod of list.slice(0, 500)) {
            const projectId = meta[mod.filename] && meta[mod.filename].projectId || mod.projectId
            result.checked++
            if (!projectId || !MODRINTH_ID.test(String(projectId))) {
                result.skipped++
                emit(mod.filename, "skipped", "Keine Modrinth-Update-Quelle")
                result.details.push({ filename: mod.filename, status: "skipped" })
                continue
            }
            if (seenProjects.has(projectId)) {
                result.skipped++
                emit(mod.filename, "skipped", "Projekt bereits geprüft")
                result.details.push({ filename: mod.filename, status: "skipped" })
                continue
            }
            seenProjects.add(projectId)
            try {
                emit(mod.filename, "checking", "Prüfe kompatible Version…")
                const versions = JSON.parse(await lookups.get(projectId))
                const latest = (Array.isArray(versions) ? versions : []).find(v => (v.game_versions || []).includes(profile.mcVersion) && (v.loaders || []).some(l => wantedLoaders.includes(l)) && Array.isArray(v.files) && v.files.length)
                if (!latest) {
                    result.skipped++
                    emit(mod.filename, "skipped", `Keine Version für MC ${profile.mcVersion} / ${loader}`)
                    result.details.push({ filename: mod.filename, status: "skipped" })
                    continue
                }
                const file = latest.files.find(f => f.primary) || latest.files[0]
                if (!file || !isSafeModFilename(file.filename) || !/\.jar$/i.test(file.filename) || !isSafeModpackDownloadUrl(file.url)) throw new Error("Unsichere oder ungültige Update-Datei")
                const oldPath = path.join(modsDir, mod.filename)
                const oldDisabled = oldPath + ".disabled"
                const wasDisabled = !fs.existsSync(oldPath) && fs.existsSync(oldDisabled) ? true : (!mod.enabled && fs.existsSync(oldDisabled))
                const oldExists = fs.existsSync(oldPath) || fs.existsSync(oldDisabled)
                if (!oldExists) {
                    result.skipped++
                    emit(mod.filename, "skipped", "Datei nicht mehr vorhanden")
                    result.details.push({ filename: mod.filename, status: "skipped" })
                    continue
                }
                let same = false
                const actualPath = fs.existsSync(oldPath) ? oldPath : oldDisabled
                try {
                    const installed = fs.readFileSync(actualPath)
                    const hashes = file.hashes || {}
                    same = (!!hashes.sha1 && hashBuffer(installed, "sha1").toLowerCase() === String(hashes.sha1).toLowerCase()) ||
                           (!!hashes.sha512 && hashBuffer(installed, "sha512").toLowerCase() === String(hashes.sha512).toLowerCase())
                } catch (_) {}
                if (same) {
                    result.current++
                    emit(mod.filename, "current", "Aktuell")
                    result.details.push({ filename: mod.filename, status: "current" })
                    // Keep the Modrinth version metadata up to date for following checks.
                    meta[mod.filename] = { ...(meta[mod.filename] || {}), projectId, versionId: latest.id || null, versionNumber: latest.version_number || null }
                    continue
                }
                emit(mod.filename, "updating", "Wird aktualisiert…")
                const previousMeta = { ...(meta[mod.filename] || {}) }
                const buffer = await getLimitedHttpsBuffer(file.url, 250 * 1024 * 1024)
                if (file.fileSize && buffer.length !== Number(file.fileSize)) throw new Error("Dateigröße stimmt nicht")
                if (file.hashes && !verifyModpackHashes(buffer, file.hashes)) throw new Error("Prüfsumme stimmt nicht")
                const tempPath = path.join(modsDir, `.shadow-update-${Date.now()}-${Math.random().toString(16).slice(2)}.part`)
                fs.writeFileSync(tempPath, buffer, { flag: "wx" })
                const newOn = path.join(modsDir, file.filename)
                const newOff = newOn + ".disabled"
                try {
                    if (newOn !== oldPath && fs.existsSync(oldPath)) fs.unlinkSync(oldPath)
                    if (newOff !== oldDisabled && fs.existsSync(oldDisabled)) fs.unlinkSync(oldDisabled)
                    if (fs.existsSync(newOn)) fs.unlinkSync(newOn)
                    if (fs.existsSync(newOff)) fs.unlinkSync(newOff)
                    fs.renameSync(tempPath, wasDisabled ? newOff : newOn)
                } catch (writeErr) {
                    try { fs.unlinkSync(tempPath) } catch (_) {}
                    throw writeErr
                }
                if (mod.filename !== file.filename) delete meta[mod.filename]
                meta[file.filename] = { ...previousMeta, ...(meta[file.filename] || {}), projectId, versionId: latest.id || null, versionNumber: latest.version_number || null }
                // Rebuild the metadata once at the end; this avoids partial writes on each mod.
                result.updated++
                emit(file.filename, "updated", `Aktualisiert auf ${latest.version_number || latest.name || "neueste Version"}`)
                result.details.push({ filename: file.filename, status: "updated", version: latest.version_number || latest.name || "" })
            } catch (err) {
                result.failed++
                emit(mod.filename, "failed", `Update fehlgeschlagen: ${err.message}`)
                result.details.push({ filename: mod.filename, status: "failed", error: err.message })
            }
        }
        fs.mkdirSync(modsDir, { recursive: true })
        fs.writeFileSync(metaFile, JSON.stringify(meta, null, 2))
        return { success: true, ...result }
    } catch (err) {
        console.error("[MOD UPDATE] Profilprüfung fehlgeschlagen:", err)
        return { success: false, error: err.message }
    } finally {
        activeProfileModUpdateRuns.delete(runKey);
    }
})

ipcMain.handle("get-profile-mods", (event, { profileId } = {}) => {
    try {
        const { ud, profile, storeRoot } = profileContext(profileId)
        profileManager.seedRequiredMods(ud, profile, storeRoot)
        return { success: true, ...profileManager.listInstanceMods(ud, profile.id) }
    } catch(err) {
        console.error("[PROFILE] Mods laden fehlgeschlagen:", err)
        return { success: false, error: err.message, shadowPackage: null, mods: [] }
    }
})

ipcMain.handle("set-performance-pack", async (event, { profileId, enabled } = {}) => {
    try {
        const { ud, profile, storeRoot } = profileContext(profileId)
        if(profile.loader !== "fabric") return { success: false, error: "Das Performance Pack gibt es nur für Fabric" }
        const updated = profileManager.setPerfPackEnabled(ud, profile.id, !!enabled)
        const current = { ...profile, ...updated }
        // Beim bewussten Ausschalten auch Pack-Mods entfernen, die nicht in performance-pack.json stehen
        // (z. B. von älteren Launcher-Versionen oder per Namensmuster erkannt). Fabric API bleibt (Basispaket).
        if(!enabled) {
            try {
                const modsDir = profileManager.instanceModsDir(ud, profile.id)
                const meta = readModsMeta(modsDir)
                let metaChanged = false
                for(const f of fs.readdirSync(modsDir)) {
                    if(!/\.jar(\.disabled)?$/i.test(f)) continue
                    const base = f.replace(/\.disabled$/i, "")
                    const hit = PERF_PACK.some(m => m.id !== FABRIC_API_ID && (mod_matches(m, base, meta)))
                    if(!hit) continue
                    try { fs.unlinkSync(path.join(modsDir, f)) } catch(e) { continue }
                    if(meta[base]) { delete meta[base]; metaChanged = true }
                }
                if(metaChanged) fs.writeFileSync(path.join(modsDir, "mods-meta.json"), JSON.stringify(meta, null, 2))
            } catch(e) { console.log("[PERF] Aufräumen beim Ausschalten fehlgeschlagen:", e.message) }
        }
        // Shadow-Client-Mods (Fabric API, Shadow Client Mod ...) gehören zum Pack: an/aus mit umschalten
        profileManager.seedRequiredMods(ud, current, storeRoot)
        const res = await syncPerformancePack(ud, current)
        return { success: true, enabled: !!enabled, missing: res.missing, warning: res.error }
    } catch(err) {
        return { success: false, error: err.message }
    }
})

ipcMain.handle("set-mod-enabled", (event, { profileId, filename, enabled } = {}) => {
    try {
        const { ud, profile } = profileContext(profileId)
        profileManager.setInstanceModEnabled(ud, profile.id, filename, !!enabled)
        return { success: true }
    } catch(err) {
        return { success: false, error: err.message }
    }
})

ipcMain.handle("set-mods-enabled", (event, { profileId, filenames, enabled } = {}) => {
    try {
        const { ud, profile } = profileContext(profileId)
        let skipped = 0
        for(const filename of (Array.isArray(filenames) ? filenames : [])) {
            try { profileManager.setInstanceModEnabled(ud, profile.id, filename, !!enabled) } catch(e) { skipped++ }
        }
        return { success: true, skipped }
    } catch(err) {
        return { success: false, error: err.message }
    }
})

ipcMain.handle("delete-mod", (event, { profileId, filename } = {}) => {
    try {
        const { ud, profile } = profileContext(profileId)
        profileManager.deleteInstanceMod(ud, profile.id, filename)
        return { success: true }
    } catch(err) {
        return { success: false, error: err.message }
    }
})

// Minecraft servers.dat is gzip-compressed NBT. Read only the safe, useful server fields.
// Server-Adressen aus servers.dat / Favoriten-Datei können aus importierten Profilen stammen -> strikt filtern.
const SAFE_SERVER_IP = /^[a-zA-Z0-9._:\-\[\]]{1,255}$/

function parseMinecraftServersDat(filePath) {
    if (!fs.existsSync(filePath)) return []
    const zlib = require("zlib")
    let data = fs.readFileSync(filePath)
    try { data = zlib.gunzipSync(data) } catch (_) {}
    let offset = 0
    const need = n => { if (n < 0 || offset + n > data.length) throw new Error("Ungültige NBT-Datei") }
    const u8 = () => { need(1); return data.readUInt8(offset++) }
    const i8 = () => { need(1); return data.readInt8(offset++) }
    const i16 = () => { need(2); const v = data.readInt16BE(offset); offset += 2; return v }
    const u16 = () => { need(2); const v = data.readUInt16BE(offset); offset += 2; return v }
    const i32 = () => { need(4); const v = data.readInt32BE(offset); offset += 4; return v }
    const str = () => { const n = u16(); need(n); const v = data.toString("utf8", offset, offset + n); offset += n; return v }
    const skip = n => { need(n); offset += n }
    function payload(type, depth = 0) {
        if (depth > 32) throw new Error("NBT zu tief verschachtelt")
        switch (type) {
            case 1: return i8()
            case 2: return i16()
            case 3: return i32()
            case 4: { need(8); const v = Number(data.readBigInt64BE(offset)); offset += 8; return v }
            case 5: { need(4); const v = data.readFloatBE(offset); offset += 4; return v }
            case 6: { need(8); const v = data.readDoubleBE(offset); offset += 8; return v }
            case 7: { const n = i32(); if (n < 0 || n > 1000000) throw new Error("NBT-Array ungültig"); const v = data.subarray(offset, offset + n); skip(n); return v }
            case 8: return str()
            case 9: { const child = u8(), n = i32(); if (n < 0 || n > 10000) throw new Error("NBT-Liste ungültig"); const arr = []; for (let i=0;i<n;i++) arr.push(payload(child, depth+1)); return { __listType: child, values: arr } }
            case 10: { const obj = {}; for (let count=0; count<2000; count++) { const t = u8(); if (t === 0) return obj; if (t < 1 || t > 12) throw new Error("NBT-Tag ungültig"); const key = str(); obj[key] = payload(t, depth+1) } throw new Error("NBT-Compound zu groß") }
            case 11: { const n = i32(); if (n < 0 || n > 1000000) throw new Error("NBT-Array ungültig"); const arr = []; for(let i=0;i<n;i++) arr.push(i32()); return arr }
            case 12: { const n = i32(); if (n < 0 || n > 1000000) throw new Error("NBT-Array ungültig"); const arr = []; for(let i=0;i<n;i++) { need(8); arr.push(Number(data.readBigInt64BE(offset))); offset += 8 } return arr }
            default: throw new Error("NBT-Tag nicht unterstützt")
        }
    }
    try {
        const rootType = u8()
        if (rootType !== 10) return []
        str() // root name
        const root = payload(10)
        const list = root.servers && root.servers.values || []
        return list.map((item, i) => ({ name: String(item.name || item.ip || `Server ${i+1}`).slice(0, 100), ip: String(item.ip || "").trim().slice(0, 255) }))
            .filter(s => SAFE_SERVER_IP.test(s.ip) && !s.ip.includes(".."))
    } catch (err) { console.warn("[FAVORITES] servers.dat konnte nicht gelesen werden:", err.message); return [] }
}

ipcMain.handle("get-profile-favorite-servers", (event, { profileId } = {}) => {
    try {
        const { ud, profile } = profileContext(profileId)
        const dir = profileManager.instanceDir(ud, profile.id)
        const favoriteFile = path.join(dir, "shadow-favorite-servers.json")
        let saved = []
        try { saved = JSON.parse(fs.readFileSync(favoriteFile, "utf8")) } catch (_) {}
        if (!Array.isArray(saved)) saved = []
        saved = saved.filter(s => s && typeof s.ip === "string" && SAFE_SERVER_IP.test(s.ip))
        const hiddenIps = new Set(saved.filter(s => s && s.removed === true && typeof s.ip === "string").map(s => s.ip.toLowerCase()))
        const byIp = new Map(saved.filter(s => s && s.removed !== true && typeof s.ip === "string").map(s => [s.ip.toLowerCase(), { name: String(s.name || s.ip), ip: s.ip, favorite: !!s.favorite, visits: Math.max(0, Number(s.visits) || 0), lastVisited: Number(s.lastVisited) || 0, source: "saved" }]))
        const discovered = parseMinecraftServersDat(path.join(dir, "servers.dat"))
        for (const server of discovered) {
            const key = server.ip.toLowerCase()
            if (hiddenIps.has(key)) continue
            if (!byIp.has(key)) byIp.set(key, { ...server, favorite: false, visits: 0, lastVisited: 0, source: "minecraft" })
            else if (!byIp.get(key).name || byIp.get(key).name === byIp.get(key).ip) byIp.get(key).name = server.name
        }
        return { success: true, servers: Array.from(byIp.values()).sort((a,b) => Number(b.favorite)-Number(a.favorite) || b.visits-a.visits || b.lastVisited-a.lastVisited || a.name.localeCompare(b.name)) }
    } catch (err) { return { success: false, error: err.message, servers: [] } }
})

ipcMain.handle("save-profile-favorite-server", (event, { profileId, server } = {}) => {
    try {
        const { ud, profile } = profileContext(profileId)
        if (!server || typeof server.ip !== "string") throw new Error("Server-IP fehlt")
        const ip = server.ip.trim()
        const name = String(server.name || ip).trim().slice(0,100)
        if (!ip || ip.length > 255 || !/^[a-zA-Z0-9._:\-\[\]]+$/.test(ip) || ip.includes("..")) throw new Error("Ungültige Server-Adresse")
        const dir = profileManager.instanceDir(ud, profile.id)
        const file = path.join(dir, "shadow-favorite-servers.json")
        let list = []
        try { list = JSON.parse(fs.readFileSync(file, "utf8")) } catch (_) {}
        if (!Array.isArray(list)) list = []
        const key = ip.toLowerCase()
        // Background visit tracking must not undo an intentional launcher-list removal.
        if (server.visited && list.some(s => String(s.ip || "").toLowerCase() === key && s.removed === true)) return { success: true }
        if (server.remove) {
            // Store a per-profile tombstone so servers.dat discovery does not immediately re-add this entry.
            list = list.filter(s => String(s.ip || "").toLowerCase() !== key)
            list.push({ ip, name: name || ip, favorite: false, visits: 0, lastVisited: 0, removed: true })
        } else {
            let entry = list.find(s => String(s.ip || "").toLowerCase() === key && s.removed !== true)
            if (!entry) {
                list = list.filter(s => String(s.ip || "").toLowerCase() !== key)
                entry = { ip, name, favorite: !!server.favorite, visits: 0, lastVisited: 0 }
                list.push(entry)
            }
            delete entry.removed
            entry.name = name || ip
            entry.favorite = server.favorite === undefined ? true : !!server.favorite
            if (server.visited) { entry.visits = Math.min(1000000, (Number(entry.visits) || 0) + 1); entry.lastVisited = Date.now() }
        }
        fs.writeFileSync(file, JSON.stringify(list, null, 2))
        return { success: true }
    } catch (err) { return { success: false, error: err.message } }
})

// Instanz-Ordner (Spielordner) des Profils öffnen; mit "mods": true direkt den Mods-Ordner
ipcMain.handle("open-mods-folder", (event, { profileId, mods } = {}) => {
    try {
        const { ud, profile } = profileContext(profileId)
        const dir = mods === false ? profileManager.instanceDir(ud, profile.id) : profileManager.instanceModsDir(ud, profile.id)
        shell.openPath(dir)
        return { success: true }
    } catch(err) {
        return { success: false, error: err.message }
    }
})

// Eigene .jar-Dateien (Drag & Drop / Datei wählen) in die Instanz kopieren
ipcMain.handle("add-local-mods", (event, { profileId, files } = {}) => {
    try {
        const { ud, profile } = profileContext(profileId)
        const added = []
        for(const f of (Array.isArray(files) ? files : [])) {
            if(!f || typeof f.path !== "string" || !path.isAbsolute(f.path)) continue
            if(!f.path.toLowerCase().endsWith(".jar") || !fs.existsSync(f.path) || !fs.statSync(f.path).isFile()) continue
            if(!isSafeModFilename(path.basename(f.path))) continue
            added.push(profileManager.addJarToInstance(ud, profile.id, f.path))
        }
        return { success: true, added }
    } catch(err) {
        console.error("[MOD] Lokale Datei hinzufügen fehlgeschlagen:", err)
        return { success: false, error: err.message }
    }
})

// Mojang/Microsoft-APIs blocken Anfragen ohne User-Agent mit einer HTML-403-Seite.
const MOJANG_UA = "ShadowClient/1.5 (Minecraft Launcher)"
function httpErr(status, data) {
    const t = String(data || "")
    if (/^\s*<(!doctype|html)/i.test(t) || /<html/i.test(t.slice(0, 400))) {
        return new Error(status === 403
            ? "HTTP 403: Mojang hat den Datei-Upload durch den Webfilter blockiert. Das bedeutet nicht automatisch, dass dein Login abgelaufen ist. Prüfe Netzwerk/VPN oder versuche es später erneut."
            : `HTTP ${status}: Der Server hat eine Fehlerseite geliefert.`)
    }
    return new Error(`HTTP ${status}: ${t.slice(0, 300)}`)
}

function httpsRequest(method, host, path, headers, body) {
    return new Promise((resolve, reject) => {
        const opts = { method, host, path, headers: { "User-Agent": MOJANG_UA, "Accept": "application/json", ...headers, "Content-Length": body ? String(body.length) : "0" } }
        const req = https.request(opts, res => {
            const chunks = []
            res.on("data", chunk => chunks.push(chunk))
            res.on("error", reject)
            res.on("end", () => {
                const data = Buffer.concat(chunks).toString("utf8")
                if (res.statusCode >= 200 && res.statusCode < 300) {
                    resolve(data)
                } else {
                    reject(httpErr(res.statusCode, data))
                }
            })
        })
        req.setTimeout(30000, () => req.destroy(new Error("Zeitüberschreitung bei der Minecraft-API")))
        req.on("error", reject)
        req.end(body || undefined)
    })
}

// ── Skin-Vorschau: Mojang-Abfragen laufen im Hauptprozess (im Renderer blockiert CORS sie) ──
const SKIN_NAME_RE = /^[A-Za-z0-9_]{3,16}$/
function normalizeSkinFetchUrl(raw) {
    const t = new URL(String(raw || ""))
    if (t.protocol === "http:" && t.hostname === "textures.minecraft.net") t.protocol = "https:"
    if (t.protocol !== "https:" || t.username || t.password) throw new Error("Nur sichere HTTPS-Skin-Links sind erlaubt.")
    // Keine lokalen/privaten Adressen (Schutz vor Zugriffen auf das eigene Netzwerk).
    const host = t.hostname.toLowerCase()
    if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || host.includes(":") ||
        /^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)) {
        throw new Error("Dieser Skin-Link ist nicht erlaubt.")
    }
    return t.href
}
async function skinGet(url, accept) {
    const { net } = require("electron")
    const res = await net.fetch(url, { headers: { "User-Agent": "ShadowClient/1.3", "Accept": accept }, redirect: "follow" })
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length > 2 * 1024 * 1024) throw new Error("Antwort zu groß")
    return { status: res.status, body: buf, type: res.headers.get("content-type") || "" }
}
function validateMinecraftSkinPng(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 24 || buffer.readUInt32BE(0) !== 0x89504e47) {
        throw new Error("Der Skin-Link enthält kein gültiges PNG-Bild.")
    }
    const width = buffer.readUInt32BE(16), height = buffer.readUInt32BE(20)
    if (width !== 64 || (height !== 64 && height !== 32)) {
        throw new Error("Minecraft-Skins müssen 64×64 oder im alten Format 64×32 Pixel groß sein.")
    }
    return buffer
}
async function downloadSkinPng(url) {
    const safeUrl = normalizeSkinFetchUrl(url)
    const response = await skinGet(safeUrl, "image/png,image/*")
    if (response.status !== 200) throw new Error(`Skin-Link konnte nicht geladen werden (HTTP ${response.status}).`)
    return validateMinecraftSkinPng(response.body)
}
ipcMain.handle("skin:resolve-player", async (event, name) => {
    try {
        name = String(name || "").trim()
        if (!SKIN_NAME_RE.test(name)) return { ok: false, error: "Bitte einen gültigen Minecraft-Spielernamen eingeben." }
        const u = await skinGet(`https://api.mojang.com/users/profiles/minecraft/${encodeURIComponent(name)}`, "application/json")
        if (u.status === 404 || u.status === 204) return { ok: false, error: "Spieler wurde nicht gefunden." }
        if (u.status !== 200) return { ok: false, error: `Mojang-Profil konnte nicht geladen werden (HTTP ${u.status}).` }
        const user = JSON.parse(u.body.toString("utf8"))
        if (!user || !/^[a-f0-9]{32}$/i.test(user.id || "")) return { ok: false, error: "Für diesen Spieler wurde kein Minecraft-Profil gefunden." }
        const p = await skinGet(`https://sessionserver.mojang.com/session/minecraft/profile/${user.id}`, "application/json")
        if (p.status !== 200) return { ok: false, error: `Skin-Profil konnte nicht geladen werden (HTTP ${p.status}).` }
        const profile = JSON.parse(p.body.toString("utf8"))
        const prop = Array.isArray(profile.properties) && profile.properties.find(x => x && x.name === "textures" && x.value)
        if (!prop) return { ok: false, error: "Für diesen Spieler ist keine Skin-Textur verfügbar." }
        const skin = JSON.parse(Buffer.from(prop.value, "base64").toString("utf8"))?.textures?.SKIN
        if (!skin || !skin.url) return { ok: false, error: "Der Spieler hat keinen aktiven Skin." }
        const t = new URL(skin.url)
        if (t.protocol === "http:") t.protocol = "https:"
        if (t.protocol !== "https:" || t.hostname !== "textures.minecraft.net") return { ok: false, error: "Mojang hat eine ungültige Skin-URL zurückgegeben." }
        return { ok: true, textureUrl: t.href, slim: !!(skin.metadata && skin.metadata.model === "slim") }
    } catch (e) { return { ok: false, error: e.message || "Skin konnte nicht geladen werden" } }
})
ipcMain.handle("skin:fetch-texture", async (event, url) => {
    try {
        const safeUrl = normalizeSkinFetchUrl(url)
        const r = await skinGet(safeUrl, "image/png,image/*")
        if (r.status !== 200) return { ok: false, error: `Skin konnte nicht geladen werden (HTTP ${r.status}).` }
        const b = validateMinecraftSkinPng(r.body)
        return { ok: true, dataUrl: "data:image/png;base64," + b.toString("base64") }
    } catch (e) { return { ok: false, error: e.message || "Skin konnte nicht geladen werden" } }
})

// Custom Capes: jede Antwort enthält gleich die neue Liste.
const customCapeCall = (action, place = (ud) => ud) => async (event, args) => {
    const ud = place(app.getPath("userData"))
    try {
        const id = await action(ud, args || {})
        return { success: true, id: id || null, ...customCapes.list(ud) }
    } catch (e) { return { success: false, error: e.message || "Unbekannter Fehler" } }
}
ipcMain.handle("capes:list", customCapeCall(() => null))
ipcMain.handle("capes:add", customCapeCall((ud, cape) => customCapes.add(ud, cape)))
ipcMain.handle("capes:activate", customCapeCall((ud, { id }) => customCapes.activate(ud, id == null ? null : String(id))))
ipcMain.handle("capes:remove", customCapeCall((ud, { id }) => customCapes.remove(ud, String(id))))
ipcMain.handle("shields:list", customCapeCall(() => null, customCapes.shields))
ipcMain.handle("shields:add", customCapeCall((dir, shield) => customCapes.add(dir, shield), customCapes.shields))
ipcMain.handle("shields:activate", customCapeCall((dir, { id }) => customCapes.chooseShield(dir, id == null ? null : String(id)), customCapes.shields))
ipcMain.handle("shields:remove", customCapeCall((dir, { id }) => customCapes.remove(dir, String(id)), customCapes.shields))
ipcMain.handle("cosmetics:list", async () => {
    const ud = app.getPath("userData")
    try { return { success: true, shop: customCapes.shop(ud), looks: customCapes.looks(ud) } }
    catch (e) { return { success: false, error: e.message || "Unbekannter Fehler" } }
})
ipcMain.handle("cosmetics:wear", async (event, { kind, id, on } = {}) => {
    try { return { success: true, looks: customCapes.wearLook(app.getPath("userData"), String(kind), String(id), on === true) } }
    catch (e) { return { success: false, error: e.message || "Unbekannter Fehler" } }
})
ipcMain.handle("cosmetics:refresh", async () => {
    const ud = app.getPath("userData")
    try { return { success: true, shop: await customCapes.refreshCosmetics(ud), looks: customCapes.looks(ud) } }
    catch (e) { return { success: false, error: e.message || "Unbekannter Fehler" } }
})
ipcMain.handle("cosmetics:image", async (event, { id, anim } = {}) => {
    try { return { success: true, dataUrl: "data:image/png;base64," + (await customCapes.cosmeticFile(app.getPath("userData"), String(id), anim === true ? ".anim.png" : ".png")).toString("base64") } }
    catch (e) { return { success: false, error: e.message || "Unbekannter Fehler" } }
})
ipcMain.handle("cosmetics:sync", async (event, account) => {
    try { await customCapes.syncCosmetics(app.getPath("userData"), account); return { success: true } }
    catch (e) { return { success: false, error: e.message || "Unbekannter Fehler" } }
})
ipcMain.handle("favorites:list", async () => ({ success: true, favorites: customCapes.favorites(app.getPath("userData")) }))
ipcMain.handle("favorites:set", async (event, { kind, id, on } = {}) => {
    try { return { success: true, favorites: customCapes.setFavorite(app.getPath("userData"), String(kind), String(id), on === true) } }
    catch (e) { return { success: false, error: e.message || "Unbekannter Fehler" } }
})
ipcMain.handle("capes:sync", customCapeCall((ud, account) => customCapes.sync(ud, account, true)))
ipcMain.handle("capes:gallery", async () => {
    const ud = app.getPath("userData")
    try {
        const gallery = await customCapes.gallery(ud)
        return { success: true, gallery, ...customCapes.list(ud) }
    } catch (e) { return { success: false, error: e.message || "Unbekannter Fehler" } }
})
ipcMain.handle("capes:image", async (event, { id, anim } = {}) => {
    try { return { success: true, dataUrl: "data:image/png;base64," + (await customCapes.image(app.getPath("userData"), String(id), anim === true)).toString("base64") } }
    catch (e) { return { success: false, error: e.message || "Unbekannter Fehler" } }
})

ipcMain.handle("change-skin", async (event, { accessToken, skinData, skinUrl, variant, playerName }) => {
    try {
        variant = variant === "slim" ? "slim" : "classic"
        if (typeof accessToken !== "string" || accessToken.length < 20) throw new Error("Nicht angemeldet")
        if (skinUrl && (!/^https:\/\//i.test(String(skinUrl)) || String(skinUrl).length > 512)) throw new Error("Nur https-Links sind erlaubt")
        if (playerName && !/^[A-Za-z0-9_]{1,16}$/.test(String(playerName))) throw new Error("Ungültiger Spielername")

        if (skinData) {
            if (typeof skinData !== "string" || skinData.length > 700000) throw new Error("Skin-Datei ist zu groß")
            const base64 = skinData.replace(/^data:image\/png;base64,/, "")
            const buf = validateMinecraftSkinPng(Buffer.from(base64, "base64"))
            await uploadSkinMultipart(accessToken, buf, variant)
        } else if (skinUrl) {
            console.log("[SKIN] URL als PNG laden und per Multipart hochladen")
            const skinPng = await downloadSkinPng(skinUrl)
            await uploadSkinMultipart(accessToken, skinPng, variant)
        } else if (playerName) {
            console.log("[SKIN] Löse Spieler-Skin auf für:", playerName)
            const uuidRaw = await httpsGet(`https://api.mojang.com/users/profiles/minecraft/${playerName}`)
            const uuidData = JSON.parse(uuidRaw)
            const uuid = uuidData.id
            if (!uuid) throw new Error("Spieler nicht gefunden: " + playerName)
            const profileRaw = await httpsGet(`https://sessionserver.mojang.com/session/minecraft/profile/${uuid}`)
            const profile = JSON.parse(profileRaw)
            const texturesProp = profile.properties.find(p => p.name === "textures")
            if (!texturesProp) throw new Error("Keine Texturen im Profil gefunden")
            const textures = JSON.parse(Buffer.from(texturesProp.value, "base64").toString("utf8"))
            const resolvedUrl = textures.textures.SKIN && textures.textures.SKIN.url
            if (!resolvedUrl) throw new Error("Keine Skin-URL gefunden")
            console.log("[SKIN] Echte Skin-URL auflösen und als PNG hochladen")
            const skinPng = await downloadSkinPng(resolvedUrl)
            await uploadSkinMultipart(accessToken, skinPng, variant)
        } else {
            throw new Error("Kein Skin angegeben")
        }

        console.log("[SKIN] Skin erfolgreich geändert")
        return { success: true }
    } catch(err) {
        console.error("[SKIN] Fehler:", err)
        return { success: false, error: err.message }
    }
})

// Skin-Upload: POST /minecraft/profile/skins ausschließlich als multipart (variant + PNG-Datei).
// URL-Skins werden vorher heruntergeladen, da Mojangs Firewall JSON-URL-Uploads blockiert.
async function mojangSkinRequest(accessToken, contentType, body) {
    const headers = {
        "User-Agent": MOJANG_UA,
        "Accept": "application/json",
        "Authorization": `Bearer ${accessToken}`,
        "Content-Type": contentType
    }
    try {
        const { net } = require("electron")
        const res = await net.fetch("https://api.minecraftservices.com/minecraft/profile/skins", { method: "POST", headers, body })
        const text = await res.text()
        if (res.status >= 200 && res.status < 300) return text
        throw httpErr(res.status, text)
    } catch (e) {
        if (e && /^HTTP \d+/.test(String(e.message))) throw e   // echte Server-Antwort -> nicht nochmal versuchen
        // net.fetch nicht verfügbar / Netzwerkfehler -> Fallback auf https
    }
    return new Promise((resolve, reject) => {
        const req = https.request({
            method: "POST",
            host: "api.minecraftservices.com",
            path: "/minecraft/profile/skins",
            headers: { ...headers, "Content-Length": body.length }
        }, res => {
            const chunks = []
            res.on("data", chunk => chunks.push(chunk))
            res.on("error", reject)
            res.on("end", () => {
                const data = Buffer.concat(chunks).toString("utf8")
                if (res.statusCode >= 200 && res.statusCode < 300) resolve(data)
                else reject(httpErr(res.statusCode, data))
            })
        })
        req.setTimeout(30000, () => req.destroy(new Error("Zeitüberschreitung bei der Minecraft-API")))
        req.on("error", reject)
        req.end(body)
    })
}
function uploadSkinMultipart(accessToken, buffer, variant) {
    const boundary = "ShadowBoundary" + Date.now()
    const CRLF = "\r\n"
    const head1 = Buffer.from(`--${boundary}${CRLF}Content-Disposition: form-data; name="variant"${CRLF}${CRLF}${variant}${CRLF}`)
    const head2 = Buffer.from(`--${boundary}${CRLF}Content-Disposition: form-data; name="file"; filename="skin.png"${CRLF}Content-Type: image/png${CRLF}${CRLF}`)
    const tail  = Buffer.from(`${CRLF}--${boundary}--${CRLF}`)
    return mojangSkinRequest(accessToken, `multipart/form-data; boundary=${boundary}`, Buffer.concat([head1, head2, buffer, tail]))
}

const REDIRECT_CODES = [301, 302, 303, 307, 308]

function resolveRedirect(from, location) {
    try { return new URL(location, from).toString() } catch(e) { return location }
}

function httpsGet(url) {
    return new Promise((resolve, reject) => {
        const request = (u, hops) => {
            if(hops > 10) return reject(new Error("Zu viele Weiterleitungen"))
            const req = https.get(u, { headers: { "User-Agent": "ShadowClient/1.0" } }, res => {
                if(REDIRECT_CODES.includes(res.statusCode) && res.headers.location) {
                    res.resume()
                    { const nu = resolveRedirect(u, res.headers.location); if(!/^https:\/\//i.test(nu) || !isSafeModpackDownloadUrl(nu)) return reject(new Error("Weiterleitung auf Nicht-HTTPS blockiert")); return request(nu, hops + 1) }
                }
                // Als Bytes sammeln: Umlaute/Emojis können genau auf einer Chunk-Grenze liegen.
                const chunks = []
                let size = 0
                res.on("data", chunk => { chunks.push(chunk); size += chunk.length; if(size > 25 * 1024 * 1024) req.destroy(new Error("Antwort zu groß")) })
                res.on("error", reject) // Verbindungsabbruch mitten in der Antwort (sonst hängt der Aufruf für immer)
                res.on("end", () => {
                    if(res.statusCode >= 400) reject(new Error(`HTTP ${res.statusCode} für ${u}`))
                    else resolve(Buffer.concat(chunks).toString("utf8"))
                })
            })
            req.setTimeout(20000, () => req.destroy(new Error("Zeitüberschreitung bei der Modrinth-Anfrage")))
            req.on("error", reject)
        }
        request(url, 0)
    })
}

function httpsGetBuffer(url) {
    return new Promise((resolve, reject) => {
        const request = (u, hops) => {
            if(hops > 10) return reject(new Error("Zu viele Weiterleitungen"))
            const req = https.get(u, { headers: { "User-Agent": "ShadowClient/1.0" } }, res => {
                if(REDIRECT_CODES.includes(res.statusCode) && res.headers.location) {
                    res.resume()
                    { const nu = resolveRedirect(u, res.headers.location); if(!/^https:\/\//i.test(nu) || !isSafeModpackDownloadUrl(nu)) return reject(new Error("Weiterleitung auf Nicht-HTTPS blockiert")); return request(nu, hops + 1) }
                }
                if(res.statusCode >= 400) {
                    res.resume()
                    return reject(new Error(`HTTP ${res.statusCode} für ${u}`))
                }
                const chunks = []
                let got = 0
                res.on("data", chunk => { got += chunk.length; if(got > 300 * 1024 * 1024) { res.destroy(new Error("Antwort zu groß")); return } chunks.push(chunk) })
                res.on("end", () => resolve(Buffer.concat(chunks)))
                res.on("error", reject)
            })
            req.setTimeout(30000, () => req.destroy(new Error(`Zeitüberschreitung bei ${u}`)))
            req.on("error", reject)
        }
        request(url, 0)
    })
}

// Lädt in eine .part-Datei und benennt erst nach erfolgreichem Download um,
// damit abgebrochene Downloads nie als "bereits installiert" gelten.
function downloadFile(url, dest, hashes) {
    return new Promise((resolve, reject) => {
        const tmp = dest + ".part"
        const fail = (err) => { fs.unlink(tmp, () => {}); reject(err) }
        const request = (u, hops) => {
            if(hops > 10) return fail(new Error("Zu viele Weiterleitungen"))
            const req = https.get(u, { headers: { "User-Agent": "ShadowClient/1.0" } }, res => {
                if(REDIRECT_CODES.includes(res.statusCode) && res.headers.location) {
                    res.resume()
                    { const nu = resolveRedirect(u, res.headers.location); if(!/^https:\/\//i.test(nu) || !isSafeModpackDownloadUrl(nu)) return fail(new Error("Weiterleitung auf Nicht-HTTPS blockiert")); return request(nu, hops + 1) }
                }
                if(res.statusCode !== 200) {
                    res.resume()
                    return fail(new Error(`HTTP ${res.statusCode} für ${u}`))
                }
                const file = fs.createWriteStream(tmp)
                const MAX_DL = 600 * 1024 * 1024
                const algo = hashes && hashes.sha512 ? "sha512" : (hashes && hashes.sha1 ? "sha1" : null)
                const hasher = algo ? require("crypto").createHash(algo) : null
                let received = 0
                res.on("data", chunk => {
                    received += chunk.length
                    if(hasher) hasher.update(chunk)
                    if(received > MAX_DL) { req.destroy(new Error("Download überschreitet das Größenlimit")); file.destroy() }
                })
                res.pipe(file)
                file.on("error", fail)
                res.on("error", fail)
                file.on("finish", () => {
                    file.close(() => {
                        try {
                            if(hasher && hasher.digest("hex").toLowerCase() !== String(hashes[algo]).toLowerCase()) return fail(new Error("Prüfsumme stimmt nicht überein – Datei verworfen"))
                            if(fs.statSync(tmp).size === 0) return fail(new Error(`Leere Datei: ${dest}`))
                            fs.renameSync(tmp, dest)
                            resolve()
                        } catch(e) { fail(e) }
                    })
                })
            })
            req.on("error", fail)
            req.setTimeout(30000, () => req.destroy(new Error(`Zeitüberschreitung bei ${u}`)))
        }
        request(url, 0)
    })
}

async function downloadModrinthMod(modId, modName, mcVersion, modsDir) {
    const modParams = new URLSearchParams()
    modParams.set("game_versions", JSON.stringify([mcVersion]))
    modParams.set("loaders", JSON.stringify(["fabric"]))
    const url = `https://api.modrinth.com/v2/project/${modId}/version?${modParams.toString()}`
    const raw = await httpsGet(url)
    const versions = JSON.parse(raw)

    if(!versions || versions.length === 0) {
        console.log(`[MODS] Keine Version gefunden für ${modName} auf MC ${mcVersion}`)
        return null
    }

    const latest = versions[0]
    const file = latest.files.find(f => f.primary) || latest.files[0]

    if(!file) {
        console.log(`[MODS] Keine Datei gefunden für ${modName}`)
        return null
    }

    if(!isSafeModFilename(file.filename) || !/\.jar$/i.test(file.filename) || !isSafeModpackDownloadUrl(file.url)) {
        console.log(`[MODS] Unsichere Datei für ${modName} übersprungen`)
        return null
    }
    const destPath = path.join(modsDir, file.filename)
    const alreadyInstalled = fs.existsSync(destPath)

    if(!alreadyInstalled) {
        console.log(`[MODS] Downloading ${modName}: ${file.filename}`)
        await downloadFile(file.url, destPath, file.hashes)
    } else {
        console.log(`[MODS] ${modName} bereits installiert, überspringe Download`)
    }

    // Icon-URL aus Modrinth-Projekt-API holen und in mods-meta.json cachen.
    // Das machen wir auch wenn die Datei bereits existiert, falls das Icon noch fehlt.
    try {
        const metaFile = path.join(modsDir, "mods-meta.json")
        const meta = fs.existsSync(metaFile) ? JSON.parse(fs.readFileSync(metaFile, "utf8")) : {}
        if (!meta[file.filename] || !meta[file.filename].iconUrl) {
            const projectRaw = await httpsGet(`https://api.modrinth.com/v2/project/${modId}`)
            const project = JSON.parse(projectRaw)
            meta[file.filename] = {
                name: project.title || modName,
                iconUrl: project.icon_url || null,
                projectId: modId
            }
            fs.writeFileSync(metaFile, JSON.stringify(meta, null, 2))
        }
    } catch(e) {
        console.log(`[MODS] Icon-Fetch fehlgeschlagen für ${modName}:`, e.message)
    }

    return file.filename
}

// Neuester lokal vorhandener Fabric-Loader für diese MC-Version (für Starts ohne Internet)
function findInstalledFabric(versionRoot, version) {
    try {
        const dir = path.join(versionRoot, "versions")
        const found = fs.readdirSync(dir)
            .map(id => ({ id, m: /^fabric-loader-(.+?)-(.+)$/.exec(id) }))
            .filter(x => x.m && x.id === `fabric-loader-${x.m[1]}-${version}`)
            .map(x => ({ versionId: x.id, loaderVersion: x.m[1], file: path.join(dir, x.id, `${x.id}.json`) }))
            .filter(x => fs.existsSync(x.file))
            .sort((a, b) => fs.statSync(b.file).mtimeMs - fs.statSync(a.file).mtimeMs)[0]
        return found ? { versionId: found.versionId, loaderVersion: found.loaderVersion } : null
    } catch(e) { return null }
}

// Sucht höchstens einmal am Tag nach einem neuen Fabric Loader und legt ihn fertig für den nächsten Start bereit.
// Die Profil-Datei kommt zuletzt: Erst mit ihr gilt der Loader als installiert.
async function prepareNewFabric(version, versionRoot) {
    const stamp = path.join(versionRoot, ".loader-check")
    try { if(Date.now() - fs.statSync(stamp).mtimeMs < 24 * 3600 * 1000) return } catch(e) {}
    try {
        const current = findInstalledFabric(versionRoot, version)
        if(!current) return
        const loaders = JSON.parse(await httpsGet("https://meta.fabricmc.net/v2/versions/loader"))
        const next = (loaders.find(v => v.stable) || loaders[0]).version
        const id = `fabric-loader-${next}-${version}`
        const dir = path.join(versionRoot, "versions", id), json = path.join(dir, `${id}.json`)
        if(next !== current.loaderVersion && /^[A-Za-z0-9._+-]{1,40}$/.test(next) && !fs.existsSync(json)) {
            const profile = JSON.parse(await httpsGet(`https://meta.fabricmc.net/v2/versions/loader/${version}/${next}/profile/json`))
            if(profile.id !== id) return
            for(const lib of profile.libraries || []) {
                const [group, artifact, ver] = lib.name.split(":")
                const rel = `${group.replace(/\./g, "/")}/${artifact}/${ver}/${artifact}-${ver}.jar`
                const file = path.join(versionRoot, "libraries", rel)
                if(fs.existsSync(file)) continue
                fs.mkdirSync(path.dirname(file), { recursive: true })
                await downloadFile((lib.url || "https://maven.fabricmc.net/") + rel, file, lib.sha1 ? { sha1: lib.sha1 } : undefined)
            }
            // Spiel-Jar, Versionsdaten und Dateiliste sind dieselben: kopieren statt neu laden
            const oldDir = path.join(versionRoot, "versions", current.versionId)
            fs.mkdirSync(dir, { recursive: true })
            fs.copyFileSync(path.join(oldDir, `${current.versionId}.jar`), path.join(dir, `${id}.jar`))
            fs.copyFileSync(path.join(oldDir, `${version}.json`), path.join(dir, `${version}.json`))
            const indexes = path.join(versionRoot, "assets", "indexes")
            fs.copyFileSync(path.join(indexes, `${current.versionId}.json`), path.join(indexes, `${id}.json`))
            fs.writeFileSync(json + ".part", JSON.stringify(profile, null, 2))
            fs.renameSync(json + ".part", json)
            console.log(`[FABRIC] ${id} liegt für den nächsten Start bereit`)
        }
        fs.writeFileSync(stamp, "")
    } catch(e) { console.log("[FABRIC] Suche nach neuer Version übersprungen:", e.message) }
}

// Lädt fehlende Basis-Mods. Der Marker wird erst gesetzt, wenn kein Download fehlgeschlagen ist. So wird eine
// abgebrochene Erstinstallation beim nächsten Start ergänzt, statt Fabric API dauerhaft fehlen zu lassen.
async function installFabricBaseMods(version, versionRoot) {
    const marker = path.join(versionRoot, ".base-mods-complete")
    if(fs.existsSync(marker)) return
    const modsDir = path.join(versionRoot, "mods")
    fs.mkdirSync(modsDir, { recursive: true })
    let complete = true
    for(let i = 0; i < BASE_MODS.length; i++) {
        const mod = BASE_MODS[i]
        const have = profileManager.getRequiredMods(versionRoot).some(m => m.displayName === mod.name && fs.existsSync(path.join(modsDir, m.filename)))
        if(have) continue
        sendToUi("install-progress", {
            message: `Installiere Mod ${i + 1}/${BASE_MODS.length}: ${mod.name}`,
            percent: 60 + Math.floor((i / BASE_MODS.length) * 38)
        })
        try {
            const filename = await downloadModrinthMod(mod.id, mod.name, version, modsDir)
            if(filename) profileManager.markModAsRequired(versionRoot, filename, mod.name)
        } catch(e) {
            complete = false
            console.error(`[MODS] Fehler bei ${mod.name}:`, e.message)
        }
    }
    if(complete) { try { fs.writeFileSync(marker, String(Date.now())) } catch(e) {} }
}

ipcMain.handle("install-fabric", async (event, { version }) => {
    try {
        ensureVersionFolders(version)
        const versionRoot = getVersionRoot(version, "fabric")
        if(!fs.existsSync(versionRoot)) fs.mkdirSync(versionRoot, { recursive: true })

        // Schon installiert: ohne Internet sofort starten. Nach neuen Versionen wird später im Hintergrund gesucht.
        const ready = findInstalledFabric(versionRoot, version)
        if(ready) {
            await installFabricBaseMods(version, versionRoot)
            return { success: true, ...ready, cached: true }
        }

        sendToUi("install-progress", { message: "Lade Fabric Loader Version...", percent: 5 })

        let loaderVersion, profileRaw
        try {
            const loaders = JSON.parse(await httpsGet("https://meta.fabricmc.net/v2/versions/loader"))
            const stable = loaders.find(v => v.stable)
            loaderVersion = stable ? stable.version : loaders[0].version
            profileRaw = await httpsGet(`https://meta.fabricmc.net/v2/versions/loader/${version}/${loaderVersion}/profile/json`)
        } catch(netErr) {
            // Offline oder Fabric-Server nicht erreichbar: bereits installierten Loader verwenden.
            const installed = findInstalledFabric(versionRoot, version)
            if(!installed) throw netErr
            console.warn(`[FABRIC] Server nicht erreichbar (${netErr.message}), verwende ${installed.versionId}`)
            sendToUi("install-progress", { message: "Fabric bereits installiert!", percent: 100 })
            return { success: true, ...installed, cached: true }
        }

        sendToUi("install-progress", { message: `Fabric ${loaderVersion} gefunden...`, percent: 15 })

        const profile = JSON.parse(profileRaw)
        const fabricVersionId = profile.id

        sendToUi("install-progress", { message: "Speichere Fabric Profil...", percent: 25 })

        const versionDir = path.join(versionRoot, "versions", fabricVersionId)
        const fabricJson = path.join(versionDir, `${fabricVersionId}.json`)
        if (fs.existsSync(fabricJson)) {
            console.log(`[FABRIC] Bereits installiert: ${fabricVersionId}`)
            await installFabricBaseMods(version, versionRoot)
            sendToUi("install-progress", { message: "Fabric bereits installiert!", percent: 100 })
            return { success: true, loaderVersion, versionId: fabricVersionId, cached: true }
        }
        if(!fs.existsSync(versionDir)) fs.mkdirSync(versionDir, { recursive: true })
        fs.writeFileSync(path.join(versionDir, `${fabricVersionId}.json`), JSON.stringify(profile, null, 2))

        sendToUi("install-progress", { message: "Lade Fabric Libraries...", percent: 35 })

        const librariesDir = path.join(versionRoot, "libraries")
        if(!fs.existsSync(librariesDir)) fs.mkdirSync(librariesDir, { recursive: true })

        const libs = profile.libraries || []
        for(let i = 0; i < libs.length; i++) {
            const lib = libs[i]
            const percent = 35 + Math.floor((i / libs.length) * 25)
            sendToUi("install-progress", {
                message: `Library ${i + 1}/${libs.length}: ${lib.name}`,
                percent
            })

            if(lib.downloads && lib.downloads.artifact) {
                const artifact = lib.downloads.artifact
                const libPath = path.join(librariesDir, artifact.path)
                const libDir = path.dirname(libPath)
                if(!fs.existsSync(libDir)) fs.mkdirSync(libDir, { recursive: true })
                if(!fs.existsSync(libPath)) await downloadFile(artifact.url, libPath)
            } else if(lib.name) {
                const parts = lib.name.split(":")
                const [group, artifact, ver] = parts
                const groupPath = group.replace(/\./g, "/")
                const jarName = `${artifact}-${ver}.jar`
                const mavenPath = `${groupPath}/${artifact}/${ver}/${jarName}`
                const libPath = path.join(librariesDir, mavenPath)
                const libDir = path.dirname(libPath)
                if(!fs.existsSync(libDir)) fs.mkdirSync(libDir, { recursive: true })
                if(!fs.existsSync(libPath)) {
                    for(const base of [
                        "https://maven.fabricmc.net/",
                        "https://repo1.maven.org/maven2/"
                    ]) {
                        try { await downloadFile(base + mavenPath, libPath); break } catch(e) {}
                    }
                }
            }
        }

        await installFabricBaseMods(version, versionRoot)

        // Keine Shadow-Client-Mod herunterladen: Die bisherigen 1.0.0-/fixed-JARs
        // sind absichtlich deaktiviert, bis die neue Mod-URL bereitgestellt wird.

        sendToUi("install-progress", { message: "Alles installiert! Starte Minecraft...", percent: 100 })

        return { success: true, loaderVersion, versionId: fabricVersionId }

    } catch(err) {
        console.error("Fabric Fehler:", err)
        return { success: false, error: err.message }
    }
})

// ===== Forge =====

const FORGE_PROMOS_URL = "https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json"
const FORGE_MAVEN = "https://maven.minecraftforge.net/net/minecraftforge/forge/"

async function resolveForgeVersion(mcVersion) {
    const raw = await httpsGet(FORGE_PROMOS_URL)
    const promos = (JSON.parse(raw).promos) || {}
    return promos[`${mcVersion}-recommended`] || promos[`${mcVersion}-latest`] || null
}

// ===== Unterstützte MC-Versionen pro Loader (für die Versionsliste) =====
const loaderVersionCache = new Map()

async function fetchSupportedVersions(loader, versions) {
    const hit = loaderVersionCache.get(loader)
    if(hit && Date.now() - hit.t < 10 * 60 * 1000) return hit.v
    let supported
    if(loader === "fabric") {
        const d = JSON.parse(await httpsGet("https://meta.fabricmc.net/v2/versions/game"))
        const set = new Set(d.map(x => x.version))
        supported = versions.filter(v => set.has(v))
    } else if(loader === "forge") {
        const promos = JSON.parse(await httpsGet(FORGE_PROMOS_URL)).promos || {}
        const set = new Set(Object.keys(promos).map(k => k.replace(/-(latest|recommended)$/, "")))
        supported = versions.filter(v => set.has(v))
    } else if(loader === "neoforge") {
        const best = await neoforge.latest()
        supported = versions.filter(v => best.has(v))
    } else throw new Error("Unbekannter Loader")
    loaderVersionCache.set(loader, { t: Date.now(), v: supported })
    return supported
}

ipcMain.handle("get-loader-versions", async (event, { loader, versions } = {}) => {
    try {
        if(!MOD_LOADERS.includes(loader) || !Array.isArray(versions)) return { success: false, error: "Ungültige Anfrage" }
        const clean = versions.filter(v => isSafeVersion(v)).slice(0, 200)
        return { success: true, supported: await fetchSupportedVersions(loader, clean) }
    } catch(err) {
        return { success: false, error: err.message }
    }
})

function isZipFile(file) {
    try {
        const fd = fs.openSync(file, "r")
        const buf = Buffer.alloc(2)
        fs.readSync(fd, buf, 0, 2, 0)
        fs.closeSync(fd)
        return buf[0] === 0x50 && buf[1] === 0x4B // "PK"
    } catch(e) { return false }
}

// Neuester schon heruntergeladener Installer für diese MC-Version
function findForgeInstaller(version, installerDir) {
    try {
        const file = fs.readdirSync(installerDir)
            .filter(f => f.startsWith(`forge-${version}-`) && f.endsWith("-installer.jar") && isZipFile(path.join(installerDir, f)))
            .sort((a, b) => fs.statSync(path.join(installerDir, b)).mtimeMs - fs.statSync(path.join(installerDir, a)).mtimeMs)[0]
        return file ? { forgeVersion: file.slice(`forge-${version}-`.length, -"-installer.jar".length), installerPath: path.join(installerDir, file) } : null
    } catch(e) { return null }
}

// Gibt den Fehler zurück oder null
async function downloadForgeInstaller(version, forgeVersion, installerPath, onTry) {
    const full = `${version}-${forgeVersion}`
    // Einige alte Versionen haben die MC-Version nochmal als Suffix im Ordnernamen.
    const candidates = [
        `${FORGE_MAVEN}${full}/forge-${full}-installer.jar`,
        `${FORGE_MAVEN}${full}-${version}/forge-${full}-${version}-installer.jar`
    ]

    let lastError = null
    for(let i = 0; i < candidates.length; i++) {
        try {
            if(onTry) onTry(i)
            await downloadFile(candidates[i], installerPath)
            if(!isZipFile(installerPath)) {
                fs.unlinkSync(installerPath)
                throw new Error("Heruntergeladene Datei ist kein gültiger Forge-Installer")
            }
            lastError = null
            break
        } catch(e) {
            lastError = e
            console.error(`[FORGE] Download fehlgeschlagen (${candidates[i]}):`, e.message)
        }
    }
    return lastError
}

// Höchstens einmal am Tag: neueren Forge-Installer für den nächsten Start holen
async function prepareNewForge(version, versionRoot) {
    const stamp = path.join(versionRoot, ".loader-check")
    try { if(Date.now() - fs.statSync(stamp).mtimeMs < 24 * 3600 * 1000) return } catch(e) {}
    try {
        const next = await resolveForgeVersion(version)
        const file = next && path.join(versionRoot, "installers", `forge-${version}-${next}-installer.jar`)
        if(file && !fs.existsSync(file)) { const error = await downloadForgeInstaller(version, next, file); if(error) throw error }
        fs.writeFileSync(stamp, "")
    } catch(e) { console.log("[FORGE] Suche nach neuer Version übersprungen:", e.message) }
}

ipcMain.handle("install-forge", async (event, { version }) => {
    const send = (message, percent) => sendToUi("install-progress", { message, percent })
    try {
        ensureVersionFolders(version)
        const versionRoot = getVersionRoot(version, "forge")
        const modsDir = path.join(versionRoot, "mods")
        const installerDir = path.join(versionRoot, "installers")
        fs.mkdirSync(modsDir, { recursive: true })
        fs.mkdirSync(installerDir, { recursive: true })

        // Schon heruntergeladen: sofort starten. Nach neuen Versionen wird später im Hintergrund gesucht.
        const ready = findForgeInstaller(version, installerDir)
        if(ready) return { success: true, ...ready, cached: true }

        send("Suche Forge Version...", 5)
        const forgeVersion = await resolveForgeVersion(version)
        if(!forgeVersion) {
            return { success: false, error: `Für Minecraft ${version} gibt es (noch) kein Forge.` }
        }

        const full = `${version}-${forgeVersion}`
        const installerPath = path.join(installerDir, `forge-${full}-installer.jar`)

        if(fs.existsSync(installerPath) && isZipFile(installerPath)) {
            console.log(`[FORGE] Installer bereits vorhanden: ${installerPath}`)
            send("Forge bereits heruntergeladen!", 100)
            return { success: true, forgeVersion, installerPath, cached: true }
        }
        if(fs.existsSync(installerPath)) fs.unlinkSync(installerPath)

        const lastError = await downloadForgeInstaller(version, forgeVersion, installerPath, i => send(`Lade Forge ${forgeVersion} herunter...`, 20 + i * 20))
        if(lastError) {
            return { success: false, error: `Forge-Download fehlgeschlagen: ${lastError.message}` }
        }

        console.log(`[FORGE] Installer gespeichert: ${installerPath}`)
        send("Forge heruntergeladen!", 100)
        return { success: true, forgeVersion, installerPath }
    } catch(err) {
        console.error("[FORGE] Fehler:", err)
        return { success: false, error: err.message }
    }
})

// ===== NeoForge =====

ipcMain.handle("install-neoforge", async (event, { version }) => {
    const send = (message, percent) => sendToUi("install-progress", { message, percent })
    try {
        ensureVersionFolders(version)
        // Der Installer braucht Java schon vor dem Spielstart
        const getJava = async () => {
            const manual = readJavaPreference()
            if(manual && fs.existsSync(manual)) return manual
            return (await ensureJava(version, app.getPath("userData"), send)).javaPath
        }
        return { success: true, ...await neoforge.ensure(getVersionRoot(version, "neoforge"), version, getJava, send) }
    } catch(err) {
        console.error("[NEOFORGE] Fehler:", err)
        return { success: false, error: err.message }
    }
})

// ── Spielzeit (nur Zeit, in der Minecraft über den Shadow Client läuft) ──
const activePlaytimeFlushes = new Set() // laufende Spiele: beim Beenden des Launchers die letzte Minute sichern
const playtimeFile = () => path.join(app.getPath("userData"), "playtime.json")
function readPlaytime() {
    try {
        const d = JSON.parse(fs.readFileSync(playtimeFile(), "utf8"))
        return { totalMs: Math.max(0, Number(d.totalMs) || 0), sessions: Math.max(0, Number(d.sessions) || 0), byVersion: (d.byVersion && typeof d.byVersion === "object") ? d.byVersion : {}, lastPlayed: Number(d.lastPlayed) || 0 }
    } catch (e) { return { totalMs: 0, sessions: 0, byVersion: {}, lastPlayed: 0 } }
}
function addPlaytime(ms, label, newSession) {
    if (!(ms > 0) || ms > 24 * 3600 * 1000) return
    try {
        const d = readPlaytime()
        d.totalMs += ms
        if (newSession) d.sessions += 1
        const key = String(label || "unbekannt").slice(0, 40)
        if (Object.keys(d.byVersion).length < 200 || d.byVersion[key] !== undefined) d.byVersion[key] = (Number(d.byVersion[key]) || 0) + ms
        d.lastPlayed = Date.now()
        const tmp = playtimeFile() + ".tmp"
        fs.writeFileSync(tmp, JSON.stringify(d)); fs.renameSync(tmp, playtimeFile())
    } catch (e) {}
}
ipcMain.handle("get-playtime", async () => readPlaytime())

let launchInProgress = false
ipcMain.handle("play", async (event, data) => {
    if(launchInProgress) return { success: false, alreadyRunning: true, error: "Minecraft wird bereits gestartet" }
    launchInProgress = true
    try {
        // Falls der Cape-Server beim Auswählen nicht erreichbar war: jetzt nachholen.
        for (const tell of [customCapes.sync, customCapes.syncCosmetics]) {
            tell(app.getPath("userData"), { uuid: data.uuid, name: data.username, accessToken: data.accessToken })
                .catch(err => console.warn("[CAPES] Cape-Server:", err.message))
        }
        return await launchMinecraft(data)
    } catch(err) {
        console.error("[LAUNCH] Unerwarteter Fehler:", err)
        stopShadowConnect()
        return { success: false, error: err.message }
    } finally {
        launchInProgress = false
    }
})

async function launchMinecraft(data) {
    // Wie lange jeder Schritt dauert, steht im Log und in start-times.log (nur Zeiten, keine Kontodaten).
    const startedAt = Date.now(), steps = []
    let stepAt = startedAt
    const step = name => { const now = Date.now(); steps.push(`${name} ${now - stepAt}`); stepAt = now }
    // Alles, was vom Renderer kommt, wird geprüft, bevor es in Pfade oder Startparameter einfließt.
    if(!data || !isSafeVersion(data.version) || !ALL_TYPES.includes(data.type)) {
        return { success: false, error: "Ungültige Startparameter" }
    }
    if(!/^[A-Za-z0-9_]{1,16}$/.test(String(data.username || "")) || !/^[0-9a-f]{32}$/i.test(String(data.uuid || "").replace(/-/g, ""))) {
        return { success: false, error: "Ungültiges Konto" }
    }
    if(data.fabricVersionId && !/^[A-Za-z0-9._+-]{1,80}$/.test(String(data.fabricVersionId))) {
        return { success: false, error: "Ungültige Loader-Version" }
    }
    if((data.type === "forge") && data.forgeInstallerPath) {
        const installers = path.join(getVersionRoot(data.version, "forge"), "installers")
        const rel = path.relative(installers, String(data.forgeInstallerPath))
        if(rel.startsWith("..") || path.isAbsolute(rel)) return { success: false, error: "Ungültiger Forge-Installer" }
    }
    let serverLaunch = null
    if (data.server) {
        if (typeof data.server.ip !== "string" || !data.server.ip.trim() || data.server.ip.length > 255 || !/^[a-zA-Z0-9._:\-\[\]]+$/.test(data.server.ip) || data.server.ip.includes("..")) return { success: false, error: "Ungültige Server-Adresse" }
        const address = data.server.ip.trim()
        let host = address, port = 25565
        const v6 = address.match(/^\[([^\]]+)\](?::(\d{1,5}))?$/)
        if (v6) { host = v6[1]; port = Number(v6[2] || 25565) }
        else { const pos = address.lastIndexOf(":"); if (pos > 0 && address.indexOf(":") === pos && /^\d{1,5}$/.test(address.slice(pos + 1))) { host = address.slice(0,pos); port = Number(address.slice(pos+1)) } }
        if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return { success: false, error: "Ungültiger Server-Port" }
        serverLaunch = { host, port }
    }

    ensureVersionFolders(data.version)
    const versionRoot = getVersionRoot(data.version, typeToFolder(data.type))
    if(!fs.existsSync(versionRoot)) fs.mkdirSync(versionRoot, { recursive: true })

    // Fabric/Forge/NeoForge laufen in der eigenen Instanz des aktiven Profils (eigener Spielordner: Mods, Welten,
    // Einstellungen). Gibt es für Version + Loader noch kein Profil, wird automatisch eines angelegt.
    let gameDir = null
    let perfPackOn = false
    let refreshPackLater = null
    if (MOD_LOADERS.includes(data.type) || data.type === "vanilla") {
        try {
            const ud = app.getPath("userData")
            let profileId = profileManager.getActiveProfileForVersion(ud, data.version, data.type)
            if (data.type === "vanilla" && !profileId) {
                // Keep the normal Minecraft game directory until the user explicitly created a Vanilla profile.
                gameDir = null
            } else {
            if (!profileId) profileId = profileManager.createProfile(ud, "Standard", data.version, data.type).id
            const profile = profileManager.getProfile(ud, profileId)
            profileManager.ensureInstance(ud, profile, versionRoot)
            profileManager.seedRequiredMods(ud, profile, versionRoot)
            perfPackOn = profileManager.isPerfPackEnabled(profile)
            if(profile.loader === "fabric") {
                // Performance Pack passend zur Version - Fehler hier verhindern den Start nicht.
                const pack = perfPackOn && !perfSyncing.has(profile.id) ? perfPackReady(ud, profile) : null
                if(pack === "alt") refreshPackLater = () => { syncPerformancePack(ud, profile) }
                if(!pack) await syncPerformancePack(ud, profile, (message) => {
                    sendToUi("install-progress", { message, percent: 1 })
                })
            }
            gameDir = profileManager.instanceDir(ud, profileId)
            }
        } catch(e) {
            console.error("[PROFILE] Instanz vorbereiten fehlgeschlagen:", e.message)
            sendToUi("play-error", `Profil konnte nicht vorbereitet werden: ${e.message}`)
            return { success: false, error: e.message }
        }
    }

    step("Profil")

    // Java sicherstellen, bevor wir überhaupt versuchen zu starten. Das ist die
    // häufigste Ursache für lautlos fehlschlagende Starts auf frischen Linux-Systemen.
    let javaPath = null
    try {
        const manualJavaPath = readJavaPreference()
        if (manualJavaPath) {
            if (!fs.existsSync(manualJavaPath) || !fs.statSync(manualJavaPath).isFile()) throw new Error("Der manuell ausgewählte Java-Pfad existiert nicht mehr. Wähle in Settings → Java einen gültigen Java-Ordner oder stelle auf Automatisch um.")
            javaPath = manualJavaPath
            sendToUi("install-progress", { message: "Verwende manuell ausgewähltes Java…", percent: 25 })
            console.log(`[JAVA] Manuell ausgewähltes Java: ${javaPath}`)
        } else {
            sendToUi("install-progress", { message: "Bereite Java für Minecraft vor…", percent: 1 })
            const javaResult = await ensureJava(data.version, app.getPath("userData"), (message, percent) => {
                sendToUi("install-progress", { message, percent: Math.floor(percent * 0.3) })
            })
            javaPath = javaResult.javaPath
            console.log(`[JAVA] Verwende automatisch ausgewähltes Java ${javaResult.major} (${javaResult.source}): ${javaPath}`)
        }
        sendToUi("install-progress", { message: "Java bereit, starte Minecraft…", percent: 30 })
    } catch(err) {
        console.error("[JAVA] Konnte Java nicht bereitstellen:", err)
        sendToUi("play-error", `Java konnte nicht gestartet werden: ${err.message}`)
        return { success: false, error: err.message }
    }

    step("Java")

    if (data.type === "forge" && (!data.forgeInstallerPath || !fs.existsSync(data.forgeInstallerPath))) {
        sendToUi("play-error", "Forge-Installer nicht gefunden. Bitte nochmal auf Spielen klicken.")
        return { success: false, error: "Forge-Installer fehlt" }
    }

    if (data.type === "fabric" && !data.fabricVersionId) {
        sendToUi("play-error", `${LOADER_LABELS[data.type]} ist nicht installiert. Bitte nochmal auf Spielen klicken.`)
        return { success: false, error: "Loader-Version fehlt" }
    }

    let neoArgs = null, neoVersionId
    if (data.type === "neoforge") {
        try {
            neoVersionId = neoforge.find(versionRoot, data.version).versionId
            neoArgs = neoforge.javaArgs(versionRoot, neoVersionId)
        } catch(e) {
            sendToUi("play-error", `${LOADER_LABELS[data.type]} ist nicht installiert. Bitte nochmal auf Spielen klicken.`)
            return { success: false, error: "Loader-Version fehlt" }
        }
    }

    // Shadow-Client-Mod: Teil des Performance Packs, nur Fabric mit einer Version aus CLIENT_CORE_JARS und nur bei aktivem Pack.
    // Wird per -Dfabric.addMods geladen (nicht im mods-Ordner). Fehlt die Jar, startet das Spiel normal.
    const coreJvmArgs = []
    const extraMods = []
    let cosmetics = false
    if (data.type === "fabric" && Object.hasOwn(CLIENT_CORE_JARS, data.version) && perfPackOn) {
        const coreJar = findClientCoreJar(data.version)
        let dupe = false
        try { dupe = !!gameDir && fs.readdirSync(path.join(gameDir, "mods")).some(f => /^shadow-?client.*\.jar$/i.test(f)) } catch (_) {}
        if (dupe) {
            console.warn("[CLIENT-CORE] Shadow-Client-Mod liegt schon im mods-Ordner - eingebaute Version wird übersprungen")
        } else if (coreJar) {
            extraMods.push(coreJar)
            cosmetics = true
            console.log(`[CLIENT-CORE] Lade ${coreJar}`)
            // Die Mod zeigt ihre Texte in der Sprache des Launchers. Mods, die das noch nicht können, ignorieren die Angabe.
            if (MOD_LANGUAGES.includes(data.language)) coreJvmArgs.push(`-Dshadowclient.language=${data.language}`)
        } else {
            console.warn(`[CLIENT-CORE] client/${CLIENT_CORE_JARS[data.version]} fehlt`)
        }
    }
    // Cosmetics: Die Shadow-Client-Mod liest das gewählte Cape selbst aus dem Ordner custom-capes und kann es dort auch ändern.
    // Klappt etwas nicht, startet das Spiel ohne.
    if (cosmetics && data.uuid) {
        try {
            await customCapes.settled()
            customCapes.changedInGame()
            coreJvmArgs.push(`-Dshadowclient.capeServer=${customCapes.SERVER}`, `-Dshadowclient.cosmeticsServer=${customCapes.COSMETICS}`, `-Dshadowclient.capeOwner=${data.uuid}`, `-Dshadowclient.capeDir=${customCapes.folder(app.getPath("userData"))}`)
        } catch (e) { console.warn("[CAPE] Custom Cape übersprungen:", e.message) }
    }
    if (extraMods.length) coreJvmArgs.unshift(`-Dfabric.addMods=${extraMods.join(path.delimiter)}`)

    step("Cape")

    const opts = {
        authorization: {
            access_token: data.accessToken,
            client_token: data.clientToken,
            uuid: data.uuid,
            name: data.username
        },
        root: versionRoot,
        version: {
            number: data.version,
            type: data.type === "fabric" ? "fabric" : "release",
            custom: data.type === "fabric" ? (data.fabricVersionId || undefined) : neoVersionId
        },
        forge: data.type === "forge" ? data.forgeInstallerPath : undefined,
        overrides: gameDir ? { gameDirectory: gameDir } : undefined,
        memory: {
            max: selectedRam,
            min: "2G"
        },
        javaPath: javaPath !== "java" ? gameJava(javaPath) : undefined,
        customArgs: neoArgs || (coreJvmArgs.length ? coreJvmArgs : undefined),
        customLaunchArgs: serverLaunch ? (data.version.startsWith("1.") && Number(data.version.split(".")[1]) < 20 ? ["--server", serverLaunch.host.includes(":") ? `[${serverLaunch.host}]` : serverLaunch.host, "--port", String(serverLaunch.port)] : ["--quickPlayMultiplayer", `${serverLaunch.host.includes(":") ? `[${serverLaunch.host}]` : serverLaunch.host}:${serverLaunch.port}`]) : undefined
    }

    const READY_RE = /Sound engine started|OpenAL initialized|Backend library: LWJGL|Created: \d+x\d+/i
    const forgeMarker = path.join(versionRoot, ".first-run-done")
    let attempt = 0
    // Merken, ob Shadow Client selbst beim Start von Minecraft minimiert wurde.
    // Nur dann wird das Fenster nach Spielende automatisch zurückgeholt.
    let launcherMinimizedByMinecraft = false
    const restoreLauncherAfterMinecraft = () => {
        if (!launcherMinimizedByMinecraft) return
        launcherMinimizedByMinecraft = false
        try {
            const win = mainWindow
            if (!win || win.isDestroyed()) return
            if (win.isMinimized() || wine.active) stepBack()
            if (!win.isVisible()) win.show()
            try { app.focus({ steal: true }) } catch (_) {}
            win.focus()
            console.log("[LAUNCH] Shadow Client nach Minecraft-Spielende wiederhergestellt")
        } catch (err) {
            console.warn("[LAUNCH] Launcher konnte nach Minecraft-Spielende nicht fokussiert werden:", err.message)
        }
    }

    const startGame = async () => {
        const launcher = new Client()
        let becameReady = false
        let playTimer = null, playLast = 0, playLabel = `${data.version || "?"} ${data.type || "vanilla"}`
        const flushPlaytime = (first) => { if(!playLast) return; const now = Date.now(); addPlaytime(now - playLast, playLabel, !!first); playLast = now }
        const flushOnQuit = () => flushPlaytime(false)
        const stopPlaytime = () => { activePlaytimeFlushes.delete(flushOnQuit); if(playTimer) { clearInterval(playTimer); playTimer = null } flushPlaytime(false); playLast = 0 }
        const markReady = () => {
            if(becameReady) return
            becameReady = true
            step("Spiel")
            const line = `${data.version} ${data.type}: ${steps.join(", ")}, gesamt ${Date.now() - startedAt} ms`
            console.log("[START]", line)
            try {
                const file = path.join(app.getPath("userData"), "start-times.log")
                const lines = fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).slice(-49) : []
                fs.writeFileSync(file, [...lines, `${new Date().toISOString().slice(0, 19)} ${line}`].join("\n") + "\n")
            } catch(e) {}
            require("./fast-launch").markForCheck(versionRoot, false)
            // Neue Loader-Versionen erst holen, wenn das Spiel längst läuft
            const prepare = data.type === "fabric" ? prepareNewFabric : data.type === "forge" ? prepareNewForge : null
            if(prepare) setTimeout(() => prepare(data.version, versionRoot), 90000).unref?.()
            playLast = Date.now()
            addPlaytime(0.0001, playLabel, true)
            playTimer = setInterval(() => flushPlaytime(false), 60000)
            activePlaytimeFlushes.add(flushOnQuit)
            sendToUi("mc-ready")
            if (data.minimizeOnLaunch !== false && mainWindow && !mainWindow.isDestroyed() && !mainWindow.isMinimized()) {
                stepAside()
                launcherMinimizedByMinecraft = true
            }
        }

        // MCLC meldet jeden einzelnen Netzwerk-Chunk (tausende pro Sekunde). Mehr als ~15 Anzeigen pro Sekunde
        // sieht niemand, sie bremsen aber Download und Oberfläche.
        let lastProgressAt = 0
        const progressDue = () => { const now = Date.now(); if(now - lastProgressAt < 66) return false; lastProgressAt = now; return true }

        launcher.on("download-status", (e) => {
            if(!progressDue()) return
            const percent = e.total ? Math.floor((e.current / e.total) * 100) : 0
            sendToUi("mc-download-progress", {
                message: `Downloading: ${e.name}`,
                percent
            })
        })

        launcher.on("progress", (e) => {
            const percent = e.total ? Math.floor((e.task / e.total) * 100) : 0
            if(percent < 100 && !progressDue()) return
            sendToUi("mc-download-progress", {
                message: `${e.type}: ${e.task}/${e.total}`,
                percent
            })
        })

        // MCLC selbst sendet kein "ready"-Event: Spielstart wird deshalb an der Game-Ausgabe erkannt.
        launcher.on("ready", markReady)
        launcher.on("debug", (e) => console.log("[MCLC]:", redact(e)))
        launcher.on("data", (e) => {
            console.log(redact(e))
            if(!becameReady && READY_RE.test(String(e))) markReady()
        })

        launcher.on("close", async (code) => {
            stopPlaytime()
            const exitCode = typeof code === "number" ? code : (code && code.code)
            // Exit-Code 0 = Minecraft wurde ganz normal beendet -> kein Absturz.
            const cleanExit = exitCode === 0
            const looksLikeCrash = !cleanExit

            // Forge: Beim allerersten Start schlägt der Start häufig fehl, weil Forge sich erst
            // zusammenbaut. Der zweite Start klappt dann. Deshalb einmalig automatisch wiederholen.
            if(looksLikeCrash && !becameReady && data.type === "forge" && attempt === 0 && !fs.existsSync(forgeMarker)) {
                attempt++
                try { fs.writeFileSync(forgeMarker, String(Date.now())) } catch(e) {}
                console.log("[FORGE] Erster Start fehlgeschlagen, starte automatisch erneut...")
                sendToUi("install-progress", { message: "Forge wird fertig eingerichtet, starte neu...", percent: 95 })
                return startGame()
            }

            if(data.type === "forge" && (becameReady || cleanExit)) {
                try { fs.writeFileSync(forgeMarker, String(Date.now())) } catch(e) {}
            }

            // Erst nach einem eventuellen Forge-Erststart-Retry zurückholen.
            // So bleibt das Launcher-Fenster während eines automatischen Neustarts minimiert.
            restoreLauncherAfterMinecraft()
            stopShadowConnect()
            // Gar nicht erst hochgekommen: beim nächsten Mal alle Dateien gründlich prüfen
            if(looksLikeCrash && !becameReady) require("./fast-launch").markForCheck(versionRoot, true)
            // Erst nach dem Spielen, weil der Installer den PC kurz auslastet
            if(data.type === "neoforge" && becameReady) neoforge.update(versionRoot, data.version, javaPath)
            if(refreshPackLater) { refreshPackLater(); refreshPackLater = null }
            if (mainWindow && !mainWindow.isDestroyed()) {
                sendToUi("mc-closed", { code: exitCode, ok: cleanExit })
            }
        })

        try {
            if (process.platform === "linux") {
                sendToUi("install-progress", { message: "Starte ShadowClient-Connect…", percent: 31 })
                const connectResult = await startShadowConnect()
                if (!connectResult.success) {
                    stopShadowConnect()
                    const message = `ShadowClient-Connect konnte nicht gestartet werden: ${connectResult.reason}`
                    sendToUi("play-error", message)
                    return { success: false, error: message }
                }
            }

            const proc = await launcher.launch(opts)
            step("Dateien")
            if(!proc) {
                require("./fast-launch").markForCheck(versionRoot, true)
                stopShadowConnect()
                sendToUi("play-error", "Minecraft konnte nicht gestartet werden. Details stehen im Log.")
                return { success: false, error: "Start fehlgeschlagen" }
            }
        } catch(err) {
            stopShadowConnect()
            console.error("[LAUNCH] Fehler:", err)
            sendToUi("play-error", `Start fehlgeschlagen: ${err.message}`)
            return { success: false, error: err.message }
        }
        return { success: true }
    }

    return await startGame()
}
