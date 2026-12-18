// ==UserScript==
// @name         学在浙大视频防暂停 & 自动连播助手
// @namespace    https://github.com/Sueiran/zju-courses-helper
// @version      1.1.0
// @description  阻止学在浙大（courses.zju.edu.cn）视频在切出窗口时自动暂停，播完自动切换下一个视频并记住上次选择的倍速。
// @homepageURL  https://github.com/Sueiran/zju-courses-helper
// @downloadURL  https://raw.githubusercontent.com/Sueiran/zju-courses-helper/main/zju-video-helper.user.js
// @updateURL    https://raw.githubusercontent.com/Sueiran/zju-courses-helper/main/zju-video-helper.user.js
// @match        https://courses.zju.edu.cn/course/*/learning-activity*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  if (window.__ZJU_VIDEO_HELPER_INSTALLED__) {
    console.log('[ZJU Video Helper] Already initialized.');
    return;
  }
  window.__ZJU_VIDEO_HELPER_INSTALLED__ = true;

  const LOG_PREFIX = '[ZJU Video Helper]';
  const PLAYBACK_RATE_STORAGE_KEY = 'zju_video_helper_playback_rate';
  const NEXT_VIDEO_DELAY_MS = 2500; // Wait for async /api/course/activities-read/<id> after ended
  const AUTOPLAY_INITIAL_DELAY_MS = 1000; // Wait for WgVideoPlayer loadedmetadata seek & enableTrack init
  const AUTOPLAY_RETRY_INTERVAL_MS = 1000;
  const AUTOPLAY_MAX_RETRIES = 12;

  // =========================================================================
  // 1. Prevent auto-pause when window loses focus (blur)
  //    In courses.zju.edu.cn (static/2276.b40eccf8.js & 41584-57b93e9c.js),
  //    when pause_when_leaving_window is enabled, the controller attaches:
  //      window.addEventListener("blur", () => { t.player && t.player.pause() })
  // =========================================================================
  const origAddEventListener = EventTarget.prototype.addEventListener;

  EventTarget.prototype.addEventListener = function (type, listener, options) {
    if (this === window && type === 'blur' && typeof listener === 'function') {
      try {
        const fnSrc = Function.prototype.toString.call(listener);
        if (fnSrc.includes('.pause(')) {
          console.log(LOG_PREFIX, 'Blocked window blur auto-pause listener.');
          return;
        }
      } catch (_) {
        // Fallback capture-phase guard below still intercepts window blur.
      }
    }
    return origAddEventListener.call(this, type, listener, options);
  };

  // Capture-phase guard (also blocks listeners attached before script injection)
  origAddEventListener.call(
    window,
    'blur',
    (event) => {
      if (event.target === window) {
        event.stopImmediatePropagation();
      }
    },
    true
  );

  // =========================================================================
  // 2. Persist & restore playback rate across videos and page reloads
  //    WgVideoPlayer's inner MultiPlayer exposes `playbackRate(rate)` which
  //    updates both Video.js <video> and the Vue "倍速" UI button/menu.
  // =========================================================================
  const restoredRateVideos = new WeakSet();
  const cancelledRateRestoreVideos = new WeakSet();
  const applyingRateUntil = new WeakMap();

  function loadSavedPlaybackRate() {
    try {
      const raw = localStorage.getItem(PLAYBACK_RATE_STORAGE_KEY);
      if (!raw) return null;
      const val = Number.parseFloat(raw);
      if (!Number.isFinite(val) || val < 0.25 || val > 4) return null;
      return Math.round(val * 100) / 100;
    } catch (_) {
      return null;
    }
  }

  function savePlaybackRate(rate) {
    if (!Number.isFinite(rate) || rate < 0.25 || rate > 4) return;
    const normalized = Math.round(rate * 100) / 100;
    try {
      const prev = loadSavedPlaybackRate();
      if (prev !== null && Math.abs(prev - normalized) < 0.001) return;
      localStorage.setItem(PLAYBACK_RATE_STORAGE_KEY, String(normalized));
      console.log(LOG_PREFIX, `Saved playback rate: ${normalized}x`);
    } catch (_) {
      // Ignore storage errors (e.g. private browsing restrictions)
    }
  }

  function findInnerPlayer(video) {
    if (!window.angular || typeof window.angular.element !== 'function') return null;

    const candidates = [
      document.querySelector('#wg-video-player-online-video'),
      document.querySelector('[wg-video-player]'),
      video && video.closest ? video.closest('[wg-video-player]') : null,
      video,
    ];

    for (const el of candidates) {
      if (!el) continue;
      try {
        const ngEl = window.angular.element(el);
        const scopes = [];
        if (typeof ngEl.scope === 'function') {
          const s = ngEl.scope();
          if (s) scopes.push(s);
        }
        if (typeof ngEl.isolateScope === 'function') {
          const iso = ngEl.isolateScope();
          if (iso) scopes.push(iso);
        }
        for (let scope of scopes) {
          let depth = 0;
          while (scope && depth < 8) {
            const inner = scope.player && scope.player._innerPlayer;
            if (
              inner &&
              typeof inner.playbackRate === 'function' &&
              (!video || !inner.el || inner.el.contains(video))
            ) {
              return inner;
            }
            scope = scope.$parent;
            depth += 1;
          }
        }
      } catch (_) {
        // Ignore scope access issues
      }
    }
    return null;
  }

  function applySavedPlaybackRate(video) {
    const initialSaved = loadSavedPlaybackRate();
    if (initialSaved === null || Math.abs(initialSaved - 1) < 0.001) {
      restoredRateVideos.add(video);
      return;
    }

    let attempts = 0;
    const maxAttempts = 15; // Up to ~7.5s for async WgVideoPlayer playerReady
    let retryTimer = null;
    let syncedViaPlayer = false;

    function clearRetryTimer() {
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    }

    function applyOnce() {
      clearRetryTimer();
      if (syncedViaPlayer || cancelledRateRestoreVideos.has(video) || !document.contains(video)) {
        return;
      }

      const targetRate = loadSavedPlaybackRate();
      if (targetRate === null) {
        restoredRateVideos.add(video);
        return;
      }

      const innerPlayer = findInnerPlayer(video);
      applyingRateUntil.set(video, Date.now() + 300);

      if (innerPlayer) {
        try {
          innerPlayer.playbackRate(targetRate);
          syncedViaPlayer = true;
          restoredRateVideos.add(video);
          console.log(LOG_PREFIX, `Restored playback rate: ${targetRate}x`);
          return;
        } catch (err) {
          console.warn(LOG_PREFIX, 'innerPlayer.playbackRate() failed, falling back:', err);
        }
      }

      // Immediate fallback on <video> while waiting for WgVideoPlayer playerReady
      if (Math.abs(video.playbackRate - targetRate) >= 0.01) {
        video.playbackRate = targetRate;
      }

      attempts += 1;
      if (attempts < maxAttempts) {
        retryTimer = setTimeout(applyOnce, 500);
      } else {
        restoredRateVideos.add(video);
        console.log(LOG_PREFIX, `Restored playback rate on <video>: ${targetRate}x`);
      }
    }

    if (video.readyState >= 1) {
      applyOnce();
    } else {
      video.addEventListener('loadedmetadata', applyOnce, { once: true });
      retryTimer = setTimeout(applyOnce, 500);
    }

    // Guard once on first play in case player initialization finishes around play start
    video.addEventListener(
      'play',
      () => {
        if (cancelledRateRestoreVideos.has(video)) return;
        const targetRate = loadSavedPlaybackRate();
        if (targetRate === null) return;
        if (!syncedViaPlayer || Math.abs(video.playbackRate - targetRate) >= 0.01) {
          applyingRateUntil.set(video, Date.now() + 300);
          const innerPlayer = findInnerPlayer(video);
          if (innerPlayer) {
            try {
              innerPlayer.playbackRate(targetRate);
              syncedViaPlayer = true;
              restoredRateVideos.add(video);
              return;
            } catch (_) {
              // Fall through to direct <video> fallback
            }
          }
          video.playbackRate = targetRate;
        }
      },
      { once: true }
    );
  }

  // Capture clicks on WgVideoPlayer's "倍速" menu items so manual choices save immediately
  document.addEventListener(
    'click',
    (event) => {
      const target = event.target;
      if (!target || typeof target.closest !== 'function') return;
      const menu = target.closest('.mvp-control-collapse-menu');
      if (!menu) return;

      let item = target;
      while (item && item.parentElement !== menu) {
        item = item.parentElement;
      }
      if (!item || !item.textContent) return;

      const match = item.textContent.trim().match(/^(\d+(?:\.\d+)?)x$/i);
      if (!match) return;

      const chosenRate = Number.parseFloat(match[1]);
      if (!Number.isFinite(chosenRate)) return;

      const currentVideo = document.querySelector('video');
      if (currentVideo) {
        cancelledRateRestoreVideos.add(currentVideo);
        restoredRateVideos.add(currentVideo);
      }
      savePlaybackRate(chosenRate);
    },
    true
  );

  // =========================================================================
  // 3. Auto-advance to next video on `ended` & auto-play after SPA switch
  // =========================================================================
  const attachedVideos = new WeakSet();
  let isSwitching = false;
  let pendingAutoPlay = false;
  let lastEndedVideo = null;
  let lastEndedHash = '';
  let autoPlayTargetVideo = null;
  let autoPlayTargetHash = '';
  let autoPlayTimer = null;
  let switchTimer = null;

  function clearAutoPlayTimer() {
    if (autoPlayTimer !== null) {
      clearTimeout(autoPlayTimer);
      autoPlayTimer = null;
    }
  }

  function findNextButton() {
    const exact = document.querySelector(
      '.fullscreen-right-footer button[ng-click="changeActivity(nextActivity)"]'
    );
    if (exact) return exact;

    const buttons = document.querySelectorAll('.fullscreen-right-footer button, button');
    for (const btn of buttons) {
      if (btn.textContent && btn.textContent.trim().startsWith('下一个')) {
        return btn;
      }
    }
    return null;
  }

  function findPlayButton() {
    return (
      document.querySelector('button.mvp-toggle-play[aria-label="播放"]') ||
      document.querySelector('button.mvp-toggle-play[aria-label*="Play" i]')
    );
  }

  function startPlaybackForNewVideo(video) {
    if (!video || !pendingAutoPlay) return;
    if (autoPlayTargetVideo === video && autoPlayTargetHash === location.hash) return;

    autoPlayTargetVideo = video;
    autoPlayTargetHash = location.hash;
    clearAutoPlayTimer();

    let attempts = 0;
    const expectedHash = location.hash;

    const onPlayStarted = () => {
      if (autoPlayTargetVideo === video) {
        pendingAutoPlay = false;
        autoPlayTargetVideo = null;
        clearAutoPlayTimer();
        console.log(LOG_PREFIX, 'Next video playback started.');
      }
    };
    video.addEventListener('play', onPlayStarted, { once: true });

    function tryPlay() {
      if (!pendingAutoPlay || !document.contains(video) || location.hash !== expectedHash) {
        clearAutoPlayTimer();
        return;
      }
      if (!video.paused && !video.ended) {
        onPlayStarted();
        return;
      }

      attempts += 1;
      const playBtn = findPlayButton();
      if (playBtn) {
        playBtn.click();
      } else if (video.readyState >= 1) {
        video.play().catch((err) => {
          console.warn(LOG_PREFIX, 'video.play() rejected:', err && err.message ? err.message : err);
        });
      }

      autoPlayTimer = setTimeout(() => {
        if (!pendingAutoPlay || !document.contains(video) || location.hash !== expectedHash) return;
        if (!video.paused && !video.ended) {
          onPlayStarted();
          return;
        }
        if (attempts < AUTOPLAY_MAX_RETRIES) {
          tryPlay();
        } else {
          pendingAutoPlay = false;
          autoPlayTargetVideo = null;
          console.warn(LOG_PREFIX, 'Auto-play retries exhausted; check browser autoplay/sound permission.');
        }
      }, AUTOPLAY_RETRY_INTERVAL_MS);
    }

    const scheduleTry = () => {
      clearAutoPlayTimer();
      autoPlayTimer = setTimeout(tryPlay, AUTOPLAY_INITIAL_DELAY_MS);
    };

    if (video.readyState >= 1) {
      scheduleTry();
    } else {
      video.addEventListener('loadedmetadata', scheduleTry, { once: true });
      autoPlayTimer = setTimeout(tryPlay, AUTOPLAY_INITIAL_DELAY_MS + 1500);
    }
  }

  function handleVideoEnded(video) {
    if (isSwitching) return;
    if (!video.duration || Number.isNaN(video.duration)) return;

    const endedHash = location.hash;
    isSwitching = true;
    lastEndedVideo = video;
    lastEndedHash = endedHash;
    console.log(LOG_PREFIX, `Video ended (${endedHash}). Waiting ${NEXT_VIDEO_DELAY_MS}ms for progress sync...`);

    if (switchTimer !== null) clearTimeout(switchTimer);
    switchTimer = setTimeout(() => {
      switchTimer = null;

      if (location.hash !== endedHash) {
        isSwitching = false;
        return;
      }
      if (document.contains(video) && !video.ended && !video.paused) {
        isSwitching = false;
        return;
      }

      const nextBtn = findNextButton();
      if (!nextBtn) {
        isSwitching = false;
        pendingAutoPlay = false;
        console.log(LOG_PREFIX, 'Reached the last activity (no "下一个" button).');
        return;
      }

      pendingAutoPlay = true;
      autoPlayTargetVideo = null;
      console.log(LOG_PREFIX, 'Clicking "下一个" to switch to next video...');
      nextBtn.click();

      // Safety unlock in case navigation is blocked or does not change hash
      setTimeout(() => {
        if (location.hash === endedHash) {
          isSwitching = false;
        }
      }, 8000);
    }, NEXT_VIDEO_DELAY_MS);
  }

  function attachVideo(video) {
    if (!video || attachedVideos.has(video)) return;
    attachedVideos.add(video);

    video.addEventListener('ended', () => handleVideoEnded(video));

    video.addEventListener('ratechange', () => {
      const guardUntil = applyingRateUntil.get(video) || 0;
      if (Date.now() < guardUntil) return;
      if (!restoredRateVideos.has(video)) return;
      savePlaybackRate(video.playbackRate);
    });

    applySavedPlaybackRate(video);

    if (pendingAutoPlay && video !== lastEndedVideo) {
      isSwitching = false;
      startPlaybackForNewVideo(video);
    }
  }

  function scanForVideos() {
    const videos = document.querySelectorAll('video');
    for (const video of videos) {
      attachVideo(video);
    }
  }

  window.addEventListener('hashchange', () => {
    if (location.hash !== lastEndedHash) {
      isSwitching = false;
    }
    if (pendingAutoPlay) {
      setTimeout(() => {
        const video = document.querySelector('video');
        if (video && pendingAutoPlay) {
          startPlaybackForNewVideo(video);
        }
      }, 500);
    }
    scanForVideos();
  });

  function startObserver() {
    scanForVideos();
    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (node.nodeType !== Node.ELEMENT_NODE) continue;
          if (node.tagName === 'VIDEO') {
            attachVideo(node);
          } else if (node.querySelectorAll) {
            const nested = node.querySelectorAll('video');
            for (const v of nested) attachVideo(v);
          }
        }
      }
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }

  if (document.documentElement) {
    startObserver();
  } else {
    document.addEventListener('DOMContentLoaded', startObserver, { once: true });
  }

  console.log(LOG_PREFIX, 'Initialized (v1.1.0).');
})();
