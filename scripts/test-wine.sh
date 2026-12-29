#!/bin/bash
# Probiert das Windows-Setup in Wine aus: installieren, starten, deinstallieren.
# Benutzt eine eigene Wine-Umgebung, die normale (~/.wine) bleibt unberührt.
# Aufruf: bash scripts/test-wine.sh "Shadow Client Setup 2.0.0.exe"
setup=$(realpath "${1:?Bitte die Setup-Datei angeben}") || exit 1
dir="${XDG_CACHE_HOME:-$HOME/.cache}/shadow-wine-test"
log="$dir/ergebnis.txt"
mkdir -p "$dir"
export WINEPREFIX="$dir/prefix" WINEDEBUG=-all WINEDLLOVERRIDES="mscoree,mshtml=d"
say() { echo "$*" | tee -a "$log"; }
: > "$log"

say "Wine: $(wine --version)"
say "1/3 Installieren ..."
wine "$setup" /S /currentuser >> "$log" 2>&1
say "    Ende mit $?"
exe=$(find "$WINEPREFIX/drive_c" -name "Shadow Client.exe" -print -quit)
if [ -z "$exe" ]; then say "FEHLER: Der Launcher wurde nicht installiert."; exit 1; fi
app=$(dirname "$exe")
say "    Ordner: ${app#"$WINEPREFIX/"}, Mod-Dateien: $(ls "$app/resources/client" | grep -c '\.jar$')"
say "    Verknüpfungen: $(find "$WINEPREFIX/drive_c/users" "$WINEPREFIX/drive_c/ProgramData" -name 'Shadow Client.lnk' | wc -l)"

say "2/3 Starten. Bitte kurz ansehen und dann den Launcher schließen ..."
wine "$exe" --enable-logging >> "$log" 2>&1
say "    Ende mit $?"

say "3/3 Deinstallieren ..."
wine "$app/Uninstall Shadow Client.exe" /S /currentuser >> "$log" 2>&1
for _ in $(seq 20); do [ -e "$exe" ] || break; sleep 1; done
if [ -e "$exe" ]; then say "    FEHLER: Dateien sind noch da."; else say "    Alles entfernt."; fi
say "Fertig. Ergebnis: $log"
