"""Tell when a YouTube video is a song you already have, uploaded differently.

The same song turns up as the official video, a lyric video, an MV, an audio upload, a
visualizer and so on. Those are matched by stripping the presentation words from the title and
comparing what's left, plus the artist. Words that mark a different version (remix, live,
acoustic, sped up, cover, ...) are kept, so "Song (X Remix)" never matches "Song".
"""

from __future__ import annotations

import re
import unicodedata

# A bracketed part made only of these is about the upload, not the song: (Official Video), [Lyrics], 【MV】
PRESENTATION = re.compile(
    r"\b(official|video|music|audio|lyrics?|letra|mv|m/v|visuali[sz]er|hd|hq|4k|8k|1080p|720p|"
    r"colou?r[ -]coded|han|rom|eng|sub(s|bed|titles?|titulado)?|legendado|explicit|clean|"
    r"remaster(ed)?|\d{4} remaster(ed)?|radio edit|original mix|album version|single version|"
    r"performance|teaser|premiere|full song|oficial|clip officiel|visual)\b", re.I)
# ...unless it also names a different version of the song.
VARIANT = re.compile(
    r"\b(remix|rmx|rework|flip|bootleg|vip|mashup|mash-up|extended|club mix|dub|live|acoustic|"
    r"unplugged|cover|sped|speed|slowed|reverb|nightcore|instrumental|karaoke|demo|piano|orchestral|"
    r"version|ver\.?|edit)\b", re.I)
FEATURING = re.compile(r"^\s*(feat\.?|ft\.?|featuring|with|prod\.?)\s", re.I)
BRACKETS = re.compile(r"[(\[【「『{]([^)\]】」』}]*)[)\]】」』}]")
TRAILING_FEAT = re.compile(r"\s(feat\.?|ft\.?|featuring)\s.*?(?=\s-\s|$)", re.I)
TRAILING_JUNK = re.compile(
    r"(\s*[-–—:]?\s*(official\s+)?(music\s+|lyrics?\s+)?(video|audio|visuali[sz]er)|\s*[-–—:]?\s*(lyrics?|mv|m/v))\s*$", re.I)
QUOTED = re.compile(r"[\"“'‘]([^\"”'’]{2,})[\"”'’]")
DASH = re.compile(r"\s+[-–—~_]\s+")


def _words(text: str) -> str:
    text = unicodedata.normalize("NFKC", text).lower().replace("&", " and ")
    return " ".join(re.findall(r"\w+", text))


def clean_title(title: str) -> str:
    """'Artist - Song (Official Video) [HD]' -> 'Artist - Song'; 'Song (X Remix)' is left alone."""
    title = title.split("|")[0] if title.split("|")[0].strip() else title

    def bracket(m: re.Match) -> str:
        inner = m.group(1)
        if FEATURING.match(inner + " "):
            return " "
        if PRESENTATION.search(inner) and not VARIANT.search(PRESENTATION.sub(" ", inner)):
            return " "
        return m.group(0)

    title = BRACKETS.sub(bracket, title)
    title = TRAILING_FEAT.sub("", title)
    for _ in range(3):  # "... Official Music Video Lyrics"
        title = TRAILING_JUNK.sub("", title)
    return re.sub(r"\s+", " ", title).strip(" -–—:")


def without_brackets(title: str) -> str:
    """Drop bracketed extras that aren't a version: 'Stay (with Justin Bieber)' -> 'Stay',
    'IU(아이유)' -> 'IU', but 'Song (X Remix)' stays."""
    return re.sub(r"\s+", " ", BRACKETS.sub(lambda m: m.group(0) if VARIANT.search(m.group(1)) else " ", title)).strip()


def artist_key(artist: str) -> str:
    """The main artist, as plain words: 'Artist & Friend', 'ArtistVEVO', 'Artist - Topic' -> 'artist'."""
    artist = re.sub(r"\s*-\s*topic$", "", artist or "", flags=re.I)
    artist = re.split(r",|&|/|\s[x×]\s|\sfeat\.?\s|\sft\.?\s|\swith\s", artist, flags=re.I)[0]
    artist = re.sub(r"(vevo|official|offizial)$", "", artist.strip(), flags=re.I)
    return _words(artist)


def _contains(hay: str, needle: str) -> bool:
    return bool(needle) and f" {needle} " in f" {hay} "


def _song_parts(title: str) -> set[str]:
    """Every piece of a cleaned title that could be the song's name."""
    parts = set()
    for cleaned in {clean_title(title), without_brackets(clean_title(title))}:
        parts.add(_words(cleaned))
        parts.update(_words(p) for p in DASH.split(cleaned))
        parts.update(_words(q) for q in QUOTED.findall(cleaned))   # K-pop style: Artist 'Song' MV
    return {p for p in parts if p}


class SongIndex:
    """Songs you have, by name, with their artists."""

    def __init__(self):
        self._by_song: dict[str, set[str]] = {}

    def _put(self, song: str, artist: str):
        if song and artist and song != artist:
            self._by_song.setdefault(song, set()).add(artist)

    def add(self, title: str, artist: str = ""):
        cleaned = clean_title(title or "")
        self._add(cleaned, artist)
        if without_brackets(cleaned) != cleaned:
            self._add(without_brackets(cleaned), artist)

    def _add(self, cleaned: str, artist: str):
        artist_k = artist_key(artist)
        pieces = DASH.split(cleaned)
        if artist_k:
            # Drop the artist's own part from 'Artist - Song' to leave the song name.
            song = [p for p in pieces if not _contains(_words(p), artist_k)] or pieces
            self._put(_words(" ".join(song)), artist_k)
            for q in QUOTED.findall(cleaned):
                self._put(_words(q), artist_k)
        if len(pieces) >= 2:
            # 'Artist - Song' uploaded by someone else (a lyric channel): trust the title.
            self._put(_words(" ".join(pieces[1:])), artist_key(pieces[0]))

    def match(self, title: str, channel: str = "") -> str | None:
        """The artist of the song this upload duplicates, or None if it's new to you."""
        hay = _words(f"{title} {artist_key(channel)} {channel}")
        for song in _song_parts(title):
            for artist in self._by_song.get(song, ()):
                if _contains(hay, artist):
                    return artist
        return None
