# BerryGoodBot: BerryGoodTunes

A personal music app. Paste a video link and your Windows PC pulls out the audio. The song then lands in a music player on your iPhone that works offline.

```
iPhone (home-screen app)  ──Tailscale──▶  Windows PC
  • library + player                        • server/ (FastAPI)
  • songs saved on the phone                 • yt-dlp + ffmpeg download the audio
  • works with the PC off                    • keeps the master copy of your library
```

- **The PC is only needed to add songs.** Everything already on the phone plays with the PC off.
- **Links you add while the PC is off wait on the phone** and are sent automatically when the PC is reachable again.
- **Nothing is exposed to the internet.** Tailscale makes the PC reachable only from your own signed-in devices.
- **Audio is YouTube's native AAC stream (`.m4a`).** Sources that aren't AAC are converted once at 192 kbps.
- **Even volume:** your PC measures every song and turns it up or down to the same loudness (−16 LUFS), so you aren't reaching for the volume between songs. When a quiet song is turned up, a limiter catches only its sharpest peaks (mostly drum hits) so it doesn't distort. A very dynamic song that would need more than 8 dB of that stays a little quieter. Songs that need it are re-encoded once at 256 kbps AAC (no audible loss). Songs already close to the target are left untouched.
- **Talk cut from music videos:** for YouTube songs, sections that SponsorBlock users have marked as "non-music" (spoken intros, skits, "subscribe" plugs at the end) are cut out. This only works for videos someone has marked, which is common for popular music videos and rare for small channels.
  - **Trim by hand:** for songs nobody has marked, open the full player and tap **✂ Trim intro/outro**, or use the song's **⋯** menu. Play to where the music starts and tap **Start here**, then where it should end and tap **End here**, then **Save**. The **±1 s** and **±0.2** buttons fine-tune either point and play it back so you can hear it. The PC cuts it without re-encoding and keeps the full song, so you can redo the trim or tap **Restore the full song** later. Your phone's saved copy updates by itself.
  - New songs are fixed as they download. Songs already in your library are worked through in the background while the PC is on (Settings → **Even volume & talk cut** shows progress). Songs saved on your phone are swapped for the fixed copy automatically while the app is open; the same Settings row says how many are still to go. Podcasts are left alone.
- **Supported sites:** YouTube and the [~1,800 sites yt-dlp supports](https://github.com/yt-dlp/yt-dlp/blob/master/supportedsites.md), either single videos or whole playlists.

## Setup

### 1. On the Windows PC

1. Download this repo (Code → Download ZIP, then right-click → **Extract All**) and put the folder somewhere permanent. Don't move it after step 3, or auto-start loses track of it.
2. In the `windows` folder, **double-click `setup.cmd`**.
   This installs Python, ffmpeg, Deno (which yt-dlp needs for YouTube) and Tailscale if they're missing, sets up the server and shares it over Tailscale.
   - On first run, Tailscale will ask you to **log in**. If it prints a link about **enabling HTTPS**, open it and click enable. Then run `setup.cmd` again.
   - At the end it prints an address like `https://your-pc.tail1234.ts.net`. **Keep it; that's your app's address.**
3. **Double-click `install-autostart.cmd`.** The server now starts hidden whenever you log in, and starts right away too.
   - To remove auto-start, run `install-autostart.cmd -Remove` from a terminal.
   - **After updating the files**, double-click `restart.cmd` to load the new version. No need to reboot.
     The app on your phone then shows **A new version of the app is ready → Reload**. **Settings → App version** shows which version the phone is running.
   - `start.cmd` runs the server in a visible window instead, which is handy for watching errors. Don't use it while auto-start is running; both use the same port.

   Use the `.cmd` files rather than the `.ps1` ones. Windows blocks `.ps1` scripts by default ("running scripts is disabled on this system"), and the `.cmd` files get around that for these scripts only.
4. Optional: in Windows **Settings → System → Power**, set sleep to "Never" while plugged in, or at least long enough to finish downloads you queue from your phone.

### 2. On the iPhone

1. Install **Tailscale** from the App Store and sign in with the **same account** as on the PC.
2. In **Safari**, open your `https://….ts.net` address.
3. Tap **Share → Add to Home Screen**. From now on, always open BerryGoodTunes from the home-screen icon. Safari and the home-screen app keep separate libraries on the phone.

### 3. "Add to BerryGoodTunes" in the Share sheet (recommended)

iOS doesn't let home-screen web apps appear in the Share sheet, so an iOS Shortcut sends the link to your PC instead:

1. Open **Shortcuts → +**, and name it **Add to BerryGoodTunes**.
2. Tap the **ⓘ** (details) button and turn on **Show in Share Sheet**. Set it to receive **URLs** and **Text**.
3. Add the action **Get Contents of URL**:
   - URL: `https://your-pc.tail1234.ts.net/api/jobs`
   - Method: **POST**
   - Request Body: **JSON**, with one field: key `url`, type Text, value **Shortcut Input**
4. Add the action **Show Notification** with the text `Sent to BerryGoodTunes`.

Now in YouTube (or any app), tap **Share → Add to BerryGoodTunes**. Open BerryGoodTunes a minute later and the song will be there and saved to the phone. The Shortcut needs the PC on. If it's off, paste the link into the app instead, and the app will hold it until the PC is back.

### 4. On a computer (optional)

- **On the PC that runs the server:** open **http://localhost:8765** in Edge or Chrome.
- **On another computer:** install Tailscale, sign in with the same account, and open your `https://….ts.net` address.
- **Make it an app:** use the install icon at the right of the address bar (or the browser's menu → Apps → Install). It gets its own window, and you can pin it to the taskbar.

It's the same library, playlists and Fresh mix as on your phone. On a wide window the playlists are on the left and the player stays open on the right.

- **Adding songs:** copy a link and press **Ctrl+V** anywhere in the app, or drag a link or video thumbnail from another window onto it. Several links at once work too.
- **Shortcuts:** Space (play or pause), ← → (jump 5 seconds), Shift+← → (previous or next), / (search). Right-click a song for its menu.
- Songs stream from the PC instead of being saved a second time. Turn on **Settings → Save new songs to this device automatically** on a laptop you want to use away from home.

## Using it

- **Add:** paste a link and tap **Add**. Progress shows at the top.
- **Whole playlists:** share or paste a **playlist** link (on YouTube: open the playlist, then Share). Every song in it gets queued. Songs already in your library are skipped, and deleted or private videos show an error you can dismiss. Downloads run one at a time with a short pause between them so YouTube doesn't flag a burst of requests. A 50-song playlist takes a few minutes. **Cancel** on the "songs waiting" row stops the rest.
  - A link to a *video that's playing inside a playlist* (`watch?v=…&list=…`) adds just that one video.
  - The songs go into your library like any others; put them into your own playlists if you want them grouped. Adding the same YouTube playlist again later only fetches songs you don't already have.
- **Failed downloads:** when two or more fail, a **Retry all** row appears above them. Each failed song also has its own **Retry**, and retried songs don't create duplicates.
- **✨ Fresh mix (new music every day):** each evening your PC offers about 30 new songs related to the music you already have. It picks a few of your songs and follows YouTube's auto-generated "Mix" for each, skipping anything you were offered before and any song you already have, including other uploads of it (lyric videos, MVs, audio-only uploads). Remixes, live and acoustic versions still count as new.
  - **It learns:** every **Keep** and **✕** counts for or against that artist, and the song of yours that led to it. Later mixes lean toward what you keep, with at most 3 songs per artist (unless there's nothing else), and 2 of the 6 starting songs are always picked at random so you still get surprises. Songs you ignore don't count either way. A song you removed won't come back, even as another upload. The Fresh tab shows how much it has to go on, and **Start over** makes it forget.
  - **The prompt:** around **5:30 PM** (your PC's time), if the PC is on, your phone gets a notification. If the PC is off then, it comes when you switch it on that evening. No need to leave the PC on overnight. Tap the notification to start, or use the **Start / Not today** banner in the app. **Fetch a new mix now** in the Fresh tab works any time the PC is on.
  - **Where songs go:** new songs appear only in the **✨ Fresh** tab, not in All music. Each has **Keep** and **✕** buttons on its row, and in the full player while it plays. **✕** gives you a few seconds to Undo. Adding a song to a playlist also keeps it. Songs you don't keep are cleared, from the PC and your phones, when the next mix arrives.
  - **Notifications, one-time setup per phone:** open the app from the Home Screen, go to **Settings → Notifications on this device → Turn on**, and tap **Allow**. That button then becomes **Send test**. Needs iOS 16.4 or newer. If you tapped Don't Allow, turn it back on in iPhone **Settings → Notifications → BerryGoodTunes**.
- **🎙 Podcast subscriptions:** in **Podcasts → 🎙 Shows**, search for a show (Apple's free podcast directory), or paste its feed link or Apple Podcasts link, and tap **Follow**.
  - **Following:** the 3 newest episodes download straight away. While your PC is on, it checks every couple of hours and downloads new episodes automatically, and your phone gets a "New episode" notification.
  - **Source:** episodes come from the podcast's own feed, not YouTube, so there are no bot checks or 403s.
  - **Show pages:** tap a show for its page. Downloaded episodes are at the top, and older ones under **More episodes** each have a **Download** button, handy for starting a series from episode 1.
  - **Ordering and resume:** podcasts are listed by release date. Episodes resume where you left off.
  - **Unfollow** stops new downloads. Episodes you've downloaded stay.
- **Music and Podcasts:** the switch at the top keeps spoken-word content (podcasts, lectures, audiobooks) out of your music. Each side has its own list, search, playlists, and Play/Shuffle. Music is the default.
  - **Links pasted in the app** go to whichever side you're on.
  - **Links from the Share-sheet Shortcut are sorted automatically:** anything YouTube labels as Music goes to Music, and anything else 20 minutes or longer goes to Podcasts. The download banner says where each one went.
  - **Wrong side?** Use the song's **⋯** menu → **Move to Podcasts** / **Move to Music**. Moving removes it from the old side's playlists.
  - Optional: make a second Shortcut, e.g. **Add to Podcasts**, identical to the first but with a second JSON field: key `section`, value `podcasts`. It always sends to Podcasts. Use `music` for the reverse.
- **Resume where you left off:** podcasts, and anything 20 minutes or longer (like a long mix in Music), remember where you stopped and pick up a few seconds before that spot. Regular songs always start from the beginning.
  - The list shows **"23 min left"** with a progress bar, or **Played** once you've finished (stopping in the last 30 seconds counts).
  - Playing something marked Played starts it from the beginning.
  - The **⋯** menu has **Mark as played / Mark as unplayed**. Unplayed also clears a half-way position.
  - Positions sync through your PC, so you can pause on one device and continue on another.
- **Playlists:** the row of tabs under the search box switches between **All** and that side's playlists. Playlists belong to the side they were created on.
  - **+ New** creates a playlist.
  - A song's **⋯** menu → **Add to playlist…** adds or removes it (tap a playlist to toggle it). When viewing a playlist, the menu also offers **Remove from "…"**.
  - **Playlist-only songs:** in the same list, untick **All music** (or **All podcasts**) to keep a song only in its playlists, e.g. study music you don't want in your everyday mix. A song has to be in at least one playlist first. If it later leaves its last playlist (or that playlist is deleted), it goes back to All automatically.
  - Tap the **selected** tab again to rename or delete the playlist. Deleting a playlist never deletes its songs.
  - Play and Shuffle play the playlist you're viewing.
  - Playlists are stored on your PC, so they sync to every device. Changing them needs the PC online; viewing and playing works offline.
- **Play:** tap a song. In the full player, tap a long title to see all of it. It plays through the list, and shuffle and repeat are in the full player (tap the mini player). The lock screen, Control Center, headphones and car show the artwork and have next/previous buttons. Previous restarts the song first if it's more than 3 seconds in.
- **Even shuffle:** shuffle gives every song in a list a turn before any song comes round again, even when you close and reopen the app between trips. A song has had its turn once it has played for 30 seconds or you skip it. The songs you heard most recently go to the back of the next round. What you've heard is shared between your devices through the PC.
- **Song status icons:** ✅ saved on this device (plays offline) · ☁️ on your PC only (plays only while the PC is reachable) · ⬇️ saving now.
- **⋯ menu:** save to this device, open the original video, or delete. Delete removes the song from the PC and this phone.
- **Settings (gear):** auto-save new songs to this device (on by default), storage used, the yt-dlp version, and "save all songs now".
- **Several devices:** each device you add the app to downloads the PC's library, so they all stay in sync while the PC is on.

## If YouTube downloads start failing

1. **"HTTP Error 403: Forbidden" on some songs** means YouTube refused that download, usually briefly. Failed songs are retried automatically (up to 3 tries), and any that still fail get a **Retry** button. If most downloads get 403, open **Settings** in the app and check **YouTube helper (Deno)**. If it says **Missing**, re-run `setup.cmd` and then `restart.cmd`.
2. **Restart the server** (`restart.cmd`). Every start updates yt-dlp, which fixes most breakages.
3. **Still failing with "Sign in to confirm you're not a bot"**, or constant 403s? Give it cookies from a logged-in YouTube account:
   - Use a **secondary Google account, not your main one.** Google occasionally flags accounts used this way.
   - Log in to YouTube with it in your browser, export its cookies with the "Get cookies.txt LOCALLY" extension, and save the file as `server\cookies.txt`. Then restart the server.
4. Errors from each download show in the app. The full server log, including yt-dlp's warnings, is at `server\logs\server.log`.

## Where things live

| What | Where |
|---|---|
| Your music (master copy) | `server\library\` on the PC (`tracks.json` + `.m4a`/`.jpg` files) |
| Songs on the phone | Inside the home-screen app's storage |
| Server log | `server\logs\server.log` |

iOS can clear a web app's saved files when the phone is very low on space. If that happens, the songs download again from the PC.

## Backup and restore

**Set up:** in the app, **Settings → Library backup**. Pick a cloud folder or another drive that your PC has (or type any other folder), and it's updated once a day while the PC is on.

- **What's in it:** a "BerryGoodTunes Backup" folder with a small dated snapshot of your song list, playlists, followed podcasts and what Fresh has learned (the last 30 are kept), plus the song files if **Include the songs themselves** is on.
- **With or without the songs:** without them the backup is tiny, and a restore downloads every song again from its original link. Anything that's no longer online would be lost. Cloud folders start without them, because free plans are small.
- **Only one kind of disaster is covered by a folder on the same disk:** accidental changes. The app says so if you pick one. Use another drive or a cloud folder to survive a dead disk.
- **Deleted songs** stay in the backup until no kept snapshot lists them.
- **If something looks wrong** (drive unplugged, not enough space, or the library suddenly has less than half its songs), Settings shows the problem. After two weeks without a backup, your phone gets a notification.
- Not included: Fresh songs you haven't kept, and episodes of followed shows, which download again.

**Restore:** double-click `windows\restore.cmd`, choose the backup folder, then pick a snapshot. On a new PC, run `setup.cmd` first. Your current library isn't deleted; it's kept next to the new one as `library-before-restore …`.

## Known limits

- **Background playback:** iOS has historically been flaky with audio in home-screen web apps (playback stopping when you lock the phone or switch apps). Recent iOS versions are much better, but check this first on your phone.

## Project layout

```
server/    FastAPI app: API + serves the web app (app.py, downloader.py, library.py), Fresh mix (fresh.py, taste.py), backup (backup.py)
web/       The phone app: plain HTML/CSS/JS, service worker for offline use
windows/   setup, start, restart, restore and install-autostart scripts (.cmd launchers for the .ps1 files)
```

Run the server anywhere for development: `pip install -r server/requirements.txt`, then `cd server && uvicorn app:app --port 8765`, then open http://localhost:8765. Needs `ffmpeg` on PATH (or set `BERRY_FFMPEG` to its folder).
