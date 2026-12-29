// Macht den Minecraft-Start gleichmäßig schnell. minecraft-launcher-core las bisher bei jedem Start alle Spieldateien
// (über 600 MB) komplett durch, um ihre Prüfsumme zu bilden: rund eine Sekunde, auf langsamen Platten viel mehr.
// Jetzt reicht im Normalfall der Vergleich der Dateigrößen. Komplett geprüft wird, was neu geladen
// wurde, und alles, wenn der letzte Start fehlgeschlagen ist (Datei ".check-files" im Versionsordner).
const fs = require("fs")
const path = require("path")
const crypto = require("crypto")
const { execFile } = require("child_process")
const Handler = require("minecraft-launcher-core/components/handler")

const MARK = ".check-files"
const DOWNLOADS = 12
const javaSeen = new Set()

const sizeOf = file => fs.promises.stat(file).then(s => s.isFile() ? s.size : -1, () => -1)
const sha1 = file => new Promise(done => {
    const hash = crypto.createHash("sha1")
    fs.createReadStream(file).on("data", d => hash.update(d)).on("end", () => done(hash.digest("hex"))).on("error", () => done(null))
})

async function each(list, limit, work) {
    let next = 0
    await Promise.all(Array.from({ length: Math.min(limit, list.length) }, async () => {
        while (next < list.length) await work(list[next++])
    }))
}

const old = { getVersion: Handler.prototype.getVersion, getAssets: Handler.prototype.getAssets, getClasses: Handler.prototype.getClasses, checkSum: Handler.prototype.checkSum, checkJava: Handler.prototype.checkJava }

// Eine abgebrochene Spiel-Jar fällt durch ihre Größe auf und wird neu geladen.
Handler.prototype.getVersion = async function () {
    const version = await old.getVersion.call(this)
    const id = this.options.version.custom || this.options.version.number
    const client = version && version.downloads && version.downloads.client
    const jar = path.join(this.options.version.custom ? path.join(this.options.root, "versions", id) : this.options.directory, `${id}.jar`)
    const size = await sizeOf(jar)
    if (client && client.size && size >= 0 && size !== client.size) { try { fs.unlinkSync(jar) } catch (_) {} }
    return version
}

Handler.prototype.getAssets = async function () {
    const root = path.resolve(this.options.overrides.assetRoot || path.join(this.options.root, "assets"))
    const id = this.options.version.custom || this.options.version.number
    const indexFile = path.join(root, "indexes", `${id}.json`)
    const readIndex = () => { try { return Object.values(JSON.parse(fs.readFileSync(indexFile, "utf8")).objects) } catch (_) { return null } }
    let objects = readIndex()
    if (!objects) {
        // Fehlt oder wurde beim Herunterladen abgebrochen
        await this.downloadAsync(this.version.assetIndex.url, path.join(root, "indexes"), `${id}.json`, true, "asset-json")
        objects = readIndex()
        if (!objects) { try { fs.unlinkSync(indexFile) } catch (_) {} throw new Error("Die Liste der Spieldateien konnte nicht geladen werden.") }
    }
    const files = [...new Map(objects.map(o => [o.hash, o])).values()]
        .map(o => ({ ...o, dir: path.join(root, "objects", o.hash.slice(0, 2)), file: path.join(root, "objects", o.hash.slice(0, 2), o.hash) }))
    const full = fs.existsSync(path.join(this.options.root, MARK))

    const missing = []
    await each(files, 64, async f => {
        if (await sizeOf(f.file) !== f.size || (full && await sha1(f.file) !== f.hash)) missing.push(f)
    })
    let done = files.length - missing.length
    const report = () => this.client.emit("progress", { type: "assets", task: done, total: files.length })
    report()
    await each(missing, DOWNLOADS, async f => {
        for (let attempt = 0; attempt < 2; attempt++) {
            await this.downloadAsync(`${this.options.overrides.url.resource}/${f.hash.slice(0, 2)}/${f.hash}`, f.dir, f.hash, true, "assets")
            if (await sha1(f.file) === f.hash) break
            try { fs.unlinkSync(f.file) } catch (_) {} // nie eine kaputte Datei liegen lassen
        }
        done++
        report()
    })
    // Sehr alte Versionen brauchen die Dateien zusätzlich unter ihrem Klarnamen: das erledigt das Original.
    if (this.isLegacy()) return old.getAssets.call(this)
    this.client.emit("debug", `[MCLC]: Assets bereit (${files.length} geprüft, ${missing.length} geladen${full ? ", volle Prüfung" : ""})`)
}

// Das Original bildet hier Prüfsummen aller Bibliotheken, wertet sie aber nie aus. Stattdessen zählt die Größe:
// Eine abgebrochene Datei wird gelöscht und dadurch neu geladen.
Handler.prototype.getClasses = async function (classJson) {
    const root = path.resolve(this.options.overrides.libraryRoot || path.join(this.options.root, "libraries"))
    const full = fs.existsSync(path.join(this.options.root, MARK))
    const list = [...(classJson && classJson.libraries || []), ...(this.version.libraries || [])]
        .map(lib => lib.downloads && lib.downloads.artifact).filter(a => a && a.path && a.url && a.size)
    await each(list, 32, async a => {
        const file = path.join(root, a.path), size = await sizeOf(file)
        if (size >= 0 && (size !== a.size || (full && a.sha1 && await sha1(file) !== a.sha1))) { try { fs.unlinkSync(file) } catch (_) {} }
    })
    this.skipSums = true
    try { return await old.getClasses.call(this, classJson) } finally { this.skipSums = false }
}
Handler.prototype.checkSum = function (hash, file) {
    return this.skipSums ? Promise.resolve(true) : old.checkSum.call(this, hash, file)
}

// "java -version" nur einmal je Java-Datei und Launcher-Sitzung
Handler.prototype.checkJava = async function (java) {
    let key = null
    try { const s = fs.statSync(java); key = `${java}|${s.size}|${s.mtimeMs}` } catch (_) {}
    if (key && javaSeen.has(key)) return { run: true }
    // Unter Windows würde das Original kurz ein Konsolenfenster zeigen
    const result = process.platform === "win32"
        ? await new Promise(done => execFile(java, ["-version"], { windowsHide: true }, error => done(error ? { run: false, message: error } : { run: true })))
        : await old.checkJava.call(this, java)
    if (key && result.run) javaSeen.add(key)
    return result
}

// Beim nächsten Start alles gründlich prüfen (true) bzw. wieder schnell starten (false)
function markForCheck(versionRoot, on) {
    const file = path.join(versionRoot, MARK)
    try { on ? fs.writeFileSync(file, "") : fs.rmSync(file, { force: true }) } catch (_) {}
}

module.exports = { markForCheck }
