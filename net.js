// Kleine HTTP-Helfer (https) mit Weiterleitungen, Statusprüfung, Timeouts und sicherem Download (.part).
const https = require("https")
const http = require("http")
const fs = require("fs")

const REDIRECTS = [301, 302, 303, 307, 308]
const UA = "ShadowClient/1.1"

function resolve(from, loc) { try { return new URL(loc, from).toString() } catch (e) { return loc } }

function lib(url) {
    if (url.startsWith("https:")) return https
    // Nur lokale Test-Server dürfen unverschlüsselt sein
    if (url.startsWith("http://localhost") || url.startsWith("http://127.0.0.1")) return http
    throw new Error("Nur HTTPS-Verbindungen sind erlaubt")
}

function get(url, { headers = {}, timeout = 30000 } = {}) {
    return new Promise((resolveP, reject) => {
        const go = (u, hops) => {
            if (hops > 8) return reject(new Error("Zu viele Weiterleitungen"))
            let req
            try {
                req = lib(u).get(u, { headers: { "User-Agent": UA, ...headers } }, res => {
                    if (REDIRECTS.includes(res.statusCode) && res.headers.location) {
                        res.resume()
                        return go(resolve(u, res.headers.location), hops + 1)
                    }
                    resolveP(res)
                })
            } catch (e) { return reject(e) }
            req.on("error", reject)
            req.setTimeout(timeout, () => req.destroy(new Error("Zeitüberschreitung: " + u)))
        }
        go(url, 0)
    })
}

async function getText(url, opts) {
    const res = await get(url, opts)
    return new Promise((resolveP, reject) => {
        const chunks = []
        res.on("data", c => chunks.push(c))
        res.on("end", () => {
            const body = Buffer.concat(chunks).toString("utf8")
            if (res.statusCode >= 400) return reject(new Error(`HTTP ${res.statusCode} (${url})`))
            resolveP(body)
        })
        res.on("error", reject)
    })
}

async function getJson(url, opts) { return JSON.parse(await getText(url, opts)) }

async function download(url, dest, onProgress) {
    const tmp = dest + ".part"
    const res = await get(url, { timeout: 60000 })
    if (res.statusCode !== 200) { res.resume(); throw new Error(`HTTP ${res.statusCode} (${url})`) }
    const total = parseInt(res.headers["content-length"] || "0", 10)
    await new Promise((resolveP, reject) => {
        const file = fs.createWriteStream(tmp)
        let cur = 0
        res.on("data", c => { cur += c.length; if (onProgress && total) onProgress(Math.floor(cur / total * 100)) })
        res.on("error", e => { file.destroy(); reject(e) })
        file.on("error", reject)
        file.on("finish", () => file.close(resolveP))
        res.pipe(file)
    }).catch(e => { try { fs.unlinkSync(tmp) } catch (x) {} throw e })
    if (fs.statSync(tmp).size === 0) { fs.unlinkSync(tmp); throw new Error("Leere Datei heruntergeladen") }
    fs.renameSync(tmp, dest)
}

module.exports = { get, getText, getJson, download }
