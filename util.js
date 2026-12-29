// Gemeinsame Validierungs-Helfer. Alles, was vom Renderer kommt (IDs, Versionen, Dateinamen, Pfade),
// wird hier geprüft, bevor es in einen Dateipfad oder URL einfließt (Schutz vor Path-Traversal).
const path = require("path")

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const SAFE_VERSION = /^[0-9][0-9A-Za-z._+-]{0,40}$/

function isSafeId(id) {
    return typeof id === "string" && SAFE_ID.test(id) && !id.includes("..")
}

function isSafeVersion(v) {
    return typeof v === "string" && SAFE_VERSION.test(v) && !v.includes("..")
}

// Nur reine Dateinamen (kein Pfad), Endung .jar oder .jar.disabled
function isSafeModFilename(name) {
    if (typeof name !== "string" || !name || name.length > 200) return false
    if (name !== path.basename(name)) return false
    if (name.includes("..") || name.includes("/") || name.includes("\\") || name.startsWith(".")) return false
    return /\.jar(\.disabled)?$/i.test(name)
}

// Stellt sicher, dass target wirklich innerhalb von base liegt
function isInside(base, target) {
    const rel = path.relative(path.resolve(base), path.resolve(target))
    return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel)
}

function requireId(id, label = "ID") {
    if (!isSafeId(id)) throw new Error(`Ungültige ${label}`)
    return id
}

function requireVersion(v) {
    if (!isSafeVersion(v)) throw new Error("Ungültige Version")
    return v
}

module.exports = { isSafeId, isSafeVersion, isSafeModFilename, isInside, requireId, requireVersion }
