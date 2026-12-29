"use strict"
// Windows-Programm unter Linux (Wine): Besonderheiten beim Zeichnen und beim Minimieren des Fensters.

const fs = require("fs")
const path = require("path")

const active = process.platform === "win32" && fs.existsSync(path.join(process.env.SystemRoot || "C:\\windows", "system32", "winecfg.exe"))
let file = null

/** Kleines Protokoll wine-log.txt im Datenordner: nur Fensterzustand und Schritte, keine Namen, Codes oder Tokens. */
function log(...parts) {
    if (!active || !file) return
    try { fs.appendFileSync(file, `${new Date().toISOString().slice(11, 23)} ${parts.join(" ")}\n`) } catch (_) {}
}

/** Vor app.ready aufrufen. */
function prepare(app) {
    if (process.platform !== "win32") return
    // Chromium hört auf zu zeichnen, wenn es sein Fenster für verdeckt hält. In Wine irrt es sich dabei, auch unter
    // Windows gibt es das: Das Fenster bleibt dann schwarz.
    app.commandLine.appendSwitch("disable-features", "CalculateNativeWinOcclusion")
    if (!active) return
    app.commandLine.appendSwitch("disable-backgrounding-occluded-windows")
    file = path.join(app.getPath("userData"), "wine-log.txt")
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, `Shadow Client ${app.getVersion()}\n`) } catch (_) {}
    // Absturzberichte bleiben auf dem PC (Ordner Crashpad daneben)
    try { require("electron").crashReporter.start({ uploadToServer: false }) } catch (_) {}
    app.on("child-process-gone", (event, d) => log("Prozess beendet:", d.type, d.reason, d.exitCode))
}

function watch(win) {
    if (!active) return
    for (const name of ["show", "hide", "minimize", "restore", "focus", "blur", "enter-full-screen", "leave-full-screen", "unresponsive", "responsive", "close"]) win.on(name, () => log("Fenster:", name, win.getContentSize().join("x")))
    win.webContents.on("render-process-gone", (event, d) => log("Seite beendet:", d.reason, d.exitCode))
    // Zeichnet die Seite noch? Bilder je Prüfung, in den ersten zwei Minuten
    let checks = 0
    const timer = setInterval(async () => {
        if (win.isDestroyed() || ++checks > 40) return clearInterval(timer)
        try {
            log("Seite:", await win.webContents.executeJavaScript(`new Promise(done => { let n = 0; const count = () => { n++; requestAnimationFrame(count) }; if (!window.wineFrames) { window.wineFrames = () => n; count(); window.wineLast = 0 } setTimeout(() => { const all = window.wineFrames(); done([document.visibilityState, innerWidth + "x" + innerHeight, (document.querySelector(".screen.active") || {}).id, all - window.wineLast + " Bilder"].join(" ")); window.wineLast = all }, 50) })`))
        } catch (_) {}
    }, 3000)
}

module.exports = { active, prepare, watch, log }
