const { Authflow } = require("prismarine-auth")
const { app } = require("electron")
const fs = require("fs")
const path = require("path")
const crypto = require("crypto")

const CACHE_DIR = path.join(app.getPath("userData"), ".auth")

// Tokens dürfen nie im Log landen (MCLC gibt im Debug-Output die komplette Startzeile aus).
function redact(text) {
    return String(text)
        .replace(/(--accessToken\s+)\S+/gi, "$1[REDACTED]")
        .replace(/(--uuid\s+)\S+/gi, "$1[REDACTED]")
        .replace(/eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, "[REDACTED_TOKEN]")
}

// Es wird keine Log-Datei mehr geschrieben (früher: ~/Downloads/shadow_terminal.txt).
// Meldungen gehen nur noch in die Konsole, Tokens werden dabei geschwärzt.
function writeLog(line) {
    console.log(redact(line))
}

async function microsoftLogin(authKey = "ShadowClient", forceRefresh = false, onCode = null) {
    writeLog("=== Shadow Client ===")
    writeLog("Login gedrückt...")
    writeLog(`Auth Cache Pfad: ${CACHE_DIR}`)

    if (!fs.existsSync(CACHE_DIR)) {
        fs.mkdirSync(CACHE_DIR, { recursive: true })
    }

    // Der Anmelde-Code (Device Code) wird per Callback an die Oberfläche gereicht,
    // statt nur im Terminal/Log aufzutauchen.
    const codeCallback = onCode ? (res) => {
        try {
            onCode({
                userCode: res.userCode || res.user_code,
                verificationUri: res.verificationUri || res.verification_uri || "https://www.microsoft.com/link",
                expiresIn: res.expiresIn || res.expires_in || 900
            })
        } catch(e) { console.error("[AUTH] Code-Callback fehlgeschlagen:", e.message) }
    } : undefined
    const flow = new Authflow(String(authKey || "ShadowClient"), CACHE_DIR, undefined, codeCallback)

    const session = await flow.getMinecraftJavaToken({
        fetchProfile: true,
        forceRefresh: !!forceRefresh
    })

    if (!session) {
        throw new Error("Login fehlgeschlagen: Keine Session erhalten.")
    }

    if (!session.profile) {
        throw new Error(
            "Kein Minecraft-Profil gefunden. " +
            "Bitte stelle sicher, dass der Microsoft-Account eine Minecraft Java Edition Lizenz besitzt."
        )
    }

    if (!session.profile.name) {
        throw new Error(
            "Minecraft-Profil unvollständig: Kein Spielername gefunden. " +
            "Bitte stelle sicher, dass ein Minecraft-Benutzername eingerichtet ist."
        )
    }

    writeLog("Login erfolgreich!")
    writeLog(`Spieler: ${session.profile.name}`)

    return session
}

// Löscht den Auth-Cache eines einzelnen Kontos (oder aller, wenn kein Schlüssel angegeben ist).
// prismarine-auth legt die Dateien als "<sha1(key)[0..6]>_<name>-cache.json" ab.
function clearAuthCache(authKey) {
    try {
        if(!fs.existsSync(CACHE_DIR)) return
        if(!authKey) {
            fs.rmSync(CACHE_DIR, { recursive: true, force: true })
            return
        }
        const hash = crypto.createHash("sha1").update(String(authKey), "binary").digest("hex").substr(0, 6)
        for(const f of fs.readdirSync(CACHE_DIR)) {
            if(f.startsWith(hash + "_")) fs.rmSync(path.join(CACHE_DIR, f), { force: true })
        }
    } catch(e) {
        console.error("Cache löschen fehlgeschlagen:", e)
    }
}

module.exports = { microsoftLogin, clearAuthCache }
