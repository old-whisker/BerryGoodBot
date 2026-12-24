"""Fresh mix: a daily batch of new songs related to the music you already have.

Each evening (default 17:30, PC local time), if the PC is on and today's mix hasn't been fetched
or skipped, the phone gets a notification. Tapping it (or Start in the app) builds the mix:
pick a few random songs from the library, read YouTube's auto-generated "Mix" of related songs
for each, and download ones you don't have yet. They stay in the Fresh tab until kept; the ones
you don't keep are cleared when the next mix arrives.

Songs you already have are skipped even when they're a different upload of it (lyric video, MV,
audio upload...): see songmatch.py. So are songs you've marked "Not for me".
Remixes and other versions still count as new. Mixes lean toward what you keep and away from what
you remove: see taste.py.
"""

from __future__ import annotations

import datetime as dt
import json
import os
import random
import threading
import time
from pathlib import Path

from yt_dlp import YoutubeDL

from downloader import Downloader, _YtdlpLog, friendly_error
from library import Library
from push import Push
from songmatch import SongIndex
from taste import Taste, artist_of

NOTIFY_AT = os.environ.get("BERRY_FRESH_TIME", "17:30")  # 24-hour, the PC's local time
MIX_SIZE = int(os.environ.get("BERRY_FRESH_SIZE", "30"))
SEEDS = 6                        # library songs to branch out from each time
EXPLORING = 2                    # ...of which this many are picked at random, whatever you've kept so far
MAX_PER_ARTIST = 3               # in one mix, unless there's nothing else left
ANSWERS_KEPT = 5000
SONG_SECONDS = (60, 10 * 60)     # skip clips and hour-long uploads
HISTORY_KEPT = 3000              # never suggest the same song twice (within this many)


def _today() -> str:
    return dt.date.today().isoformat()


def _notify_time() -> dt.time:
    hours, minutes = (int(x) for x in NOTIFY_AT.split(":"))
    return dt.time(hours, minutes)


class Fresh:
    def __init__(self, library: Library, downloader: Downloader, push: Push, root: Path, cookies: Path | None = None):
        self.library = library
        self.downloader = downloader
        self.push = push
        self.cookies = cookies
        self.path = root / "fresh.json"
        self._lock = threading.Lock()
        self._running = False
        # offered: date the notification went out; decided: date it was started or skipped
        self._state = {"offered": None, "decided": None, "history": []}
        if self.path.exists():
            self._state.update(json.loads(self.path.read_text(encoding="utf-8")))
        # answers: every song you kept or removed. learn_from: ignore answers older than this ("Start over").
        self._state.setdefault("learn_from", 0)
        if "answers" not in self._state:
            self._state["answers"] = self._already_kept()
        threading.Thread(target=self._scheduler, daemon=True).start()

    def _save(self):
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self._state, indent=1), encoding="utf-8")
        tmp.replace(self.path)

    # ---- what the app sees ----------------------------------------------------

    def _seeds(self) -> list[dict]:
        """Kept music in the library that came from YouTube."""
        return [{"video": t["source_id"].split(":", 1)[1], "title": t.get("title") or "", "artist": t.get("artist") or ""}
                for t in self.library.list()
                if t.get("section", "music") == "music" and not t.get("fresh")
                and str(t.get("source_id", "")).startswith("Youtube:")]

    # ---- learning what you like -------------------------------------------------

    def _already_kept(self) -> list[dict]:
        """Songs kept from mixes made before Fresh started learning (what was removed isn't known)."""
        offered = set(self._state["history"])
        return [{"at": t["added_at"], "liked": True, "video": s["video"], "title": s["title"], "artist": s["artist"],
                 "from": None}
                for s in self._seeds() if s["video"] in offered
                and (t := self.library.find_by_source(f"Youtube:{s['video']}"))]

    def answer(self, track: dict, liked: bool):
        """You kept a Fresh song, or marked it "Not for me"."""
        video = str(track.get("source_id") or "").removeprefix("Youtube:")
        with self._lock:
            answers = [a for a in self._state["answers"] if a["video"] != video]
            answers.append({"at": time.time(), "liked": liked, "video": video, "title": track.get("title") or "",
                            "artist": track.get("artist") or "", "from": track.get("fresh_from")})
            self._state["answers"] = answers[-ANSWERS_KEPT:]
            self._save()

    def forget(self):
        """Start learning from scratch. Songs you removed still don't come back."""
        with self._lock:
            self._state["learn_from"] = time.time()
            self._save()

    def _learned(self) -> list[dict]:
        return [a for a in self._state["answers"] if a["at"] >= self._state["learn_from"]]

    def pending(self) -> bool:
        """It's evening and today's mix hasn't been fetched or skipped yet."""
        return (dt.datetime.now().time() >= _notify_time() and self._state["decided"] != _today()
                and not self._running and bool(self._seeds()))

    def status(self) -> dict:
        return {"pending": self.pending(), "running": self._running, "notify_at": NOTIFY_AT, "size": MIX_SIZE,
                "count": len(self.library.fresh_tracks()), "can_build": bool(self._seeds()),
                "devices": self.push.device_count,
                "kept": sum(a["liked"] for a in self._learned()),
                "removed": sum(not a["liked"] for a in self._learned())}

    def skip(self):
        with self._lock:
            self._state["decided"] = _today()
            self._save()

    def start(self) -> bool:
        with self._lock:
            if self._running:
                return False
            self._running = True
            self._state["decided"] = _today()
            self._save()
        threading.Thread(target=self._build, daemon=True).start()
        return True

    # ---- the evening notification ---------------------------------------------

    def _scheduler(self):
        while True:
            try:
                if self.pending() and self._state["offered"] != _today():
                    with self._lock:
                        self._state["offered"] = _today()
                        self._save()
                    self.push.send("🍓 Today's Fresh mix", f"{MIX_SIZE} new songs are ready to fetch. Tap to start.",
                                   url="/?fresh=start", tag="fresh-mix")
            except Exception as e:  # never let the scheduler die
                print(f"[fresh] scheduler: {e}", flush=True)
            time.sleep(30)

    # ---- building a mix --------------------------------------------------------

    def _related(self, video_id: str) -> list[dict]:
        """YouTube's auto-generated Mix for a song, without downloading anything."""
        opts = {"extract_flat": "in_playlist", "playlistend": 50, "quiet": True, "noprogress": True,
                "logger": _YtdlpLog()}
        if self.cookies and self.cookies.exists():
            opts["cookiefile"] = str(self.cookies)
        with YoutubeDL(opts) as ydl:
            info = ydl.extract_info(f"https://www.youtube.com/watch?v={video_id}&list=RD{video_id}", download=False)
        return [e for e in (info or {}).get("entries") or [] if e and e.get("id")]

    def _build(self):
        task = self.downloader.add_task("fresh", "Today's Fresh mix")
        try:
            seeds = self._seeds()
            tracks = self.library.list()
            have = {t.get("source_id") for t in tracks}
            songs = SongIndex()  # what you have, by song, to catch other uploads of it
            for t in tracks:
                songs.add(t.get("title") or "", t.get("artist") or "")
            for a in self._state["answers"]:
                if not a["liked"]:  # "Not for me" goes for every upload of the song
                    songs.add(a["title"], a["artist"])
            taste = Taste(self._learned())
            seen = set(self._state["history"]) | {s["video"] for s in seeds}
            pools = []
            for seed in taste.pick_seeds(seeds, SEEDS, EXPLORING):
                try:
                    pool = []
                    for e in self._related(seed):
                        d = e.get("duration")
                        if e["id"] in seen or f"Youtube:{e['id']}" in have:
                            continue
                        if d is not None and not (SONG_SECONDS[0] <= d <= SONG_SECONDS[1]):
                            continue
                        seen.add(e["id"])
                        pool.append({**e, "from": seed})
                    pools.append(taste.order(pool))
                except Exception as e:  # one seed failing shouldn't sink the mix
                    print(f"[fresh] couldn't read the mix for {seed}: {friendly_error(e)}", flush=True)
                time.sleep(random.uniform(2, 4))  # go easy on YouTube

            # Take songs from each seed's pool in turn so one artist doesn't dominate.
            picks, spare, by_artist = [], [], {}
            while len(picks) < MIX_SIZE and any(pools):
                for pool in pools:
                    if not pool or len(picks) >= MIX_SIZE:
                        continue
                    e = pool.pop()
                    title, channel = e.get("title") or "", e.get("channel") or e.get("uploader") or ""
                    if songs.match(title, channel):
                        print(f"[fresh] skipped {title!r}: you already have it, removed it, or it's already in this mix", flush=True)
                        continue
                    artist = artist_of(title, channel)
                    if by_artist.get(artist, 0) >= MAX_PER_ARTIST:
                        spare.append(e)
                        continue
                    by_artist[artist] = by_artist.get(artist, 0) + 1
                    picks.append(e)
                    songs.add(title, channel)  # and don't take a second upload of it in this mix
            for e in spare[:MIX_SIZE - len(picks)]:
                if not songs.match(e.get("title") or "", e.get("channel") or e.get("uploader") or ""):
                    picks.append(e)
                    songs.add(e.get("title") or "", e.get("channel") or e.get("uploader") or "")
            if not picks:
                self.downloader.finish_task(task, error="Couldn't find new songs this time. Try again later.")
                return

            # Out with the songs from the last mix you didn't keep, in with the new ones.
            for old in self.library.fresh_tracks():
                self.library.delete(old["id"])
            for e in picks:
                self.downloader.submit(f"https://www.youtube.com/watch?v={e['id']}", title=e.get("title"),
                                       section="music", fresh=True, fresh_from=e["from"])
            with self._lock:
                self._state["history"] = (self._state["history"] + [e["id"] for e in picks])[-HISTORY_KEPT:]
                self._save()
            self.downloader.finish_task(task, title="Today's Fresh mix", fresh_count=len(picks))
        except Exception as e:
            self.downloader.finish_task(task, error=friendly_error(e))
        finally:
            self._running = False
