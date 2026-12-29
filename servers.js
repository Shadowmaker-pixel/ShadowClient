// Lokaler Minecraft-Server-Manager: Installation (Vanilla, Paper, Purpur, Folia, Spigot, Bukkit,
// Fabric, Forge, NeoForge), Start/Stop, Konsole und server.properties.
const { spawn, execFile } = require("child_process")
const fs = require("fs")
const path = require("path")
const net = require("./net")
const { isSafeId, isSafeVersion, requireId, isInside } = require("./util")

const SOFTWARE = [
    { id: "vanilla",  label: "Vanilla",   desc: "Offizieller Mojang-Server",                    group: "Vanilla" },
    { id: "paper",    label: "Paper",     desc: "Schnell & stabil, Plugins (Bukkit/Spigot)",     group: "Plugins" },
    { id: "purpur",   label: "Purpur",    desc: "Paper-Fork mit vielen Zusatzoptionen",          group: "Plugins" },
    { id: "folia",    label: "Folia",     desc: "Multithreaded Paper (ab 1.19.4)",               group: "Plugins" },
    { id: "spigot",   label: "Spigot",    desc: "Wird lokal gebaut (BuildTools, dauert länger)", group: "Plugins", build: true },
    { id: "bukkit",   label: "Bukkit",    desc: "CraftBukkit, lokal gebaut (BuildTools)",        group: "Plugins", build: true },
    { id: "fabric",   label: "Fabric",    desc: "Leichter Mod-Loader",                           group: "Mods" },
    { id: "forge",    label: "Forge",     desc: "Klassischer Mod-Loader",                        group: "Mods" },
    { id: "neoforge", label: "NeoForge",  desc: "Moderner Forge-Nachfolger (ab 1.20.1)",         group: "Mods" }
]
const SOFTWARE_IDS = SOFTWARE.map(s => s.id)

const STATUS = { OFFLINE: "offline", INSTALLING: "installing", STARTING: "starting", ONLINE: "online", STOPPING: "stopping" }

function cmpVersion(a, b) {
    const pa = String(a).split(/[.-]/).map(x => parseInt(x, 10) || 0)
    const pb = String(b).split(/[.-]/).map(x => parseInt(x, 10) || 0)
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const d = (pb[i] || 0) - (pa[i] || 0)
        if (d) return d
    }
    return 0
}

module.exports = function registerServers({ ipcMain, app, getWindow, ensureJava, shell }) {
    const root = path.join(app.getPath("userData"), "servers")
    const runtime = new Map() // id -> { proc, status, log: [], stopTimer, startedAt, installing }
    const versionCache = new Map()

    const send = (channel, payload) => {
        const win = getWindow()
        if (win && !win.isDestroyed()) win.webContents.send(channel, payload)
    }
    const rt = (id) => {
        if (!runtime.has(id)) runtime.set(id, { proc: null, status: STATUS.OFFLINE, log: [], stopTimer: null, startedAt: 0 })
        return runtime.get(id)
    }
    const setStatus = (id, status) => { rt(id).status = status; send("server:status", { id, status }) }
    const pushLog = (id, line) => {
        const r = rt(id)
        r.log.push(line)
        if (r.log.length > 1500) r.log.splice(0, r.log.length - 1500)
        send("server:console", { id, line })
    }

    const serverDir = (id) => path.join(root, requireId(id, "Server-ID"))
    const readConfig = (id) => JSON.parse(fs.readFileSync(path.join(serverDir(id), "server.json"), "utf8"))
    const writeConfig = (id, cfg) => fs.writeFileSync(path.join(serverDir(id), "server.json"), JSON.stringify(cfg, null, 2))

    // PaperMC Downloads Service (Fill v3) verlangt einen eindeutigen User-Agent mit Kontakt.
    const FILL = "https://fill.papermc.io/v3"
    const FILL_HEADERS = { "User-Agent": "ShadowClient/1.1 (Minecraft launcher; https://github.com/shadowclient)", "Accept": "application/json" }

    // ---------- Versionslisten ----------
    async function cached(key, fn) {
        const hit = versionCache.get(key)
        if (hit && Date.now() - hit.t < 10 * 60 * 1000) return hit.v
        const v = await fn()
        versionCache.set(key, { t: Date.now(), v })
        return v
    }

    async function vanillaReleases() {
        return cached("vanilla", async () => {
            const m = await net.getJson("https://piston-meta.mojang.com/mc/game/version_manifest_v2.json")
            return m.versions.filter(v => v.type === "release").map(v => v.id)
        })
    }

    async function getVersions(software) {
        switch (software) {
            case "vanilla": return await vanillaReleases()
            case "spigot":
            case "bukkit": return (await vanillaReleases()).filter(v => cmpVersion(v, "1.8") <= 0)
            case "paper":
            case "folia": return cached(software, async () => {
                // Neue Fill-API v3 (die alte v2-API liefert HTTP 410). "versions" ist nach Gruppen sortiert.
                const d = await net.getJson(`${FILL}/projects/${software}`, { headers: FILL_HEADERS })
                const all = Array.isArray(d.versions) ? d.versions : Object.values(d.versions || {}).flat()
                return all.filter(v => /^\d+\.\d+(\.\d+)?$/.test(v)).sort(cmpVersion)
            })
            case "purpur": return cached("purpur", async () => {
                const d = await net.getJson("https://api.purpurmc.org/v2/purpur")
                return d.versions.filter(v => /^\d+\.\d+(\.\d+)?$/.test(v)).sort(cmpVersion)
            })
            case "fabric": return cached("fabric", async () => {
                const d = await net.getJson("https://meta.fabricmc.net/v2/versions/game")
                return d.filter(v => v.stable).map(v => v.version)
            })
            case "forge": return cached("forge", async () => {
                const d = await net.getJson("https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json")
                const set = new Set(Object.keys(d.promos || {}).map(k => k.replace(/-(latest|recommended)$/, "")))
                return [...set].filter(v => /^\d+\.\d+(\.\d+)?$/.test(v)).sort(cmpVersion)
            })
            case "neoforge": return cached("neoforge", async () => {
                const d = await net.getJson("https://maven.neoforged.net/api/maven/versions/releases/net/neoforged/neoforge")
                const set = new Set()
                for (const v of d.versions || []) {
                    // Neues Schema ab Minecraft 26: 26.1.2.x -> MC 26.1.2, 26.1.0.x -> MC 26.1
                    const n = /^(\d+)\.(\d+)\.(\d+)\./.exec(v)
                    if (n && Number(n[1]) >= 26) { set.add(n[3] === "0" ? `${n[1]}.${n[2]}` : `${n[1]}.${n[2]}.${n[3]}`); continue }
                    const m = /^(\d+)\.(\d+)\./.exec(v)
                    if (!m || m[1] === "0") continue
                    set.add(m[2] === "0" ? `1.${m[1]}` : `1.${m[1]}.${m[2]}`)
                }
                return [...set].sort(cmpVersion)
            })
            default: throw new Error("Unbekannte Server-Software")
        }
    }

    // ---------- Hilfsfunktionen für Installation ----------
    function runProcess(javaPath, args, cwd, onLine) {
        return new Promise((resolve, reject) => {
            const p = spawn(javaPath, args, { cwd, windowsHide: true })
            let tail = ""
            p.stdout.setEncoding("utf8")
            p.stderr.setEncoding("utf8")
            const feed = (chunk) => {
                tail += chunk
                const lines = tail.split(/\r?\n/)
                tail = lines.pop()
                lines.forEach(l => l.trim() && onLine && onLine(l.trim()))
            }
            p.stdout.on("data", feed)
            p.stderr.on("data", feed)
            p.on("error", reject)
            p.on("close", code => code === 0 ? resolve() : reject(new Error(`Prozess beendet mit Code ${code}`)))
        })
    }

    function gitAvailable() {
        return new Promise(resolve => execFile("git", ["--version"], { windowsHide: true }, err => resolve(!err)))
    }

    function writeJvmArgs(dir, ramMb) {
        fs.writeFileSync(path.join(dir, "user_jvm_args.txt"), `-Xms${Math.min(1024, ramMb)}M\n-Xmx${ramMb}M\n`)
    }

    function findArgsFile(dir, groupPath) {
        const base = path.join(dir, "libraries", ...groupPath)
        if (!fs.existsSync(base)) return null
        const file = process.platform === "win32" ? "win_args.txt" : "unix_args.txt"
        for (const v of fs.readdirSync(base)) {
            const p = path.join(base, v, file)
            if (fs.existsSync(p)) return path.relative(dir, p).split(path.sep).join("/")
        }
        return null
    }

    async function installServer(cfg, report) {
        const dir = serverDir(cfg.id)
        const v = cfg.mcVersion
        const sw = cfg.software
        report("Prüfe Java...", 2)
        const java = await ensureJava(v, app.getPath("userData"), (m, p) => report(m, 2 + Math.floor((p || 0) * 0.15)))
        cfg.javaPath = java.javaPath

        const jar = path.join(dir, "server.jar")
        const dl = (url, dest, label, from = 20, to = 80) => net.download(url, dest, p => report(label, from + Math.floor(p * (to - from) / 100)))

        if (sw === "vanilla") {
            report("Lade Versionsinformationen...", 20)
            const manifest = await net.getJson("https://piston-meta.mojang.com/mc/game/version_manifest_v2.json")
            const entry = manifest.versions.find(x => x.id === v)
            if (!entry) throw new Error(`Minecraft ${v} nicht gefunden`)
            const info = await net.getJson(entry.url)
            if (!info.downloads || !info.downloads.server) throw new Error(`Für ${v} gibt es keinen Server-Download`)
            await dl(info.downloads.server.url, jar, "Lade Vanilla-Server herunter...")
            cfg.launch = { type: "jar", jar: "server.jar" }
        } else if (sw === "paper" || sw === "folia") {
            report("Suche neuesten Build...", 20)
            const b = await net.getJson(`${FILL}/projects/${sw}/versions/${v}/builds`, { headers: FILL_HEADERS })
            const list = (Array.isArray(b) ? b : (b.builds || [])).filter(x => x && x.downloads && x.downloads["server:default"])
            const byNewest = (a, c) => (c.id || 0) - (a.id || 0)
            const stable = list.filter(x => String(x.channel || "STABLE").toUpperCase() === "STABLE").sort(byNewest)
            const build = stable[0] || list.sort(byNewest)[0]
            if (!build) throw new Error(`Kein ${sw}-Build für ${v} gefunden`)
            await dl(build.downloads["server:default"].url, jar, `Lade ${sw} (Build ${build.id})...`)
            cfg.build = build.id
            cfg.launch = { type: "jar", jar: "server.jar" }
        } else if (sw === "purpur") {
            await dl(`https://api.purpurmc.org/v2/purpur/${v}/latest/download`, jar, "Lade Purpur herunter...", 20, 80)
            cfg.launch = { type: "jar", jar: "server.jar" }
        } else if (sw === "fabric") {
            report("Suche Fabric-Versionen...", 20)
            const loaders = await net.getJson("https://meta.fabricmc.net/v2/versions/loader")
            const installers = await net.getJson("https://meta.fabricmc.net/v2/versions/installer")
            const loader = (loaders.find(l => l.stable) || loaders[0]).version
            const installer = (installers.find(i => i.stable) || installers[0]).version
            await dl(`https://meta.fabricmc.net/v2/versions/loader/${v}/${loader}/${installer}/server/jar`, jar, "Lade Fabric-Server herunter...")
            cfg.loaderVersion = loader
            cfg.launch = { type: "jar", jar: "server.jar" }
        } else if (sw === "forge" || sw === "neoforge") {
            let installerUrl, installerName
            if (sw === "forge") {
                report("Suche Forge-Version...", 20)
                const promos = (await net.getJson("https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json")).promos || {}
                const fv = promos[`${v}-recommended`] || promos[`${v}-latest`]
                if (!fv) throw new Error(`Für Minecraft ${v} gibt es kein Forge`)
                cfg.loaderVersion = fv
                installerName = `forge-${v}-${fv}-installer.jar`
                installerUrl = `https://maven.minecraftforge.net/net/minecraftforge/forge/${v}-${fv}/${installerName}`
            } else {
                report("Suche NeoForge-Version...", 20)
                const list = (await net.getJson("https://maven.neoforged.net/api/maven/versions/releases/net/neoforged/neoforge")).versions || []
                const m = /^1\.(\d+)(?:\.(\d+))?$/.exec(v)
                const y = /^(\d{2,})\.(\d+)(?:\.(\d+))?$/.exec(v)
                if (!m && !y) throw new Error(`Ungültige Version ${v}`)
                const prefix = m ? `${m[1]}.${m[2] || "0"}.` : `${y[1]}.${y[2]}.${y[3] || "0"}.`
                const candidates = list.filter(x => x.startsWith(prefix) && !/alpha|beta|snapshot/i.test(x)).sort(cmpVersion)
                const nv = candidates[0] || list.filter(x => x.startsWith(prefix)).sort(cmpVersion)[0]
                if (!nv) throw new Error(`Für Minecraft ${v} gibt es kein NeoForge`)
                cfg.loaderVersion = nv
                installerName = `neoforge-${nv}-installer.jar`
                installerUrl = `https://maven.neoforged.net/releases/net/neoforged/neoforge/${nv}/${installerName}`
            }
            const installerPath = path.join(dir, installerName)
            await dl(installerUrl, installerPath, "Lade Installer herunter...", 15, 40)
            report("Installiere Server (kann einige Minuten dauern)...", 42)
            let n = 0
            await runProcess(java.javaPath, ["-jar", installerName, "--installServer"], dir, line => {
                n++
                report(line.slice(0, 90), Math.min(94, 42 + Math.floor(n / 3)))
                pushLog(cfg.id, "[Installer] " + line)
            })
            const argsFile = sw === "forge"
                ? findArgsFile(dir, ["net", "minecraftforge", "forge"])
                : findArgsFile(dir, ["net", "neoforged", "neoforge"])
            if (argsFile) {
                writeJvmArgs(dir, cfg.ramMb)
                cfg.launch = { type: "args", argsFile }
            } else {
                const jarName = fs.readdirSync(dir).find(f => /^forge-.*\.jar$/i.test(f) && !/installer/i.test(f))
                if (!jarName) throw new Error("Nach der Installation wurde keine Server-Datei gefunden")
                cfg.launch = { type: "jar", jar: jarName }
            }
            try { fs.unlinkSync(installerPath) } catch (e) {}
        } else if (sw === "spigot" || sw === "bukkit") {
            if (process.platform !== "win32" && !(await gitAvailable())) {
                throw new Error("Für Spigot/Bukkit wird Git benötigt (BuildTools). Bitte Git installieren und erneut versuchen.")
            }
            const buildDir = path.join(dir, "build")
            fs.mkdirSync(buildDir, { recursive: true })
            await dl("https://hub.spigotmc.org/jenkins/job/BuildTools/lastSuccessfulBuild/artifact/target/BuildTools.jar", path.join(buildDir, "BuildTools.jar"), "Lade BuildTools herunter...", 15, 25)
            report("Baue Server (das dauert mehrere Minuten)...", 28)
            let n = 0
            const args = ["-jar", "BuildTools.jar", "--rev", v]
            if (sw === "bukkit") args.push("--compile", "craftbukkit")
            await runProcess(java.javaPath, args, buildDir, line => {
                n++
                report(line.slice(0, 90), Math.min(95, 28 + Math.floor(n / 12)))
                pushLog(cfg.id, "[BuildTools] " + line)
            })
            const built = path.join(buildDir, `${sw === "bukkit" ? "craftbukkit" : "spigot"}-${v}.jar`)
            if (!fs.existsSync(built)) throw new Error("BuildTools hat keine Server-Datei erzeugt")
            fs.copyFileSync(built, jar)
            cfg.launch = { type: "jar", jar: "server.jar" }
        } else {
            throw new Error("Unbekannte Server-Software")
        }

        // Grundkonfiguration
        const propsFile = path.join(dir, "server.properties")
        if (!fs.existsSync(propsFile)) {
            fs.writeFileSync(propsFile, `server-port=${cfg.port}\nmotd=${cfg.name.replace(/[\r\n]/g, " ")}\n`)
        }
        if (cfg.eulaAccepted) fs.writeFileSync(path.join(dir, "eula.txt"), "# Minecraft EULA akzeptiert über Shadow Client\neula=true\n")
        report("Fertig!", 100)
        return cfg
    }

    // ---------- Prozess-Steuerung ----------
    async function startServer(id) {
        const r = rt(id)
        if (r.proc || r.status !== STATUS.OFFLINE) throw new Error("Server läuft bereits oder wird installiert")
        const cfg = readConfig(id)
        if (!cfg.installed || !cfg.launch) throw new Error("Server ist noch nicht fertig installiert")
        const dir = serverDir(id)
        if (!cfg.eulaAccepted) throw new Error("Die Minecraft-EULA wurde nicht akzeptiert")

        setStatus(id, STATUS.STARTING)
        let javaPath = cfg.javaPath
        if (!javaPath || !fs.existsSync(javaPath)) {
            try {
                const j = await ensureJava(cfg.mcVersion, app.getPath("userData"))
                javaPath = j.javaPath
                cfg.javaPath = javaPath
                writeConfig(id, cfg)
            } catch (err) {
                setStatus(id, STATUS.OFFLINE) // sonst bliebe der Server für immer auf "Startet…"
                throw err
            }
        }

        let args
        if (cfg.launch.type === "args") {
            writeJvmArgs(dir, cfg.ramMb)
            args = ["@user_jvm_args.txt", `@${cfg.launch.argsFile}`, "nogui"]
        } else {
            args = [`-Xms${Math.min(1024, cfg.ramMb)}M`, `-Xmx${cfg.ramMb}M`, "-jar", cfg.launch.jar, "nogui"]
        }

        pushLog(id, `[Launcher] Starte ${cfg.name} (${cfg.software} ${cfg.mcVersion}, ${cfg.ramMb} MB RAM)...`)
        const proc = spawn(javaPath, args, { cwd: dir, windowsHide: true })
        r.proc = proc
        r.startedAt = Date.now()
        let tail = ""
        proc.stdout.setEncoding("utf8")
        proc.stderr.setEncoding("utf8")
        proc.stdin.on("error", () => {}) // EPIPE, wenn der Server gerade abstürzt, während ein Befehl gesendet wird
        const feed = (chunk) => {
            tail += chunk
            const lines = tail.split(/\r?\n/)
            tail = lines.pop()
            for (const line of lines) {
                if (!line) continue
                pushLog(id, line)
                if (r.status === STATUS.STARTING && /Done \(.*\)! For help|Done \(\d/.test(line)) setStatus(id, STATUS.ONLINE)
            }
        }
        proc.stdout.on("data", feed)
        proc.stderr.on("data", feed)
        proc.on("error", (err) => { pushLog(id, `[Launcher] Start fehlgeschlagen: ${err.message}`); r.proc = null; setStatus(id, STATUS.OFFLINE) })
        proc.on("close", (code) => {
            if (tail) pushLog(id, tail)
            clearTimeout(r.stopTimer)
            r.proc = null
            pushLog(id, `[Launcher] Server beendet (Code ${code}).`)
            setStatus(id, STATUS.OFFLINE)
        })
    }

    function stopServer(id, force) {
        const r = rt(id)
        if (!r.proc) return
        if (force) { r.proc.kill("SIGKILL"); return }
        setStatus(id, STATUS.STOPPING)
        try { r.proc.stdin.write("stop\n") } catch (e) {}
        clearTimeout(r.stopTimer)
        r.stopTimer = setTimeout(() => { if (r.proc) { pushLog(id, "[Launcher] Server reagiert nicht, beende erzwungen."); r.proc.kill("SIGKILL") } }, 60000)
    }

    function stopAll() {
        const waits = []
        for (const [id, r] of runtime) {
            if (!r.proc) continue
            stopServer(id)
            waits.push(new Promise(res => { const t = setInterval(() => { if (!r.proc) { clearInterval(t); res() } }, 200); setTimeout(() => { clearInterval(t); try { r.proc && r.proc.kill("SIGKILL") } catch (e) {} res() }, 30000) }))
        }
        return Promise.all(waits)
    }

    // ---------- server.properties ----------
    const PROP_KEYS = ["motd", "server-port", "max-players", "gamemode", "difficulty", "online-mode", "pvp", "white-list", "allow-flight", "view-distance", "simulation-distance", "level-name", "level-seed", "spawn-protection", "hardcore", "allow-nether", "enable-command-block"]

    function readProps(dir) {
        const file = path.join(dir, "server.properties")
        const out = {}
        if (!fs.existsSync(file)) return out
        for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
            if (!line || line.startsWith("#")) continue
            const i = line.indexOf("=")
            if (i > 0) out[line.slice(0, i)] = line.slice(i + 1)
        }
        return out
    }

    function writeProps(dir, changes) {
        const file = path.join(dir, "server.properties")
        const lines = fs.existsSync(file) ? fs.readFileSync(file, "utf8").split(/\r?\n/) : []
        const done = new Set()
        const next = lines.map(line => {
            const i = line.indexOf("=")
            if (!line.startsWith("#") && i > 0) {
                const key = line.slice(0, i)
                if (Object.prototype.hasOwnProperty.call(changes, key)) { done.add(key); return `${key}=${changes[key]}` }
            }
            return line
        })
        for (const k of Object.keys(changes)) if (!done.has(k)) next.push(`${k}=${changes[k]}`)
        fs.writeFileSync(file, next.join("\n"))
    }

    // ---------- IPC ----------
    const wrap = (fn) => async (event, payload) => {
        try { return await fn(payload || {}) } catch (err) { console.error("[SERVER]", err); return { success: false, error: err.message } }
    }

    ipcMain.handle("server:software", () => ({ success: true, software: SOFTWARE }))

    ipcMain.handle("server:versions", wrap(async ({ software }) => {
        if (!SOFTWARE_IDS.includes(software)) throw new Error("Unbekannte Software")
        return { success: true, versions: await getVersions(software) }
    }))

    ipcMain.handle("server:list", wrap(async () => {
        fs.mkdirSync(root, { recursive: true })
        const list = []
        for (const e of fs.readdirSync(root, { withFileTypes: true })) {
            if (!e.isDirectory() || !isSafeId(e.name)) continue
            try {
                const cfg = readConfig(e.name)
                const r = rt(e.name)
                list.push({ id: cfg.id, name: cfg.name, software: cfg.software, mcVersion: cfg.mcVersion, ramMb: cfg.ramMb, port: cfg.port, installed: !!cfg.installed, createdAt: cfg.createdAt, status: r.status, error: cfg.error || null })
            } catch (err) { /* defekter Eintrag */ }
        }
        list.sort((a, b) => a.createdAt - b.createdAt)
        return { success: true, servers: list }
    }))

    ipcMain.handle("server:create", wrap(async ({ name, software, mcVersion, ramMb, port, eulaAccepted }) => {
        name = String(name || "").trim().slice(0, 40)
        if (!name) throw new Error("Bitte einen Namen eingeben")
        if (!SOFTWARE_IDS.includes(software)) throw new Error("Unbekannte Software")
        if (!isSafeVersion(mcVersion)) throw new Error("Ungültige Minecraft-Version")
        ramMb = Math.max(512, Math.min(65536, parseInt(ramMb, 10) || 2048))
        port = parseInt(port, 10) || 25565
        if (port < 1 || port > 65535) throw new Error("Ungültiger Port")
        if (!eulaAccepted) throw new Error("Du musst die Minecraft-EULA akzeptieren")

        const id = (name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30) || "server") + "-" + Date.now().toString(36)
        fs.mkdirSync(serverDir(id), { recursive: true })
        const cfg = { id, name, software, mcVersion, ramMb, port, eulaAccepted: true, installed: false, createdAt: Date.now() }
        writeConfig(id, cfg)

        const r = rt(id)
        setStatus(id, STATUS.INSTALLING)
        // Installation läuft im Hintergrund, Fortschritt kommt per Event
        installServer(cfg, (message, percent) => send("server:install-progress", { id, message, percent }))
            .then((done) => {
                done.installed = true
                delete done.error
                writeConfig(id, done)
                setStatus(id, STATUS.OFFLINE)
                send("server:install-done", { id, success: true })
            })
            .catch((err) => {
                console.error("[SERVER] Installation fehlgeschlagen:", err)
                cfg.error = err.message
                try { writeConfig(id, cfg) } catch (e) {}
                setStatus(id, STATUS.OFFLINE)
                send("server:install-done", { id, success: false, error: err.message })
            })
        return { success: true, id }
    }))

    ipcMain.handle("server:retry-install", wrap(async ({ id }) => {
        const cfg = readConfig(id)
        if (cfg.installed) return { success: true }
        if (rt(id).status === STATUS.INSTALLING) throw new Error("Server wird bereits installiert")
        setStatus(id, STATUS.INSTALLING)
        installServer(cfg, (message, percent) => send("server:install-progress", { id, message, percent }))
            .then((done) => { done.installed = true; delete done.error; writeConfig(id, done); setStatus(id, STATUS.OFFLINE); send("server:install-done", { id, success: true }) })
            .catch((err) => { cfg.error = err.message; try { writeConfig(id, cfg) } catch (e) {} setStatus(id, STATUS.OFFLINE); send("server:install-done", { id, success: false, error: err.message }) })
        return { success: true }
    }))

    ipcMain.handle("server:start", wrap(async ({ id }) => { await startServer(requireId(id)); return { success: true } }))
    ipcMain.handle("server:stop", wrap(async ({ id, force }) => { stopServer(requireId(id), !!force); return { success: true } }))

    ipcMain.handle("server:command", wrap(async ({ id, command }) => {
        const r = rt(requireId(id))
        if (!r.proc) throw new Error("Server läuft nicht")
        const cmd = String(command || "").replace(/[\r\n]+/g, " ").trim().slice(0, 500)
        if (!cmd) return { success: true }
        r.proc.stdin.write(cmd + "\n")
        pushLog(id, "> " + cmd)
        return { success: true }
    }))

    ipcMain.handle("server:log", wrap(async ({ id }) => ({ success: true, lines: rt(requireId(id)).log.slice(-600), status: rt(id).status })))

    ipcMain.handle("server:get-settings", wrap(async ({ id }) => {
        const cfg = readConfig(id)
        const props = readProps(serverDir(id))
        const picked = {}
        for (const k of PROP_KEYS) if (props[k] !== undefined) picked[k] = props[k]
        return { success: true, config: { name: cfg.name, ramMb: cfg.ramMb, port: cfg.port, software: cfg.software, mcVersion: cfg.mcVersion }, props: picked }
    }))

    ipcMain.handle("server:save-settings", wrap(async ({ id, ramMb, name, props }) => {
        const r = rt(requireId(id))
        const cfg = readConfig(id)
        if (name !== undefined) cfg.name = String(name).trim().slice(0, 40) || cfg.name
        if (ramMb !== undefined) cfg.ramMb = Math.max(512, Math.min(65536, parseInt(ramMb, 10) || cfg.ramMb))
        const clean = {}
        for (const [k, v] of Object.entries(props || {})) {
            if (!PROP_KEYS.includes(k)) continue
            clean[k] = String(v).replace(/[\r\n]/g, " ").slice(0, 200)
        }
        if (clean["server-port"]) {
            const p = parseInt(clean["server-port"], 10)
            if (!(p >= 1 && p <= 65535)) throw new Error("Ungültiger Port")
            cfg.port = p
        }
        writeConfig(id, cfg)
        if (Object.keys(clean).length) writeProps(serverDir(id), clean)
        return { success: true, needsRestart: r.status !== STATUS.OFFLINE }
    }))

    ipcMain.handle("server:open-folder", wrap(async ({ id }) => { shell.openPath(serverDir(requireId(id))); return { success: true } }))

    ipcMain.handle("server:delete", wrap(async ({ id }) => {
        requireId(id)
        const r = rt(id)
        if (r.status === STATUS.INSTALLING) throw new Error("Bitte warte, bis die Installation abgeschlossen ist.")
        if (r.proc) { r.proc.kill("SIGKILL"); await new Promise(res => setTimeout(res, 500)) }
        const dir = serverDir(id)
        if (isInside(root, dir) && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true })
        runtime.delete(id)
        return { success: true }
    }))

    return { stopAll }
}
