const fs = require("fs")
const path = require("path")
const os = require("os")
const https = require("https")
const { execFile } = require("child_process")
const crypto = require("crypto")

// Welche Java-Version braucht welche Minecraft-Version.
// Quelle: offizielle Mojang-Anforderungen.
function requiredJavaMajor(mcVersion) {
    const parts = mcVersion.split(".").map(n => parseInt(n, 10))
    // Neues Versionsschema (26.x und neuer, z. B. 26.1): braucht Java 25
    if ((parts[0] || 0) >= 26) return 25
    const major = parts[1] || 0
    const patch = parts[2] || 0

    if (major >= 21) return 21          // 1.21+
    if (major === 20 && patch >= 5) return 21 // 1.20.5/1.20.6
    if (major >= 18) return 17          // 1.18 - 1.20.4
    if (major >= 17) return 17          // 1.17.x
    return 8                            // 1.16.5 und älter
}

function platformTuple() {
    const plat = process.platform // 'linux' | 'win32' | 'darwin'
    const arch = process.arch     // 'x64' | 'arm64' | ...

    let osName
    if (plat === "win32") osName = "windows"
    else if (plat === "darwin") osName = "mac"
    else osName = "linux"

    let archName
    if (arch === "x64") archName = "x64"
    else if (arch === "arm64") archName = "aarch64"
    else archName = arch

    return { osName, archName }
}

function getJavaBaseDir(userDataPath) {
    return path.join(userDataPath, "java")
}

function getJavaHome(userDataPath, major) {
    return path.join(getJavaBaseDir(userDataPath), `jdk-${major}`)
}

// Sucht die java-Executable innerhalb eines entpackten Adoptium-Archivs
// (Ordnerstruktur variiert leicht zwischen OS, daher rekursive Suche mit Tiefenlimit).
function findJavaExecutable(rootDir) {
    const exeName = process.platform === "win32" ? "java.exe" : "java"
    const targetRel = process.platform === "darwin"
        ? path.join("Contents", "Home", "bin", exeName)
        : path.join("bin", exeName)

    function search(dir, depth) {
        if (depth > 4) return null
        let entries
        try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch (e) { return null }
        for (const entry of entries) {
            if (!entry.isDirectory()) continue
            const full = path.join(dir, entry.name)
            const candidate = path.join(full, targetRel)
            if (fs.existsSync(candidate)) return candidate
            const deeper = search(full, depth + 1)
            if (deeper) return deeper
        }
        return null
    }

    return search(rootDir, 0)
}

// Prüft, ob bereits ein gemanagtes Java vorhanden ist und liefert den Pfad zur Executable.
function getInstalledJavaPath(userDataPath, major) {
    const home = getJavaHome(userDataPath, major)
    if (!fs.existsSync(home)) return null
    return findJavaExecutable(home)
}

// Prüft ob system-weites Java in der richtigen Major-Version verfügbar ist (PATH).
function checkSystemJava(major) {
    return new Promise((resolve) => {
        const windows = process.platform === "win32"
        execFile("java", [...(windows ? ["-XshowSettings:properties"] : []), "-version"], { windowsHide: true }, (err, stdout, stderr) => {
            if (err) return resolve(null)
            const text = (stdout || "") + (stderr || "")
            // Windows: 32-Bit-Java (Standard auf java.com) kann Minecraft nicht genug Speicher geben
            if (windows && !/64-Bit/i.test(text)) return resolve(null)
            const match = text.match(/version "(\d+)(?:\.(\d+))?/)
            if (!match) return resolve(null)
            let found = parseInt(match[1], 10)
            if (found === 1 && match[2]) found = parseInt(match[2], 10) // alte Schreibweise "1.8.x"
            // Java 8 muss exakt passen: Forge/LaunchWrapper bis MC 1.16 startet mit neueren Versionen nicht.
            if (major === 8 ? found === 8 : found >= major) {
                // im PATH gefunden, ausreichend aktuell. Windows: den echten Pfad nehmen, daneben liegt javaw.exe
                const home = windows && /^\s*java\.home = (.+?)\s*$/m.exec(text)
                const exe = home && path.join(home[1], "bin", "java.exe")
                resolve(exe && fs.existsSync(exe) ? exe : "java")
            }
            else resolve(null)
        })
    })
}

const REDIRECT_CODES = [301, 302, 303, 307, 308]

function nextUrl(from, location) {
    try { return new URL(location, from).toString() } catch (e) { return location }
}

function httpsGetJson(url) {
    return new Promise((resolve, reject) => {
        const req = (u, hops) => {
            if (hops > 10) return reject(new Error("Zu viele Weiterleitungen"))
            const request = https.get(u, { headers: { "User-Agent": "ShadowClient/1.0" } }, res => {
                if (REDIRECT_CODES.includes(res.statusCode) && res.headers.location) {
                    res.resume()
                    return req(nextUrl(u, res.headers.location), hops + 1)
                }
                if (res.statusCode >= 400) {
                    res.resume()
                    return reject(new Error(`HTTP ${res.statusCode}`))
                }
                const chunks = []
                res.on("data", c => chunks.push(c))
                res.on("error", reject)
                res.on("end", () => {
                    try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))) } catch (e) { reject(e) }
                })
            })
            request.setTimeout(20000, () => request.destroy(new Error("Zeitüberschreitung")))
            request.on("error", reject)
        }
        req(url, 0)
    })
}

function downloadToFile(url, dest, onProgress, sha256) {
    return new Promise((resolve, reject) => {
        const tmp = dest + ".part"
        const fail = (err) => { fs.unlink(tmp, () => {}); reject(err) }
        const req = (u, hops) => {
            if (hops > 10) return fail(new Error("Zu viele Weiterleitungen"))
            const request = https.get(u, { headers: { "User-Agent": "ShadowClient/1.0" } }, res => {
                if (REDIRECT_CODES.includes(res.statusCode) && res.headers.location) {
                    res.resume()
                    return req(nextUrl(u, res.headers.location), hops + 1)
                }
                if (res.statusCode !== 200) {
                    res.resume()
                    return fail(new Error(`HTTP ${res.statusCode} beim Java-Download`))
                }
                const file = fs.createWriteStream(tmp)
                const total = parseInt(res.headers["content-length"] || "0", 10)
                const hasher = sha256 ? crypto.createHash("sha256") : null
                let current = 0, lastPercent = -1
                res.on("data", chunk => {
                    current += chunk.length
                    if (hasher) hasher.update(chunk)
                    if (!onProgress || !total) return
                    const percent = Math.floor((current / total) * 100)
                    if (percent !== lastPercent) { lastPercent = percent; onProgress(percent) }
                })
                res.on("error", fail)
                file.on("error", fail)
                res.pipe(file)
                file.on("finish", () => file.close(() => {
                    try {
                        if (total && current !== total) throw new Error("Java-Download unvollständig")
                        if (hasher && hasher.digest("hex") !== String(sha256).toLowerCase()) throw new Error("Java-Download beschädigt (Prüfsumme stimmt nicht)")
                        fs.renameSync(tmp, dest)
                        resolve()
                    } catch (e) { fail(e) }
                }))
            })
            request.setTimeout(30000, () => request.destroy(new Error("Zeitüberschreitung beim Java-Download")))
            request.on("error", fail)
        }
        req(url, 0)
    })
}

// Adoptium liefert .tar.gz (Linux/Mac) oder .zip (Windows). Wir entpacken mit Node-Bordmitteln
// wo möglich; für tar.gz nutzen wir das System-tar (auf Linux/Mac praktisch immer vorhanden),
// .zip (Windows) entpackt adm-zip.
function extractArchive(archivePath, destDir) {
    return new Promise((resolve, reject) => {
        fs.mkdirSync(destDir, { recursive: true })
        if (archivePath.endsWith(".zip")) {
            const AdmZip = require("adm-zip")
            new AdmZip(archivePath).extractAllTo(destDir, true)
            resolve()
        } else {
            execFile("tar", ["-xzf", archivePath, "-C", destDir], (err) => err ? reject(err) : resolve())
        }
    })
}

// Windows: java.exe öffnet ein schwarzes Konsolenfenster, javaw.exe ist dasselbe ohne Fenster.
function gameJava(javaPath) {
    if (process.platform !== "win32" || !/(^|[\\/])java(\.exe)?$/i.test(javaPath)) return javaPath
    const silent = javaPath.replace(/java(\.exe)?$/i, "javaw.exe")
    return fs.existsSync(silent) ? silent : javaPath
}

// Hauptfunktion: stellt sicher, dass Java der benötigten Major-Version vorhanden ist.
// Gibt den Pfad zur java-Executable zurück. Lädt bei Bedarf automatisch via Adoptium herunter.
// onProgress(message, percent) wird für UI-Updates aufgerufen.
// Gleichzeitige Aufrufe (Spielstart + Server-Installation) teilen sich denselben Download.
const pendingJava = new Map()
function ensureJava(mcVersion, userDataPath, onProgress) {
    return ensureJavaMajor(requiredJavaMajor(mcVersion), userDataPath, onProgress)
}
function ensureJavaMajor(major, userDataPath, onProgress) {
    let entry = pendingJava.get(major)
    if (!entry) {
        entry = { listeners: new Set() }
        pendingJava.set(major, entry)
        entry.promise = provideJava(major, userDataPath, (msg, pct) => entry.listeners.forEach(fn => fn(msg, pct)))
            .finally(() => pendingJava.delete(major))
    }
    if (onProgress) entry.listeners.add(onProgress)
    return entry.promise
}

async function provideJava(major, userDataPath, onProgress) {
    const report = (msg, pct) => { if (onProgress) onProgress(msg, pct) }

    // 1. Bereits selbst heruntergeladenes Java?
    const existing = getInstalledJavaPath(userDataPath, major)
    if (existing) {
        report(`Java ${major} gefunden (Shadow Client)`, 100)
        return { javaPath: existing, major, source: "managed" }
    }

    // 2. System-Java in PATH ausreichend?
    report(`Prüfe System-Java (benötigt: Java ${major}+)...`, 5)
    const systemJava = await checkSystemJava(major)
    if (systemJava) {
        report(`System-Java ${major}+ gefunden`, 100)
        return { javaPath: systemJava, major, source: "system" }
    }

    // 3. Kein passendes Java vorhanden -> automatisch von Adoptium laden.
    report(`Kein Java ${major} gefunden, lade automatisch herunter...`, 10)
    const { osName, archName } = platformTuple()
    const apiUrl = `https://api.adoptium.net/v3/assets/latest/${major}/hotspot?architecture=${archName}&image_type=jre&os=${osName}&vendor=eclipse`

    let assets
    try {
        assets = await httpsGetJson(apiUrl)
    } catch (e) {
        throw new Error(`Java-Versionsliste konnte nicht geladen werden: ${e.message}`)
    }

    if (!assets || assets.length === 0) {
        throw new Error(`Keine Java ${major} JRE für ${osName}/${archName} gefunden. Bitte Java manuell installieren.`)
    }

    const binary = assets[0].binary
    const downloadUrl = binary.package.link
    const extension = binary.package.name.endsWith(".zip") ? ".zip" : ".tar.gz"

    const javaBase = getJavaBaseDir(userDataPath)
    fs.mkdirSync(javaBase, { recursive: true })
    const archivePath = path.join(javaBase, `jdk-${major}-download${extension}`)

    report(`Lade Java ${major} herunter (${osName}/${archName})...`, 15)
    await downloadToFile(downloadUrl, archivePath, (pct) => {
        report(`Lade Java ${major} herunter...`, 15 + Math.floor(pct * 0.6))
    }, binary.package.checksum)

    report(`Entpacke Java ${major}...`, 80)
    const home = getJavaHome(userDataPath, major)
    // Erst in einen Zwischenordner entpacken: ein abgebrochenes Entpacken darf nie als fertiges Java gelten.
    const unpackDir = `${home}.unpack`
    fs.rmSync(unpackDir, { recursive: true, force: true })
    try {
        await extractArchive(archivePath, unpackDir)
        if (!findJavaExecutable(unpackDir)) throw new Error("Java wurde heruntergeladen, aber die Executable konnte nicht gefunden werden.")
        fs.rmSync(home, { recursive: true, force: true })
        fs.renameSync(unpackDir, home)
    } catch (e) {
        fs.rmSync(unpackDir, { recursive: true, force: true })
        throw e
    } finally {
        fs.unlink(archivePath, () => {})
    }

    const javaPath = findJavaExecutable(home)
    if (!javaPath) {
        throw new Error("Java wurde heruntergeladen, aber die Executable konnte nicht gefunden werden.")
    }

    if (process.platform !== "win32") {
        try { fs.chmodSync(javaPath, 0o755) } catch (e) {}
    }

    report(`Java ${major} installiert!`, 100)
    return { javaPath, major, source: "downloaded" }
}

module.exports = { ensureJava, ensureJavaMajor, gameJava, requiredJavaMajor, getInstalledJavaPath, checkSystemJava }
