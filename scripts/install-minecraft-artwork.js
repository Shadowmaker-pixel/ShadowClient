#!/usr/bin/env node
'use strict';

// Installs the TQNL Minecraft Update Artwork collection into backgrounds/.
// This runs automatically after `npm install`; the build hook verifies that
// every catalogue asset is present before electron-builder creates the app.

const fs = require('fs');
const path = require('path');
const os = require('os');
const https = require('https');
const crypto = require('crypto');
const AdmZip = require('adm-zip');

const REPOSITORY = 'TQNL/minecraft-update-artwork';
const ARCHIVE_URLS = [
  `https://github.com/${REPOSITORY}/archive/refs/heads/main.zip`,
  `https://codeload.github.com/${REPOSITORY}/zip/refs/heads/main`,
];
const ROOT = path.resolve(__dirname, '..');
const BACKGROUND_DIR = path.join(ROOT, 'backgrounds');
const ARTWORK_DIR = path.join(BACKGROUND_DIR, 'artwork');
const CATALOGUE_PATH = path.join(BACKGROUND_DIR, 'artwork-catalogue.json');
const REQUIRED = process.argv.includes('--required');
const FORCE = process.argv.includes('--force');
const USER_AGENT = 'ShadowClient-Offline-Artwork-Installer/1.1';

function log(message) {
  console.log(`[shadow-client artwork] ${message}`);
}

function safeAssetPath(value) {
  if (typeof value !== 'string' || !value || value.includes('\\')) {
    throw new Error(`Ungültiger Asset-Pfad im Katalog: ${String(value)}`);
  }
  const parts = value.split('/');
  if (parts[0] !== 'artwork' || parts.some(part => !part || part === '.' || part === '..' || part.includes(':'))) {
    throw new Error(`Unsicherer Asset-Pfad im Katalog: ${value}`);
  }
  return parts;
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function loadLocalCatalogue() {
  try {
    const catalogue = JSON.parse(fs.readFileSync(CATALOGUE_PATH, 'utf8'));
    if (!Array.isArray(catalogue.assets) || catalogue.assets.length === 0) return null;
    return catalogue;
  } catch {
    return null;
  }
}

function verifyInstalled(catalogue, quiet = false) {
  if (!catalogue || !Array.isArray(catalogue.assets) || catalogue.assets.length === 0) return false;
  for (const asset of catalogue.assets) {
    let parts;
    try {
      parts = safeAssetPath(asset.file);
    } catch {
      return false;
    }
    const filePath = path.join(BACKGROUND_DIR, ...parts);
    if (!fs.existsSync(filePath)) return false;
    if (asset.sha256) {
      const actual = sha256(fs.readFileSync(filePath));
      if (actual !== String(asset.sha256).toLowerCase()) return false;
    }
  }
  if (!quiet) log(`Alle ${catalogue.assets.length} Artwork-Dateien sind vorhanden und SHA-256-geprüft.`);
  return true;
}

function downloadToFile(url, destination, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(url); } catch (error) { reject(error); return; }
    if (parsed.protocol !== 'https:') {
      reject(new Error(`Unsicheres Download-Protokoll: ${parsed.protocol}`));
      return;
    }

    const request = https.get(parsed, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/zip, application/octet-stream;q=0.9, */*;q=0.8' },
    }, response => {
      const status = response.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
        response.resume();
        if (redirectsLeft <= 0) {
          reject(new Error('Zu viele HTTP-Weiterleitungen beim Artwork-Download.'));
          return;
        }
        const redirected = new URL(response.headers.location, parsed).toString();
        downloadToFile(redirected, destination, redirectsLeft - 1).then(resolve, reject);
        return;
      }
      if (status !== 200) {
        response.resume();
        reject(new Error(`GitHub antwortete mit HTTP ${status}.`));
        return;
      }

      const output = fs.createWriteStream(destination);
      let total = 0;
      const maxBytes = 512 * 1024 * 1024;
      response.on('data', chunk => {
        total += chunk.length;
        if (total > maxBytes) request.destroy(new Error('Artwork-Archiv ist unerwartet größer als 512 MiB.'));
      });
      response.on('error', error => output.destroy(error));
      output.on('error', reject);
      output.on('finish', () => output.close(resolve));
      response.pipe(output);
    });
    request.setTimeout(180000, () => request.destroy(new Error('Zeitüberschreitung beim Artwork-Download.')));
    request.on('error', reject);
  });
}

function getZipEntry(zip, root, relativeName, required = false) {
  const entry = zip.getEntry(`${root}/${relativeName}`);
  if (!entry) {
    if (required) throw new Error(`Datei ${relativeName} fehlt im GitHub-Archiv.`);
    return null;
  }
  return entry.getData();
}

function installFromArchive(archivePath) {
  const zip = new AdmZip(archivePath);
  const catalogueEntry = zip.getEntries().find(entry => /(^|\/)catalogue\.json$/.test(entry.entryName));
  if (!catalogueEntry) throw new Error('catalogue.json wurde im GitHub-Archiv nicht gefunden.');

  const root = catalogueEntry.entryName.slice(0, -'/catalogue.json'.length);
  const catalogue = JSON.parse(catalogueEntry.getData().toString('utf8'));
  if (!Array.isArray(catalogue.assets) || catalogue.assets.length === 0) {
    throw new Error('Der GitHub-Katalog enthält keine Artwork-Dateien.');
  }

  fs.mkdirSync(ARTWORK_DIR, { recursive: true });
  let totalBytes = 0;
  let installed = 0;

  for (const asset of catalogue.assets) {
    const parts = safeAssetPath(asset.file);
    const entryName = `${root}/${parts.join('/')}`;
    const entry = zip.getEntry(entryName);
    if (!entry || entry.isDirectory) throw new Error(`Artwork-Datei fehlt im Archiv: ${asset.file}`);

    const data = entry.getData();
    const expected = String(asset.sha256 || '').toLowerCase();
    if (expected && sha256(data) !== expected) {
      throw new Error(`SHA-256-Prüfung fehlgeschlagen: ${asset.file}`);
    }

    const destination = path.join(BACKGROUND_DIR, ...parts);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    const temporary = `${destination}.download-${process.pid}`;
    fs.writeFileSync(temporary, data);
    fs.rmSync(destination, { force: true });
    fs.renameSync(temporary, destination);
    installed += 1;
    totalBytes += data.length;
    log(`[${installed}/${catalogue.assets.length}] ${asset.file}`);
  }

  fs.writeFileSync(CATALOGUE_PATH, JSON.stringify(catalogue, null, 2) + '\n', 'utf8');
  for (const [source, target] of [['CREDITS.md', 'ARTWORK-CREDITS.md'], ['SOURCES.md', 'ARTWORK-SOURCES.md']]) {
    const data = getZipEntry(zip, root, source, false);
    if (data) fs.writeFileSync(path.join(BACKGROUND_DIR, target), data);
  }

  const readme = [
    'Minecraft Update Artwork – lokale Launcher-Assets',
    '=================================================',
    '',
    `Installiert: ${installed} Artwork-Dateien (${(totalBytes / 1024 / 1024).toFixed(1)} MiB)`,
    `Quelle: https://github.com/${REPOSITORY}`,
    '',
    'Die Mod-Profilkarten laden alle Hintergründe lokal aus diesem Ordner.',
    'Nach npm install und dem anschließenden Build ist keine Internetverbindung',
    'zum Anzeigen der Artworks erforderlich. Credits und Quellen stehen in den',
    'beiliegenden ARTWORK-CREDITS.md und ARTWORK-SOURCES.md.',
    'Artwork und Marken verbleiben bei den jeweiligen Rechteinhabern.',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(BACKGROUND_DIR, 'README.txt'), readme, 'utf8');
  log(`${installed} Artworks installiert (${(totalBytes / 1024 / 1024).toFixed(1)} MiB).`);
  return catalogue;
}

async function main() {
  fs.mkdirSync(BACKGROUND_DIR, { recursive: true });
  const existing = loadLocalCatalogue();
  if (!FORCE && verifyInstalled(existing, true)) {
    log(`Artwork-Bibliothek ist bereits vollständig (${existing.assets.length} Dateien). Kein Download nötig.`);
    return;
  }

  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-client-artwork-'));
  const archivePath = path.join(temporaryDirectory, 'minecraft-update-artwork.zip');
  let lastError;
  try {
    for (const url of ARCHIVE_URLS) {
      try {
        log(`Lade Artwork-Bibliothek von GitHub: ${url}`);
        await downloadToFile(url, archivePath);
        const catalogue = installFromArchive(archivePath);
        if (!verifyInstalled(catalogue)) throw new Error('Artwork-Prüfung nach der Installation fehlgeschlagen.');
        log('Offline-Artworks sind bereit und werden beim App-Build mitgeliefert.');
        return;
      } catch (error) {
        lastError = error;
        fs.rmSync(archivePath, { force: true });
        log(`Download-Quelle fehlgeschlagen: ${error.message}`);
      }
    }
  } finally {
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }

  const message = `Artwork-Download nicht möglich: ${lastError ? lastError.message : 'unbekannter Fehler'}.`;
  if (REQUIRED) throw new Error(`${message} Verbinde dich mit dem Internet und führe npm i erneut aus, bevor du npm run build startest.`);
  console.warn(`[shadow-client artwork] WARNUNG: ${message}`);
  console.warn('[shadow-client artwork] npm install wird fortgesetzt; der Build blockiert später, solange Dateien fehlen.');
}

main().catch(error => {
  console.error(`[shadow-client artwork] FEHLER: ${error.message}`);
  process.exitCode = 1;
});
