'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { ensureElectron } = require('./repair-electron');

function hasNewFontconfigSyntax() {
    const candidates = [
        '/etc/fonts/conf.d/48-guessfamily.conf',
        '/usr/share/fontconfig/conf.avail/48-guessfamily.conf'
    ];
    return candidates.some(file => {
        try { return /xsi:nil\s*=/.test(fs.readFileSync(file, 'utf8')); }
        catch (_) { return false; }
    });
}

const projectRoot = path.resolve(__dirname, '..');
const env = { ...process.env };
// Do not let inherited npm/Electron settings point the launcher at a skipped
// download or at a different Electron distribution directory.
delete env.ELECTRON_SKIP_BINARY_DOWNLOAD;
delete env.ELECTRON_OVERRIDE_DIST_PATH;
delete env.npm_config_platform;
delete env.npm_config_arch;

if (process.platform === 'linux' && !env.FONTCONFIG_FILE && hasNewFontconfigSyntax()) {
    env.FONTCONFIG_FILE = path.join(projectRoot, 'fontconfig', 'shadow-compat.conf');
}

let electronBinary;
try {
    electronBinary = ensureElectron();
} catch (error) {
    process.stderr.write(`[Shadow Client] Electron-Start abgebrochen: ${error.message}\n`);
    process.exit(1);
}

const child = spawn(electronBinary, ['.', ...process.argv.slice(2)], {
    cwd: projectRoot,
    env,
    stdio: 'inherit'
});

child.once('error', error => {
    process.stderr.write(`[Shadow Client] Electron-Start fehlgeschlagen: ${error.message}\n`);
    process.exitCode = 1;
});
child.once('exit', (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    else process.exitCode = code == null ? 1 : code;
});
