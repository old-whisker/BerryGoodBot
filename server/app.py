"""BerryGoodTunes server: serves the web app and downloads audio on request.

Run:  uvicorn app:app --host 127.0.0.1 --port 8765
Then expose it privately with:  tailscale serve --bg 8765
"""

import os
import re
from pathlib import Path

import yt_dlp
from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from audiofix import AudioFixer, is_levelled
from backup import Backup, BackupError
from downloader import SECTIONS, Downloader, default_ffmpeg, js_runtime
from fresh import Fresh
from library import Library
from podcasts import PodcastError, Podcasts
from push import Push

HERE = Path(__file__).resolve().parent
LIBRARY_DIR = Path(os.environ.get("BERRY_LIBRARY", HERE / "library"))
COOKIES = Path(os.environ.get("BERRY_COOKIES", HERE / "cookies.txt"))
WEB_DIR = HERE.parent / "web"

library = Library(LIBRARY_DIR)
fixer = AudioFixer(library, default_ffmpeg())
downloader = Downloader(library, cookies=COOKIES, ffmpeg=default_ffmpeg(), fixer=fixer)
push = Push(LIBRARY_DIR)
fresh = Fresh(library, downloader, push, LIBRARY_DIR, cookies=COOKIES)
podcasts = Podcasts(library, downloader, push, LIBRARY_DIR)
backup = Backup(library, push, LIBRARY_DIR)
downloader.download_missing()  # songs restored from a backup without their files

AUDIO_TYPES = {".m4a": "audio/mp4", ".mp3": "audio/mpeg", ".aac": "audio/aac"}
IMAGE_TYPES = {".jpg": "image/jpeg", ".png": "image/png"}

app = FastAPI(title="BerryGoodTunes")


@app.middleware("http")
async def no_stale_web_files(request, call_next):
    """Make browsers re-check the app's files every time (a cheap 304 when unchanged). Without this,
    iOS may keep using an old app.js for hours after the files on the PC are updated."""
    response = await call_next(request)
    if not request.url.path.startswith("/api/"):
        response.headers.setdefault("Cache-Control", "no-cache")
    return response


class JobRequest(BaseModel):
    url: str
    section: str | None = None  # music | podcasts; omitted = sort automatically


class RetryRequest(BaseModel):
    ids: list[str]


class PlaylistRequest(BaseModel):
    name: str
    section: str = "music"


class TrackUpdate(BaseModel):
    section: str | None = None
    keep: bool = False  # move a Fresh song into the library for good
    in_all: bool | None = None  # False: show it only in its playlists, not in All music/podcasts


class TrimRequest(BaseModel):
    start: float = Field(0, ge=0)  # seconds into the full song
    end: float | None = Field(None, gt=0)  # None: to the end


class BackupSettings(BaseModel):
    folder: str | None = None  # None turns backups off
    songs: bool = True  # include the song files, not just the lists


class PodcastRequest(BaseModel):
    link: str  # a feed URL or an Apple Podcasts page link


class EpisodeRequest(BaseModel):
    guid: str


class PushSubscription(BaseModel):
    endpoint: str
    keys: dict[str, str]
    expirationTime: float | None = None


def _section(section: str | None) -> str | None:
    if section is not None and section not in SECTIONS:
        raise HTTPException(400, f"Section must be one of: {', '.join(SECTIONS)}.")
    return section


class PlaylistTrackRequest(BaseModel):
    track_id: str


class ProgressEntry(BaseModel):
    pos: float = Field(ge=0)
    played: bool = False
    at: int  # when the device recorded it, ms since epoch


class ProgressSync(BaseModel):
    entries: dict[str, ProgressEntry] = {}


class ShuffleSync(BaseModel):
    heard: dict[str, int] = {}
    rounds: dict[str, int] = {}


def public(track: dict) -> dict:
    return {
        k: track.get(k)
        for k in ("id", "title", "artist", "duration", "source_url", "size", "added_at")
    } | {"has_cover": bool(track.get("cover_file")), "section": track.get("section", "music"),
         "fresh": bool(track.get("fresh")), "podcast_id": track.get("podcast_id"),
         "published_at": track.get("published_at"), "in_all": not track.get("hidden"),
         "audio_rev": track.get("audio_rev", 0), "trim": track.get("trim"),
         "original_duration": track.get("original_duration"), "levelled": is_levelled(track)}


@app.get("/api/health")
def health():
    return {"ok": True, "yt_dlp": yt_dlp.version.__version__, "cookies": COOKIES.exists(), "js_runtime": js_runtime(),
            "web_version": web_version(), "audiofix": fixer.status()}


def web_version() -> str | None:
    """APP_VERSION from the app.js on disk, so the phone can tell when it's running an older copy."""
    try:
        match = re.search(r"const APP_VERSION = '([^']+)'", (WEB_DIR / "app.js").read_text(encoding="utf-8"))
    except OSError:
        return None
    return match.group(1) if match else None


@app.get("/api/tracks")
def list_tracks():
    return [public(t) for t in library.list() if not t.get("missing")]


@app.get("/api/tracks/{track_id}/audio")
def track_audio(track_id: str):
    track = library.get(track_id) or _404()
    path = library.audio_path(track)
    return FileResponse(path, media_type=AUDIO_TYPES.get(path.suffix.lower(), "audio/mp4"))


@app.get("/api/tracks/{track_id}/cover")
def track_cover(track_id: str):
    track = library.get(track_id) or _404()
    cover = library.cover_path(track)
    if not cover or not cover.exists():
        _404()
    return FileResponse(cover, media_type=IMAGE_TYPES.get(cover.suffix.lower(), "image/jpeg"))


@app.patch("/api/tracks/{track_id}")
def update_track(track_id: str, req: TrackUpdate):
    track = library.get(track_id) or _404()
    if req.section:
        track = library.set_section(track_id, _section(req.section))
    if req.keep:
        if track.get("fresh"):
            fresh.answer(track, liked=True)
        track = library.keep(track_id)
    if req.in_all is not None:
        track = library.set_in_all(track_id, req.in_all)
        if not track:
            raise HTTPException(400, "Add it to a playlist first, so it still has somewhere to live.")
    return public(track)


@app.post("/api/tracks/{track_id}/trim")
def trim_track(track_id: str, req: TrimRequest):
    """Cut a song's intro and/or outro. start 0 and no end puts the full song back."""
    library.get(track_id) or _404()
    if req.end is not None and req.end <= req.start:
        raise HTTPException(400, "The end has to come after the start.")
    try:
        track = fixer.trim(track_id, req.start, req.end)
    except ValueError as e:
        raise HTTPException(400, str(e))
    except RuntimeError:
        raise HTTPException(500, "Couldn't cut that song. Check the PC's log.")
    return public(track or _404())


@app.delete("/api/tracks/{track_id}")
def delete_track(track_id: str):
    # Idempotent so offline deletes can be replayed safely.
    track = library.get(track_id)
    if track and track.get("fresh"):
        fresh.answer(track, liked=False)
    library.delete(track_id)
    return {"ok": True}


@app.get("/api/jobs")
def list_jobs():
    return downloader.list_jobs()


@app.post("/api/jobs", status_code=201)
def create_job(req: JobRequest):
    # Share sheets sometimes send "Check this out https://..." rather than a bare link.
    match = re.search(r"https?://\S+", req.url)
    if not match:
        raise HTTPException(400, "That doesn't look like a link.")
    return downloader.submit(match.group(0), section=_section(req.section))


@app.post("/api/jobs/retry")
def retry_jobs(req: RetryRequest):
    return {"retried": downloader.retry(req.ids)}


@app.delete("/api/jobs/queued")
def cancel_queued():
    return {"cancelled": downloader.cancel_queued()}


@app.post("/api/progress")
def sync_progress(req: ProgressSync):
    """Devices send their listening positions and get back everyone's (newest wins)."""
    return library.merge_progress({k: v.model_dump() for k, v in req.entries.items()})


@app.post("/api/shuffle")
def sync_shuffle(req: ShuffleSync):
    """Devices send what they've played and get back what all of them have, so shuffle stays even."""
    return library.merge_shuffle(req.heard, req.rounds)


@app.get("/api/fresh")
def fresh_status():
    return fresh.status()


@app.post("/api/fresh/start")
def fresh_start():
    if not fresh.status()["can_build"]:
        raise HTTPException(400, "Add some music from YouTube first; the Fresh mix branches out from it.")
    return {"started": fresh.start()}


@app.post("/api/fresh/skip")
def fresh_skip():
    fresh.skip()
    return {"ok": True}


@app.post("/api/fresh/forget")
def fresh_forget():
    fresh.forget()
    return fresh.status()


@app.get("/api/backup")
def backup_status():
    return backup.status()


@app.post("/api/backup")
def backup_settings(req: BackupSettings):
    try:
        backup.configure(req.folder, req.songs)
    except BackupError as e:
        raise HTTPException(400, str(e))
    return backup.status()


@app.post("/api/backup/run")
def backup_run():
    backup.start(manual=True)
    return backup.status()


@app.get("/api/podcasts")
def list_podcasts():
    return podcasts.list()


@app.get("/api/podcasts/search")
def search_podcasts(q: str):
    try:
        return podcasts.search(q.strip()[:100])
    except Exception:
        raise HTTPException(502, "Couldn't reach the podcast directory. Try again in a moment.")


@app.post("/api/podcasts", status_code=201)
def subscribe_podcast(req: PodcastRequest):
    if not re.match(r"https?://", req.link.strip()):
        raise HTTPException(400, "Paste the show's feed link or its Apple Podcasts link.")
    try:
        return podcasts.subscribe(req.link)
    except PodcastError as e:
        raise HTTPException(400, str(e))
    except Exception:
        raise HTTPException(502, "Couldn't load that podcast. Check the link and try again.")


@app.delete("/api/podcasts/{show_id}")
def unsubscribe_podcast(show_id: str):
    podcasts.unsubscribe(show_id)
    return {"ok": True}


@app.get("/api/podcasts/{show_id}/image")
def podcast_image(show_id: str):
    path = podcasts.image_path(show_id)
    if not path or not path.exists():
        _404()
    return FileResponse(path, media_type=IMAGE_TYPES.get(path.suffix.lower(), "image/jpeg"))


@app.get("/api/podcasts/{show_id}/episodes")
def podcast_episodes(show_id: str):
    try:
        return podcasts.episodes(show_id)
    except Exception:
        raise HTTPException(502, "Couldn't load the episode list. Try again in a moment.")


@app.post("/api/podcasts/{show_id}/episodes")
def download_episode(show_id: str, req: EpisodeRequest):
    return {"queued": podcasts.download(show_id, req.guid)}


@app.post("/api/podcasts/check")
def check_podcasts():
    return {"new": podcasts.check()}


@app.get("/api/push/key")
def push_key():
    return {"key": push.public_key()}


@app.post("/api/push/subscribe")
def push_subscribe(sub: PushSubscription):
    push.subscribe(sub.model_dump(exclude_none=True))
    return {"devices": push.device_count}


@app.post("/api/push/test")
def push_test():
    return {"sent": push.send("🍓 BerryGoodTunes", "Notifications are working.", tag="test")}


@app.get("/api/playlists")
def list_playlists():
    return library.list_playlists()


def _playlist_name(name: str) -> str:
    name = name.strip()[:80]
    if not name:
        raise HTTPException(400, "Give the playlist a name.")
    return name


@app.post("/api/playlists", status_code=201)
def create_playlist(req: PlaylistRequest):
    return library.create_playlist(_playlist_name(req.name), _section(req.section))


@app.patch("/api/playlists/{playlist_id}")
def rename_playlist(playlist_id: str, req: PlaylistRequest):
    return library.rename_playlist(playlist_id, _playlist_name(req.name)) or _404()


@app.delete("/api/playlists/{playlist_id}")
def delete_playlist(playlist_id: str):
    library.delete_playlist(playlist_id)
    return {"ok": True}


@app.post("/api/playlists/{playlist_id}/tracks")
def add_to_playlist(playlist_id: str, req: PlaylistTrackRequest):
    track = library.get(req.track_id)
    was_fresh = bool(track and track.get("fresh"))
    updated = library.add_to_playlist(playlist_id, req.track_id) or _404()
    if was_fresh:  # adding it to a playlist keeps it
        fresh.answer(track, liked=True)
    return updated


@app.delete("/api/playlists/{playlist_id}/tracks/{track_id}")
def remove_from_playlist(playlist_id: str, track_id: str):
    return library.remove_from_playlist(playlist_id, track_id) or _404()


def _404():
    raise HTTPException(404, "Not found")


# The service worker must never be served stale, or app updates never land.
@app.get("/sw.js", include_in_schema=False)
def service_worker():
    return FileResponse(WEB_DIR / "sw.js", media_type="text/javascript", headers={"Cache-Control": "no-cache"})


app.mount("/", StaticFiles(directory=WEB_DIR, html=True), name="web")
