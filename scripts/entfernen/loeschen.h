// Löschteil, ohne Oberfläche. Wird auch unter Linux getestet (siehe test.c).
#define LANG_PFAD 32768

static int laenge(const WCHAR *s) { int n = 0; while (s[n]) n++; return n; }
static WCHAR klein(WCHAR c) { return c >= 'A' && c <= 'Z' ? c + 32 : c; }
static int haenge(WCHAR *ziel, const WCHAR *s) {           // 0 = passt nicht mehr
    int n = laenge(ziel), i = 0;
    if (n + laenge(s) + 1 > LANG_PFAD) return 0;
    while ((ziel[n + i] = s[i])) i++;
    return 1;
}
static int beginnt(const WCHAR *s, const WCHAR *mit) { while (*mit) if (klein(*s++) != klein(*mit++)) return 0; return 1; }
static int enthaelt(const WCHAR *s, const WCHAR *teil) { for (; *s; s++) if (beginnt(s, teil)) return 1; return 0; }
// Nur "*" als Platzhalter. Die Suche von Windows vergleicht auch alte 8.3-Kurznamen, darauf ist kein Verlass.
static int passt(const WCHAR *name, const WCHAR *muster) {
    if (!*muster) return !*name;
    if (*muster == '*') { do { if (passt(name, muster + 1)) return 1; } while (*name++); return 0; }
    return *name && klein(*name) == klein(*muster) && passt(name + 1, muster + 1);
}
static int gibts(const WCHAR *pfad) { return GetFileAttributesW(pfad) != INVALID_FILE_ATTRIBUTES; }

// Löscht pfad (Puffer mit LANG_PFAD Zeichen, wird benutzt und wiederhergestellt) samt Inhalt.
// Verknüpfte Ordner werden nur gelöst, ihr Ziel bleibt unberührt.
static void loesche_baum(WCHAR *pfad) {
    DWORD a = GetFileAttributesW(pfad);
    if (a == INVALID_FILE_ATTRIBUTES) return;
    if (a & FILE_ATTRIBUTE_READONLY) SetFileAttributesW(pfad, a & ~FILE_ATTRIBUTE_READONLY);
    if (!(a & FILE_ATTRIBUTE_DIRECTORY)) { DeleteFileW(pfad); return; }
    if (!(a & FILE_ATTRIBUTE_REPARSE_POINT)) {
        int n = laenge(pfad);
        WIN32_FIND_DATAW f;
        if (!haenge(pfad, L"\\*")) return;
        HANDLE h = FindFirstFileW(pfad, &f);
        pfad[n] = 0;
        if (h != INVALID_HANDLE_VALUE) {
            do {
                const WCHAR *k = f.cFileName;
                if (k[0] == '.' && (!k[1] || (k[1] == '.' && !k[2]))) continue;
                if (haenge(pfad, L"\\") && haenge(pfad, k)) loesche_baum(pfad);
                pfad[n] = 0;
            } while (FindNextFileW(h, &f));
            FindClose(h);
        }
    }
    RemoveDirectoryW(pfad);
}

// Voller Pfad wie C:\... ; mit \\?\ davor gehen auch sehr lange Pfade. 1 = ist weg
static int loesche(const WCHAR *pfad) {
    static WCHAR p[LANG_PFAD];
    if (!((pfad[0] | 32) >= 'a' && (pfad[0] | 32) <= 'z' && pfad[1] == ':' && pfad[2] == '\\' && pfad[3])) return 0;
    for (int i = 0; i < 6; i++) {                          // Virenscanner halten Dateien oft kurz fest
        p[0] = 0; haenge(p, L"\\\\?\\"); if (!haenge(p, pfad)) return 0;
        loesche_baum(p);
        if (!gibts(p)) return 1;
        Sleep(300);
    }
    return 0;
}

// Alles in ordner, dessen Name auf muster passt. Rückgabe: Anzahl gefunden; nur_zaehlen löscht nichts
static int loesche_muster(const WCHAR *ordner, const WCHAR *muster, int nur_zaehlen, int *rest) {
    static WCHAR p[LANG_PFAD]; WIN32_FIND_DATAW f; int zahl = 0;
    if (!ordner[0]) return 0;
    p[0] = 0; haenge(p, ordner); haenge(p, L"\\*");
    HANDLE h = FindFirstFileW(p, &f);
    if (h == INVALID_HANDLE_VALUE) return 0;
    do {
        if (!passt(f.cFileName, muster)) continue;
        zahl++;
        if (nur_zaehlen) continue;
        p[0] = 0; haenge(p, ordner); haenge(p, L"\\");
        if (!haenge(p, f.cFileName) || !loesche(p)) (*rest)++;
    } while (FindNextFileW(h, &f));
    FindClose(h);
    return zahl;
}

// Der Installationsort kommt aus der Registry. Ganz gelöscht wird er nur, wenn der Ordner selbst nach dem Launcher heißt.
static int eigener_ordner(const WCHAR *pfad) {
    int n = laenge(pfad), i;
    if (n < 5 || pfad[1] != ':' || pfad[2] != '\\' || enthaelt(pfad, L"\\..")) return 0;
    for (i = n; i > 0 && pfad[i - 1] != '\\'; i--) {}
    return beginnt(pfad + i, L"Shadow Client") || beginnt(pfad + i, L"shadow-client");
}
