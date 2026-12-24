"""What Fresh learns from the songs you Keep and the ones you mark "Not for me".

Every answer counts for or against the song's artist, and the library song that led to it. Scores
run from -1 (always removed) to +1 (always kept), stay near 0 until there are a few answers, and
older answers fade. They tilt the odds; they never rule anything out except the exact songs you
removed, and part of every mix ignores them, so new things still turn up.
"""

from __future__ import annotations

import math
import random
import re
import time

from songmatch import DASH, _contains, _words, artist_key, clean_title, without_brackets

HALF_LIFE = 180 * 24 * 3600  # an answer counts half as much after six months
CAUTION = 2                  # acts like this many undecided answers, so one alone doesn't decide much
SEED_PULL = 1.5              # how strongly scores tilt which library songs a mix starts from
ARTIST_PULL = 2.0            # ...and which of the suggested songs it takes
KEPT_FROM_FRESH = 0.7        # a song you kept from an earlier mix is a good place to start


# A quoted name, not the apostrophes in "Don't Stop 'Til You Get Enough".
QUOTED = re.compile(r"(?<!\w)[\"“'‘][^\"”'’]{2,}[\"”'’](?!\w)")


def artist_of(title: str, channel: str) -> str:
    """The artist as one key. 'Artist - Song' uploaded by a lyric channel is by Artist."""
    by_channel = artist_key(channel)
    pieces = [_words(p) for p in DASH.split(clean_title(title or ""))]
    if len(pieces) >= 2 and not any(_contains(p, by_channel) for p in pieces):
        first = artist_key(DASH.split(clean_title(title))[0])
        if by_channel.replace(" ", "") != first.replace(" ", ""):
            return first.replace(" ", "")
    quoted = QUOTED.search(title or "")  # K-pop style: Artist 'Song' MV, on the label's channel
    if quoted and not _contains(_words(title), by_channel):
        before = artist_key(without_brackets(clean_title(title[:quoted.start()])))
        if before:
            return before.replace(" ", "")
    return by_channel.replace(" ", "")  # 'TheWeekndVEVO' and 'The Weeknd' are the same


def _scores(pairs) -> dict[str, float]:
    kept: dict[str, float] = {}
    total: dict[str, float] = {}
    for key, liked, weight in pairs:
        if key:
            total[key] = total.get(key, 0) + weight
            kept[key] = kept.get(key, 0) + (weight if liked else -weight)
    return {k: kept[k] / (total[k] + CAUTION) for k in total}


class Taste:
    def __init__(self, answers: list[dict], now: float | None = None):
        now = now or time.time()
        weighted = [(a, 0.5 ** (max(0, now - a["at"]) / HALF_LIFE)) for a in answers]
        self.artists = _scores((artist_of(a["title"], a["artist"]), a["liked"], w) for a, w in weighted)
        self.seeds = _scores((a.get("from"), a["liked"], w) for a, w in weighted)
        self.kept = {a["video"] for a in answers if a["liked"]}

    def pick_seeds(self, seeds: list[dict], count: int, exploring: int) -> list[str]:
        """Library songs to branch out from: mostly what works for you, the last few at random."""
        def weight(t):
            return math.exp(SEED_PULL * (self.seeds.get(t["video"], 0)
                                         + self.artists.get(artist_of(t["title"], t["artist"]), 0))
                            + (KEPT_FROM_FRESH if t["video"] in self.kept else 0))
        # Weighted sampling without replacement (Efraimidis-Spirakis).
        ranked = sorted(seeds, key=lambda t: random.random() ** (1 / weight(t)), reverse=True)
        chosen = [t["video"] for t in ranked[:max(0, count - exploring)]]
        rest = [t["video"] for t in seeds if t["video"] not in chosen]
        return chosen + random.sample(rest, min(len(rest), count - len(chosen)))

    def order(self, pool: list[dict]) -> list[dict]:
        """Suggestions in random order, tilted so artists you keep come LAST: the mix pops from the end."""
        def rank(e):
            score = self.artists.get(artist_of(e.get("title") or "", e.get("channel") or e.get("uploader") or ""), 0)
            return ARTIST_PULL * score - math.log(-math.log(random.random() or 1e-12))
        return sorted(pool, key=rank)
