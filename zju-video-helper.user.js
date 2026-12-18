// ==UserScript==
// @name         学在浙大视频防暂停 & 自动连播助手
// @namespace    https://github.com/Sueiran/zju-courses-helper
// @version      1.2.0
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
  //    - Saves rate immediately when user clicks an item in the "倍速" menu
  //    - Never lets browser/Video.js source-load resets to 1.0x overwrite saved rate
  //    - Restores via defaultPlaybackRate + Video.js + MultiPlayer.playbackRate()
  //      with a UI hover-menu fallback so both speed and "倍速" label stay in sync
  // =========================================================================
  const uiSyncedVideos = new WeakSet();
  const popoverTriedVideos = new WeakSet();
  const lastRateEnforceAt = new WeakMap();
  let isProgrammaticMenuClick = false;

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

  function isPlayRateUiSynced(targetRate) {
    const trigger = document.querySelector('.mvp-replay-player-all-controls [data-name="PLAY_RATE"]');
    if (!trigger || !trigger.textContent) return false;
    const text = trigger.textContent.trim();
    if (Math.abs(targetRate - 1) < 0.01) {
      return !/(\d+(?:\.\d+)?)x/i.test(text) || /(?:^|\D)1(?:\.0+)?x/i.test(text);
    }
    const match = text.match(/(\d+(?:\.\d+)?)x/i);
    return !!(match && Math.abs(Number.parseFloat(match[1]) - targetRate) < 0.01);
  }

  function findInnerPlayer(video) {
    if (!window.angular || typeof window.angular.element !== 'function') return null;

    const candidates = [
      document.querySelector('.fullscreen-right-footer'),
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
          while (scope && depth < 30) {
            const p = scope.player;
            const inner =
              p && p._innerPlayer && typeof p._innerPlayer.playbackRate === 'function'
                ? p._innerPlayer
                : p && typeof p.playbackRate === 'function'
                ? p
                : null;
            if (inner && (!video || !(inner.el instanceof Node) || inner.el.contains(video))) {
              return inner;
            }
            scope = scope.$parent;
            depth += 1;
          }
        }
      } catch (_) {
        // Ignore scope access errors
      }
    }
    return null;
  }

  function applyRateToMediaElement(video, targetRate) {
    if (!video) return;
    try {
      video.defaultPlaybackRate = targetRate;
    } catch (_) {}

    const vjsPlayer =
      video.player ||
      (video.closest && video.closest('.video-js') ? video.closest('.video-js').player : null);

    if (vjsPlayer) {
      try {
        if (typeof vjsPlayer.defaultPlaybackRate === 'function') {
          vjsPlayer.defaultPlaybackRate(targetRate);
        }
        if (typeof vjsPlayer.playbackRate === 'function') {
          vjsPlayer.playbackRate(targetRate);
        }
      } catch (_) {}
    }

    if (Math.abs(video.playbackRate - targetRate) >= 0.01) {
      video.playbackRate = targetRate;
    }
  }

  function trySyncViaPlayRatePopover(video, targetRate) {
    if (popoverTriedVideos.has(video) || isPlayRateUiSynced(targetRate)) return;
    const triggerSpan = document.querySelector(
      '.mvp-replay-player-all-controls [data-name="PLAY_RATE"] span'
    );
    if (!triggerSpan) return;

    popoverTriedVideos.add(video);
    triggerSpan.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true, cancelable: true }));
    triggerSpan.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true }));

    setTimeout(() => {
      try {
        const menus = document.querySelectorAll('.mvp-control-collapse-menu');
        for (const menu of menus) {
          for (const item of menu.children) {
            const text = item.textContent ? item.textContent.trim() : '';
            const match = text.match(/^(\d+(?:\.\d+)?)x$/i);
            if (match && Math.abs(Number.parseFloat(match[1]) - targetRate) < 0.01) {
              isProgrammaticMenuClick = true;
              try {
                item.click();
              } finally {
                isProgrammaticMenuClick = false;
              }
              uiSyncedVideos.add(video);
              console.log(LOG_PREFIX, `Restored playback rate via UI menu: ${targetRate}x`);
              break;
            }
          }
        }
      } finally {
        triggerSpan.dispatchEvent(new MouseEvent('mouseleave', { bubbles: true, cancelable: true }));
        triggerSpan.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, cancelable: true }));
      }
    }, 220);
  }

  function enforceSavedRateNow(video) {
    const targetRate = loadSavedPlaybackRate();
    if (targetRate === null || Math.abs(targetRate - 1) < 0.001) return false;

    applyRateToMediaElement(video, targetRate);

    const innerPlayer = findInnerPlayer(video);
    if (innerPlayer) {
      try {
        innerPlayer.playbackRate(targetRate);
      } catch (err) {
        console.warn(LOG_PREFIX, 'innerPlayer.playbackRate() failed:', err);
      }
    }

    if (isPlayRateUiSynced(targetRate) && Math.abs(video.playbackRate - targetRate) < 0.01) {
      if (!uiSyncedVideos.has(video)) {
        uiSyncedVideos.add(video);
        console.log(LOG_PREFIX, `Restored playback rate: ${targetRate}x`);
      }
      return true;
    }
    return false;
  }

  function applySavedPlaybackRate(video) {
    if (
      loadSavedPlaybackRate() === null &&
      video.playbackRate &&
      Math.abs(video.playbackRate - 1) >= 0.01
    ) {
      savePlaybackRate(video.playbackRate);
    }

    let attempts = 0;
    const maxAttempts = 20; // Up to ~10s for async WgVideoPlayer & Vue play-rate mount
    let retryTimer = null;

    function clearRetryTimer() {
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    }

    function applyOnce() {
      clearRetryTimer();
      if (!document.contains(video)) return;

      const targetRate = loadSavedPlaybackRate();
      if (targetRate === null || Math.abs(targetRate - 1) < 0.001) return;

      if (enforceSavedRateNow(video)) {
        return;
      }

      attempts += 1;
      if (attempts === 5 && !isPlayRateUiSynced(targetRate)) {
        trySyncViaPlayRatePopover(video, targetRate);
      }

      if (attempts < maxAttempts) {
        retryTimer = setTimeout(applyOnce, 500);
      } else {
        console.log(LOG_PREFIX, `Applied playback rate directly on <video>: ${targetRate}x`);
      }
    }

    if (loadSavedPlaybackRate() !== null && Math.abs(loadSavedPlaybackRate() - 1) >= 0.001) {
      applyOnce();
    }

    // Re-enforce if browser/Video.js resets playbackRate on source load or play
    for (const evt of ['loadedmetadata', 'canplay', 'play', 'playing']) {
      video.addEventListener(evt, () => {
        const targetRate = loadSavedPlaybackRate();
        if (targetRate === null || Math.abs(targetRate - 1) < 0.001) return;
        if (Math.abs(video.playbackRate - targetRate) >= 0.01 || !uiSyncedVideos.has(video)) {
          enforceSavedRateNow(video);
        }
      });
    }
  }

  // Capture clicks on WgVideoPlayer's "倍速" menu items so manual choices save immediately
  document.addEventListener(
    'click',
    (event) => {
      if (isProgrammaticMenuClick) return;
      const rawTarget = event.target;
      const target = rawTarget instanceof Element ? rawTarget : rawTarget && rawTarget.parentElement;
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

      savePlaybackRate(chosenRate);

      const currentVideo = document.querySelector('video');
      if (currentVideo) {
        try {
          currentVideo.defaultPlaybackRate = chosenRate;
        } catch (_) {}
        uiSyncedVideos.add(currentVideo);
      }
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
      const currentRate = video.playbackRate;
      const savedRate = loadSavedPlaybackRate();

      // If browser/Video.js reset rate back to 1.0x while a non-1x rate is saved, restore it
      if (
        savedRate !== null &&
        Math.abs(savedRate - 1) >= 0.001 &&
        Math.abs(currentRate - 1) < 0.01
      ) {
        const now = Date.now();
        const prev = lastRateEnforceAt.get(video) || 0;
        if (now - prev >= 150) {
          lastRateEnforceAt.set(video, now);
          enforceSavedRateNow(video);
        }
        return;
      }

      // Save non-1x speed changes (explicit 1.0x selection is saved via menu click above)
      if (Number.isFinite(currentRate) && Math.abs(currentRate - 1) >= 0.01) {
        savePlaybackRate(currentRate);
      }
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

  console.log(LOG_PREFIX, 'Initialized (v1.2.0).');
})();
