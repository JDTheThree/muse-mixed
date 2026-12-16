export const DASHBOARD_CLIENT_SCRIPT = `
(() => {
  const SELECTED_GUILD_KEY = 'muse_selected_guild_id';

  const els = {
    loginView: document.getElementById('login-view'),
    loginError: document.getElementById('login-error'),
    appView: document.getElementById('app-view'),
    noGuildsView: document.getElementById('no-guilds-view'),
    dashboardMain: document.getElementById('dashboard-main'),
    guildSelect: document.getElementById('guild-select'),
    userAvatar: document.getElementById('user-avatar'),
    userName: document.getElementById('user-name'),
    logoutBtn: document.getElementById('logout-btn'),
    liveDot: document.getElementById('live-dot'),
    liveText: document.getElementById('live-text'),
    voiceSummary: document.getElementById('voice-summary'),
    playCommandHint: document.getElementById('play-command-hint'),
    playForm: document.getElementById('play-form'),
    playQuery: document.getElementById('play-query'),
    playImmediate: document.getElementById('play-immediate'),
    playShuffle: document.getElementById('play-shuffle'),
    playSubmit: document.getElementById('play-submit'),
    artworkContainer: document.getElementById('artwork-container'),
    statusBadge: document.getElementById('status-badge'),
    trackTitle: document.getElementById('track-title'),
    trackArtist: document.getElementById('track-artist'),
    elapsedTime: document.getElementById('elapsed-time'),
    totalTime: document.getElementById('total-time'),
    progressFill: document.getElementById('progress-fill'),
    togglePlayBtn: document.getElementById('toggle-play-btn'),
    skipBtn: document.getElementById('skip-btn'),
    clearBtn: document.getElementById('clear-btn'),
    queueSummary: document.getElementById('queue-summary'),
    queueList: document.getElementById('queue-list'),
    queueEmpty: document.getElementById('queue-empty'),
    toast: document.getElementById('toast'),
  };

  let csrfToken = '';
  let guilds = [];
  let selectedGuildId = null;
  let currentState = null;
  let eventSource = null;
  let toastTimer = null;
  let pendingAction = false;

  const formatTime = seconds => {
    const total = Math.max(0, Math.floor(seconds || 0));
    const hrs = Math.floor(total / 3600);
    const mins = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    const mm = hrs > 0 ? String(mins).padStart(2, '0') : String(mins);
    const ss = String(secs).padStart(2, '0');
    return hrs > 0 ? hrs + ':' + mm + ':' + ss : mm + ':' + ss;
  };

  const isSafeHttpUrl = value => {
    if (!value) {
      return false;
    }
    try {
      const parsed = new URL(value);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
      return false;
    }
  };

  const showToast = (message, kind = 'info') => {
    clearTimeout(toastTimer);
    els.toast.textContent = message;
    els.toast.className = 'toast ' + kind;
    els.toast.classList.remove('hidden');
    toastTimer = setTimeout(() => {
      els.toast.classList.add('hidden');
    }, 3500);
  };

  const setLiveStatus = connected => {
    els.liveDot.classList.toggle('connected', connected);
    els.liveText.textContent = connected ? 'Live' : 'Reconnecting…';
  };

  const apiPost = async (path, body) => {
    const response = await fetch(path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': csrfToken,
      },
      body: body ? JSON.stringify(body) : '{}',
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (response.status === 401) {
        showLoginView('Session expired. Please sign in again.');
      }
      throw new Error(data.error || 'Request failed (' + response.status + ')');
    }

    return data;
  };

  const renderArtwork = track => {
    els.artworkContainer.replaceChildren();
    if (track && isSafeHttpUrl(track.thumbnailUrl)) {
      const img = document.createElement('img');
      img.className = 'artwork';
      img.src = track.thumbnailUrl;
      img.alt = track.title;
      els.artworkContainer.appendChild(img);
      return;
    }

    const placeholder = document.createElement('div');
    placeholder.className = 'artwork';
    placeholder.textContent = '🎧';
    els.artworkContainer.appendChild(placeholder);
  };

  const getInterpolatedPosition = state => {
    if (!state || !state.currentTrack) {
      return 0;
    }
    if (state.status !== 'playing' || state.currentTrack.isLive) {
      return state.positionSeconds;
    }
    const elapsedSinceSync = Math.max(0, Math.floor((Date.now() - state.updatedAt) / 1000));
    return Math.min(state.currentTrack.length || state.positionSeconds + elapsedSinceSync, state.positionSeconds + elapsedSinceSync);
  };

  const renderProgress = () => {
    if (!currentState || !currentState.currentTrack) {
      els.elapsedTime.textContent = '0:00';
      els.totalTime.textContent = '0:00';
      els.progressFill.style.width = '0%';
      return;
    }

    const track = currentState.currentTrack;
    if (track.isLive) {
      els.elapsedTime.textContent = 'LIVE';
      els.totalTime.textContent = 'LIVE';
      els.progressFill.style.width = '100%';
      return;
    }

    const pos = getInterpolatedPosition(currentState);
    const len = Math.max(0, track.length || 0);
    els.elapsedTime.textContent = formatTime(pos);
    els.totalTime.textContent = formatTime(len);
    const pct = len > 0 ? Math.min(100, Math.max(0, (pos / len) * 100)) : 0;
    els.progressFill.style.width = pct.toFixed(1) + '%';
  };

  const renderState = state => {
    currentState = state;
    const inVoice = Boolean(state.userVoiceChannel);
    const track = state.currentTrack;

    els.voiceSummary.replaceChildren();
    if (state.connectedVoiceChannel) {
      const botSpan = document.createElement('span');
      botSpan.textContent = 'Bot in ';
      const botStrong = document.createElement('strong');
      botStrong.textContent = '#' + state.connectedVoiceChannel.name;
      botSpan.appendChild(botStrong);
      els.voiceSummary.appendChild(botSpan);
    } else {
      const idleSpan = document.createElement('span');
      idleSpan.textContent = 'Bot is not in a voice channel yet';
      els.voiceSummary.appendChild(idleSpan);
    }

    const sep = document.createElement('span');
    sep.textContent = ' · ';
    els.voiceSummary.appendChild(sep);

    if (inVoice) {
      const userSpan = document.createElement('span');
      userSpan.textContent = 'You are in ';
      const userStrong = document.createElement('strong');
      userStrong.textContent = '#' + state.userVoiceChannel.name;
      userSpan.appendChild(userStrong);
      els.voiceSummary.appendChild(userSpan);
    } else {
      const warn = document.createElement('span');
      warn.className = 'voice-warning';
      warn.textContent = 'Join a voice channel in this server to control playback';
      els.voiceSummary.appendChild(warn);
    }

    els.playCommandHint.textContent = 'Discord command: /' + (state.playCommandName || 'play');

    els.statusBadge.textContent = state.status;
    els.statusBadge.className = 'status-badge ' + state.status;

    renderArtwork(track);
    els.trackTitle.replaceChildren();
    if (track) {
      if (isSafeHttpUrl(track.linkUrl)) {
        const link = document.createElement('a');
        link.href = track.linkUrl;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = track.title;
        els.trackTitle.appendChild(link);
      } else {
        els.trackTitle.textContent = track.title;
      }
      els.trackArtist.textContent = track.artist || 'Unknown artist';
    } else {
      els.trackTitle.textContent = 'Nothing playing';
      els.trackArtist.textContent = 'Paste a Spotify, YouTube, or SoundCloud link above to start.';
    }

    renderProgress();

    const controlsDisabled = pendingAction || !inVoice;
    els.playSubmit.disabled = controlsDisabled;

    if (state.status === 'playing') {
      els.togglePlayBtn.textContent = '⏸ Pause';
      els.togglePlayBtn.disabled = controlsDisabled;
    } else {
      els.togglePlayBtn.textContent = '▶ Play';
      els.togglePlayBtn.disabled = controlsDisabled || !track;
    }

    els.skipBtn.disabled = controlsDisabled || !track;
    els.clearBtn.textContent = state.queue.length > 0
      ? '🗑 Clear Queue (' + state.queue.length + ')'
      : '🗑 Clear Queue';
    els.clearBtn.disabled = controlsDisabled || state.queue.length === 0;

    const totalQueueSeconds = state.queue.reduce((sum, item) => sum + (item.isLive ? 0 : (item.length || 0)), 0);
    els.queueSummary.textContent = state.queue.length === 0
      ? 'Empty'
      : state.queue.length + (state.queue.length === 1 ? ' track' : ' tracks') + ' · ' + formatTime(totalQueueSeconds);

    els.queueList.replaceChildren();
    els.queueEmpty.classList.toggle('hidden', state.queue.length > 0);

    state.queue.forEach((item, index) => {
      const li = document.createElement('li');
      li.className = 'queue-item';

      const idx = document.createElement('span');
      idx.className = 'queue-index';
      idx.textContent = String(index + 1);
      li.appendChild(idx);

      if (isSafeHttpUrl(item.thumbnailUrl)) {
        const thumb = document.createElement('img');
        thumb.className = 'queue-thumb';
        thumb.src = item.thumbnailUrl;
        thumb.alt = '';
        li.appendChild(thumb);
      }

      const info = document.createElement('div');
      info.className = 'queue-info';

      if (isSafeHttpUrl(item.linkUrl)) {
        const titleLink = document.createElement('a');
        titleLink.className = 'queue-title';
        titleLink.href = item.linkUrl;
        titleLink.target = '_blank';
        titleLink.rel = 'noopener noreferrer';
        titleLink.textContent = item.title;
        info.appendChild(titleLink);
      } else {
        const titleSpan = document.createElement('span');
        titleSpan.className = 'queue-title';
        titleSpan.textContent = item.title;
        info.appendChild(titleSpan);
      }

      const sub = document.createElement('div');
      sub.className = 'queue-sub';
      sub.textContent = item.playlistTitle
        ? item.artist + ' · ' + item.playlistTitle
        : item.artist;
      info.appendChild(sub);
      li.appendChild(info);

      const dur = document.createElement('span');
      dur.className = 'queue-duration';
      dur.textContent = item.isLive ? 'LIVE' : formatTime(item.length);
      li.appendChild(dur);

      els.queueList.appendChild(li);
    });
  };

  const disconnectEvents = () => {
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
  };

  const subscribeToGuild = guildId => {
    disconnectEvents();
    selectedGuildId = guildId;
    localStorage.setItem(SELECTED_GUILD_KEY, guildId);
    setLiveStatus(false);

    eventSource = new EventSource('/api/guilds/' + encodeURIComponent(guildId) + '/events');
    eventSource.addEventListener('state', event => {
      setLiveStatus(true);
      try {
        renderState(JSON.parse(event.data));
      } catch {}
    });
    eventSource.onerror = () => {
      setLiveStatus(false);
    };
  };

  const showLoginView = errorMessage => {
    disconnectEvents();
    els.appView.classList.add('hidden');
    els.loginView.classList.remove('hidden');
    if (errorMessage) {
      els.loginError.textContent = errorMessage;
      els.loginError.classList.remove('hidden');
    } else {
      els.loginError.classList.add('hidden');
    }
  };

  const runAction = async (fn, successMessage) => {
    if (!selectedGuildId || pendingAction) {
      return;
    }
    pendingAction = true;
    if (currentState) {
      renderState(currentState);
    }

    try {
      const data = await fn();
      if (data && data.state) {
        renderState(data.state);
      }
      if (successMessage) {
        showToast(successMessage, 'success');
      }
    } catch (error) {
      showToast(error.message || 'Action failed', 'error');
    } finally {
      pendingAction = false;
      if (currentState) {
        renderState(currentState);
      }
    }
  };

  els.guildSelect.addEventListener('change', () => {
    if (els.guildSelect.value) {
      subscribeToGuild(els.guildSelect.value);
    }
  });

  els.logoutBtn.addEventListener('click', async () => {
    try {
      await apiPost('/auth/logout');
    } catch {}
    showLoginView();
  });

  els.playForm.addEventListener('submit', async event => {
    event.preventDefault();
    const query = els.playQuery.value.trim();
    if (!query || !selectedGuildId) {
      return;
    }

    await runAction(async () => {
      const data = await apiPost('/api/guilds/' + encodeURIComponent(selectedGuildId) + '/play', {
        query,
        immediate: els.playImmediate.checked,
        shuffle: els.playShuffle.checked,
      });
      els.playQuery.value = '';
      const count = data.result ? data.result.addedCount : 1;
      const title = data.result ? data.result.firstSongTitle : 'Track';
      showToast(count === 1 ? 'Added "' + title + '"' : 'Added ' + count + ' tracks starting with "' + title + '"', 'success');
      return data;
    });
  });

  els.togglePlayBtn.addEventListener('click', () => {
    if (!currentState) {
      return;
    }
    const action = currentState.status === 'playing' ? 'pause' : 'resume';
    void runAction(
      () => apiPost('/api/guilds/' + encodeURIComponent(selectedGuildId) + '/' + action),
      action === 'pause' ? 'Paused playback' : 'Resumed playback',
    );
  });

  els.skipBtn.addEventListener('click', () => {
    void runAction(
      () => apiPost('/api/guilds/' + encodeURIComponent(selectedGuildId) + '/skip'),
      'Skipped track',
    );
  });

  els.clearBtn.addEventListener('click', () => {
    void runAction(
      () => apiPost('/api/guilds/' + encodeURIComponent(selectedGuildId) + '/clear'),
      'Cleared upcoming queue',
    );
  });

  setInterval(renderProgress, 1000);

  const boot = async () => {
    const params = new URLSearchParams(window.location.search);
    const authError = params.get('auth_error');
    if (authError) {
      window.history.replaceState({}, '', '/');
    }

    try {
      const response = await fetch('/api/me');
      if (response.status === 401) {
        showLoginView(authError ? 'Discord sign-in failed. Please try again.' : '');
        return;
      }

      const data = await response.json();
      csrfToken = data.csrfToken;
      guilds = data.guilds || [];

      els.userName.textContent = data.user.displayName || data.user.username;
      if (isSafeHttpUrl(data.user.avatarUrl)) {
        els.userAvatar.src = data.user.avatarUrl;
        els.userAvatar.classList.remove('hidden');
      } else {
        els.userAvatar.classList.add('hidden');
      }

      els.loginView.classList.add('hidden');
      els.appView.classList.remove('hidden');

      if (guilds.length === 0) {
        els.noGuildsView.classList.remove('hidden');
        els.dashboardMain.classList.add('hidden');
        return;
      }

      els.noGuildsView.classList.add('hidden');
      els.dashboardMain.classList.remove('hidden');

      els.guildSelect.replaceChildren();
      for (const guild of guilds) {
        const option = document.createElement('option');
        option.value = guild.id;
        option.textContent = guild.status === 'playing' ? '▶ ' + guild.name : guild.name;
        els.guildSelect.appendChild(option);
      }

      const savedGuildId = localStorage.getItem(SELECTED_GUILD_KEY);
      const initialGuild = guilds.find(g => g.id === savedGuildId) || guilds[0];
      els.guildSelect.value = initialGuild.id;
      subscribeToGuild(initialGuild.id);
    } catch {
      showLoginView('Could not connect to Muse server.');
    }
  };

  void boot();
})();
`;
