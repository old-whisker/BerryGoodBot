"""Back the library up to another folder, and put it back.

In the folder you choose, "BerryGoodTunes Backup" holds:
- library-<date>.zip: the song list, playlists, podcasts, listening positions and what Fresh has
  learned. Small, one a day, the newest SNAPSHOTS_KEPT are kept.
- songs/: the audio and covers, if you include them. Only new or changed files are copied. A song
  you delete stays here until no kept snapshot lists it, so a slip can be undone.

Not included: unkept Fresh songs, episodes of shows you follow (both are downloaded again), and the
key for notifications (phones just turn them on again).

Restore with windows\\restore.cmd, or:  python backup.py restore <folder>
Songs whose audio isn't in the backup are downloaded again from where they came from.
"""

from __future__ import annotations

import datetime as dt
import json
import os
import re
import shutil
import socket
import sys
import threading
import time
import zipfile
from pathlib import Path

from library import Library

FOLDER = "BerryGoodTunes Backup"
SNAPSHOTS_KEPT = 30
EVERY = 24 * 3600
WARN_AFTER = 14 * 24 * 3600     # say so on the phone if backups haven't worked for this long
SPARE_BYTES = 200 * 1024 * 1024  # never fill the drive completely
OUR_FILES = re.compile(r"^([0-9a-f]{12}(-\d+)?|show_[0-9a-f]{12})\.\w+(\.part)?$")


class BackupError(Exception):
    """Something the person can fix; shown in the app."""


# ---- where backups can go ---------------------------------------------------------


def places() -> list[dict]:
    """Cloud folders and other drives on this PC, to choose from in the app."""
    found = []
    home = Path.home()
    cloud = [("OneDrive", os.environ.get("OneDriveConsumer") or os.environ.get("OneDrive")),
             ("OneDrive (work)", os.environ.get("OneDriveCommercial")),
             ("Dropbox", home / "Dropbox"), ("iCloud Drive", home / "iCloudDrive")]
    drives = []
    if sys.platform == "win32":
        import ctypes
        import string
        system = os.environ.get("SystemDrive", "C:").upper()
        for letter in string.ascii_uppercase:
            root = f"{letter}:\\"
            kind = ctypes.windll.kernel32.GetDriveTypeW(root)  # 2 USB, 3 internal, 4 network
            if f"{letter}:" == system or kind not in (2, 3, 4) or not os.path.isdir(root):
                continue
            if (Path(root) / "My Drive").is_dir():
                cloud.append(("Google Drive", Path(root) / "My Drive"))
            else:
                drives.append((f"{ {2: 'USB drive', 3: 'Drive', 4: 'Network drive'}[kind]} {letter}:", root))
    for kind, options in (("cloud", cloud), ("drive", drives)):
        for name, path in options:
            if path and Path(path).is_dir() and str(path) not in [f["path"] for f in found]:
                found.append({"name": name, "path": str(path), "kind": kind})
    return found


def _root(folder: str | Path) -> Path:
    folder = Path(folder)
    return folder if folder.name == FOLDER else folder / FOLDER


# ---- snapshots ----------------------------------------------------------------------


def snapshots(root: Path) -> list[Path]:
    """Newest first."""
    return sorted(root.glob("library-*.zip"), key=lambda p: p.name, reverse=True)


def read_snapshot(path: Path) -> dict | None:
    """Its contents by name (tracks, playlists, ...), or None if it can't be read."""
    try:
        with zipfile.ZipFile(path) as z:
            data = {Path(n).stem: json.loads(z.read(n)) for n in z.namelist() if n.endswith(".json")}
        return data if isinstance(data.get("tracks"), list) else None
    except (OSError, ValueError, zipfile.BadZipFile):
        return None


def worth_keeping(track: dict) -> bool:
    return not track.get("fresh") and not track.get("podcast_id")


def track_files(track: dict) -> list[str]:
    return [track[k] for k in ("audio_file", "original_file", "cover_file") if track.get(k)]


def _copy(src: Path, dst: Path):
    part = dst.with_name(dst.name + ".part")
    shutil.copyfile(src, part)
    if part.stat().st_size != src.stat().st_size:
        raise OSError(f"{dst.name} didn't copy completely")
    os.replace(part, dst)


class Backup:
    def __init__(self, library: Library, push, root: Path):
        self.library = library
        self.push = push
        self.path = root / "backup.json"
        self._lock = threading.Lock()    # settings
        self._busy = threading.Lock()    # one backup at a time
        self._again = False              # settings changed while a backup was running
        self._looked: tuple[float, list[dict], int] = (0, [], 0)  # when, places, size of the songs
        self.progress: list[int] | None = None  # [files copied, files to copy] while running
        self._state = {"folder": None, "songs": True, "since": None, "last": None, "error": None, "warned": 0}
        if self.path.exists():
            self._state.update(json.loads(self.path.read_text(encoding="utf-8")))
        threading.Thread(target=self._scheduler, daemon=True).start()

    def _set(self, **changes):
        with self._lock:
            self._state.update(changes)
            Library._write(self.path, self._state)

    # ---- what the app sees ----------------------------------------------------------

    def status(self) -> dict:
        if time.time() - self._looked[0] > 20:  # the app asks every second or two while one runs
            size = sum(self._size(name) for t in self.library.list() if worth_keeping(t) for name in track_files(t))
            self._looked = (time.time(), places(), size)
        _, found, size = self._looked
        folder = self._state["folder"]
        in_cloud = bool(folder) and any(p["kind"] == "cloud" and Path(folder).is_relative_to(p["path"]) for p in found)
        return {"folder": folder, "songs": self._state["songs"], "last": self._state["last"],
                "error": self._state["error"], "running": self._busy.locked(), "progress": self.progress,
                "songs_size": size, "places": found, "same_disk": not in_cloud and self._same_disk(folder)}

    def _size(self, name: str) -> int:
        try:
            return (self.library.root / name).stat().st_size
        except OSError:
            return 0

    def _same_disk(self, folder: str | None) -> bool:
        try:
            return bool(folder) and os.stat(folder).st_dev == os.stat(self.library.root).st_dev
        except OSError:
            return False

    def configure(self, folder: str | None, songs: bool):
        """Choose where backups go (None turns them off), and make the first one."""
        if folder is None:
            self._set(folder=None, error=None)
            return
        path = Path(folder.strip().strip('"'))
        if not path.is_absolute():
            raise BackupError(r"Give the whole path, like E:\Backups.")
        if not path.is_dir():
            raise BackupError(f"There's no folder {path} on your PC.")
        if path.resolve().is_relative_to(self.library.root.resolve()):
            raise BackupError("That's inside the library itself. Pick a folder somewhere else.")
        moved = str(path) != self._state["folder"]
        self._set(folder=str(path), songs=songs, error=None, **({"last": None, "since": time.time()} if moved else {}))
        if not self.start(manual=True):
            self._again = True  # one is running with the old settings: go again after it

    def start(self, manual: bool = False) -> bool:
        if not self._state["folder"] or not self._busy.acquire(blocking=False):
            return False
        threading.Thread(target=self._run, args=(manual,), daemon=True).start()
        return True

    # ---- making one ------------------------------------------------------------------

    def _run(self, manual: bool):
        folder = self._state["folder"]
        try:
            last = self._make(manual)
            if self._state["folder"] == folder:
                self._set(last=last, error=None)
            print(f"[backup] done: {last['songs']} songs, {last['copied']} files copied", flush=True)
        except Exception as e:
            error = str(e) if isinstance(e, BackupError) else f"Couldn't write the backup ({e})."
            if error != self._state["error"]:
                print(f"[backup] {type(e).__name__}: {e}", flush=True)
            self._set(error=error)
        finally:
            self.progress = None
            self._busy.release()
        if self._again:
            self._again = False
            self.start(manual=True)

    def _make(self, manual: bool) -> dict:
        folder, with_songs = Path(self._state["folder"]), self._state["songs"]
        if not folder.is_dir():
            raise BackupError(f"Can't find {folder}. Is the drive plugged in?")
        root = _root(folder)
        root.mkdir(exist_ok=True)
        data = self.library.snapshot()
        data["tracks"] = [t for t in data["tracks"] if worth_keeping(t)]
        count = len(data["tracks"])
        if not count:
            raise BackupError("There are no songs to back up yet.")
        # An emptied library mustn't quietly push the good backups out.
        before = next((s for s in map(read_snapshot, snapshots(root)) if s), None)
        if before and not manual and len(before["tracks"]) >= 10 and count < len(before["tracks"]) / 2:
            raise BackupError(f"Your library has {count} songs, but the last backup has {len(before['tracks'])}. "
                              "Paused in case something went wrong. Tap Back up now if that's right.")
        copied = 0
        if with_songs:
            names = [n for t in data["tracks"] for n in track_files(t)]
            names += [s["image_file"] for s in data.get("podcasts", []) if s.get("image_file")]
            copied = self._copy_songs(names, root / "songs")
        now = dt.datetime.now()
        data["info"] = {"made": now.isoformat(timespec="seconds"), "songs": count,
                        "playlists": len(data["playlists"]), "with_songs": with_songs}
        dst = root / f"library-{now:%Y-%m-%d %H-%M-%S}.zip"
        part = dst.with_name(dst.name + ".part")
        with zipfile.ZipFile(part, "w", zipfile.ZIP_DEFLATED) as z:
            for name, value in data.items():
                z.writestr(f"{name}.json", json.dumps(value, indent=1))
        if not read_snapshot(part):
            raise BackupError("The backup didn't read back correctly. It will be tried again.")
        os.replace(part, dst)
        self._prune(root, with_songs)
        return {"at": time.time(), "songs": count, "playlists": len(data["playlists"]), "with_songs": with_songs,
                "copied": copied}

    def _copy_songs(self, names: list[str], dest: Path) -> int:
        dest.mkdir(exist_ok=True)
        have = {f.name: f.stat().st_size for f in dest.iterdir() if f.is_file()}
        todo = [(n, size) for n in dict.fromkeys(names) if (size := self._size(n)) and have.get(n) != size]
        need = sum(size for _, size in todo)
        free = shutil.disk_usage(dest).free
        if need + SPARE_BYTES > free:
            raise BackupError(f"Not enough space: the songs need {need / 1e9:.1f} GB and there's {free / 1e9:.1f} GB free.")
        self.progress = [0, len(todo)]
        for name, _ in todo:
            try:
                _copy(self.library.root / name, dest / name)
            except FileNotFoundError:
                if not dest.is_dir():
                    raise BackupError("The drive was disconnected during the backup.") from None
                # else: levelled, trimmed or deleted meanwhile; the next backup has the new file
            self.progress[0] += 1
        return len(todo)

    @staticmethod
    def _prune(root: Path, with_songs: bool):
        kept = snapshots(root)
        for old in kept[SNAPSHOTS_KEPT:]:
            old.unlink(missing_ok=True)
        if not with_songs or not (root / "songs").is_dir():
            return
        latest, *older = [read_snapshot(s) for s in kept[:SNAPSHOTS_KEPT]]
        if not latest or None in older:  # can't tell what's still needed, so delete nothing
            return
        ids = {t["id"] for t in latest["tracks"]}
        needed = {n for t in latest["tracks"] for n in track_files(t)}
        for s in older:  # songs deleted since
            needed |= {n for t in s["tracks"] if t["id"] not in ids for n in track_files(t)}
        for s in (latest, *older):
            needed |= {p["image_file"] for p in s.get("podcasts", []) if p.get("image_file")}
        for f in (root / "songs").iterdir():
            if f.is_file() and f.name not in needed and OUR_FILES.match(f.name):
                f.unlink(missing_ok=True)

    # ---- once a day --------------------------------------------------------------------

    def _scheduler(self):
        time.sleep(120)
        while True:
            try:
                self._tick()
            except Exception as e:  # never let the scheduler die
                print(f"[backup] scheduler: {e}", flush=True)
            time.sleep(600)

    def _tick(self):
        s = self._state
        if not s["folder"]:
            return
        last = (s["last"] or {}).get("at") or 0
        if time.time() - last >= EVERY:
            self.start()
        overdue = time.time() - max(last, s["since"] or 0) > WARN_AFTER
        if overdue and s["error"] and time.time() - s["warned"] > WARN_AFTER:
            self._set(warned=time.time())
            self.push.send("Your music isn't being backed up", s["error"], tag="backup")


# ---- restoring (run with the server stopped) ----------------------------------------------


def restore(folder: str | Path, library_dir: Path, snapshot: Path | None = None) -> dict:
    """Rebuild the library from a backup. The new one is put together next to the current one and
    only then swapped in; the current one is kept under another name."""
    root = _root(folder)
    available = snapshots(root)
    if not available:
        raise BackupError(f"There's no BerryGoodTunes backup in {folder}.")
    chosen = snapshot or available[0]
    data = read_snapshot(chosen)
    if not data:
        raise BackupError(f"{chosen.name} can't be read. Try an older one.")
    # An older snapshot may list files that have been replaced since (levelled, trimmed...).
    newest = {t["id"]: t for t in ((read_snapshot(available[0]) or {}).get("tracks") or [])}
    songs = root / "songs"
    need = sum(f.stat().st_size for f in songs.iterdir() if f.is_file()) if songs.is_dir() else 0
    library_dir.parent.mkdir(parents=True, exist_ok=True)
    if need + SPARE_BYTES > shutil.disk_usage(library_dir.parent).free:
        raise BackupError(f"There isn't enough space on this PC's drive ({need / 1e9:.1f} GB needed).")

    stamp = time.strftime("%Y-%m-%d %H-%M-%S")
    building = library_dir.with_name(f"{library_dir.name}-restoring")
    if building.exists():
        shutil.rmtree(building)  # left over from an interrupted restore
    building.mkdir(parents=True)

    def has(name: str | None) -> bool:
        return bool(name) and (songs / name).is_file()

    tracks, to_download, episodes = [], 0, set()
    for t in data["tracks"]:
        if not has(t["audio_file"]) and has(newest.get(t["id"], {}).get("audio_file")):
            t = newest[t["id"]]
        t = dict(t)
        if has(t["audio_file"]):
            if t.get("original_file") and not has(t["original_file"]):
                for key in ("original_file", "original_duration", "trim"):  # it can't be un-trimmed any more
                    t.pop(key, None)
            if not has(t.get("cover_file")):
                t["cover_file"] = None
            for name in track_files(t):
                shutil.copyfile(songs / name, building / name)
            t.pop("missing", None)
        elif t.get("source_url"):
            t["missing"] = True  # the server downloads it again when it starts
            t["cover_file"] = None
            to_download += 1
        else:
            continue
        tracks.append(t)

    ids = {t["id"] for t in tracks}
    for pl in data.get("playlists", []):
        pl["track_ids"] = [i for i in pl["track_ids"] if i in ids]
    shows = data.get("podcasts", [])
    for show in shows:
        if has(show.get("image_file")):
            shutil.copyfile(songs / show["image_file"], building / show["image_file"])
        else:
            show["image_file"] = None
        # Forget the episodes you had, so the next check downloads them again.
        prefix = f"podcast:{show['id']}:"
        had = {s[len(prefix):] for s in data.get("episodes", []) if s.startswith(prefix)}
        show["seen"] = [g for g in show.get("seen", []) if g not in had]
        episodes |= had
    out = {"tracks": tracks, "playlists": data.get("playlists", []), "podcasts": shows,
           "progress": {k: v for k, v in data.get("progress", {}).items() if k in ids}}
    for name in ("fresh", "shuffle"):
        if data.get(name):
            out[name] = data[name]
    for name, value in out.items():
        Library._write(building / f"{name}.json", value)

    set_aside = None
    if library_dir.exists():
        for name in ("push_key.pem", "push_subscriptions.json", "backup.json"):  # this PC's own settings
            if (library_dir / name).is_file():
                shutil.copyfile(library_dir / name, building / name)
        if any(library_dir.iterdir()):
            set_aside = library_dir.with_name(f"{library_dir.name}-before-restore {stamp}")
            library_dir.rename(set_aside)
        else:
            library_dir.rmdir()
    if not (building / "backup.json").exists():  # a new PC: carry on backing up to the same place
        Library._write(building / "backup.json", {"folder": str(root.parent), "since": time.time(),
                                                  "songs": data.get("info", {}).get("with_songs", True)})
    building.rename(library_dir)
    return {"songs": len(tracks), "to_download": to_download, "playlists": len(out["playlists"]),
            "episodes": len(episodes), "set_aside": set_aside, "snapshot": chosen.name}


def _main(argv: list[str]) -> int:
    if len(argv) != 2 or argv[0] != "restore":
        print("Usage: python backup.py restore <backup folder>")
        return 2
    with socket.socket() as s:
        if s.connect_ex(("127.0.0.1", int(os.environ.get("BERRY_PORT", "8765")))) == 0:
            print("BerryGoodTunes is still running. Use restore.cmd, which stops it first.")
            return 1
    library_dir = Path(os.environ.get("BERRY_LIBRARY", Path(__file__).resolve().parent / "library"))
    try:
        options = [(p, s) for p in snapshots(_root(argv[1])) if (s := read_snapshot(p))]
        if not options:
            raise BackupError(f"There's no BerryGoodTunes backup in {argv[1]}.")
        print("\nBackups, newest first:\n")
        for i, (p, s) in enumerate(options, 1):
            print(f"  {i:2}. {p.stem.removeprefix('library-')}   {len(s['tracks'])} songs, {len(s['playlists'])} playlists")
        answer = input("\nWhich one? Press Enter for the newest, or type its number (q to cancel): ").strip().lower()
        if answer == "q":
            return 1
        if answer and not (answer.isdigit() and 1 <= int(answer) <= len(options)):
            print("That's not one of them. Nothing was changed.")
            return 1
        print("\nRestoring. This can take a few minutes...")
        done = restore(argv[1], library_dir, options[int(answer or 1) - 1][0])
    except (BackupError, OSError) as e:
        print(f"\nNothing was restored: {e}")
        return 1
    print(f"\nRestored {done['songs']} songs and {done['playlists']} playlists.")
    if done["to_download"]:
        print(f"{done['to_download']} of them weren't in the backup as files. They'll download again by themselves.")
    if done["set_aside"]:
        print(f"Your previous library was kept in:\n  {done['set_aside']}\nDelete it once you're happy with the result.")
    return 0


if __name__ == "__main__":
    sys.exit(_main(sys.argv[1:]))
