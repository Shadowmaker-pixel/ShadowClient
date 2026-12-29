// Speichert Geheimnisse (Tokens, API-Keys) verschlüsselt über das Betriebssystem
// (Electron safeStorage: DPAPI / Keychain / libsecret). Fällt sauber auf Klartext mit
// eingeschränkten Dateirechten zurück, wenn das System keine Verschlüsselung anbietet.
const { safeStorage } = require("electron")
const fs = require("fs")

const PREFIX = "enc:"

function encryptionAvailable() {
    try { return safeStorage.isEncryptionAvailable() } catch (e) { return false }
}

function encrypt(plain) {
    if (typeof plain !== "string" || !plain) return plain
    if (plain.startsWith(PREFIX)) return plain
    if (!encryptionAvailable()) return plain
    try { return PREFIX + safeStorage.encryptString(plain).toString("base64") } catch (e) { return plain }
}

function decrypt(value) {
    if (typeof value !== "string" || !value.startsWith(PREFIX)) return value
    try { return safeStorage.decryptString(Buffer.from(value.slice(PREFIX.length), "base64")) } catch (e) { return "" }
}

function writePrivateFile(file, content) {
    fs.writeFileSync(file, content, { mode: 0o600 })
    try { fs.chmodSync(file, 0o600) } catch (e) {}
}

module.exports = { encrypt, decrypt, encryptionAvailable, writePrivateFile }
