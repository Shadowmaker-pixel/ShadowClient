'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const projectRoot = path.resolve(__dirname, '..');
const electronRoot = path.join(projectRoot, 'node_modules', 'electron');
const distRoot = path.join(electronRoot, 'dist');
const pathFile = path.join(electronRoot, 'path.txt');
const installScript = path.join(electronRoot, 'install.js');

function nativeElectronPath() {
    switch (process.platform) {
        case 'darwin':
            return 'Electron.app/Contents/MacOS/Electron';
        case 'win32':
            return 'electron.exe';
        case 'linux':
        case 'freebsd':
        case 'openbsd':
            return 'electron';
        default:
            throw new Error(`Electron wird auf ${process.platform} nicht unterstützt.`);
    }
}

function cleanInstallerEnvironment() {
    const env = { ...process.env };

    // Electron 28 exits with code 0 when this variable is set, without
    // downloading the runtime or writing node_modules/electron/path.txt.
    delete env.ELECTRON_SKIP_BINARY_DOWNLOAD;

    // These variables can make Electron use a different/incomplete runtime.
    delete env.ELECTRON_OVERRIDE_DIST_PATH;

    // This launcher must install the runtime for the machine doing the install.
    delete env.npm_config_platform;
    delete env.npm_config_arch;

    return env;
}

function getBinaryPath() {
    if (!fs.existsSync(pathFile)) return null;

    const relativePath = fs.readFileSync(pathFile, 'utf8').trim();
    if (!relativePath || path.isAbsolute(relativePath)) return null;

    const binary = path.resolve(distRoot, relativePath);
    const relativeToDist = path.relative(distRoot, binary);
    if (relativeToDist.startsWith('..') || path.isAbsolute(relativeToDist)) return null;

    try {
        if (!fs.statSync(binary).isFile()) return null;
        if (process.platform !== 'win32') {
            fs.accessSync(binary, fs.constants.X_OK);
        }
        return binary;
    } catch (_) {
        return null;
    }
}

function runOfficialInstaller() {
    if (!fs.existsSync(installScript)) {
        throw new Error(
            `Electron-Paket ist unvollständig: ${installScript} fehlt. `
            + 'Bitte im Projektordner "npm install" ausführen.'
        );
    }

    process.stderr.write(
        '[Shadow Client] Installiere die native Electron-Runtime mit Electrons offiziellem Installer...\n'
    );

    const result = spawnSync(process.execPath, [installScript], {
        cwd: projectRoot,
        env: cleanInstallerEnvironment(),
        stdio: 'inherit'
    });

    if (result.error) {
        throw new Error(`Electron-Installer konnte nicht gestartet werden: ${result.error.message}`);
    }
    if (result.status !== 0) {
        throw new Error(
            `Electrons Installer ist mit Exit-Code ${result.status ?? 'unbekannt'} fehlgeschlagen. `
            + 'Die Download-Fehlermeldung steht direkt oberhalb.'
        );
    }
}

// Haeufigste Ursache fuer "Installer beendet, Runtime fehlt": dist/electron
// existiert (der Installer meldet "schon installiert" und beendet sich mit 0),
// hat aber kein Ausfuehrungsrecht (z.B. nach Zip/Kopie) oder path.txt fehlt/ist kaputt.
function repairExistingRuntime() {
    if (process.platform === 'win32') return;
    const exe = path.join(distRoot, nativeElectronPath());
    if (!fs.existsSync(exe)) return;
    try {
        process.stderr.write(`[Shadow Client] Electron-Runtime gefunden, repariere Rechte/path.txt: ${exe}\n`);
        fs.chmodSync(exe, 0o755);
        // chrome-sandbox und weitere Helfer ebenfalls ausfuehrbar machen
        for (const name of ['chrome_crashpad_handler', 'chrome-sandbox']) {
            const f = path.join(distRoot, name);
            if (fs.existsSync(f)) { try { fs.chmodSync(f, 0o755); } catch (_) {} }
        }
        fs.writeFileSync(pathFile, nativeElectronPath());
    } catch (e) {
        process.stderr.write(`[Shadow Client] Rechte-Reparatur fehlgeschlagen: ${e.message}\n`);
    }
}

function wipeBrokenRuntime() {
    process.stderr.write('[Shadow Client] Defekte Electron-Runtime wird entfernt und neu geladen...\n');
    try { fs.rmSync(distRoot, { recursive: true, force: true }); } catch (_) {}
    try { fs.rmSync(pathFile, { force: true }); } catch (_) {}
}

function findElectronZip() {
    const version = require(path.join(electronRoot, 'package.json')).version;
    const script = `
        const { downloadArtifact } = require(require.resolve('@electron/get', { paths: [${JSON.stringify(electronRoot)}] }));
        const checksums = (() => { try { return require(${JSON.stringify(path.join(electronRoot, 'checksums.json'))}); } catch (_) { return undefined; } })();
        downloadArtifact({ version: ${JSON.stringify(version)}, artifactName: 'electron', platform: process.platform, arch: process.arch, checksums })
            .then(p => process.stdout.write(p)).catch(e => { console.error(e.stack || e); process.exit(1); });
    `;
    const r = spawnSync(process.execPath, ['-e', script], {
        cwd: projectRoot, env: cleanInstallerEnvironment(), encoding: 'utf8'
    });
    const zip = (r.stdout || '').trim();
    if (r.status !== 0 || !zip || !fs.existsSync(zip)) {
        throw new Error('Electron-Zip konnte nicht geladen werden. ' + (r.stderr || '').trim());
    }
    return zip;
}

function manualExtract() {
    process.stderr.write('[Shadow Client] Entpacke Electron-Runtime manuell...\n');
    const zip = findElectronZip();
    fs.rmSync(distRoot, { recursive: true, force: true });
    fs.mkdirSync(distRoot, { recursive: true });

    const tools = [
        ['unzip', ['-o', '-q', zip, '-d', distRoot]],
        ['bsdtar', ['-xf', zip, '-C', distRoot]],
        ['7z', ['x', '-y', `-o${distRoot}`, zip]],
        ['python3', ['-c', 'import zipfile,sys;zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])', zip, distRoot]]
    ];
    let ok = false;
    for (const [cmd, args] of tools) {
        const r = spawnSync(cmd, args, { stdio: 'ignore' });
        if (!r.error && r.status === 0 && fs.existsSync(path.join(distRoot, nativeElectronPath()))) { ok = true; break; }
    }
    if (!ok) throw new Error('Kein Entpack-Tool gefunden (unzip, bsdtar, 7z oder python3 installieren: sudo pacman -S unzip).');

    // Python/7z verlieren teils die Ausfuehrungsrechte
    for (const name of [nativeElectronPath(), 'chrome-sandbox', 'chrome_crashpad_handler']) {
        const f = path.join(distRoot, name);
        if (fs.existsSync(f)) { try { fs.chmodSync(f, 0o755); } catch (_) {} }
    }
    const dts = path.join(distRoot, 'electron.d.ts');
    if (fs.existsSync(dts)) { try { fs.renameSync(dts, path.join(electronRoot, 'electron.d.ts')); } catch (_) {} }
    fs.writeFileSync(pathFile, nativeElectronPath());
}

function ensureElectron() {
    if (!fs.existsSync(electronRoot)) {
        throw new Error('Das Electron-NPM-Paket fehlt. Bitte zuerst "npm install" ausführen.');
    }

    let binary = getBinaryPath();
    if (binary) return binary;

    repairExistingRuntime();
    binary = getBinaryPath();
    if (binary) return binary;

    // Runtime ist unbrauchbar -> komplett neu herunterladen
    wipeBrokenRuntime();
    runOfficialInstaller();
    binary = getBinaryPath();

    // Fallback: Electrons Installer (extract-zip) beendet sich auf manchen
    // Systemen/Node-Versionen mit Exit 0, ohne etwas zu entpacken.
    // Dann Zip selbst holen (nutzt den Cache) und mit System-Tools entpacken.
    if (!binary) {
        try { manualExtract(); } catch (e) {
            process.stderr.write(`[Shadow Client] Manuelles Entpacken fehlgeschlagen: ${e.message}\n`);
        }
        binary = getBinaryPath();
    }

    if (!binary) {
        const skipWasSet = Boolean(process.env.ELECTRON_SKIP_BINARY_DOWNLOAD);
        const overrideWasSet = Boolean(process.env.ELECTRON_OVERRIDE_DIST_PATH);
        throw new Error(
            'Der offizielle Electron-Installer wurde beendet, aber die Runtime fehlt weiterhin.\n'
            + `Geprüfter Pfad: ${path.join(distRoot, nativeElectronPath())}\n`
            + `ELECTRON_SKIP_BINARY_DOWNLOAD war vor der Reparatur: ${skipWasSet ? 'gesetzt' : 'nicht gesetzt'}\n`
            + `ELECTRON_OVERRIDE_DIST_PATH war vor der Reparatur: ${overrideWasSet ? 'gesetzt' : 'nicht gesetzt'}\n`
            + 'Prüfe bei einem Downloadfehler die Netzwerk-/Proxy-Ausgabe des Installers.'
        );
    }

    process.stdout.write(`[Shadow Client] Electron bereit: ${binary}\n`);
    return binary;
}

if (require.main === module) {
    try {
        ensureElectron();
    } catch (error) {
        process.stderr.write(`[Shadow Client] ${error.message}\n`);
        process.exitCode = 1;
    }
}

module.exports = { ensureElectron };
