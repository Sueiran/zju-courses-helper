// ==UserScript==
// @name         学在浙大视频防暂停 & 自动连播助手
// @namespace    https://github.com/Sueiran/zju-courses-helper
// @version      1.0.0
// @description  阻止学在浙大（courses.zju.edu.cn）视频在切出窗口时自动暂停，并在当前视频播放完成后自动切换到下一个视频并开始播放。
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
  // 2. Auto-advance to next video on `ended` & auto-play after SPA switch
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

  console.log(LOG_PREFIX, 'Initialized.');
})();
