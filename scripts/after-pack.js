'use strict';

// Linux-Pakete (AppImage, deb): Vor dem eigentlichen Programm läuft ein kleines Startskript. Neue Fontconfig-Dateien
// (z. B. Arch) versteht dieses Electron nicht, und es liest sie, bevor main.js an der Reihe ist. Beim Start mit npm
// macht das start-electron.js.

const fs = require('node:fs');
const path = require('node:path');

const START = `#!/bin/sh
here="$(dirname "$(readlink -f "$0")")"
if [ -z "$FONTCONFIG_FILE" ] && grep -qs 'xsi:nil[[:space:]]*=' /etc/fonts/conf.d/48-guessfamily.conf /usr/share/fontconfig/conf.avail/48-guessfamily.conf; then
  export FONTCONFIG_FILE="$here/resources/fontconfig/shadow-compat.conf"
fi
exec "$here/NAME-bin" "$@"
`;

// Windows: Symbol, Name und Version in die .exe schreiben. electron-builder nimmt dafür rcedit und braucht unter Linux
// Wine; resedit kann dasselbe ohne.
async function stampWindowsExe(context) {
    const ResEdit = await import('resedit');
    const { appInfo } = context.packager;
    const file = path.join(context.appOutDir, `${appInfo.productFilename}.exe`);
    const exe = ResEdit.NtExecutable.from(fs.readFileSync(file), { ignoreCert: true });
    const res = ResEdit.NtExecutableResource.from(exe);
    const icon = ResEdit.Data.IconFile.from(fs.readFileSync(path.join(__dirname, '..', 'app-icon', 'icon.ico')));
    const group = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries)[0];
    ResEdit.Resource.IconGroupEntry.replaceIconsForResource(res.entries, group.id, group.lang, icon.icons.map(i => i.data));
    const info = ResEdit.Resource.VersionInfo.fromEntries(res.entries)[0];
    const [a, b, c] = appInfo.version.split('.').map(Number);
    info.setFileVersion(a, b, c, 0);
    info.setProductVersion(a, b, c, 0);
    for (const lang of info.getAllLanguagesForStringValues()) {
        info.setStringValues(lang, {
            ProductName: appInfo.productName, FileDescription: appInfo.productName, InternalName: appInfo.productName,
            CompanyName: appInfo.companyName || '', LegalCopyright: appInfo.copyright, OriginalFilename: `${appInfo.productFilename}.exe`,
            FileVersion: appInfo.version, ProductVersion: appInfo.version
        });
    }
    info.outputToResourceEntries(res.entries);
    res.outputResource(exe);
    fs.writeFileSync(file, Buffer.from(exe.generate()));
}

exports.default = async function afterPack(context) {
    if (context.electronPlatformName === 'win32') return stampWindowsExe(context);
    if (context.electronPlatformName !== 'linux') return;
    const name = context.packager.executableName;
    const file = path.join(context.appOutDir, name);
    fs.renameSync(file, `${file}-bin`);
    fs.writeFileSync(file, START.replace('NAME', name), { mode: 0o755 });
};
