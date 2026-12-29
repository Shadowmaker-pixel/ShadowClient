#!/usr/bin/env python3
"""Download every artwork asset listed by TQNL/minecraft-update-artwork.

The launcher uses these files locally from ./backgrounds/artwork/, so once this
script has completed successfully, profile backgrounds work without internet.
Only Python's standard library is required.
"""

from __future__ import annotations

import hashlib
import json
import shutil
import sys
import tempfile
import urllib.error
import urllib.request
import zipfile
from pathlib import Path, PurePosixPath

REPOSITORY = "TQNL/minecraft-update-artwork"
ARCHIVE_URLS = (
    f"https://github.com/{REPOSITORY}/archive/refs/heads/main.zip",
    f"https://codeload.github.com/{REPOSITORY}/zip/refs/heads/main",
)
RAW_BASE = f"https://raw.githubusercontent.com/{REPOSITORY}/main/"
PROJECT_ROOT = Path(__file__).resolve().parent.parent
BACKGROUND_DIR = PROJECT_ROOT / "backgrounds"
USER_AGENT = "ShadowClient-Offline-Artwork-Installer/1.0"


def request(url: str, timeout: int = 120):
    req = urllib.request.Request(
        url,
        headers={"User-Agent": USER_AGENT, "Accept": "application/octet-stream"},
    )
    return urllib.request.urlopen(req, timeout=timeout)


def download_archive(destination: Path) -> bool:
    errors: list[str] = []
    for url in ARCHIVE_URLS:
        try:
            print(f"Lade Repository-Archiv: {url}")
            with request(url) as response, destination.open("wb") as output:
                shutil.copyfileobj(response, output, length=1024 * 1024)
            if zipfile.is_zipfile(destination):
                return True
            destination.unlink(missing_ok=True)
            errors.append(f"{url}: Antwort war keine ZIP-Datei")
        except (OSError, urllib.error.URLError, zipfile.BadZipFile) as exc:
            destination.unlink(missing_ok=True)
            errors.append(f"{url}: {exc}")
    for error in errors:
        print(f"  - {error}", file=sys.stderr)
    return False


def download_from_raw() -> tuple[list[dict], dict[str, bytes]]:
    print("Nutze Einzel-Download über raw.githubusercontent.com …")
    with request(RAW_BASE + "catalogue.json") as response:
        catalogue = json.load(response)
    assets = catalogue.get("assets", [])
    if not assets:
        raise RuntimeError("Die Repository-Katalogdatei enthält keine Assets.")
    files: dict[str, bytes] = {}
    for number, asset in enumerate(assets, start=1):
        rel = safe_relative_path(asset.get("file", ""))
        url = RAW_BASE + rel.as_posix()
        print(f"[{number}/{len(assets)}] {rel}")
        with request(url) as response:
            files[rel.as_posix()] = response.read()
    return assets, files


def safe_relative_path(value: str) -> PurePosixPath:
    path = PurePosixPath(value)
    if not value or path.is_absolute() or ".." in path.parts or path.parts[0] != "artwork":
        raise RuntimeError(f"Unsicherer oder unerwarteter Asset-Pfad im Katalog: {value!r}")
    return path


def write_assets(assets: list[dict], read_file) -> tuple[int, int]:
    count = 0
    total_bytes = 0
    for number, asset in enumerate(assets, start=1):
        rel = safe_relative_path(str(asset.get("file", "")))
        data = read_file(rel.as_posix())
        expected = str(asset.get("sha256", "")).lower()
        actual = hashlib.sha256(data).hexdigest()
        if expected and actual != expected:
            raise RuntimeError(
                f"SHA-256 stimmt nicht für {rel}: erwartet {expected}, erhalten {actual}"
            )
        target = BACKGROUND_DIR.joinpath(*rel.parts)
        target.parent.mkdir(parents=True, exist_ok=True)
        temporary = target.with_suffix(target.suffix + ".download")
        temporary.write_bytes(data)
        temporary.replace(target)
        count += 1
        total_bytes += len(data)
        print(f"[{number}/{len(assets)}] OK  {rel}")
    return count, total_bytes


def copy_reference_files(read_file) -> None:
    # Keep attribution and source information alongside the downloaded artwork.
    for source_name, target_name in (
        ("CREDITS.md", "ARTWORK-CREDITS.md"),
        ("SOURCES.md", "ARTWORK-SOURCES.md"),
        ("catalogue.json", "artwork-catalogue.json"),
    ):
        try:
            data = read_file(source_name)
        except (KeyError, OSError):
            continue
        (BACKGROUND_DIR / target_name).write_bytes(data)


def main() -> int:
    BACKGROUND_DIR.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="shadowclient-artwork-") as temp_dir:
        archive_path = Path(temp_dir) / "minecraft-update-artwork.zip"
        if download_archive(archive_path):
            with zipfile.ZipFile(archive_path) as archive:
                names = set(archive.namelist())
                catalogue_name = next(
                    (name for name in names if name.endswith("/catalogue.json")), None
                )
                if not catalogue_name:
                    raise RuntimeError("catalogue.json wurde im Repository-Archiv nicht gefunden.")
                root = catalogue_name.rsplit("/", 1)[0]
                catalogue = json.loads(archive.read(catalogue_name))
                assets = catalogue.get("assets", [])
                if not assets:
                    raise RuntimeError("Die Repository-Katalogdatei enthält keine Assets.")

                def read_file(relative_name: str) -> bytes:
                    if relative_name == "catalogue.json":
                        return archive.read(catalogue_name)
                    member = f"{root}/{relative_name}"
                    return archive.read(member)

                count, total_bytes = write_assets(assets, read_file)
                copy_reference_files(lambda name: archive.read(f"{root}/{name}"))
        else:
            assets, raw_files = download_from_raw()
            count, total_bytes = write_assets(assets, lambda name: raw_files[name])
            # The catalogue is retained for local asset provenance and maintenance.
            with request(RAW_BASE + "catalogue.json") as response:
                (BACKGROUND_DIR / "artwork-catalogue.json").write_bytes(response.read())

    readme = (
        "Minecraft Update Artwork – lokale Launcher-Assets\n"
        "=================================================\n\n"
        f"Installiert: {count} Artwork-Dateien ({total_bytes / (1024 * 1024):.1f} MiB)\n"
        f"Quelle: https://github.com/{REPOSITORY}\n\n"
        "Die Profilkarten laden ihre Hintergründe aus diesem Ordner. Nach erfolgreichem\n"
        "Download werden die Bilder lokal geladen; beim Anzeigen der Profile ist keine\n"
        "Internetverbindung erforderlich. Die Credits und Quellen liegen neben diesem\n"
        "README. Die Rechte an Minecraft-Artworks und Marken verbleiben bei den jeweiligen\n"
        "Rechteinhabern. Die Aufnahme in das Repository erteilt keine neue Lizenz.\n"
    )
    (BACKGROUND_DIR / "README.txt").write_text(readme, encoding="utf-8")
    print()
    print(f"Fertig: {count} Artwork-Dateien nach {BACKGROUND_DIR} kopiert.")
    print("Die Profil-Hintergründe können jetzt offline geladen werden.")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except KeyboardInterrupt:
        print("\nAbgebrochen.", file=sys.stderr)
        raise SystemExit(130)
    except Exception as exc:
        print(f"FEHLER: {exc}", file=sys.stderr)
        raise SystemExit(1)
