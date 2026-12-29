"use strict"
// Besonderheiten, wenn der Launcher als AppImage läuft. Dessen Dateien liegen in einem Ordner, den es nur gibt, solange
// der Launcher offen ist. Windows: Dateien, die Minecraft gerade benutzt, sind gesperrt, ein Update käme nicht an ihnen vorbei.

const crypto = require("crypto")
const fs = require("fs")
const path = require("path")

const DAYS_14 = 14 * 24 * 3600 * 1000

/** Vor allem anderen aufrufen: räumt die Umgebung für alles auf, was der Launcher startet (Minecraft, Java). */
function prepareEnv(userData, env = process.env) {
    if (process.platform !== "linux") return
    // Das AppImage stellt seine eigenen, alten Bibliotheken voran. Minecraft soll die des Systems nehmen.
    if (env.APPDIR) {
        for (const name of ["LD_LIBRARY_PATH", "XDG_DATA_DIRS", "GSETTINGS_SCHEMA_DIR", "PATH"]) {
            if (!env[name]) continue
            const rest = env[name].split(":").filter(dir => dir && dir !== env.APPDIR && !dir.startsWith(env.APPDIR + "/"))
            if (rest.length) env[name] = rest.join(":")
            else delete env[name]
        }
    }
    // Schrift-Datei aus scripts/after-pack.js: auch Minecraft bekommt sie mit
    if (env.FONTCONFIG_FILE) env.FONTCONFIG_FILE = keep(env.FONTCONFIG_FILE, userData, env)
}

/** Datei, die auch das Spiel braucht: im AppImage und unter Windows eine Kopie im Datenordner. */
function keep(file, userData, env = process.env) {
    const home = process.platform === "win32" ? process.resourcesPath : env.APPDIR
    if (!home || !file.startsWith(home + path.sep)) return file
    try {
        const data = fs.readFileSync(file)
        const root = path.join(userData, process.platform === "win32" ? "game-files" : "appimage-files")
        const dir = path.join(root, crypto.createHash("sha1").update(data).digest("hex").slice(0, 16))
        const target = path.join(dir, path.basename(file))
        let there = false
        try { there = fs.readFileSync(target).equals(data) } catch (_) {}
        if (!there) {
            fs.mkdirSync(dir, { recursive: true })
            const part = `${target}.${process.pid}.part`
            fs.writeFileSync(part, data)
            fs.renameSync(part, target)
        }
        const now = new Date()
        fs.utimesSync(dir, now, now)
        // Kopien früherer Versionen, die seit zwei Wochen niemand gebraucht hat
        for (const name of fs.readdirSync(root)) {
            const old = path.join(root, name)
            if (/^[0-9a-f]{16}$/.test(name) && now - fs.statSync(old).mtimeMs > DAYS_14) fs.rmSync(old, { recursive: true, force: true })
        }
        return target
    } catch (e) {
        console.warn("[APPIMAGE] Datei nicht kopiert:", e.message)
        return file
    }
}

module.exports = { prepareEnv, keep }
