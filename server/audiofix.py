"""Even out loudness between songs, and cut the talking out of music videos.

iPhone web apps can't change a song's volume while playing (iOS ignores the volume setting, and
routing audio through Web Audio stops it in the background). So the PC fixes the files:

- Loudness: each song is measured (EBU R128) and turned up or down to TARGET_LUFS, without
  squashing it: a plain gain change, held back so the peaks stay below MAX_TRUE_PEAK. Songs already
  within MIN_CHANGE_DB of the target are left untouched.
- Talking: for YouTube songs, SponsorBlock's community-marked "non-music" sections (intros,
  skits, "subscribe to my channel" at the end...) are cut out.

A song that needs either is re-encoded once, as AAC at BITRATE (no audible loss). Podcasts are
left alone. New downloads are fixed as they arrive; songs already in the library are worked
through in the background, one at a time.
"""

from __future__ import annotations

import hashlib
import json
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path

TARGET_LUFS = -16.0      # Apple Music's level; loud enough for the car, leaves room for quiet songs
MAX_TRUE_PEAK = -1.5     # dBTP; don't turn a song up past this, so nothing clips (AAC adds ~0.5)
MIN_CHANGE_DB = 1.0      # smaller differences aren't noticeable, so don't re-encode for them
BITRATE = "256k"
SPONSORBLOCK = "https://sponsor.ajay.app/api/skipSegments/"
CATEGORIES = ["music_offtopic"]  # "Non-music section" in a music video
MIN_CUT_SECONDS = 1.0
MIN_KEPT_SECONDS = 60    # if cutting would leave less than this, the data is wrong: don't cut
VERSION = 1              # bump to redo every song after changing the rules above
NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)  # no console flashing up on Windows


class Unavailable(Exception):
    """SponsorBlock couldn't be reached; try this song again later."""


def ffmpeg_exe(location: str | None) -> str:
    if location and Path(location).is_dir():
        return str(Path(location) / ("ffmpeg.exe" if sys.platform == "win32" else "ffmpeg"))
    return location or shutil.which("ffmpeg") or "ffmpeg"


def offtopic_segments(video_id: str) -> list[tuple[float, float]]:
    """Non-music sections of a YouTube video. Asks by a hash prefix, so SponsorBlock isn't told
    which video it is."""
    prefix = hashlib.sha256(video_id.encode()).hexdigest()[:4]
    url = f"{SPONSORBLOCK}{prefix}?categories={urllib.request.quote(json.dumps(CATEGORIES))}"
    req = urllib.request.Request(url, headers={"User-Agent": "BerryGoodTunes/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            videos = json.load(r)
    except urllib.error.HTTPError as e:
        if e.code == 404:  # nothing marked for any video with this prefix
            return []
        raise Unavailable(str(e)) from e
    except (OSError, ValueError) as e:
        raise Unavailable(str(e)) from e
    for v in videos:
        if v.get("videoID") == video_id:
            return sorted((float(s["segment"][0]), float(s["segment"][1])) for s in v.get("segments", [])
                          if s.get("category") in CATEGORIES and s["segment"][1] - s["segment"][0] >= MIN_CUT_SECONDS)
    return []


def _merge(segments: list[tuple[float, float]]) -> list[tuple[float, float]]:
    merged: list[list[float]] = []
    for start, end in sorted(segments):
        if merged and start <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], end)
        else:
            merged.append([start, end])
    return [(s, e) for s, e in merged]


def _run(cmd: list[str]) -> str:
    p = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace",
                       creationflags=NO_WINDOW)
    if p.returncode != 0:
        raise RuntimeError(f"ffmpeg failed: {p.stderr.strip()[-300:]}")
    return p.stderr


def _cut_filter(cuts: list[tuple[float, float]]) -> str:
    if not cuts:
        return ""
    drop = "+".join(f"between(t,{s:.3f},{e:.3f})" for s, e in cuts)
    return f"aselect='not({drop})',asetpts=N/SR/TB,"


def measure(ffmpeg: str, path: Path, cuts: list[tuple[float, float]]) -> tuple[float, float]:
    """Integrated loudness (LUFS) and true peak (dBTP) of what will be kept."""
    err = _run([ffmpeg, "-hide_banner", "-nostats", "-i", str(path), "-map", "0:a:0",
                "-af", f"{_cut_filter(cuts)}loudnorm=I={TARGET_LUFS}:TP={MAX_TRUE_PEAK}:print_format=json",
                "-f", "null", "-"])
    stats = json.loads(err[err.rindex("{"):err.rindex("}") + 1])
    return float(stats["input_i"]), float(stats["input_tp"])


def fix_file(ffmpeg: str, src: Path, dst: Path, video_id: str | None, duration: float | None) -> dict:
    """Write the fixed song to dst if it needs changing. Returns what was done; "changed" says
    whether dst was written. "cuts" is None if SponsorBlock couldn't be asked (try again later)."""
    cuts: list[tuple[float, float]] | None = []
    if video_id:
        try:
            cuts = _merge(offtopic_segments(video_id))
        except Unavailable as e:
            print(f"[audiofix] SponsorBlock unavailable: {e}", flush=True)
            cuts = None
    # Long music videos can be mostly film (Telephone is ~60% non-music), so only a cut that would
    # leave almost nothing is treated as bad data.
    if cuts and duration and duration - sum(min(e, duration) - s for s, e in cuts) < MIN_KEPT_SECONDS:
        cuts = []
    lufs, peak = measure(ffmpeg, src, cuts or [])
    if lufs < -70:  # silence (or nothing decodable): leave it be
        return {"v": VERSION, "lufs": None, "gain": 0.0, "cuts": cuts, "changed": False}
    gain = round(min(TARGET_LUFS - lufs, MAX_TRUE_PEAK - peak), 1)
    if abs(gain) < MIN_CHANGE_DB:
        gain = 0.0
    info = {"v": VERSION, "lufs": round(lufs, 1), "gain": gain, "cuts": cuts, "changed": bool(gain or cuts)}
    if info["changed"]:
        _run([ffmpeg, "-hide_banner", "-nostats", "-y", "-i", str(src), "-map", "0:a:0", "-map_metadata", "0",
              "-af", f"{_cut_filter(cuts or [])}volume={gain}dB", "-c:a", "aac", "-b:a", BITRATE,
              "-movflags", "+faststart", str(dst)])
        if duration and cuts:
            info["duration"] = round(duration - sum(e - s for s, e in cuts))
    return info


def youtube_id(track: dict) -> str | None:
    source = str(track.get("source_id") or "")
    return source.split(":", 1)[1] if source.startswith("Youtube:") else None


def needs_fixing(track: dict) -> bool:
    if track.get("section", "music") != "music":
        return False
    done = track.get("audiofix")
    return not done or done.get("v") != VERSION or (done.get("cuts") is None and bool(_ask_sponsorblock(track)))


def _ask_sponsorblock(track: dict) -> str | None:
    """The video to look up, if this file hasn't been checked for talk yet. Never for a song you
    trimmed yourself: SponsorBlock's times are for the full video."""
    done = track.get("audiofix") or {}
    if track.get("trim") or done.get("cuts") is not None:
        return None
    return youtube_id(track)


def copy_cut(ffmpeg: str, src: Path, dst: Path, start: float, end: float | None):
    """Cut without re-encoding (AAC cuts land within ~1/40 s)."""
    cmd = [ffmpeg, "-hide_banner", "-nostats", "-y", "-ss", f"{start:.3f}", "-i", str(src), "-map", "0:a:0",
           "-map_metadata", "0", "-c", "copy", "-movflags", "+faststart"]
    if end is not None:
        cmd += ["-t", f"{end - start:.3f}"]
    _run(cmd + [str(dst)])


MIN_TRIMMED_SECONDS = 10


class AudioFixer:
    """Works through the library in the background, one song at a time."""

    def __init__(self, library, ffmpeg_location: str | None):
        self.library = library
        self.ffmpeg = ffmpeg_exe(ffmpeg_location)
        self.current: str | None = None
        self._trim_lock = threading.Lock()
        self._wake = threading.Event()  # set when there's new work (e.g. a trimmed song to re-measure)
        self._retry_after: dict[str, float] = {}  # track id -> time; songs SponsorBlock couldn't answer for
        threading.Thread(target=self._loop, daemon=True).start()

    def status(self) -> dict:
        music = [t for t in self.library.list() if t.get("section", "music") == "music"]
        return {"done": sum(not needs_fixing(t) for t in music), "total": len(music)}

    def fix_new(self, src: Path, work_dir: Path, video_id: str | None, duration: float | None) -> tuple[Path, dict]:
        """For a fresh download, before it goes into the library: returns the file to keep and the info."""
        dst = work_dir / f"fixed-{src.stem}.m4a"
        info = fix_file(self.ffmpeg, src, dst, video_id, duration)
        return (dst if info.pop("changed") else src), info

    def trim(self, track_id: str, start: float, end: float | None) -> dict | None:
        """Keep only start..end of the full song (seconds; end None = to the end). Always cuts from
        the full song, so a trim can be redone or undone."""
        with self._trim_lock:
            track = self.library.get(track_id)
            if not track:
                return None
            full = track.get("original_duration") or track.get("duration") or 0
            start = 0.0 if start < 0.5 else start
            end = None if end is None or (full and end >= full - 0.5) else end
            if start == 0 and end is None:
                track = self.library.untrim(track_id)
                self._wake.set()
                return track
            if (end or full) - start < MIN_TRIMMED_SECONDS:
                raise ValueError(f"That would leave less than {MIN_TRIMMED_SECONDS} seconds of the song.")
            src = self.library.root / (track.get("original_file") or track["audio_file"])
            work = self.library.root / f".fix-{track_id}-trim"
            work.mkdir(exist_ok=True)
            try:
                dst = work / f"trimmed{src.suffix}"
                copy_cut(self.ffmpeg, src, dst, start, end)
                track = self.library.set_trim(track_id, dst, start, end, round((end or full) - start))
                self._wake.set()
                return track
            finally:
                shutil.rmtree(work, ignore_errors=True)

    def _loop(self):
        time.sleep(20)  # let the server finish starting
        self.library.sweep_orphan_audio()
        while True:
            try:
                now = time.time()
                todo = [t for t in self.library.list() if needs_fixing(t) and self._retry_after.get(t["id"], 0) <= now]
                if not todo:
                    self._wake.wait(300)
                    self._wake.clear()
                    continue
                self._fix_existing(todo[0])
                time.sleep(1)  # leave the PC some breathing room
            except Exception as e:  # never let the worker die
                print(f"[audiofix] {e}", flush=True)
                time.sleep(60)

    def _fix_existing(self, track: dict):
        src = self.library.audio_path(track)
        self.current = track["id"]
        work = Path(src.parent / f".fix-{track['id']}")
        work.mkdir(exist_ok=True)
        rev = track.get("audio_rev", 0)
        try:
            dst = work / "fixed.m4a"
            video_id = _ask_sponsorblock(track)
            try:
                info = fix_file(self.ffmpeg, src, dst, video_id, track.get("duration"))
                if not video_id:  # keep the record of any earlier talk cut
                    info["cuts"] = (track.get("audiofix") or {}).get("cuts", [])
                    if info["cuts"] is None and not track.get("trim"):
                        info["cuts"] = []
            except RuntimeError as e:  # unreadable file: note it and move on rather than retry forever
                print(f"[audiofix] {track.get('title')}: {e}", flush=True)
                self.library.set_audiofix(track["id"], {"v": VERSION, "error": True, "cuts": []}, rev)
                return
            if info["cuts"] is None:
                self._retry_after[track["id"]] = time.time() + 6 * 3600
            changed = info.pop("changed")
            duration = info.pop("duration", None)
            if changed:
                if not self.library.replace_audio(track["id"], dst, info, duration, rev):
                    return  # trimmed meanwhile: the next pass measures the new file
                what = [f"{info['gain']:+.1f} dB" if info["gain"] else "", f"{len(info['cuts'])} cut(s)" if info["cuts"] else ""]
                print(f"[audiofix] {track.get('title')}: {', '.join(w for w in what if w)}", flush=True)
            else:
                self.library.set_audiofix(track["id"], info, rev)
        finally:
            self.current = None
            shutil.rmtree(work, ignore_errors=True)
