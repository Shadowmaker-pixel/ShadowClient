'use strict';

// Baut das Windows-Setup (.exe), auch unter Linux und ohne Wine: node scripts/build-win.js [Ausgabeordner]
// electron-builder startet sonst einen Zwischen-Installer in Wine, nur um das Deinstallationsprogramm herauszuholen.
// Für neuere Macs (dort gibt es kein Wine) liest es das direkt aus der Datei. Genau diesen Weg nimmt es hier auch.
const path = require('node:path');
if (process.platform !== 'win32') require('app-builder-lib/out/util/macosVersion').isMacOsCatalina = () => true;
// Das mitgelieferte 7za stürzt mit seinem Standardfilter (BCJ2) an der großen Electron-Datei ab.
process.env.ELECTRON_BUILDER_7Z_FILTER ??= 'BCJ';
const { build, Platform, Arch } = require('electron-builder');

const root = path.join(__dirname, '..');
const config = process.argv[2] ? { directories: { output: path.resolve(process.argv[2]) } } : {};
build({ projectDir: root, targets: Platform.WINDOWS.createTarget('nsis', Arch.x64), publish: 'never', config: { ...config, npmRebuild: false } })
    .then(files => console.log(files.filter(f => f.endsWith('.exe')).join('\n')))
    .catch(error => { console.error(error); process.exit(1); });
