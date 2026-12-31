"""On-disk music library: audio + cover files, tracks.json, playlists.json and progress.json."""

from __future__ import annotations

import copy
import json
import re
import shutil
import threading
import time
import uuid
from pathlib import Path


class Library:
    def __init__(self, root: Path):
        self.root = root
        self.root.mkdir(parents=True, exist_ok=True)
        self.index_path = root / "tracks.json"
        self.playlists_path = root / "playlists.json"
        self.progress_path = root / "progress.json"
        self.shuffle_path = root / "shuffle.json"
        self._lock = threading.RLock()
        self._tracks: dict[str, dict] = {}
        self._playlists: dict[str, dict] = {}
        # Listening position for podcasts and long items: track_id -> {"pos": seconds, "played": bool, "at": ms}
        self._progress: dict[str, dict] = {}
        if self.progress_path.exists():
            self._progress = json.loads(self.progress_path.read_text(encoding="utf-8"))
        # So shuffle stays even across devices. heard: track_id -> when it last played (ms);
        # rounds: list -> when its current round started (ms).
        self._shuffle: dict[str, dict] = {"heard": {}, "rounds": {}}
        if self.shuffle_path.exists():
            self._shuffle.update(json.loads(self.shuffle_path.read_text(encoding="utf-8")))
        if self.index_path.exists():
            for t in json.loads(self.index_path.read_text(encoding="utf-8")):
                self._tracks[t["id"]] = t
        if self.playlists_path.exists():
            for pl in json.loads(self.playlists_path.read_text(encoding="utf-8")):
                self._playlists[pl["id"]] = pl

    @staticmethod
    def _write(path: Path, data):
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, indent=1), encoding="utf-8")
        tmp.replace(path)

    def _save(self):
        self._write(self.index_path, list(self._tracks.values()))

    def _save_playlists(self):
        self._write(self.playlists_path, list(self._playlists.values()))

    def list(self) -> list[dict]:
        with self._lock:
            return sorted(self._tracks.values(), key=lambda t: t["added_at"], reverse=True)

    def get(self, track_id: str) -> dict | None:
        with self._lock:
            return self._tracks.get(track_id)

    def find_by_source(self, source_id: str) -> dict | None:
        with self._lock:
            return next((t for t in self._tracks.values() if t.get("source_id") == source_id), None)

    def audio_path(self, track: dict) -> Path:
        return self.root / track["audio_file"]

    def cover_path(self, track: dict) -> Path | None:
        return self.root / track["cover_file"] if track.get("cover_file") else None

    def add(self, track_id: str, audio: Path, cover: Path | None, meta: dict) -> dict:
        audio_name = f"{track_id}{audio.suffix}"
        with self._lock:  # so sweep_orphan_audio can't mistake it for a leftover
            shutil.move(str(audio), self.root / audio_name)
        cover_name = None
        if cover and cover.exists():
            cover_name = f"{track_id}{cover.suffix}"
            shutil.move(str(cover), self.root / cover_name)
        track = {
            "id": track_id,
            **meta,
            "audio_file": audio_name,
            "cover_file": cover_name,
            "size": (self.root / audio_name).stat().st_size,
            "added_at": time.time(),
        }
        with self._lock:
            self._tracks[track_id] = track
            self._save()
        return track

    def _claimed_audio(self) -> set[str]:
        return {t[k] for t in self._tracks.values() for k in ("audio_file", "original_file") if t.get(k)}

    def delete(self, track_id: str) -> bool:
        with self._lock:
            track = self._tracks.pop(track_id, None)
            if not track:
                return False
            self._save()
            for pl in self._playlists.values():
                if track_id in pl["track_ids"]:
                    pl["track_ids"].remove(track_id)
            self._save_playlists()
            if self._progress.pop(track_id, None):
                self._write(self.progress_path, self._progress)
        for name in (track["audio_file"], track.get("original_file"), track.get("cover_file")):
            if name:
                try:
                    (self.root / name).unlink(missing_ok=True)
                except OSError:
                    pass  # open right now (Windows); sweep_orphan_audio removes it on the next start
        return True

    # ---- backup and restore (backup.py) --------------------------------------

    def snapshot(self) -> dict:
        """Everything worth backing up besides the files, as it is right now."""
        with self._lock:
            data = {"tracks": list(self._tracks.values()), "playlists": list(self._playlists.values()),
                    "progress": self._progress,
                    "episodes": [t["source_id"] for t in self._tracks.values() if t.get("podcast_id")]}
            data = copy.deepcopy(data)
        for name in ("podcasts", "fresh", "shuffle"):  # kept by their own modules, and replaced in one go
            path = self.root / f"{name}.json"
            if path.exists():
                data[name] = json.loads(path.read_text(encoding="utf-8"))
        return data

    def missing_tracks(self) -> list[dict]:
        """Songs restored from a backup without their audio, still to be downloaded again."""
        with self._lock:
            return [t for t in self._tracks.values() if t.get("missing")]

    def fill_missing(self, track_id: str, audio: Path, cover: Path | None, meta: dict) -> dict | None:
        """Give a restored song its audio back. It keeps its id, name and playlists. Returns the
        trim it had, to be cut again."""
        with self._lock:
            track = self._tracks[track_id]
            trim = track.pop("trim", None)
            for key in ("missing", "original_file", "original_duration", "audiofix"):
                track.pop(key, None)
            self._swap_audio(track, audio)
            if cover and cover.exists():
                track["cover_file"] = f"{track_id}{cover.suffix}"
                shutil.move(str(cover), self.root / track["cover_file"])
            track.update({k: meta[k] for k in ("duration", "audiofix") if meta.get(k)})
            self._save()
        return trim

    # ---- Fresh mix -----------------------------------------------------------

    def fresh_tracks(self) -> list[dict]:
        """Songs from a Fresh mix that haven't been kept yet."""
        with self._lock:
            return [t for t in self._tracks.values() if t.get("fresh")]

    def keep(self, track_id: str) -> dict | None:
        """Move a Fresh song into the library for good."""
        with self._lock:
            track = self._tracks.get(track_id)
            if not track:
                return None
            if track.pop("fresh", None):
                self._save()
            return track

    # ---- volume levelling and cuts (audiofix.py) ----------------------------

    AUDIO_SUFFIXES = (".m4a", ".mp3", ".aac")

    def set_audiofix(self, track_id: str, info: dict, expected_rev: int | None = None):
        with self._lock:
            track = self._tracks.get(track_id)
            if track and (expected_rev is None or track.get("audio_rev", 0) == expected_rev):
                track["audiofix"] = info
                self._save()

    def _swap_audio(self, track: dict, new_audio: Path) -> str:
        """Give the song a new audio file under a new name (call with the lock held), so a phone
        mid-way through streaming the old one isn't disturbed and Windows won't refuse. Returns
        the old file name."""
        rev = track.get("audio_rev", 0) + 1
        name = f"{track['id']}-{rev}{new_audio.suffix}"
        shutil.move(str(new_audio), self.root / name)
        old = track["audio_file"]
        track.update(audio_file=name, audio_rev=rev, size=(self.root / name).stat().st_size)
        return old

    def _unlink(self, name: str | None):
        if not name:
            return
        try:
            (self.root / name).unlink(missing_ok=True)
        except OSError:
            pass  # still open (being streamed); sweep_orphan_audio removes it on the next start

    def replace_audio(self, track_id: str, new_audio: Path, info: dict, duration: float | None,
                      expected_rev: int | None = None) -> bool:
        """Swap in a fixed copy of a song's audio, unless it changed (e.g. was trimmed) meanwhile."""
        with self._lock:
            track = self._tracks.get(track_id)
            if not track or (expected_rev is not None and track.get("audio_rev", 0) != expected_rev):
                return False
            old = self._swap_audio(track, new_audio)
            track["audiofix"] = info
            if duration:
                track["duration"] = duration
            self._save()
        if old != track.get("original_file"):
            self._unlink(old)
        return True

    # ---- trimming intros and outros by hand ----------------------------------

    def _remeasure(self, track: dict):
        """Have audiofix measure the song's loudness again (what's left may be louder or quieter)."""
        track["audiofix"] = {**(track.get("audiofix") or {}), "v": 0}

    def set_trim(self, track_id: str, trimmed: Path, start: float, end: float | None, duration: float) -> dict | None:
        with self._lock:
            track = self._tracks.get(track_id)
            if not track:
                return None
            if not track.get("original_file"):  # first trim: keep the full song
                track["original_file"] = track["audio_file"]
                track["original_duration"] = track.get("duration")
            old = self._swap_audio(track, trimmed)
            track.update(trim={"start": round(start, 2), "end": round(end, 2) if end is not None else None},
                         duration=duration)
            self._remeasure(track)
            self._save()
        if old != track["original_file"]:
            self._unlink(old)
        return track

    def untrim(self, track_id: str) -> dict | None:
        """Put the full song back."""
        with self._lock:
            track = self._tracks.get(track_id)
            if not track:
                return None
            if not track.get("original_file"):
                return track
            old = track["audio_file"]
            track.update(audio_file=track.pop("original_file"), audio_rev=track.get("audio_rev", 0) + 1)
            track["size"] = (self.root / track["audio_file"]).stat().st_size
            track["duration"] = track.pop("original_duration", None) or track.get("duration")
            track.pop("trim", None)
            self._remeasure(track)
            self._save()
        self._unlink(old)
        return track

    def sweep_orphan_audio(self):
        """Delete audio files no song points to any more (old copies that were busy when replaced)."""
        with self._lock:  # held throughout, so a song being added right now isn't swept away
            used = self._claimed_audio()
            for f in self.root.iterdir():
                if f.is_dir() and f.name.startswith(".fix-"):
                    shutil.rmtree(f, ignore_errors=True)  # left over from an interrupted fix
                elif f.is_file() and f.suffix.lower() in self.AUDIO_SUFFIXES and f.name not in used:
                    try:
                        f.unlink()
                    except OSError:
                        pass

    # ---- songs that live only in playlists --------------------------------

    def set_in_all(self, track_id: str, in_all: bool) -> dict | None:
        """Show or hide a song in All music/podcasts. A song can only be hidden while it's in a
        playlist, so it always has somewhere to live. Returns None if that rule stops it."""
        with self._lock:
            track = self._tracks.get(track_id)
            if not track:
                return None
            if in_all:
                track.pop("hidden", None)
            elif any(track_id in pl["track_ids"] for pl in self._playlists.values()):
                track["hidden"] = True
            else:
                return None
            self._save()
            return track

    def _unhide_orphans(self):
        """A hidden song that's no longer in any playlist goes back to All."""
        in_playlists = {tid for pl in self._playlists.values() for tid in pl["track_ids"]}
        orphans = [t for t in self._tracks.values() if t.get("hidden") and t["id"] not in in_playlists]
        for t in orphans:
            del t["hidden"]
        if orphans:
            self._save()

    # ---- listening progress -----------------------------------------------

    def merge_progress(self, entries: dict[str, dict]) -> dict[str, dict]:
        """Merge positions reported by a device (newest "at" wins per track) and return the full set."""
        with self._lock:
            changed = False
            for track_id, entry in entries.items():
                if track_id not in self._tracks:
                    continue
                current = self._progress.get(track_id)
                if current is None or entry["at"] > current["at"]:
                    self._progress[track_id] = {"pos": entry["pos"], "played": entry["played"], "at": entry["at"]}
                    changed = True
            if changed:
                self._write(self.progress_path, self._progress)
            return dict(self._progress)

    def merge_shuffle(self, heard: dict[str, int], rounds: dict[str, int]) -> dict:
        """Merge what a device has played (the latest time wins) and return what all of them have."""
        with self._lock:
            before = copy.deepcopy(self._shuffle)
            for name, entries in (("heard", heard), ("rounds", rounds)):
                for key, at in entries.items():
                    self._shuffle[name][key] = max(at, self._shuffle[name].get(key, 0))
            self._shuffle["heard"] = {k: v for k, v in self._shuffle["heard"].items() if k in self._tracks}
            lists = {f"{pl.get('section', 'music')}:{pl['id']}" for pl in self._playlists.values()}
            self._shuffle["rounds"] = {k: v for k, v in self._shuffle["rounds"].items()
                                       if k in lists or not re.fullmatch(r"\w+:[0-9a-f]{12}", k)}  # deleted playlists
            if self._shuffle != before:
                self._write(self.shuffle_path, self._shuffle)
            return copy.deepcopy(self._shuffle)

    # ---- playlists --------------------------------------------------------

    def set_section(self, track_id: str, section: str) -> dict | None:
        """Move a song between Music and Podcasts. Playlists belong to one section, so it leaves
        the other section's playlists."""
        with self._lock:
            track = self._tracks.get(track_id)
            if not track:
                return None
            track["section"] = section
            self._save()
            for pl in self._playlists.values():
                if pl.get("section", "music") != section and track_id in pl["track_ids"]:
                    pl["track_ids"].remove(track_id)
            self._save_playlists()
            self._unhide_orphans()
            return track

    @staticmethod
    def _public_playlist(pl: dict) -> dict:
        return {k: pl[k] for k in ("id", "name", "track_ids", "created_at")} | {"section": pl.get("section", "music")}

    def list_playlists(self) -> list[dict]:
        with self._lock:
            ordered = sorted(self._playlists.values(), key=lambda pl: pl["created_at"])
            return [self._public_playlist(pl) for pl in ordered]

    def create_playlist(self, name: str, section: str = "music") -> dict:
        with self._lock:
            pl = {"id": uuid.uuid4().hex[:12], "name": name, "section": section, "track_ids": [], "created_at": time.time()}
            self._playlists[pl["id"]] = pl
            self._save_playlists()
            return self._public_playlist(pl)

    def rename_playlist(self, playlist_id: str, name: str) -> dict | None:
        with self._lock:
            pl = self._playlists.get(playlist_id)
            if not pl:
                return None
            pl["name"] = name
            self._save_playlists()
            return self._public_playlist(pl)

    def delete_playlist(self, playlist_id: str) -> bool:
        """Removes the playlist only; its songs stay in the library."""
        with self._lock:
            if not self._playlists.pop(playlist_id, None):
                return False
            self._save_playlists()
            self._unhide_orphans()
            return True

    def add_to_playlist(self, playlist_id: str, track_id: str) -> dict | None:
        """Add a song to the end of a playlist (no-op if it's already there)."""
        with self._lock:
            pl = self._playlists.get(playlist_id)
            if not pl or track_id not in self._tracks:
                return None
            if track_id not in pl["track_ids"]:
                pl["track_ids"].append(track_id)
                self._save_playlists()
            self.keep(track_id)  # putting a Fresh song in a playlist means you want it
            return self._public_playlist(pl)

    def remove_from_playlist(self, playlist_id: str, track_id: str) -> dict | None:
        with self._lock:
            pl = self._playlists.get(playlist_id)
            if not pl:
                return None
            if track_id in pl["track_ids"]:
                pl["track_ids"].remove(track_id)
                self._save_playlists()
                self._unhide_orphans()
            return self._public_playlist(pl)
