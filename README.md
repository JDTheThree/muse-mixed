<p align="center">
  <img width="250" height="250" src="https://raw.githubusercontent.com/museofficial/muse/master/.github/logo.png">
</p>

# muse-mixed

> [!NOTE]
> **`muse-mixed`** is a customized fork of [`museofficial/muse`](https://github.com/museofficial/muse) with a built-in Discord OAuth2 web dashboard, credential-free Spotify → YouTube Music matching, per-server customizable `/play` commands, persistent local SQLite caching, faster startup, and zero-transcode Opus audio quality upgrades.

------

Muse is a **highly-opinionated midwestern self-hosted** Discord music bot **that doesn't suck**. It's made for small to medium-sized Discord servers/guilds (think about a group the size of you, your friends, and your friend's friends).

![Hero graphic](.github/hero.png)

## What's New in `muse-mixed`

- 🌐 **Built-in Browser Dashboard (Discord OAuth2)** — Control playback from any browser (`WEB_ENABLED=true`): view Now Playing & Up Next in real time over SSE, switch between shared Discord servers, queue songs/playlists, play/pause, skip, and clear the queue. Zero extra npm dependencies; works locally or over HTTPS via Tailscale Funnel / Cloudflare Tunnel.
- ✏️ **Customizable `/play` Command Per Server** — Rename `/play` to any valid slash-command word per guild with `/config set-play-command <name>`. Updates live in Discord without restarting the bot.
- 🎵 **Credential-Free Spotify Links → Studio Audio** — Paste `open.spotify.com` track, album, or playlist links without needing Spotify Developer API keys. `muse-mixed` reads Spotify's embed metadata and matches official **YouTube Music Art Tracks** (duration-verified) for exact studio audio, with optional Odesli (`ODESLI_API_KEY`) support and fallback to Muse's normal YouTube search. Keyword and YouTube searches stay directly on YouTube.
- 🗄️ **Permanent Local SQLite Track & Keyword Caches** — Caches resolved Spotify URLs (`SpotifyLinkCache`) and keyword searches (`KeywordLinkCache`) locally in SQLite for instant repeat lookups and lower YouTube API quota usage, automatically evicting entries if a YouTube video becomes unavailable.
- ⚡ **Faster Initial Playback** — Persistent `yt-dlp` cache directory, skipped eager `--check-formats` probes (with automatic validated refresh on HTTP 403), fast FFmpeg probing with native WebM/Opus stream copy, and parallel voice connection + song lookup.
- 🎧 **Higher Audio Quality** — Uses **zero-transcode Opus passthrough** (`inlineVolume: false`) at 100% volume when voice ducking is off so YouTube's native Opus packets go straight to Discord untouched. When volume control or ducking is active, matches the Opus encoder bitrate to your Discord voice channel with FEC enabled, and uses `256k` `-application audio` when FFmpeg transcodes (SoundCloud, AAC, or seeking).
- 🔇 **Cleaner SponsorBlock Logs** — Silently handles and caches SponsorBlock `404` ("no segments") responses for tracks without skip segments.

## Core Muse Features

- 🎥 Livestreams
- ☁️ SoundCloud tracks, share links, and playlists
- ⏩ Seeking within a song/video
- 💾 Local audio caching for better performance
- 📋 No vote-to-skip - this is anarchy, not a democracy
- ⭐ Users can save favorite queries for reuse
- 1️⃣ Single instance supports multiple guilds
- 🔊 Configurable volume controls, including optional ducking when people speak
- ✍️ Written in TypeScript, easily extendable
- ❤️ Loyal Packers fan

## Running

`muse-mixed` is written in TypeScript and can be run with Docker (recommended) or directly with Node.js. Both methods require a Discord bot token and YouTube API key. **Spotify API keys are no longer required** for Spotify tracks, albums, or playlists (Spotify links resolve automatically via embed metadata + YouTube Music).

- `DISCORD_TOKEN` — acquired from the [Discord Developer Portal](https://discord.com/developers/applications) under **Bot**.
- `YOUTUBE_API_KEY` — acquired from [Google Cloud Console](https://console.cloud.google.com) by enabling **YouTube Data API v3** and creating an API key.
- *(Optional — Web Dashboard)* `WEB_ENABLED=true`, `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, `WEB_BASE_URL`, `WEB_SESSION_SECRET`.
- *(Optional — Spotify / Odesli)* `SPOTIFY_CLIENT_ID` + `SPOTIFY_CLIENT_SECRET` (only needed for legacy Spotify API fallback) and `ODESLI_API_KEY` (only if you have a private Odesli API key).

Muse will log an invite URL on startup. Open it in a browser to invite the bot to your server.

The shared player card uses labeled buttons for previous track, rewind,
pause/resume, fast-forward, next track, queue, and shuffle. Use `/stop` to stop
playback and disconnect Muse. If Muse is already in your server, make sure its
role has **View Channel**, **Send Messages**,
**Embed Links**, and **Read Message History** permissions. Check the text
channel's permission overrides too. Button controls do not require **Add
Reactions** or **Manage Messages**.

A 64-bit OS is required to run Muse.

### 🐳 Docker (recommended)

GitHub Actions automatically builds and publishes multi-arch (`linux/amd64`, `linux/arm64`) images to GitHub Container Registry:

- `ghcr.io/jdthethree/muse-mixed:latest` — built on every push to `master`
- `ghcr.io/jdthethree/muse-mixed:yt-dlp-latest` — rebuilt daily with the latest `yt-dlp`

**Docker Compose** (`docker-compose.yml` using the prebuilt GHCR image):

```yaml
services:
  muse:
    image: ghcr.io/jdthethree/muse-mixed:latest
    container_name: muse_music_bot
    restart: unless-stopped
    volumes:
      - ./data:/data
    env_file:
      - .env
    ports:
      - "127.0.0.1:3000:3000"   # bind to localhost if using Tailscale Funnel / reverse proxy, or "3000:3000" for LAN
```

Or build locally from a clone:

```bash
git clone https://github.com/JDTheThree/muse-mixed.git
```

```yaml
services:
  muse:
    build: ./muse-mixed   # path to your muse-mixed clone
    image: muse-mixed:latest
    container_name: muse_music_bot
    restart: unless-stopped
    volumes:
      - ./data:/data
    env_file:
      - .env
    ports:
      - "127.0.0.1:3000:3000"
```

Then start (or update):

```bash
docker compose pull muse && docker compose up -d muse   # if using GHCR image
# or: docker compose up -d --build muse                 # if building locally
```

If you are migrating from upstream `ghcr.io/museofficial/muse`, keep the same `DISCORD_TOKEN` and mount your existing `./data:/data` volume — Prisma migrations run automatically on startup and preserve your existing guild settings, favorites, and cache.

### Node.js

**Prerequisites**:
* Node.js 22.12.0 or newer
* ffmpeg (4.1 or later)
* `yt-dlp` on your `PATH` (or set `YT_DLP_PATH` to its full path)

1. `git clone https://github.com/JDTheThree/muse-mixed.git && cd muse-mixed`
2. Copy `.env.example` to `.env` and populate with values
3. `yarn install` (or `npm i`)
4. `yarn start` (or `npm run start`)

**Note**: if you're on Windows, you may need to manually set the ffmpeg path. See [#345](https://github.com/museofficial/muse/issues/345) for details.

### Local validation

Run the build, linter, and behavior test suite locally with:

```bash
yarn build
yarn lint
yarn test
```

## ⚙️ Additional configuration (advanced)

### Browser Dashboard & Remote Access

Enable the built-in web UI by setting these variables in `.env`:

```env
WEB_ENABLED=true
WEB_PORT=3000
WEB_BASE_URL=http://localhost:3000
WEB_SESSION_SECRET=<64-char-random-hex>
DISCORD_CLIENT_ID=<your-discord-application-client-id>
DISCORD_CLIENT_SECRET=<your-discord-oauth2-client-secret>
```

1. In the [Discord Developer Portal](https://discord.com/developers/applications) → your application → **OAuth2 → Redirects**, add `${WEB_BASE_URL}/auth/callback` (exact match, no trailing slash) and save.
2. Users sign in with Discord OAuth2, only see servers they share with the bot, and must be in a voice channel on that server to queue tracks or control playback.
3. **Public HTTPS without router port forwarding (Tailscale Funnel):**
   - Run `tailscale funnel --bg 3000` (and `tailscale set --unattended` on Windows to auto-connect on reboot).
   - Set `WEB_BASE_URL=https://<your-machine>.<your-tailnet>.ts.net` in `.env` (`https://` automatically enables `Secure` session cookies).
   - Add `https://<your-machine>.<your-tailnet>.ts.net/auth/callback` to Discord OAuth2 Redirects and restart the container.

### Custom `/play` Command Name

Per-server admins can rename `/play` to any valid Discord slash command word (1–32 lowercase letters, numbers, `-`, or `_`, not colliding with existing commands):

- `/config set-play-command <word>` — e.g. `/config set-play-command jam` replaces `/play` with `/jam` in that server immediately.
- `/config get` — displays the server's current play command name alongside other settings.

*(Requires guild-level command registration, which is the default when `REGISTER_COMMANDS_ON_BOT` is not enabled.)*

### Audio Quality Tips

- **Raise your Discord voice channel bitrate**: Discord defaults voice channels to 64 kbps. Edit your music voice channel and raise **Bitrate** to **96 kbps** (free) or **128 / 256 / 384 kbps** (Server Boost Levels 1–3).
- **Keep volume at 100% (with ducking off)** to stay on `muse-mixed`'s zero-transcode Opus passthrough path for YouTube tracks. If you use `/volume` or voice ducking, the Opus encoder automatically matches your channel bitrate with FEC enabled.

### Playback display and controls

Muse keeps one shared player card for each listening session. While music plays,
it uses the classic display: album art, progress bar, requester, source, and
upcoming tracks. Queue count and duration appear only when songs are waiting;
page numbers appear only in the full queue view. Each `/play` or `/favorites use`
request gets a public "u betcha" receipt. Discord identifies the requester above
the command reply, so the receipt does not repeat their name or mention them.
Playlists get one receipt for the whole request. The newest receipt in the
session's text channel carries the player card and controls; older receipts keep
only their short confirmation. Requests in other channels leave the card in the
channel where the session started. Starting with v2.12.0, queue confirmations
are always public. The former `set-queue-add-response-hidden` setting has been
removed, and previously saved values no longer apply. Optional next-song
announcements remain separate and are off by default.

When the queue ends, the card becomes a listening history. It lists the songs
that actually started, in playback order, and marks skipped tracks. Repeat plays
appear separately. Songs removed before they played, and songs that could not
start, are not listed. The full history is visible in the channel without
clicking a button. Longer histories continue in additional messages only when
Discord's message limits require it.

Adding more music while Muse is still connected continues the same session and
returns the card to the classic player. The history stays saved for the next
recap. Stopping playback or disconnecting ends the session and leaves its recap
in the channel. History is saved in Muse's database and remains available after
a restart; music and the queue are not resumed automatically.

The timer updates every five seconds by default. Set
`PLAYING_MESSAGE_UPDATE_INTERVAL_SECONDS` in `.env` to a whole number of seconds
greater than zero, then restart Muse to change this. Volume and loop changes
update the card immediately, including while paused. Long titles, source labels,
and stream URLs are shortened for display when needed to fit Discord messages;
playback uses the full URL.

The card has labeled buttons. To control playback, you must be in the same voice
channel as Muse and be allowed to use the matching command in the card's text
channel. Being a listener does not grant extra permissions. You can change who
can use commands and where under **Server Settings > Integrations > Muse**.
Muse checks permissions each time you click a control. If it cannot check them,
it does not perform the action.

| Control | Command you need permission to use |
| --- | --- |
| Previous | `/unskip` |
| Next | `/next` |
| −10s | `/seek` |
| +10s | `/fseek` |
| Pause / Resume | `/pause` while playing; `/resume` while paused |
| Shuffle | `/shuffle` |

The −10s and +10s buttons move ten seconds within a song and do not work on
livestreams. Previous, seek, Pause / Resume, and Next form the first row; Queue
and Shuffle form the second. Use `/stop` to stop playback and disconnect Muse.
Recaps have no buttons, including while Muse stays connected with an empty queue.
The complete history remains visible.

Shuffling removes repeated songs from the upcoming queue, including songs
that are playing now or have already played. When you add a playlist with
shuffle enabled, Muse removes repeats within that playlist. Different chapters
of the same track stay separate.

YouTube playlist imports stop once they have enough playable tracks for
`/config set-playlist-limit`. Private and deleted entries do not count toward
that limit; each split chapter counts as one track. Video-detail requests are
limited to three at a time across imports and lookups. This reduces request
bursts, but your YouTube API project's daily quota still applies.

### Favorites

A favorite is a named search or track/playlist URL saved for this server. It
stores the input you would give `/play`, not audio or a copy of the current
queue. Anyone in the server who can use `/favorites use` can queue that saved
input again.

For example, create one with `/favorites create name:lofi query:lofi hip hop`,
then use `/favorites use name:lofi` to play it. Use `/favorites list` to see the
server's favorites and `/favorites remove name:lofi` to remove one you created.
The server owner can also remove other users' favorites.

Favorite names must contain 1–100 characters. `/favorites list` may shorten long
names and queries for display; the saved query is still used in full. Existing
names longer than 100 characters can still be entered manually with
`/favorites use` or `/favorites remove`.

### Leaving voice when the queue ends

`/config set-wait-after-queue-empties` takes a whole number of **seconds**.
For example, `delay:60` makes Muse wait 60 seconds after the queue ends before
leaving voice. Set `delay:0` to never leave because the queue is empty.
The separate `/config set-leave-if-no-listeners` setting can still make Muse
leave when everyone else leaves the channel.

Use `/help` in Discord for the command list and these usage examples. Its reply
is visible only to you.

### Cache

By default, Muse limits the total cache size to around 2 GB. If you want to change this, set the environment variable `CACHE_LIMIT`. For example, `CACHE_LIMIT=512MB` or `CACHE_LIMIT=10GB`.

### yt-dlp

Muse now uses `yt-dlp` to resolve playable YouTube media URLs. In Docker, the image already includes it. For direct Node.js installs, either put `yt-dlp` on your `PATH` or set `YT_DLP_PATH` in your environment file.

Muse logs `YT_DLP_VERSION` on startup. Set `YT_DLP_AUTO_UPDATE=true` to make Muse try to update the configured `yt-dlp` installation before connecting to Discord. This works best with the Docker image's bundled virtualenv, or when `YT_DLP_PATH` points at a virtualenv or standalone `yt-dlp` executable that Muse can update.

Age-restricted videos require cookies from an age-verified YouTube account. Export a YouTube-only Netscape cookie file using the [official yt-dlp guidance](https://github.com/yt-dlp/yt-dlp/wiki/Extractors#exporting-youtube-cookies), mount it outside `/data`, and set `YT_DLP_COOKIES_PATH` to its container path. Treat this file like a password. Muse copies it to a private per-extraction temporary file because yt-dlp updates the cookie jar while it runs, so the mounted source may remain read-only and concurrent guilds do not share a writable cookie file.

Current YouTube extraction also requires a supported JavaScript runtime. The Docker image includes the matching `yt-dlp-ejs` package and uses its bundled Node.js runtime. Direct installs should install `yt-dlp[default]` and provide Node.js 22 or newer.

The `ghcr.io/museofficial/muse:yt-dlp-latest` image is rebuilt on a schedule from the latest Muse release with the newest `yt-dlp` published to PyPI. Versioned refresh tags are also published as `:<muse-version>-yt-dlp-<yt-dlp-version>`.

### SponsorBlock

Muse can skip non-music segments at the beginning or end of a Youtube music video (Using [SponsorBlock](https://sponsor.ajay.app/)). It is disabled by default. If you want to enable it, set the environment variable `ENABLE_SPONSORBLOCK=true` or uncomment it in your .env.
Being a community project, the server may be down or overloaded. When it happen, Muse will skip requests to SponsorBlock for a few minutes. You can change the skip duration by setting the value of `SPONSORBLOCK_TIMEOUT`.

### Custom Bot Status

In the default state, Muse has the status "Online" and the text "Listening to Music".
The configured status and activity are restored when Discord reconnects.

You can change them with these environment variables:

- `BOT_STATUS`:
  - `online` (Online)
  - `idle` (Away)
  - `dnd` (Do not Disturb)

- `BOT_ACTIVITY_TYPE`:
  - `PLAYING` (Playing XYZ)
  - `LISTENING` (Listening to XYZ)
  - `WATCHING` (Watching XYZ)
  - `STREAMING` (Streaming XYZ)

- `BOT_ACTIVITY`: the text that follows the activity type

- `BOT_ACTIVITY_URL` If you use `STREAMING` you MUST set this variable, otherwise it will not work! Here you write a regular YouTube or Twitch Stream URL.

#### Examples

**Muse is watching a movie and is DND**:
- `BOT_STATUS=dnd`
- `BOT_ACTIVITY_TYPE=WATCHING`
- `BOT_ACTIVITY=a movie`

**Muse is streaming Monstercat**:
- `BOT_STATUS=online`
- `BOT_ACTIVITY_TYPE=STREAMING`
- `BOT_ACTIVITY_URL=https://www.twitch.tv/monstercat`
- `BOT_ACTIVITY=Monstercat`

### Bot-wide commands

If you have Muse running in a lot of guilds (10+) you may want to switch to registering commands bot-wide rather than for each guild. (The downside to this is that command updates can take up to an hour to propagate.) To do this, set the environment variable `REGISTER_COMMANDS_ON_BOT` to `true`.

### Automatically turn down volume when people speak

You can configure the bot to automatically turn down the volume when people are speaking in the channel using the following commands:

- `/config set-reduce-vol-when-voice true` - Enable automatic volume reduction
- `/config set-reduce-vol-when-voice false` - Disable automatic volume reduction
- `/config set-reduce-vol-when-voice-target <volume>` - Set the target volume percentage when people speak (0-100, default is 20)

### Troubleshooting voice connection timeouts

Muse retries a stalled initial voice handshake up to three times, waiting up to 20 seconds per attempt. Requests are added to the queue only after the connection is ready; a failed join leaves the existing queue intact. A later successful request can still resume songs that were already queued intentionally.

The failure message includes the last voice and network states. `OpeningWs` means the secure connection to the voice server did not open; check outbound TCP access to the **port supplied by Discord**, which is not necessarily 443. `UdpHandshaking` means the voice server was reached but UDP discovery did not finish; check outbound UDP and return traffic through the firewall/NAT. Discord describes both steps in its [voice connection documentation](https://docs.discord.com/developers/topics/voice-connections).

Keep voice tokens, session IDs, encryption keys, and full protocol/debug payloads out of logs and bug reports. The network-state diagnostic reports only a state name.
