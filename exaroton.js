// Exaroton-Anbindung: Der API-Schlüssel bleibt im Main-Prozess (verschlüsselt gespeichert).
// Der Renderer darf nur eine feste Auswahl an Pfaden anfragen.
const https = require("https")
const fs = require("fs")
const path = require("path")
const { encrypt, decrypt, writePrivateFile } = require("./secure-store")

const HOST = "api.exaroton.com"
const PATH_OK = /^\/(account|servers)(\/[A-Za-z0-9_.\-]+)*\/?(\?[A-Za-z0-9=&_.\-%]*)?$/
const METHODS = ["GET", "POST", "PUT", "DELETE"]

module.exports = function registerExaroton({ ipcMain, app }) {
    const file = path.join(app.getPath("userData"), "exaroton.json")
    let token = ""

    function load() {
        try { token = decrypt(JSON.parse(fs.readFileSync(file, "utf8")).token || "") } catch (e) { token = "" }
    }
    function save() {
        writePrivateFile(file, JSON.stringify({ token: encrypt(token) }))
    }
    load()

    function request(method, apiPath, body, tok) {
        return new Promise((resolve, reject) => {
            const payload = body !== undefined && body !== null ? JSON.stringify(body) : null
            const req = https.request({
                host: HOST, path: "/v1" + apiPath, method,
                headers: {
                    "Authorization": `Bearer ${tok}`,
                    "User-Agent": "ShadowClient/1.1",
                    "Accept": "application/json",
                    ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {})
                },
                timeout: 20000
            }, res => {
                const chunks = []
                res.on("data", c => chunks.push(c))
                res.on("end", () => {
                    const text = Buffer.concat(chunks).toString("utf8")
                    let data = null
                    try { data = JSON.parse(text) } catch (e) { data = { success: false, error: text.slice(0, 200) } }
                    resolve({ status: res.statusCode, data })
                })
            })
            req.on("error", reject)
            req.on("timeout", () => req.destroy(new Error("Zeitüberschreitung")))
            if (payload) req.write(payload)
            req.end()
        })
    }

    ipcMain.handle("exa:status", () => ({ connected: !!token }))

    ipcMain.handle("exa:set-token", async (event, value) => {
        try {
            const t = String(value || "").trim()
            if (!/^[A-Za-z0-9_\-.]{16,200}$/.test(t)) return { success: false, error: "Das sieht nicht wie ein gültiger API-Schlüssel aus." }
            const res = await request("GET", "/account/", null, t)
            if (res.status === 401 || res.status === 403) return { success: false, error: "Der API-Schlüssel wurde abgelehnt." }
            if (!res.data || !res.data.success) return { success: false, error: (res.data && res.data.error) || "Exaroton hat nicht geantwortet." }
            token = t
            save()
            return { success: true, account: res.data.data }
        } catch (err) {
            return { success: false, error: err.message }
        }
    })

    ipcMain.handle("exa:clear-token", () => {
        token = ""
        try { fs.unlinkSync(file) } catch (e) {}
        return { success: true }
    })

    ipcMain.handle("exa:request", async (event, { method, path: apiPath, body } = {}) => {
        try {
            if (!token) return { status: 401, data: { success: false, error: "Kein API-Schlüssel hinterlegt." } }
            method = String(method || "GET").toUpperCase()
            if (!METHODS.includes(method)) throw new Error("Methode nicht erlaubt")
            if (typeof apiPath !== "string" || apiPath.includes("..") || !PATH_OK.test(apiPath)) throw new Error("Pfad nicht erlaubt")
            return await request(method, apiPath, body, token)
        } catch (err) {
            return { status: 0, data: { success: false, error: err.message } }
        }
    })
}
