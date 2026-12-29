// Prüft loeschen.h unter Linux an echten Dateien. Die paar Windows-Funktionen sind nachgebaut, C: ist der Ordner aus argv[1].
// gcc -fshort-wchar -fsanitize=address,undefined -o test test.c && ./test <leerer Ordner>
#define _GNU_SOURCE
#include <dirent.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
typedef unsigned short WCHAR; typedef unsigned DWORD; typedef DIR *HANDLE;
typedef struct { WCHAR cFileName[260]; } WIN32_FIND_DATAW;
#define L_(x) ((const WCHAR *)x)
#define INVALID_FILE_ATTRIBUTES ((DWORD)-1)
#define INVALID_HANDLE_VALUE ((HANDLE)-1)
#define FILE_ATTRIBUTE_READONLY 1u
#define FILE_ATTRIBUTE_DIRECTORY 16u
#define FILE_ATTRIBUTE_REPARSE_POINT 1024u
static char wurzel[4096]; static int schlaf, lang;
static char *u(const WCHAR *s) { static char b[2][40000]; static int w; char *o = b[w ^= 1], *z = o + sprintf(o, "%s", wurzel);
  int n = 0; while (s[n]) n++; if (n > 260) lang++;
  if (n > 4 && s[0] == '\\' && s[1] == '\\' && s[2] == '?') s += 4; else if (n > 260) { strcpy(o, "/zu/lang/ohne/praefix"); return o; }
  if (s[1] != ':') { fprintf(stderr, "Pfad ohne Laufwerk!\n"); exit(9); }
  for (s += 2; *s; s++) { unsigned c = *s; if (c == '\\') c = '/'; if (c < 128) *z++ = c; else if (c < 2048) { *z++ = 192 | c >> 6; *z++ = 128 | (c & 63); } else { *z++ = 224 | c >> 12; *z++ = 128 | (c >> 6 & 63); *z++ = 128 | (c & 63); } } *z = 0; return o; }
// lange Pfade gehen über Zwischenschritte, weil Linux bei 4096 Zeichen aufhört
static DWORD GetFileAttributesW(const WCHAR *p) { struct stat l, s; char *f = u(p); if (lstat(f, &l)) return INVALID_FILE_ATTRIBUTES; DWORD a = 0; s = l; if (S_ISLNK(l.st_mode)) { a |= 1024; if (stat(f, &s)) s = l; } if (S_ISDIR(s.st_mode)) a |= 16; if (!S_ISLNK(l.st_mode) && !(l.st_mode & 0200)) a |= 1; return a; }
static int SetFileAttributesW(const WCHAR *p, DWORD a) { (void)a; char *f = u(p); struct stat s; return !stat(f, &s) && !chmod(f, s.st_mode | 0200); }
static int DeleteFileW(const WCHAR *p) { if (GetFileAttributesW(p) & 1) return 0; return !unlink(u(p)); }
static int RemoveDirectoryW(const WCHAR *p) { DWORD a = GetFileAttributesW(p); return !((a & 1024) ? unlink(u(p)) : rmdir(u(p))); }
static int FindNextFileW(HANDLE h, WIN32_FIND_DATAW *f) { struct dirent *e = readdir(h); if (!e) return 0; int n = 0; for (unsigned char *c = (void *)e->d_name; *c; ) { unsigned v = *c++; if (v >= 224) { v = (v & 15) << 12 | (c[0] & 63) << 6 | (c[1] & 63); c += 2; } else if (v >= 192) { v = (v & 31) << 6 | (*c++ & 63); } f->cFileName[n++] = v; } f->cFileName[n] = 0; return 1; }
static HANDLE FindFirstFileW(const WCHAR *p, WIN32_FIND_DATAW *f) { char *s = u(p); s[strlen(s) - 1] = 0; HANDLE h = opendir(s); if (!h) return INVALID_HANDLE_VALUE; FindNextFileW(h, f); return h; }
static void FindClose(HANDLE h) { closedir(h); }
static void Sleep(int ms) { (void)ms; schlaf++; }
#include "loeschen.h"
static int fehler; static void pruefe(const char *was, int ok) { printf("%s %s\n", ok ? "ok    " : "FEHLER", was); fehler += !ok; }
static void sh(const char *b) { char x[9000]; snprintf(x, sizeof x, "cd '%s' && %s", wurzel, b); if (system(x)) { puts(b); exit(8); } }
static int da(const char *p) { char x[5000]; struct stat s; snprintf(x, sizeof x, "%s/%s", wurzel, p); return !lstat(x, &s); }
int main(int c, char **v) {
  if (c < 2) return 2; strcpy(wurzel, v[1]);
  sh("mkdir -p 'R/shadow-client/versions/1.21/saves/Meine Wélt/region' 'R/shadow-client/.auth' fremd/wichtig 'R/shadow-client-notizen' 'R/Shadow Client Videos' tmp dl");
  sh("echo x > fremd/wichtig/foto.jpg; echo x > 'R/shadow-client/versions/1.21/saves/Meine Wélt/region/r.0.0.mca'; echo x > R/shadow-client/.auth/a; echo x > R/shadow-client/ro.txt; chmod 444 R/shadow-client/ro.txt; echo x > R/shadow-client-notizen/n; echo x > 'R/Shadow Client Videos/v'");
  sh("ln -s ../../fremd R/shadow-client/verknuepft; ln -s ../../fremd/wichtig/foto.jpg R/shadow-client/link.jpg; ln -s /gibt/es/nicht R/shadow-client/kaputt");
  sh("cd R/shadow-client && for i in $(seq 30); do d=ordner_mit_langem_namen_$i; mkdir $d && cd $d; done && echo x > tief.txt");
  pruefe("shadow-client geloescht", loesche(L"C:\\R\\shadow-client") && !da("R/shadow-client"));
  pruefe("Pfade ueber 260 Zeichen dabei", lang > 0);
  pruefe("Ziel verknuepfter Ordner unberuehrt", da("fremd/wichtig/foto.jpg"));
  pruefe("aehnliche Ordner unberuehrt", da("R/shadow-client-notizen/n") && da("R/Shadow Client Videos/v"));
  sh("ln -s ../fremd 'R/Shadow Client'"); pruefe("ganzer Ordner ist Verknuepfung: nur geloest", loesche(L"C:\\R\\Shadow Client") && !da("R/Shadow Client") && da("fremd/wichtig/foto.jpg"));
  pruefe("gibt es nicht = weg", loesche(L"C:\\R\\nix"));
  pruefe("Laufwerk, leer und relativ abgelehnt", !loesche(L"C:\\") && !loesche(L"") && !loesche(L"R\\x") && !loesche(L"\\\\server\\x"));
  sh("mkdir tmp/shadow-modpack-Ab1; touch tmp/shadow-modpack-Ab1/z tmp/shadow-client-updater.log tmp/shadow-client-updater-12.ps1 tmp/anderes.log tmp/meine-shadow-modpack-x");
  int rest = 0; pruefe("Temp zaehlen loescht nichts", loesche_muster(L"C:\\tmp", L"shadow-client-updater*", 1, &rest) == 2 && da("tmp/shadow-client-updater.log"));
  loesche_muster(L"C:\\tmp", L"shadow-client-updater*", 0, &rest); loesche_muster(L"C:\\tmp", L"shadow-modpack-*", 0, &rest);
  pruefe("Temp geloescht, anderes bleibt", !rest && !da("tmp/shadow-modpack-Ab1") && !da("tmp/shadow-client-updater.log") && da("tmp/anderes.log") && da("tmp/meine-shadow-modpack-x"));
  sh("touch 'dl/Shadow Client Setup 2.0.0.exe' 'dl/Shadow Client Setup 2.0.0 (1).exe' 'dl/Shadow Client-2.0.0.AppImage' 'dl/Shadow Client Entfernen.exe' dl/Setup.exe");
  pruefe("Downloads: 2 Setups", loesche_muster(L"C:\\dl", L"Shadow*Client*Setup*.exe", 0, &rest) == 2 && da("dl/Shadow Client-2.0.0.AppImage") && da("dl/Shadow Client Entfernen.exe") && da("dl/Setup.exe") && !da("dl/Shadow Client Setup 2.0.0.exe"));
  pruefe("Installationsort erkannt", eigener_ordner(L"C:\\Users\\a\\AppData\\Local\\Programs\\Shadow Client") && eigener_ordner(L"D:\\shadow client"));
  pruefe("fremder Installationsort abgelehnt", !eigener_ordner(L"D:\\Shadow Client\\Spiele") && !eigener_ordner(L"C:\\") && !eigener_ordner(L"C:\\Program Files") && !eigener_ordner(L"") && !eigener_ordner(L"D:\\Shadow Client\\..") && !eigener_ordner(L"D:\\x\\..\\Shadow Client"));
  if (getuid()) { sh("mkdir -p R/fest/i; touch R/fest/i/x; chmod 555 R/fest/i"); pruefe("gesperrt: meldet Rest, haengt nicht", !loesche(L"C:\\R\\fest") || !da("R/fest")); }
  printf("%d Fehler\n", fehler); return fehler != 0;
}
