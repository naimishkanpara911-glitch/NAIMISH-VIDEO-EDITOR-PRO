const player = document.getElementById("video-player");
const mount = document.getElementById("video-mount");
const title = document.getElementById("video-title");
const closeButton = document.getElementById("close-video");
const drive = document.getElementById("drive-alternative");
let trigger;

function openNativeModal({ videoTitle, src, poster, driveHref, onSiteOnly, fallbackEmbedUrl, triggerEl }) {
  if (!player || !player.showModal) return;
  trigger = triggerEl;
  title.textContent = videoTitle;

  if (onSiteOnly) {
    player.classList.add("video-player--onsite");
    drive.removeAttribute("href");
  } else {
    player.classList.remove("video-player--onsite");
    drive.href = driveHref || "#";
  }

  const video = document.createElement("video");
  video.controls = true;
  video.autoplay = true;
  video.playsInline = true;
  video.preload = "metadata";
  if (poster) video.poster = poster;
  video.src = src;
  video.setAttribute("aria-label", videoTitle);

  if (fallbackEmbedUrl && /^https:\/\/drive\.google\.com\/file\/d\/[A-Za-z0-9_-]+\/preview$/.test(fallbackEmbedUrl)) {
    let switched = false;
    video.addEventListener("error", () => {
      if (switched || !player.open) return;
      switched = true;
      const frame = document.createElement("iframe");
      frame.src = fallbackEmbedUrl;
      frame.title = videoTitle;
      frame.allow = "autoplay; fullscreen";
      frame.allowFullscreen = true;
      frame.referrerPolicy = "no-referrer";
      mount.replaceChildren(frame);
    }, { once: true });
  }

  mount.replaceChildren(video);
  player.showModal();
  document.documentElement.classList.add("watching-video");
  closeButton.focus({ preventScroll: true });
  video.play().catch(() => {});
}

document.addEventListener("click", event => {
  const link = event.target.closest("a[data-video], a[data-featured-video]");
  if (!link || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || !player.showModal) return;
  event.preventDefault();
  openNativeModal({
    videoTitle: link.dataset.title || "Video",
    src: link.dataset.file || "",
    poster: link.dataset.poster || "",
    driveHref: link.href,
    onSiteOnly: false,
    fallbackEmbedUrl: null,
    triggerEl: link,
  });
});

closeButton.addEventListener("click", () => player.close());
player.addEventListener("click", event => {
  if (event.target !== player) return;
  const box = player.getBoundingClientRect();
  if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) player.close();
});
player.addEventListener("close", () => {
  const video = mount.querySelector("video");
  if (video) {
    video.pause();
    video.removeAttribute("src");
    video.load();
  }
  mount.replaceChildren();
  player.classList.remove("video-player--onsite");
  document.documentElement.classList.remove("watching-video");
  trigger?.focus({ preventScroll: true });
});

/* ============================================ Self Introduction Live Sync */
const introGrid = document.getElementById("self-intro-grid");
const introCount = document.getElementById("self-intro-count");
const introRefresh = document.getElementById("self-intro-refresh");
const introLive = document.getElementById("self-intro-live");

const AUTO_SYNC_INTERVAL_MS = 60_000;
const generatedThumbCache = new Map();
let lastRenderedSignature = "";
let isFetchingIntro = false;

function notifyLayoutChange() {
  requestAnimationFrame(() => {
    window.dispatchEvent(new Event("resize"));
  });
}

function captureThumbnailFromStream(streamUrl) {
  if (generatedThumbCache.has(streamUrl)) {
    return Promise.resolve(generatedThumbCache.get(streamUrl));
  }

  return new Promise(resolve => {
    const probe = document.createElement("video");
    probe.muted = true;
    probe.playsInline = true;
    probe.preload = "metadata";
    probe.crossOrigin = "anonymous";

    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      probe.pause();
      probe.removeAttribute("src");
      probe.load();
      if (result) generatedThumbCache.set(streamUrl, result);
      resolve(result);
    };

    const timer = setTimeout(() => finish(null), 9_000);

    probe.addEventListener("loadedmetadata", () => {
      const targetTime = Number.isFinite(probe.duration) && probe.duration > 1.2
        ? Math.min(1.5, probe.duration * 0.25)
        : 0.1;
      try {
        probe.currentTime = targetTime;
      } catch {
        finish(null);
      }
    }, { once: true });

    probe.addEventListener("seeked", () => {
      try {
        const vw = probe.videoWidth || 640;
        const vh = probe.videoHeight || 360;
        const canvas = document.createElement("canvas");
        canvas.width = 640;
        canvas.height = Math.max(180, Math.round((640 * vh) / vw));
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          finish(null);
          return;
        }
        ctx.drawImage(probe, 0, 0, canvas.width, canvas.height);
        finish(canvas.toDataURL("image/jpeg", 0.86));
      } catch {
        finish(null);
      }
    }, { once: true });

    probe.addEventListener("error", () => finish(null), { once: true });
    probe.src = streamUrl;
  });
}

function renderIntroSkeleton() {
  if (!introGrid) return;
  introGrid.classList.remove("intro-grid--single");
  const frag = document.createDocumentFragment();
  for (let i = 0; i < 2; i += 1) {
    const skel = document.createElement("div");
    skel.className = "intro-skeleton";
    skel.setAttribute("aria-hidden", "true");

    const poster = document.createElement("div");
    poster.className = "intro-skeleton-poster";
    const sm = document.createElement("div");
    sm.className = "intro-skeleton-line intro-skeleton-line--sm";
    const lg = document.createElement("div");
    lg.className = "intro-skeleton-line";

    skel.append(poster, sm, lg);
    frag.append(skel);
  }
  introGrid.replaceChildren(frag);
}

function renderIntroState({ heading, copy, steps = [], buttonLabel }) {
  if (!introGrid) return;
  introGrid.classList.remove("intro-grid--single");

  const card = document.createElement("div");
  card.className = "intro-state";

  const h3 = document.createElement("h3");
  h3.className = "intro-state-title";
  h3.textContent = heading;
  card.append(h3);

  const p = document.createElement("p");
  p.className = "intro-state-copy";
  p.textContent = copy;
  card.append(p);

  if (steps.length > 0) {
    const ol = document.createElement("ol");
    ol.className = "intro-state-steps";
    for (const stepText of steps) {
      const li = document.createElement("li");
      li.textContent = stepText;
      ol.append(li);
    }
    card.append(ol);
  }

  const actions = document.createElement("div");
  actions.className = "intro-state-actions";
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "primary-button";
  btn.setAttribute("data-cursor", "");
  btn.textContent = buttonLabel;
  btn.addEventListener("click", () => {
    fetchSelfIntroVideos({ refresh: true, silent: false });
  });
  actions.append(btn);
  card.append(actions);

  introGrid.replaceChildren(card);
  notifyLayoutChange();
}

function buildIntroCard(video) {
  const card = document.createElement("button");
  card.type = "button";
  card.className = "intro-card";
  card.setAttribute("data-cursor", "");
  card.setAttribute("aria-label", `Play ${video.title}`);

  const poster = document.createElement("span");
  poster.className = "intro-poster";

  const fallback = document.createElement("span");
  fallback.className = "intro-poster-fallback";
  fallback.setAttribute("aria-hidden", "true");

  const fbKicker = document.createElement("span");
  fbKicker.className = "intro-poster-fallback-kicker";
  fbKicker.textContent = "Self Introduction";

  const fbTitle = document.createElement("span");
  fbTitle.className = "intro-poster-fallback-title";
  fbTitle.textContent = video.title;

  fallback.append(fbKicker, fbTitle);

  const img = document.createElement("img");
  img.className = "intro-thumb";
  img.loading = "lazy";
  img.decoding = "async";
  img.referrerPolicy = "no-referrer";
  img.alt = `${video.title} video thumbnail`;

  let resolvedPosterUrl = video.thumbnailUrl;
  let triedCanvasFallback = false;

  img.addEventListener("load", () => {
    if (img.naturalWidth > 0) {
      img.classList.add("is-loaded");
    }
  });

  img.addEventListener("error", async () => {
    if (triedCanvasFallback) return;
    triedCanvasFallback = true;
    const captured = await captureThumbnailFromStream(video.streamUrl);
    if (captured) {
      resolvedPosterUrl = captured;
      img.src = captured;
    }
  });

  img.src = video.thumbnailUrl;

  const play = document.createElement("span");
  play.className = "intro-play";
  play.setAttribute("aria-hidden", "true");

  poster.append(fallback, img, play);

  const info = document.createElement("span");
  info.className = "intro-info";

  const meta = document.createElement("span");
  meta.className = "intro-meta";

  const category = document.createElement("span");
  category.textContent = "Self Introduction";
  meta.append(category);

  if (video.modifiedLabel) {
    const sep = document.createElement("span");
    sep.setAttribute("aria-hidden", "true");
    sep.textContent = "·";
    const modified = document.createElement("span");
    modified.textContent = video.modifiedLabel;
    meta.append(sep, modified);
  }

  const strong = document.createElement("strong");
  strong.textContent = video.title;

  info.append(meta, strong);
  card.append(poster, info);

  card.addEventListener("click", () => {
    openNativeModal({
      videoTitle: video.title,
      src: video.streamUrl,
      poster: resolvedPosterUrl,
      driveHref: null,
      onSiteOnly: true,
      fallbackEmbedUrl: video.fallbackEmbedUrl,
      triggerEl: card,
    });
  });

  return card;
}

function renderIntroVideos(videos) {
  if (!introGrid) return;
  introGrid.classList.toggle("intro-grid--single", videos.length === 1);
  const frag = document.createDocumentFragment();
  for (const video of videos) {
    frag.append(buildIntroCard(video));
  }
  introGrid.replaceChildren(frag);
  notifyLayoutChange();
}

async function fetchSelfIntroVideos({ refresh = false, silent = false } = {}) {
  if (!introGrid || isFetchingIntro) return;
  isFetchingIntro = true;

  if (introRefresh) {
    introRefresh.disabled = true;
  }
  if (!silent && !lastRenderedSignature) {
    renderIntroSkeleton();
  }

  try {
    const url = refresh ? "/api/self-intro/videos?refresh=1" : "/api/self-intro/videos";
    const response = await fetch(url, { cache: "no-store" });
    if (!response.ok) throw new Error("Sync failed");
    const data = await response.json();

    const videos = Array.isArray(data.videos) ? data.videos : [];
    const signature = `${data.status}:${videos.map(v => `${v.id}|${v.title}|${v.modifiedLabel}`).join(",")}`;

    if (introCount) {
      if (data.status === "ready") {
        introCount.textContent = videos.length === 1 ? "1 video" : `${videos.length} videos`;
      } else {
        introCount.textContent = "";
      }
    }

    if (signature === lastRenderedSignature && silent) {
      return;
    }
    lastRenderedSignature = signature;

    if (data.status === "ready" && videos.length > 0) {
      renderIntroVideos(videos);
      if (introLive) {
        introLive.textContent = `Loaded ${videos.length} self introduction ${videos.length === 1 ? "video" : "videos"}.`;
      }
      return;
    }

    if (data.status === "restricted") {
      renderIntroState({
        heading: "Folder sharing is currently set to private",
        copy: "Your Self Introduction Google Drive folder is connected, but Google Drive requires public link viewing before videos can sync directly onto the website without sign-in.",
        steps: [
          "Open your Self Introduction folder in Google Drive and click Share.",
          "Under General access, switch from Restricted to Anyone with the link (Viewer).",
          "Click Check again below — all videos and thumbnails will appear automatically.",
        ],
        buttonLabel: "Check again",
      });
      return;
    }

    if (data.status === "empty") {
      renderIntroState({
        heading: "No introduction videos uploaded yet",
        copy: "Add any video file (MP4, MOV, or WebM) to your connected Google Drive folder and it will appear here automatically with a generated thumbnail and on-site player.",
        buttonLabel: "Refresh videos",
      });
      return;
    }

    renderIntroState({
      heading: "Could not sync videos right now",
      copy: data.errorMessage || "Unable to reach the connected video folder. Try refreshing in a moment.",
      buttonLabel: "Try again",
    });
  } catch {
    if (!silent || !lastRenderedSignature) {
      renderIntroState({
        heading: "Could not sync videos right now",
        copy: "Unable to load the Self Introduction folder. Please check your connection and try again.",
        buttonLabel: "Try again",
      });
    }
  } finally {
    isFetchingIntro = false;
    if (introRefresh) {
      introRefresh.disabled = false;
    }
  }
}

if (introGrid) {
  fetchSelfIntroVideos({ refresh: false, silent: false });

  introRefresh?.addEventListener("click", () => {
    fetchSelfIntroVideos({ refresh: true, silent: false });
  });

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      fetchSelfIntroVideos({ refresh: true, silent: true });
    }
  });

  setInterval(() => {
    if (!document.hidden) {
      fetchSelfIntroVideos({ refresh: false, silent: true });
    }
  }, AUTO_SYNC_INTERVAL_MS);

  const introSection = document.getElementById("self-intro");
  const introNavLink = document.querySelector('.nav-link[href="#self-intro"]');
  if (introSection && introNavLink && "IntersectionObserver" in window) {
    const observer = new IntersectionObserver(entries => {
      const visible = entries.some(entry => entry.isIntersecting);
      introNavLink.classList.toggle("on", visible);
    }, { rootMargin: "-35% 0px -45% 0px" });
    observer.observe(introSection);
  }
}
