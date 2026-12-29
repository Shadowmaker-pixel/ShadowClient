// Entfernt Shadow Client vollständig: Programm, alle Daten, Verknüpfungen, Registry. Installiert nichts.
// Bauen: siehe bauen.sh
#define UNICODE
#include <windows.h>
#include <shlobj.h>
#include <shellapi.h>
#include <tlhelp32.h>
#include "loeschen.h"

#define KENNUNG L"299d4aca-42dd-5dbe-bb53-452926cd0890"        // Kennung des Setups (aus der appId)
#define EINTRAG L"Software\\" KENNUNG
#define DEINSTALL L"Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\" KENNUNG
#define APPID L"com.shadowclient.launcher"

typedef WCHAR Pfad[1024];
static Pfad ziele[24]; static int anzahl;                       // ganze Ordner und Dateien
static WCHAR text[LANG_PFAD];
static int deutsch, reste;

static const WCHAR *t(const WCHAR *de, const WCHAR *en) { return deutsch ? de : en; }
static void setze(WCHAR *ziel, const WCHAR *a, const WCHAR *b) { ziel[0] = 0; if (laenge(a) + laenge(b) < 1024) { haenge(ziel, a); haenge(ziel, b); } }
static void ordner(REFKNOWNFOLDERID id, WCHAR *ziel) {
    PWSTR p = NULL; ziel[0] = 0;
    if (SUCCEEDED(SHGetKnownFolderPath(id, KF_FLAG_DONT_VERIFY, NULL, &p)) && laenge(p) < 900) haenge(ziel, p);
    CoTaskMemFree(p);
}
static void merke(const WCHAR *basis, const WCHAR *rest) {
    Pfad p;
    if (!basis[0] || anzahl >= 24) return;
    setze(p, basis, rest);
    if (!p[0] || !gibts(p)) return;
    for (int i = 0; i < anzahl; i++) if (!lstrcmpiW(ziele[i], p)) return;
    lstrcpyW(ziele[anzahl++], p);
}
static void installiert(HKEY wurzel, REGSAM sicht) {
    HKEY k; Pfad p; DWORD n = sizeof p - 2, art = 0;
    if (RegOpenKeyExW(wurzel, EINTRAG, 0, KEY_READ | sicht, &k)) return;
    ZeroMemory(p, sizeof p);
    if (!RegQueryValueExW(k, L"InstallLocation", NULL, &art, (BYTE *)p, &n) && art == REG_SZ) {
        int l = laenge(p); if (l > 3 && p[l - 1] == '\\') p[l - 1] = 0;
        if (eigener_ordner(p)) merke(p, L"");
        else if (p[0] && gibts(p)) {                            // fremder Ordner: nur die eigenen Dateien
            static const WCHAR *eigene[] = { L"\\Shadow Client.exe", L"\\Uninstall Shadow Client.exe", L"\\resources\\app.asar", L"\\resources\\client", L"\\resources\\elevate.exe" };
            for (int i = 0; i < 5; i++) merke(p, eigene[i]);
        }
    }
    RegCloseKey(k);
}
static void verknuepfungen(REFKNOWNFOLDERID desktop, REFKNOWNFOLDERID menue) {
    Pfad p;
    ordner(desktop, p); merke(p, L"\\Shadow Client.lnk");
    ordner(menue, p); merke(p, L"\\Shadow Client.lnk"); merke(p, L"\\Shadow Client");
}
static void registry_weg(HKEY wurzel, REGSAM sicht) {
    static const WCHAR *keys[] = { EINTRAG, DEINSTALL, L"Software\\Classes\\AppUserModelId\\" APPID, L"Software\\Microsoft\\Windows\\CurrentVersion\\Notifications\\Settings\\" APPID };
    for (int i = 0; i < 4; i++) {
        HKEY k;
        if (RegOpenKeyExW(wurzel, keys[i], 0, KEY_ALL_ACCESS | sicht, &k)) continue;
        RegDeleteTreeW(k, NULL); RegCloseKey(k);
        if (RegDeleteKeyExW(wurzel, keys[i], sicht, 0)) reste++;
    }
}
static int registry_da(HKEY wurzel, REGSAM sicht) {
    HKEY k;
    if (!RegOpenKeyExW(wurzel, EINTRAG, 0, KEY_READ | sicht, &k)) { RegCloseKey(k); return 1; }
    if (!RegOpenKeyExW(wurzel, DEINSTALL, 0, KEY_READ | sicht, &k)) { RegCloseKey(k); return 1; }
    return 0;
}
// Launcher und Spiele, die aus einem der Ordner laufen, halten ihre Dateien fest
static void beende_programme(void) {
    HANDLE liste = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0); PROCESSENTRY32W e = { sizeof e };
    if (liste == INVALID_HANDLE_VALUE) return;
    if (Process32FirstW(liste, &e)) do {
        HANDLE h; Pfad p; DWORD n = 1024;
        if (e.th32ProcessID == GetCurrentProcessId() || !(h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | SYNCHRONIZE, FALSE, e.th32ProcessID))) continue;
        if (QueryFullProcessImageNameW(h, 0, p, &n))
            for (int i = 0; i < anzahl; i++) if (beginnt(p, ziele[i]) && p[laenge(ziele[i])] == '\\') { TerminateProcess(h, 1); WaitForSingleObject(h, 3000); break; }
        CloseHandle(h);
    } while (Process32NextW(liste, &e));
    CloseHandle(liste);
}
static void alles_loeschen(void) {
    beende_programme();
    for (int i = 0; i < anzahl; i++) if (!loesche(ziele[i])) reste++;
}
static int temp_dateien(int nur_zaehlen) {
    static const WCHAR *muster[] = { L"shadow-client-updater*", L"shadow-hytale-launch-*", L"shadow-curated-pack-*", L"shadow-modpack-*" };
    Pfad p; int zahl = 0, n = GetTempPathW(1000, p);
    if (!n || n > 1000) return 0;
    if (p[n - 1] == '\\') p[n - 1] = 0;
    for (int i = 0; i < 4; i++) zahl += loesche_muster(p, muster[i], nur_zaehlen, &reste);
    return zahl;
}
// Wine legt für Verknüpfungen eigene Dateien im Linux-Menü an
static void wine_reste(void) {
    Pfad sys, p, q, heim; WIN32_FIND_DATAW f; HANDLE h; DWORD n;
    if (!GetSystemDirectoryW(sys, 900)) return;
    setze(p, sys, L"\\winecfg.exe"); if (!gibts(p)) return;
    ordner(&FOLDERID_Desktop, q); setze(p, q, L"\\Shadow Client.desktop");
    if ((h = CreateFileW(p, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, 0, NULL)) != INVALID_HANDLE_VALUE) {
        static char inhalt[8192]; n = 0; ReadFile(h, inhalt, sizeof inhalt - 1, &n, NULL); CloseHandle(h);
        for (DWORD i = 0; i + 4 < n; i++) if (!memcmp(inhalt + i, "wine", 4)) { loesche(p); break; }   // nicht die vom AppImage
    }
    setze(p, sys, L"\\winemenubuilder.exe");
    STARTUPINFOW si = { sizeof si }; PROCESS_INFORMATION pi; WCHAR befehl[] = L"winemenubuilder.exe -r";
    if (CreateProcessW(p, befehl, NULL, NULL, FALSE, 0, NULL, NULL, &si, &pi)) { WaitForSingleObject(pi.hProcess, 15000); CloseHandle(pi.hThread); CloseHandle(pi.hProcess); }
    n = GetEnvironmentVariableW(L"WINEHOMEDIR", heim, 800); if (!n || n >= 800) return;
    if (beginnt(heim, L"\\??\\unix\\")) { setze(p, L"Z:", heim + 8); lstrcpyW(heim, p); }          // \\??\\unix\\home\\... = Z:\\home\\...
    setze(q, beginnt(heim, L"\\??\\") ? heim + 4 : heim, L"\\.local\\share\\icons\\hicolor");
    setze(p, q, L"\\*"); if ((h = FindFirstFileW(p, &f)) == INVALID_HANDLE_VALUE) return;
    do { if (f.cFileName[0] == '.' || laenge(f.cFileName) > 40) continue;
        setze(p, q, L"\\"); haenge(p, f.cFileName); haenge(p, L"\\apps"); int egal = 0; loesche_muster(p, L"*_Shadow Client.0.png", 0, &egal);
    } while (FindNextFileW(h, &f));
    FindClose(h);
}
// Für alle Benutzer installiert: dieser Teil braucht Administratorrechte
static void sammle_maschine(void) {
    installiert(HKEY_LOCAL_MACHINE, KEY_WOW64_64KEY); installiert(HKEY_LOCAL_MACHINE, KEY_WOW64_32KEY);
    verknuepfungen(&FOLDERID_PublicDesktop, &FOLDERID_CommonPrograms);
}
static int maschine_da(void) { return registry_da(HKEY_LOCAL_MACHINE, KEY_WOW64_64KEY) || registry_da(HKEY_LOCAL_MACHINE, KEY_WOW64_32KEY); }

int WINAPI WinMain(HINSTANCE a, HINSTANCE b, LPSTR befehl, int d) {
    Pfad p, downloads; const WCHAR *titel;
    (void)a; (void)b; (void)d;
    deutsch = PRIMARYLANGID(GetUserDefaultUILanguage()) == LANG_GERMAN;
    titel = t(L"Shadow Client entfernen", L"Remove Shadow Client");
    if (!lstrcmpA(befehl, "/admin")) {
        sammle_maschine(); alles_loeschen();
        registry_weg(HKEY_LOCAL_MACHINE, KEY_WOW64_64KEY); registry_weg(HKEY_LOCAL_MACHINE, KEY_WOW64_32KEY);
        return reste ? 1 : 0;
    }

    installiert(HKEY_CURRENT_USER, 0);
    ordner(&FOLDERID_LocalAppData, p);
    merke(p, L"\\Programs\\Shadow Client"); merke(p, L"\\Programs\\shadow-client");
    merke(p, L"\\shadow-client-updater"); merke(p, L"\\shadow-client"); merke(p, L"\\Shadow Client");
    ordner(&FOLDERID_RoamingAppData, p);
    merke(p, L"\\shadow-client"); merke(p, L"\\Shadow Client");
    merke(p, L"\\Microsoft\\Internet Explorer\\Quick Launch\\User Pinned\\TaskBar\\Shadow Client.lnk");
    verknuepfungen(&FOLDERID_Desktop, &FOLDERID_Programs);
    int maschine = maschine_da(), temp = temp_dateien(1), eintrag = registry_da(HKEY_CURRENT_USER, 0), egal = 0;
    ordner(&FOLDERID_Downloads, downloads);
    int setups = loesche_muster(downloads, L"Shadow*Client*Setup*.exe", 1, &egal);

    if (!anzahl && !maschine && !temp && !eintrag && !setups) {
        wine_reste();
        MessageBoxW(NULL, t(L"Auf diesem PC ist nichts von Shadow Client.", L"There is nothing of Shadow Client on this PC."), titel, MB_ICONINFORMATION);
        return 0;
    }
    if (anzahl || maschine || temp || eintrag) {
        haenge(text, t(L"Das löscht Shadow Client komplett, auch:\n\n•  alle Minecraft-Welten aus dem Launcher\n•  Profile, Mods, Capes und Screenshots\n•  eigene Server und Hytale\n•  Anmeldungen und Einstellungen\n\nLauncher und laufende Spiele werden dabei geschlossen. Das lässt sich nicht rückgängig machen!\n\n",
            L"This deletes Shadow Client completely, including:\n\n•  all Minecraft worlds from the launcher\n•  profiles, mods, capes and screenshots\n•  your own servers and Hytale\n•  logins and settings\n\nThe launcher and running games will be closed. This cannot be undone!\n\n"));
        for (int i = 0; i < anzahl; i++) { haenge(text, ziele[i]); haenge(text, L"\n"); }
        haenge(text, t(L"\nWirklich alles löschen?", L"\nReally delete everything?"));
        if (MessageBoxW(NULL, text, titel, MB_YESNO | MB_ICONWARNING | MB_DEFBUTTON2) != IDYES) return 0;
        alles_loeschen();
        temp_dateien(0);
        registry_weg(HKEY_CURRENT_USER, 0);
        if (maschine) {
            SHELLEXECUTEINFOW s = { sizeof s }; DWORD ende = 1;
            GetModuleFileNameW(NULL, p, 1024);
            s.fMask = SEE_MASK_NOCLOSEPROCESS; s.lpVerb = L"runas"; s.lpFile = p; s.lpParameters = L"/admin"; s.nShow = SW_SHOWNORMAL;
            if (ShellExecuteExW(&s) && s.hProcess) { WaitForSingleObject(s.hProcess, INFINITE); GetExitCodeProcess(s.hProcess, &ende); CloseHandle(s.hProcess); }
            if (ende) reste++;
        }
    }
    if (setups && MessageBoxW(NULL, t(L"In deinen Downloads liegen noch Setup-Dateien von Shadow Client. Auch löschen?", L"There are still Shadow Client setup files in your downloads. Delete them too?"), titel, MB_YESNO | MB_ICONQUESTION | MB_DEFBUTTON2) == IDYES)
        loesche_muster(downloads, L"Shadow*Client*Setup*.exe", 0, &reste);
    wine_reste();
    SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, NULL, NULL);
    if (!reste) MessageBoxW(NULL, t(L"Fertig. Shadow Client ist komplett entfernt.", L"Done. Shadow Client has been removed completely."), titel, MB_ICONINFORMATION);
    else {
        text[0] = 0; haenge(text, t(L"Ein Teil ließ sich nicht löschen. Starte den PC neu und führe dieses Programm noch einmal aus.\n\n", L"Some parts could not be deleted. Restart the PC and run this program again.\n\n"));
        for (int i = 0; i < anzahl; i++) if (gibts(ziele[i])) { haenge(text, ziele[i]); haenge(text, L"\n"); }
        MessageBoxW(NULL, text, titel, MB_ICONWARNING);
    }
    return reste ? 1 : 0;
}
