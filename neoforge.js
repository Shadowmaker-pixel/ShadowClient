// NeoForge: sucht die passende Version, installiert sie mit dem offiziellen Installer und liefert die Startparameter.
// Der Weg über ForgeWrapper (wie bei Forge) geht hier nicht, weil NeoForge ab 1.21.9 anders startet.
// Im Launcher ist NeoForge nur ein weiterer Loader. Die Shadow-Client-Mod gibt es dafür nicht.
const fs = require("fs")
const path = require("path")
const { spawn } = require("child_process")
const net = require("./net")

const API = "https://maven.neoforged.net/api/maven/versions/releases/net/neoforged/"
const MAVEN = "https://maven.neoforged.net/releases/net/neoforged/"
const READY = ".shadow-ready"            // liegt erst dann im Versionsordner, wenn der Installer ganz fertig war
const CHECK_EVERY = 7 * 24 * 3600 * 1000 // NeoForge erscheint fast täglich, einmal pro Woche nachsehen reicht
const SILENCE = 5 * 60 * 1000            // so lange darf der Installer nichts melden, bevor er als hängend gilt

// Für 1.20.1 heißt das Paket noch "forge" (1.20.1-47.1.x). Danach steckt die Minecraft-Version in der Nummer:
// 21.1.x = 1.21.1, 21.0.x = 1.21, und ab Minecraft 26 vierteilig: 26.1.0.x = 26.1, 26.1.2.x = 26.1.2.
function parse(version) {
    let m = /^1\.20\.1-(47\.1\.(\d+))$/.exec(version)
    if (m) return { mc: "1.20.1", version: m[1], build: Number(m[2]), beta: false, file: `forge/${version}/forge-${version}`, id: `1.20.1-forge-${m[1]}` }
    m = /^(\d+)\.(\d+)\.(?:(\d+)\.)?(\d+)(-beta)?$/.exec(version)
    if (!m || (Number(m[1]) >= 26) !== (m[3] !== undefined) || Number(m[1]) < 20) return null
    const mc = m[3] === undefined ? `1.${m[1]}${m[2] === "0" ? "" : "." + m[2]}` : `${m[1]}.${m[2]}${m[3] === "0" ? "" : "." + m[3]}`
    return { mc, version, build: Number(m[4]), beta: !!m[5], file: `neoforge/${version}/neoforge-${version}`, id: `neoforge-${version}` }
}
const newer = (a, b) => a.beta !== b.beta ? !a.beta : a.build > b.build // fertige Versionen gehen vor Betas

// Minecraft-Version -> beste NeoForge-Version
let listed = null
async function latest() {
    if (listed && Date.now() - listed.time < 10 * 60 * 1000) return listed.best
    const lists = await Promise.all(["neoforge", "forge"].map(name => net.getJson(API + name)))
    const best = new Map()
    for (const v of lists.flatMap(l => l.versions || []).map(v => parse(String(v))).filter(Boolean)) {
        if (!best.has(v.mc) || newer(v, best.get(v.mc))) best.set(v.mc, v)
    }
    if (!best.size) throw new Error("Die Liste der NeoForge-Versionen ist leer")
    listed = { time: Date.now(), best }
    return best
}

const jsonFile = (root, id) => path.join(root, "versions", id, `${id}.json`)

// Fertig installierte NeoForge-Versionen, die zuletzt installierte zuerst
function installed(root, mc) {
    let ids = []
    try { ids = fs.readdirSync(path.join(root, "versions")) } catch (_) {}
    return ids.map(id => {
        try {
            const info = JSON.parse(fs.readFileSync(path.join(root, "versions", id, READY), "utf8"))
            return info.mc === mc && fs.existsSync(jsonFile(root, id)) ? { versionId: id, loaderVersion: info.version, time: info.time } : null
        } catch (_) { return null }
    }).filter(Boolean).sort((a, b) => b.time - a.time)
}
const find = (root, mc) => installed(root, mc)[0] || null

function runInstaller(java, jar, root, cwd, onLine) {
    return new Promise((resolve, reject) => {
        const child = spawn(java, [`-Djava.io.tmpdir=${path.join(cwd, "tmp")}`, "-jar", jar, "--install-client", root], { cwd, windowsHide: true })
        const last = []
        let rest = "", timer = null
        const alive = () => { clearTimeout(timer); timer = setTimeout(() => { last.push("Der Installer hat zu lange nichts gemeldet."); child.kill("SIGKILL") }, SILENCE) }
        const read = data => {
            alive()
            const lines = (rest + data).split(/\r?\n/)
            rest = lines.pop().slice(-2000)
            for (const line of lines.map(l => l.trim()).filter(Boolean)) {
                last.push(line)
                if (last.length > 40) last.shift()
                onLine(line)
            }
        }
        alive()
        child.stdout.on("data", read)
        child.stderr.on("data", read)
        child.on("error", e => { clearTimeout(timer); reject(e) })
        child.on("close", code => {
            clearTimeout(timer)
            if (code === 0) return resolve()
            console.error("[NEOFORGE] Installer:\n" + last.join("\n"))
            // Die letzte Zeile sagt nur, dass etwas schiefging. Der Grund steht darüber.
            const lines = last.filter(l => !/^at |^There was an error/.test(l))
            reject(new Error(lines.filter(l => /exception|error|failed|zu lange/i.test(l)).pop() || lines.pop() || `Code ${code}`))
        })
    })
}

async function installVersion(root, v, java, report) {
    const work = path.join(root, "installers"), jar = path.join(work, path.posix.basename(v.file) + "-installer.jar")
    fs.mkdirSync(path.join(work, "tmp"), { recursive: true })
    report(`Lade NeoForge ${v.version} herunter...`, 10)
    await net.download(`${MAVEN}${v.file}-installer.jar`, jar, p => report(`Lade NeoForge ${v.version} herunter...`, 10 + Math.floor(p / 10)))

    // Ohne diese Datei hält der Installer den Ordner nicht für einen Minecraft-Ordner
    const profiles = path.join(root, "launcher_profiles.json")
    if (!fs.existsSync(profiles)) fs.writeFileSync(profiles, JSON.stringify({ profiles: {} }))

    const text = "Installiere NeoForge (dauert beim ersten Mal etwas)..."
    let lines = 0
    report(text, 20)
    const onLine = () => report(text, Math.min(95, 20 + Math.floor(75 * (1 - Math.exp(-(++lines) / 120)))))
    // Bricht ein Download ab, macht der zweite Versuch dort weiter
    await runInstaller(java, jar, root, work, onLine).catch(e => {
        console.warn("[NEOFORGE] Zweiter Versuch nach:", e.message)
        return runInstaller(java, jar, root, work, onLine)
    })
    if (!fs.existsSync(jsonFile(root, v.id))) throw new Error("Der Installer hat keine Versionsdatei angelegt")

    // Der Installer hat Minecraft schon geladen. Der Starter erwartet dieselbe Datei unter dem Namen der NeoForge-Version.
    const from = path.join(root, "versions", v.mc, `${v.mc}.jar`), to = path.join(root, "versions", v.id, `${v.id}.jar`)
    if (fs.existsSync(from) && !fs.existsSync(to)) {
        try { fs.linkSync(from, to) } catch (_) { fs.copyFileSync(from, to) }
    }
    fs.writeFileSync(path.join(root, "versions", v.id, READY), JSON.stringify({ mc: v.mc, version: v.version, time: Date.now() }))
    for (const f of [jar, jar + ".log", path.join(work, "tmp")]) { try { fs.rmSync(f, { recursive: true, force: true }) } catch (_) {} }
    report("NeoForge ist installiert!", 100)
    return { versionId: v.id, loaderVersion: v.version }
}

// Alles bis auf die neue und die davor löschen, sonst sammelt sich jede Woche eine weitere an
function cleanUp(root, mc) {
    for (const old of installed(root, mc).slice(2)) {
        const v = old.loaderVersion
        const dirs = [
            path.join(root, "versions", old.versionId),
            path.join(root, "libraries", "net", "neoforged", "neoforge", v),
            path.join(root, "libraries", "net", "neoforged", "minecraft-client-patched", v),
            path.join(root, "libraries", "net", "neoforged", "forge", `${mc}-${v}`)
        ]
        for (const dir of dirs) { try { fs.rmSync(dir, { recursive: true, force: true }) } catch (e) { console.warn("[NEOFORGE] Aufräumen:", e.message) } }
    }
}

// Zwei Installationen für dieselbe Minecraft-Version laufen nie nebeneinander
const running = new Map()
function once(root, work) {
    if (!running.has(root)) running.set(root, work().finally(() => running.delete(root)))
    return running.get(root)
}

// Für den Start: vorhandene Version sofort nehmen, sonst die neueste installieren. getJava() liefert den Pfad zu Java.
async function ensure(root, mc, getJava, report) {
    const ready = find(root, mc)
    if (ready) return { ...ready, cached: true }
    return once(root, async () => {
        report("Suche NeoForge-Version...", 5)
        const v = (await latest()).get(mc)
        if (!v) throw new Error(`Für Minecraft ${mc} gibt es (noch) kein NeoForge.`)
        return installVersion(root, v, await getJava(), report)
    })
}

// Nach dem Spielen: höchstens einmal pro Woche eine neuere Version für den nächsten Start bereitlegen
async function update(root, mc, java) {
    const stamp = path.join(root, ".loader-check")
    try { if (Date.now() - fs.statSync(stamp).mtimeMs < CHECK_EVERY) return } catch (_) {}
    try {
        const v = (await latest()).get(mc), have = installed(root, mc)
        if (v && have.length && !have.some(h => h.loaderVersion === v.version)) {
            await once(root, () => installVersion(root, v, java, () => {}))
            cleanUp(root, mc)
        }
        fs.writeFileSync(stamp, "")
    } catch (e) { console.log("[NEOFORGE] Suche nach neuer Version übersprungen:", e.message) }
}

// minecraft-launcher-core übernimmt aus der Versionsdatei nur die Spielparameter, die für Java fehlen dort
function javaArgs(root, id) {
    const json = JSON.parse(fs.readFileSync(jsonFile(root, id), "utf8"))
    const values = { library_directory: path.join(path.resolve(root), "libraries"), classpath_separator: path.delimiter, version_name: id }
    return ((json.arguments && json.arguments.jvm) || []).filter(a => typeof a === "string")
        .map(a => a.replace(/\$\{(\w+)\}/g, (all, name) => values[name] === undefined ? all : values[name]))
}

// Auf Modrinth sind Mods für NeoForge 1.20.1 fast immer nur als Forge eingetragen, sie laufen dort trotzdem
const modrinthLoaders = mc => mc === "1.20.1" ? ["neoforge", "forge"] : ["neoforge"]

module.exports = { parse, latest, find, ensure, update, javaArgs, modrinthLoaders }
