const fs = require("fs")
const { execFile } = require("child_process")

// Electron-Builder setzt die Umgebungsvariable APPIMAGE, wenn der Prozess aus
// einem gemounteten AppImage heraus läuft. Das ist der zuverlässigste Indikator,
// zuverlässiger als z.B. nur process.platform zu prüfen.
function isRunningAsAppImage() {
    return process.platform === "linux" && !!process.env.APPIMAGE
}

// Prüft ob libfuse.so.2 (FUSE2) auf dem System vorhanden ist. AppImages brauchen
// das, um sich selbst zu mounten; viele moderne Linux-Distros (Garuda, Arch,
// Ubuntu 22.04+, Fedora) liefern es nicht mehr automatisch mit.
function checkFuse2() {
    return new Promise((resolve) => {
        // ldconfig -p listet alle bekannten shared libraries; am zuverlässigsten,
        // unabhängig vom Linker-Cache-Pfad.
        execFile("ldconfig", ["-p"], (err, stdout) => {
            if (err) {
                // ldconfig nicht verfügbar (selten) -> im Zweifel davon ausgehen,
                // dass FUSE2 fehlen könnte, und den Hinweis lieber einmal zu viel zeigen.
                return resolve(false)
            }
            const hasFuse = /libfuse\.so\.2/.test(stdout)
            resolve(hasFuse)
        })
    })
}

// Liefert das passende Installationskommando je nach erkannter Distribution.
function getFuseInstallCommand() {
    let osRelease = ""
    try {
        osRelease = fs.readFileSync("/etc/os-release", "utf8").toLowerCase()
    } catch (e) {}

    if (/arch|garuda|endeavouros|manjaro/.test(osRelease)) {
        return "sudo pacman -S fuse2"
    }
    if (/fedora|rhel|centos/.test(osRelease)) {
        return "sudo dnf install fuse-libs"
    }
    if (/opensuse|suse/.test(osRelease)) {
        return "sudo zypper install libfuse2"
    }
    // Debian/Ubuntu und Derivate als breiter Default
    return "sudo apt install libfuse2"
}

// Hauptfunktion fürs Frontend: soll der Setup-Hinweis gezeigt werden?
async function checkSystemRequirements() {
    if (!isRunningAsAppImage()) {
        return { needsFuse: false, isAppImage: false }
    }
    const hasFuse = await checkFuse2()
    return {
        needsFuse: !hasFuse,
        isAppImage: true,
        installCommand: getFuseInstallCommand()
    }
}

module.exports = { checkSystemRequirements, isRunningAsAppImage, checkFuse2, getFuseInstallCommand }
