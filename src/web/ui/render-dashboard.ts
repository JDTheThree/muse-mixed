export const renderDashboardHtml = (): string => `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>muse-mixed — Music Dashboard</title>
  <link rel="stylesheet" href="/app.css">
</head>
<body>
  <section id="login-view" class="login-shell hidden">
    <div class="login-card">
      <div class="brand-mark">🎧</div>
      <h1>muse-mixed</h1>
      <p class="login-subtitle">Self-hosted Discord music bot with a live browser dashboard, studio-quality audio, and credential-free Spotify playback.</p>
      <ul class="intro-features">
        <li>
          <span class="intro-icon">🎛️</span>
          <div>
            <strong>Live Browser Controls</strong>
            <span>Queue songs &amp; playlists, play/pause, skip, clear queue, and switch between shared servers in real time.</span>
          </div>
        </li>
        <li>
          <span class="intro-icon">🎵</span>
          <div>
            <strong>Spotify Links → Studio Audio</strong>
            <span>Paste Spotify tracks, albums, or playlists — matched directly to official YouTube Music audio without Spotify API keys.</span>
          </div>
        </li>
        <li>
          <span class="intro-icon">⚡</span>
          <div>
            <strong>Fast Start &amp; Opus Passthrough</strong>
            <span>Zero-transcode Opus passthrough, local SQLite link caching, and fast startup with parallel voice joins.</span>
          </div>
        </li>
        <li>
          <span class="intro-icon">✏️</span>
          <div>
            <strong>Custom <code>/play</code> Per Server</strong>
            <span>Admins can rename <code>/play</code> per Discord server anytime via <code>/config set-play-command</code>.</span>
          </div>
        </li>
      </ul>
      <div id="login-error" class="banner error hidden"></div>
      <a href="/auth/login" class="btn btn-primary" style="width: 100%;">Sign in with Discord</a>
      <p class="login-footnote">Join a voice channel in any shared server to control playback.</p>
    </div>
  </section>

  <main id="app-view" class="container hidden">
    <header class="topbar">
      <div class="topbar-left">
        <div class="brand">🎧 muse-mixed</div>
        <select id="guild-select" class="guild-select" aria-label="Select Discord server"></select>
      </div>
      <div class="topbar-right">
        <span class="live-pill">
          <span id="live-dot" class="live-dot"></span>
          <span id="live-text">Connecting…</span>
        </span>
        <div class="user-chip">
          <img id="user-avatar" class="user-avatar hidden" alt="">
          <span id="user-name"></span>
        </div>
        <button id="logout-btn" class="btn btn-sm" type="button">Log out</button>
      </div>
    </header>

    <section id="no-guilds-view" class="card empty-state hidden">
      No shared servers found. Invite the bot to a Discord server you're in, then refresh this page.
    </section>

    <div id="dashboard-main">
      <section class="card voice-bar">
        <div id="voice-summary">Loading server state…</div>
        <div id="play-command-hint"></div>
      </section>

      <section class="card">
        <form id="play-form" class="play-form">
          <div class="play-input-row">
            <input
              id="play-query"
              class="play-input"
              type="text"
              placeholder="Paste a Spotify, YouTube, or SoundCloud link — or search keywords…"
              autocomplete="off"
              required
            >
            <button id="play-submit" class="btn btn-primary" type="submit">＋ Add &amp; Play</button>
          </div>
          <div class="play-options">
            <label><input id="play-immediate" type="checkbox"> Play next (front of queue)</label>
            <label><input id="play-shuffle" type="checkbox"> Shuffle playlist</label>
          </div>
        </form>
      </section>

      <section class="card">
        <div class="now-playing">
          <div id="artwork-container"></div>
          <div class="track-meta">
            <div class="status-row">
              <span id="status-badge" class="status-badge">idle</span>
            </div>
            <h2 id="track-title" class="track-title">Nothing playing</h2>
            <p id="track-artist" class="track-artist">Paste a link or search above to get started.</p>
            <div class="progress-wrap">
              <span id="elapsed-time">0:00</span>
              <div class="progress-track">
                <div id="progress-fill" class="progress-fill"></div>
              </div>
              <span id="total-time">0:00</span>
            </div>
          </div>
        </div>

        <div class="controls">
          <button id="toggle-play-btn" class="btn btn-primary" type="button" disabled>▶ Play</button>
          <button id="skip-btn" class="btn" type="button" disabled>⏭ Skip</button>
          <button id="clear-btn" class="btn btn-danger" type="button" disabled>🗑 Clear Queue</button>
        </div>
      </section>

      <section class="card">
        <div class="queue-header">
          <h2>Up Next</h2>
          <span id="queue-summary" class="queue-summary">Empty</span>
        </div>
        <div id="queue-empty" class="empty-state">Queue is empty.</div>
        <ol id="queue-list" class="queue-list"></ol>
      </section>
    </div>
  </main>

  <div id="toast" class="toast hidden" role="status" aria-live="polite"></div>
  <script src="/app.js"></script>
</body>
</html>
`;
