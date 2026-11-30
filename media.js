/* ==========================================================================
   Media Panel — Google Drive photo/audio/video gallery with auto-rotate.
   Self-contained inside media.html (its own iframe), mirroring the Learn
   module pattern. Sign In/Out lives in the gallery panel itself (standard
   GIS buttons); the docked outer header owns Sign Out next to pop-out.
   The parent pushes the rotation interval (`media-config`) and mirrors
   auth state read-only in Settings. This iframe reports its auth/library
   state back (`media-auth-status`).

   Auth: Owner-token broker (proven in index-poc.html + Code.gs).
   - No CLIENT_ID / FOLDER_ID / OAuth scope in this repo. Both load from
     the Apps Script via action=config (public bootstrap).
   - Legacy redirect sign-in (response_type=id_token). The one-time ID token
     goes to the Script (action=session). Script verifies
     aud/expiry/email_verified + ALLOWLIST, returns a permanent opaque
     session stored in localStorage (gallery_session + gallery_email).
   - Script mints short folder-scoped SA access_tokens (action=token,
     memory only, never localStorage). Drive is called DIRECTLY with that
     SA token. On 401 the SA token is silently re-minted behind the
     permanent session — no hidden iframe, no 3P cookies, no hourly expiry.
   - Sign out deletes the server session + local copy.

    - Lists image + video + audio files in the folder (id/name/mimeType +
     thumbnailLink/hasThumbnail/size/videoMediaMetadata). FULL file bytes
     are fetched on demand for the viewer only (current item; photo/audio
     neighbours preload, videos load on open). Cached as object URLs. The Browse grid NEVER downloads full files
     and NEVER fetch()es thumbnails (lh3.googleusercontent.com rejects
     authorized CORS fetches): tiles render plain <img src="thumbnailLink">
     exactly as returned (native =s220, a few KB — the same frame the Drive
     web UI shows), attached lazily on scroll with an icon + onerror
     fallback. Refresh re-lists the folder and reconciles the full-blob
     cache (keeps blobs for files still present, drops the rest).
   - Browse suspends the slideshow (timer cleared, hidden media paused);
     returning to Viewer resumes the current item.
    - Auto-rotate: images advance every `rotateSec` (default 30s, set by the
      parent Settings and persisted there). Popup full-tab keeps the
      cinematic behavior: audio/video play through, then wait `rotateSec`
      after the `ended` event before advancing. Docked beside the clock
      it is a pure slideshow: video/audio NEVER autoplay (preview frame
      only, native controls for manual play) and rotation stays strictly
      on the timer — manual playback never disturbs it.
    - Two views: Viewer (single-item slideshow) and Browse (thumbnail grid).
    - Popup mode: opened standalone as media.html?popup=1 (panel header
      "Open in New Tab" / header pop-out button, same pattern as the bus
      schedule panel). body.popup widens the layout (fluid auto-fill grid,
      header owns the Sign In there, so the inline duplicate stays hidden.
      localStorage is shared, so signing in once signs in both modes.
    ========================================================================== */
(function () {
    'use strict';

    // Owner-token broker. Same deployment as index-poc.html. CLIENT_ID +
    // FOLDER_ID are NOT hardcoded here — they load via action=config so a
    // rotated client ID in Script Properties is picked up automatically.
    const APPS_SCRIPT_URL = 'https://script.google.com/macros/s/AKfycbw2y1E0CXpoD9UDOuNMWS9m41LK8GwwERc9Olijd0hn6ff_222sD-qs1bKN0_BI2UR5kQ/exec';
    const LS_SESS = 'gallery_session';
    const LS_EMAIL = 'gallery_email';
    const broker = { clientId: '', folderId: '', ready: false };

    const LS_PENDING_ID = 'clock.media.pendingIdToken';
    const OAUTH_STATE_KEY = 'clock.oauth.state';
    const OAUTH_NONCE_KEY = 'clock.oauth.nonce';
    let saToken = null; // NEVER localStorage — memory only

    // Rotation interval is owned by the parent Settings page, but keep a
    // local fallback so the panel still works standalone / in tests.
    const LOCAL_INTERVAL_KEY = 'clock.mediaRotateSec';
    const LOCAL_VIEW_KEY = 'clock.mediaView';
    const DEFAULT_ROTATE_SEC = 30;

    // Popup (standalone full-tab) mode follows the FRAME context, not the
    // query string: framed inside the docked panel it is always embedded
    // (single outer title), top-level it is always a popup (owns its own
    // header + Sign In). ?popup=1 on the link just documents the intent.
    const EMBEDDED = (function () {
        try { return !!(window.parent && window.parent !== window); }
        catch (e) { return false; }
    })();
    const POPUP = !EMBEDDED;
    if (POPUP && document.body) document.body.classList.add('popup');

    // Auth hint wording depends on where the Sign In button is: the
    // inline/popup custom button in both modes (no Settings auth).
    function signinHint() {
        return POPUP ? 'tap Sign In above to load media'
                     : 'tap Sign In in the gallery to load media';
    }

    let files = [];            // [{id,name,mimeType,kind,thumbnailLink,hasThumb,size,durationMs}]
    let objectUrls = {};       // fileId -> FULL blob object URL (viewer cache)
    let thumbObserver = null;  // IntersectionObserver: only load visible tiles
    let lastSyncText = '';     // last successful folder re-list time
    let refreshing = false;
    let currentIndex = 0;
    let viewMode = '';         // 'viewer' | 'browse' (set via setView at boot)
    let playing = true;        // slideshow running (pause blocks auto-advance)
    let rotateSec = DEFAULT_ROTATE_SEC;
    let rotateTimer = null;    // pending setTimeout for next advance
    let progressRaf = 0;       // progress-bar animation frame
    let progressStart = 0;     // timestamp the current wait began
    let progressLenMs = 0;     // how long the current wait lasts
    let waitingAfterMedia = false; // true while counting down post-ended

    const $ = (id) => document.getElementById(id);
    const getSess = () => { try { return localStorage.getItem(LS_SESS) || ''; } catch (e) { return ''; } };
    const getEmail = () => { try { return localStorage.getItem(LS_EMAIL) || ''; } catch (e) { return ''; } };

    function randomString() {
        try {
            if (crypto.randomUUID) return crypto.randomUUID();
        } catch (e) {}
        const bytes = new Uint8Array(16);
        try { crypto.getRandomValues(bytes); }
        catch (e) { for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256); }
        return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    }

    function directoryUrl() {
        return location.origin + location.pathname.replace(/[^/]*$/, '');
    }

    function clearHash() {
        try { history.replaceState(null, '', location.pathname + location.search); }
        catch (e) { location.hash = ''; }
    }

    function sleep(ms) {
        return new Promise(function (resolve) { setTimeout(resolve, ms); });
    }

    /* ---------------- broker transport ---------------------------------- */
    async function scriptApi(body) {
        // POST-only: sessions must not appear in URL logs/history.
        const r = await fetch(APPS_SCRIPT_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            body: JSON.stringify(body),
        });
        return await r.json();
    }

    async function loadBrokerConfig() {
        const cfg = await scriptApi({ action: 'config' });
        if (!cfg.client_id || !cfg.folder_id || String(cfg.client_id).indexOf('PASTE') === 0) {
            throw new Error('backend not configured (CFG_CLIENT_ID / CFG_FOLDER_ID)');
        }
        broker.clientId = cfg.client_id;
        broker.folderId = cfg.folder_id;
        broker.ready = true;
    }

    async function ensureSaToken() {
        if (saToken) return saToken;
        const sess = getSess();
        if (!sess) { const e = new Error('unauthorized'); e.authFailed = true; throw e; }
        const data = await scriptApi({ action: 'token', session: sess });
        if (data.error) {
            if (data.error === 'unauthorized') {
                clearSessionLocal();
                setAuthUI(false, 'Session invalid — ' + signinHint());
                const e = new Error('unauthorized'); e.authFailed = true; throw e;
            }
            throw new Error(data.error);
        }
        saToken = data.access_token;
        return saToken;
    }

    function clearSessionLocal() {
        try { localStorage.removeItem(LS_SESS); } catch (e) {}
        try { localStorage.removeItem(LS_EMAIL); } catch (e) {}
        saToken = null;
    }

    /* ---------------- auth UI -------------------------------------------- */
    function setAuthUI(signedIn, statusText) {
        const dot = $('authDot'), status = $('authStatus');
        if (dot) dot.classList.toggle('signed', !!signedIn);
        if (status) status.textContent = statusText || (signedIn ? 'Signed in' : 'Not signed in');
        paintAuthVisibility(!!signedIn);
        // Mirror the state to the parent Settings panel (no-op standalone).
        try {
            if (window.parent && window.parent !== window) {
                window.parent.postMessage({
                    type: 'media-auth-status',
                    signedIn: !!signedIn,
                    statusText: status ? status.textContent : '',
                    count: files.length
                }, '*');
            }
        } catch (e) {}
    }

    // One sign-in button in each mode (header popup + inline docked).
    function paintAuthVisibility(signedIn) {
        const signIn = $('signInBtn'), signInBody = $('signInBtnBody');
        const row = $('signinRow'), authBtn = $('authBtn');
        if (signIn) signIn.style.display = signedIn ? 'none' : '';
        if (signInBody) signInBody.style.display = signedIn ? 'none' : '';
        if (row) row.style.display = signedIn ? 'none' : 'flex';
        if (authBtn) {
            authBtn.style.display = signedIn ? '' : 'none';
            authBtn.textContent = 'Sign Out';
        }
    }

    // Copy shown when signed out — auth lives in the gallery panel itself.
    function signedOutHint() {
        return POPUP ? 'Signed out. Tap Sign In above to reload.'
                     : 'Signed out. Tap Sign In in the gallery to reload.';
    }

    async function signOut() {
        const s = getSess();
        if (s) { try { await scriptApi({ action: 'logout', session: s }); } catch (e) {} }
        clearSessionLocal();
        stopPlayback();
        files = [];
        currentIndex = 0;
        revokeAllObjectUrls();
        renderEmpty(signedOutHint());
        setAuthUI(false, 'Not signed in — ' + signinHint());
        syncControls();
        updateFooter();
        renderBrowse();
    }

    // ID token -> permanent broker session (legacy redirect flow).
    // REUSE-FIRST: never mint a new session when we already hold a valid
    // sess in localStorage. Validate the old one first; only mint a fresh
    // session when it is dead or missing.
    async function exchangeIdToken(idToken) {
        const existing = getSess();
        if (existing) {
            try {
                const chk = await scriptApi({ action: 'token', session: existing });
                if (!chk.error) {
                    if (chk.access_token) saToken = chk.access_token;
                    setAuthUI(true, 'Signed in' + (getEmail() ? ' as ' + getEmail() : ' (restored)'));
                    loadLibrary();
                    return;
                }
                // Old session dead (revoked/expired) -> fall through and
                // mint a fresh one from this credential.
                if (chk.error === 'unauthorized') clearSessionLocal();
            } catch (e) {
                // Network hiccup validating: keep the old sess and try
                // loading; driveFetch will re-mint behind it if needed.
                setAuthUI(true, 'Signed in (restored)' + (getEmail() ? ' · ' + getEmail() : ''));
                loadLibrary();
                return;
            }
        }
        setAuthUI(false, 'Verifying …');
        try {
            const data = await scriptApi({ action: 'session', id_token: idToken });
            if (data.error) { setAuthUI(false, 'Denied: ' + data.error); return; }
            try {
                localStorage.setItem(LS_SESS, data.session);
                localStorage.setItem(LS_EMAIL, data.email);
            } catch (e) {}
            saToken = null;
            setAuthUI(true, 'Signed in as ' + data.email);
            loadLibrary();
        } catch (e) {
            setAuthUI(false, 'Sign-in failed — ' + (e.message || e));
        }
    }

    // Legacy OIDC redirect sign-in: no popup, no GIS library. The ID token
    // comes back in the URL fragment and is exchanged for a broker session.
    function startRedirectSignIn() {
        if (!broker.ready) { setAuthUI(false, 'Backend still loading… try again'); return; }
        const state = randomString();
        const nonce = randomString();
        sessionStorage.setItem(OAUTH_STATE_KEY, state);
        sessionStorage.setItem(OAUTH_NONCE_KEY, nonce);
        const params = new URLSearchParams({
            client_id: broker.clientId,
            redirect_uri: directoryUrl(),
            response_type: 'id_token',
            response_mode: 'fragment',
            scope: 'openid email profile',
            state: state,
            nonce: nonce
        });
        const url = 'https://accounts.google.com/o/oauth2/v2/auth?' + params.toString();
        try { window.top.location.assign(url); }
        catch (e) { location.assign(url); }
    }

    function idTokenHasNonce(idToken, expected) {
        try {
            const segment = idToken.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
            const bytes = Uint8Array.from(atob(segment), (c) => c.charCodeAt(0));
            return JSON.parse(new TextDecoder().decode(bytes)).nonce === expected;
        } catch (e) {
            return false;
        }
    }

    // Returns true when a sign-in response was consumed, even on failure,
    // so boot does not overwrite the status message we just set.
    async function consumeRedirectToken() {
        if (location.hash && location.hash !== '#') {
            const params = new URLSearchParams(location.hash.slice(1));
            clearHash();
            const error = params.get('error');
            if (error) {
                setAuthUI(false, 'Google sign-in failed — ' + (params.get('error_description') || error));
                return true;
            }
            const idToken = params.get('id_token');
            const state = params.get('state');
            if (!idToken || state !== sessionStorage.getItem(OAUTH_STATE_KEY)) {
                setAuthUI(false, 'Sign-in failed — invalid redirect');
                return true;
            }
            sessionStorage.removeItem(OAUTH_STATE_KEY);
            const nonce = sessionStorage.getItem(OAUTH_NONCE_KEY);
            sessionStorage.removeItem(OAUTH_NONCE_KEY);
            if (nonce && !idTokenHasNonce(idToken, nonce)) {
                setAuthUI(false, 'Sign-in failed — nonce mismatch');
                return true;
            }
            await exchangeIdToken(idToken);
            return true;
        }
        // Embedded iframe: the parent validated state/nonce and stored the token.
        const pending = sessionStorage.getItem(LS_PENDING_ID);
        if (!pending) return false;
        sessionStorage.removeItem(LS_PENDING_ID);
        await exchangeIdToken(pending);
        return true;
    }

    // Sign In entry (header/inline buttons, Settings command, refresh).
    // Full-page redirect, so it works in browsers that cannot do the GIS popup.
    function requestSignIn() {
        startRedirectSignIn();
    }

    /* ---------------- Drive listing -------------------------------------- */
    // Drive 403 reasons that mean "slow down", NOT "signed out".
    const RATE_LIMIT_REASONS = {
        rateLimitExceeded: 1, userRateLimitExceeded: 1,
        quotaExceeded: 1, dailyLimitExceeded: 1, usageLimits: 1
    };

    async function driveErrorReason(res) {
        try {
            const body = JSON.parse(await res.text());
            const errs = body && body.error && body.error.errors;
            if (errs && errs.length && errs[0].reason) return String(errs[0].reason);
        } catch (e) {}
        return '';
    }

    // Auth-aware Drive fetch (SA token, broker-minted):
    //  - 401: SA token expired (~1h) -> drop it, mint a fresh one behind the
    //    permanent session, retry once. Only a dead session signs out.
    //  - 403 rate/quota: back off and retry (up to 3x), KEEPING the token.
    //    Throttling must never look like a sign-out.
    //  - 403 otherwise (SA share revoked, etc.): access-denied UI. The
    //    session is kept — re-login cannot fix sharing.
    async function driveFetch(url, state) {
        state = state || {};
        const t = await ensureSaToken();
        const res = await fetch(url, {
            headers: { Authorization: 'Bearer ' + t }
        });
        if (res.status === 401) {
            if (!state.authRetried) {
                saToken = null; // hourly SA token expired -> fresh one
                try {
                    await ensureSaToken();
                    return driveFetch(url, { authRetried: true, rateRetried: state.rateRetried || 0 });
                } catch (e) {
                    throw e; // session dead -> ensureSaToken already signed out
                }
            }
            clearSessionLocal();
            setAuthUI(false, 'Session expired — ' + signinHint());
            const err = new Error('unauthorized'); err.authFailed = true; throw err;
        }
        if (res.status === 403) {
            const reason = await driveErrorReason(res);
            const rateTries = state.rateRetried || 0;
            if (RATE_LIMIT_REASONS[reason] && rateTries < 3) {
                await sleep(Math.round(700 * Math.pow(2, rateTries) + Math.random() * 300));
                return driveFetch(url, { authRetried: state.authRetried, rateRetried: rateTries + 1 });
            }
            if (!RATE_LIMIT_REASONS[reason]) {
                setAuthUI(true, 'Drive access denied — check SA folder sharing');
                const derr = new Error('forbidden: ' + (reason || 'unknown')); derr.accessDenied = true; throw derr;
            }
            // Rate limit still biting after retries: the token is still
            // valid, so keep it and surface a transient error.
            const terr = new Error('drive throttled, try again'); terr.throttled = true; throw terr;
        }
        return res;
    }

    function kindOf(mime) {
        const m = String(mime || '');
        if (m.indexOf('image/') === 0) return 'photo';
        if (m.indexOf('video/') === 0) return 'video';
        if (m.indexOf('audio/') === 0) return 'audio';
        return 'other';
    }

    async function loadLibrary(opts) {
        opts = opts || {};
        if (!broker.ready) { setAuthUI(false, 'Backend not ready — try Refresh'); return; }
        if (!getSess()) { setAuthUI(false, 'Not signed in — ' + signinHint()); return; }
        const email = getEmail();
        setAuthUI(true, 'Loading media…' + (email ? ' (' + email + ')' : ''));
        if (!opts.silent) renderEmpty('Loading your Drive media…');
        try {
            const q = "'" + broker.folderId + "' in parents and " +
                "(mimeType contains 'image/' or mimeType contains 'video/' or mimeType contains 'audio/') and " +
                'trashed = false';
            let url = 'https://www.googleapis.com/drive/v3/files?q=' + encodeURIComponent(q) +
                '&fields=files(id,name,mimeType,thumbnailLink,hasThumbnail,size,videoMediaMetadata),nextPageToken&orderBy=name&pageSize=100';
            const all = [];
            let pageToken = null;
            do {
                const res = await driveFetch(pageToken ? url + '&pageToken=' + encodeURIComponent(pageToken) : url);
                if (!res.ok) throw new Error('Drive list failed: ' + res.status);
                const data = await res.json();
                (data.files || []).forEach(function (f) {
                    const kind = kindOf(f.mimeType);
                    if (kind === 'other') return;
                    const vm = f.videoMediaMetadata || {};
                    all.push({ id: f.id, name: f.name || 'Untitled', mimeType: f.mimeType, kind: kind, thumbnailLink: f.thumbnailLink || null,
                        hasThumb: !!f.hasThumbnail, size: Number(f.size) || 0,
                        durationMs: Number(vm.durationMillis) || 0 });
                });
                pageToken = data.nextPageToken || null;
            } while (pageToken);

            // Diagnostics: per-kind thumbnail coverage straight from the API.
            // If Drive's web UI shows a video frame but hasThumb/link is false
            // here, the API isn't exposing it (vs. a rendering problem).
            try {
                const cov = {};
                all.forEach(function (f) {
                    const c = cov[f.kind] || (cov[f.kind] = { n: 0, link: 0, flag: 0 });
                    c.n++;
                    if (f.thumbnailLink) c.link++;
                    if (f.hasThumb) c.flag++;
                });
                console.info('[Media] thumbnail coverage:', JSON.stringify(cov));
            } catch (e) {}

            // Refresh path: keep blobs for files still present instead of
            // wiping the whole cache (first load starts empty anyway).
            const prevId = opts.preserveId || (files[currentIndex] && files[currentIndex].id) || null;
            files = all;
            reconcileCaches(all.map(function (f) { return f.id; }));
            lastSyncText = new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
            let startAt = 0;
            if (prevId) {
                const at = all.findIndex(function (f) { return f.id === prevId; });
                if (at >= 0) startAt = at;
            }
            currentIndex = startAt;
            if (!files.length) {
                setAuthUI(true, 'Signed in — folder is empty');
                renderEmpty('No photos, audio or video found in this Drive folder yet.');
            } else {
                setAuthUI(true, 'Signed in · ' + files.length + ' item' + (files.length === 1 ? '' : 's') + (email ? ' · ' + email : ''));
                showIndex(currentIndex);
                preloadAround(currentIndex);
            }
            syncControls();
            renderBrowse();
            updateFooter();
        } catch (err) {
            if (err && (err.authFailed || err.accessDenied)) {
                // driveFetch/ensureSaToken already updated the auth UI; stop.
                console.warn('[Media] load stopped:', err.message);
                if (err.authFailed) { renderEmpty(signedOutHint()); }
            } else if (err && err.throttled) {
                console.warn('[Media] load throttled:', err.message);
                updateFooter('Drive busy — tap Refresh to retry');
            } else {
                console.error('[Media] load failed:', err);
                setAuthUI(!!getSess(), 'Load failed — check connection, then Refresh');
                if (!opts.silent) renderEmpty('Could not load media. Check your connection, then tap Refresh.');
            }
        } finally {
            refreshing = false;
            syncRefreshBtn();
        }
    }

    // Manual refresh: re-list the folder, reconcile caches, keep position.
    // Never mass-downloads: full blobs stay cached, thumbnails refill lazily.
    function refreshLibrary() {
        if (refreshing) return;
        if (!getSess()) { requestSignIn(); return; }
        refreshing = true;
        syncRefreshBtn();
        const cur = files[currentIndex];
        loadLibrary({ preserveId: cur ? cur.id : null, silent: true });
    }

    function syncRefreshBtn() {
        const btn = $('refreshBtn');
        if (!btn) return;
        btn.disabled = refreshing;
        btn.textContent = refreshing ? '↻ Refreshing…' : '↻ Refresh';
    }

    // LRU cap for FULL blobs: neighbour preload + viewing accumulate one
    // blob URL per file, which adds up with hundreds of large videos. Keep
    // the most recent FULL_CACHE_MAX; always spare the current item and its
    // neighbours so playback never re-downloads. Evicted tiles fall back to
    // their thumbnailLink <img> automatically (renderBrowse/paintThumb read
    // objectUrls live).
    const FULL_CACHE_MAX = 20;
    function touchFullCache(id) {
        if (objectUrls[id]) {
            const url = objectUrls[id];
            delete objectUrls[id]; // re-insert = most-recently-used
            objectUrls[id] = url;
        }
        const keep = {};
        if (files.length) {
            keep[files[currentIndex] && files[currentIndex].id] = true;
            keep[files[(currentIndex + 1) % files.length] && files[(currentIndex + 1) % files.length].id] = true;
            keep[files[(currentIndex - 1 + files.length) % files.length] && files[(currentIndex - 1 + files.length) % files.length].id] = true;
        }
        const ids = Object.keys(objectUrls);
        for (let k = 0; k < ids.length && Object.keys(objectUrls).length > FULL_CACHE_MAX; k++) {
            if (keep[ids[k]]) continue;
            try { URL.revokeObjectURL(objectUrls[ids[k]]); } catch (e) {}
            delete objectUrls[ids[k]];
        }
    }

    async function blobUrlFor(file) {
        if (objectUrls[file.id]) { touchFullCache(file.id); return objectUrls[file.id]; }
        const res = await driveFetch('https://www.googleapis.com/drive/v3/files/' + file.id + '?alt=media');
        if (!res.ok) throw new Error('media fetch failed: ' + res.status);
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        objectUrls[file.id] = url;
        touchFullCache(file.id);
        return url;
    }

    function revokeAllObjectUrls() {
        Object.keys(objectUrls).forEach(function (id) {
            try { URL.revokeObjectURL(objectUrls[id]); } catch (e) {}
        });
        objectUrls = {};
    }

    // Drop cached full blobs for files no longer in the folder, keep the
    // rest so Refresh never re-downloads what we already have. (Grid
    // thumbnails are plain <img> links, nothing to revoke.)
    function reconcileCaches(keptIds) {
        const keep = {};
        keptIds.forEach(function (id) { keep[id] = true; });
        Object.keys(objectUrls).forEach(function (id) {
            if (!keep[id]) {
                try { URL.revokeObjectURL(objectUrls[id]); } catch (e) {}
                delete objectUrls[id];
            }
        });
    }

    function preloadAround(index) {
        if (!files.length) return;
        const next = files[(index + 1) % files.length];
        const prev = files[(index - 1 + files.length) % files.length];
        [next, prev].forEach(function (f) {
            // Photos + audio are small: preload for instant advance. Videos
            // are NOT preloaded — a full alt=media fetch can be GBs, chokes
            // the connection (starving thumbnail <img> requests into icon
            // fallbacks), and feeds nothing the grid can use. Videos load on
            // demand when opened in the viewer (Loading… state).
            if (!f || f.kind === 'video' || objectUrls[f.id]) return;
            // Viewer neighbour preload (full file, max 2 at a time).
            // Paint its grid tile in place when it lands — no grid
            // re-render, so Browse never loses its scroll position.
            blobUrlFor(f).catch(function () {}).then(function (u) {
                if (u) paintThumb(f.id);
            });
        });
    }

    /* ---------------- viewer rendering ----------------------------------- */
    function renderEmpty(msg) {
        $('stageEmpty').hidden = false;
        const label = $('stageEmpty').querySelector('span:last-child');
        if (label) label.innerHTML = String(msg || '').replace(/\n/g, '<br>');
        $('photoEl').hidden = true;
        $('videoEl').hidden = true;
        $('audioWrap').hidden = true;
        $('typeBadge').textContent = '—';
        $('fileName').textContent = 'No media loaded';
        $('fileCount').textContent = files.length ? ('0 / ' + files.length) : '';
        stopProgress();
    }

    function stopPlayback() {
        clearRotateTimer();
        stopProgress();
        try {
            const v = $('videoEl');
            v.pause(); v.removeAttribute('src'); v.load();
        } catch (e) {}
        try {
            const a = $('audioEl');
            a.pause(); a.removeAttribute('src'); a.load();
            $('audioDisc').classList.remove('playing');
        } catch (e) {}
    }

    async function showIndex(index) {
        if (!files.length) { renderEmpty(signedOutHint()); return; }
        currentIndex = (index + files.length) % files.length;
        const file = files[currentIndex];
        stopPlayback();

        $('stageEmpty').hidden = true;
        $('photoEl').hidden = true;
        $('videoEl').hidden = true;
        $('audioWrap').hidden = true;
        $('typeBadge').textContent = file.kind === 'photo' ? 'Photo' : file.kind === 'video' ? 'Video' : 'Audio';
        $('typeBadge').className = 'type-badge' + (file.kind === 'video' ? ' video' : file.kind === 'audio' ? ' audio' : '');
        $('fileName').textContent = file.name;
        $('fileName').title = file.name;
        $('fileCount').textContent = (currentIndex + 1) + ' / ' + files.length;

        try {
            const url = await blobUrlFor(file);
            // Stale guard: user may have paged while we fetched.
            if (files[currentIndex] !== file) return;
            if (file.kind === 'photo') {
                const img = $('photoEl');
                img.src = url;
                img.alt = file.name;
                img.hidden = false;
                scheduleNext(rotateSec * 1000, false);
            } else if (file.kind === 'video') {
                const v = $('videoEl');
                v.src = url;
                v.hidden = false;
                if (POPUP) {
                    try { await v.play(); } catch (e) { /* autoplay blocked: user presses play, `ended` still rotates */ }
                    // Rotation is armed on `ended` (plus a safety timeout in
                    // case `ended` never fires for a corrupt file).
                    scheduleNext(Math.max(rotateSec * 1000, 5000) + 120000, false, true);
                } else {
                    // Docked beside the clock: never autoplay (no motion or
                    // sound competing with the clock). The first frame still
                    // previews; rotation stays on the photo timer and manual
                    // playback via native controls never disturbs it.
                    scheduleNext(rotateSec * 1000, false);
                }
            } else {
                $('audioWrap').hidden = false;
                const a = $('audioEl');
                a.src = url;
                if (POPUP) {
                    try { await a.play(); $('audioDisc').classList.add('playing'); } catch (e) {}
                    scheduleNext(Math.max(rotateSec * 1000, 5000) + 180000, false, true);
                } else {
                    // Docked: no autoplay, timer-only rotation (see video).
                    scheduleNext(rotateSec * 1000, false);
                }
            }
        } catch (err) {
            // Session died mid-slideshow: stop instead of pointlessly
            // skipping through every file (auth UI already updated).
            if (err && (err.authFailed || err.accessDenied)) {
                console.warn('[Media] show stopped:', file.name, err.message);
                renderEmpty(signedOutHint());
                return;
            }
            console.warn('[Media] show failed:', file.name, err);
            $('fileName').textContent = file.name + ' (failed to load — skipping…)';
            scheduleNext(3000, false);
        }
        syncControls();
        renderBrowse();
        updateFooter();
        preloadAround(currentIndex);
    }

    /* ---------------- auto-rotate ---------------------------------------- */
    function clearRotateTimer() {
        if (rotateTimer) { clearTimeout(rotateTimer); rotateTimer = null; }
    }

    // waitMs: how long before advancing. `safetyOnly` means a media element
    // is expected to drive the advance via `ended`; the timer is just a
    // backstop for files that never end.
    function scheduleNext(waitMs, afterMedia, safetyOnly) {
        clearRotateTimer();
        stopProgress();
        // BUGFIX: never advance while the user is browsing — the viewer is
        // hidden, so rotating there just burns bandwidth and surprises the
        // user on return. The wait restarts in resumeCurrent().
        if (viewMode === 'browse') { updateFooter(); return; }
        if (!playing || !files.length) { updateFooter(); return; }
        waitingAfterMedia = !!afterMedia;
        if (safetyOnly) {
            // No visible countdown while media plays; progress resumes for
            // the post-ended wait (see onMediaEnded).
            updateFooter('Playing…');
            rotateTimer = setTimeout(function () { step(1); }, waitMs);
            return;
        }
        startProgress(waitMs, afterMedia);
        rotateTimer = setTimeout(function () { step(1); }, waitMs);
        updateFooter();
    }

    function onMediaEnded() {
        if (!files.length) return;
        // Docked slideshow runs on the timer only: a manually-played media
        // ending must neither clear nor re-arm anything — leave the running
        // timer (and its countdown UI) completely alone.
        if (!POPUP) return;
        // Spec: audio/video wait `rotateSec` AFTER finishing before rotating.
        clearRotateTimer();
        if (viewMode === 'browse' || !playing) { updateFooter(); return; }
        scheduleNext(rotateSec * 1000, true, false);
    }

    function startProgress(lenMs, afterMedia) {
        stopProgress();
        progressLenMs = Math.max(lenMs, 1);
        progressStart = performance.now();
        const fill = $('progressFill');
        fill.classList.toggle('waiting', !!afterMedia);
        const tickBar = function (now) {
            const done = Math.min((now - progressStart) / progressLenMs, 1);
            fill.style.width = (done * 100).toFixed(1) + '%';
            if (done < 1) progressRaf = requestAnimationFrame(tickBar);
        };
        progressRaf = requestAnimationFrame(tickBar);
    }
    function stopProgress() {
        if (progressRaf) { cancelAnimationFrame(progressRaf); progressRaf = 0; }
        const fill = $('progressFill');
        if (fill) { fill.style.width = '0%'; fill.classList.remove('waiting'); }
    }

    function step(dir) {
        if (!files.length) return;
        showIndex(currentIndex + dir);
    }

    function setPlaying(on) {
        playing = !!on;
        if (!playing) {
            clearRotateTimer();
            stopProgress();
            try { $('videoEl').pause(); } catch (e) {}
            try {
                $('audioEl').pause();
                $('audioDisc').classList.remove('playing');
            } catch (e) {}
        } else if (files.length) {
            // Resume: re-show current item so its wait restarts cleanly.
            showIndex(currentIndex);
        }
        syncControls();
        updateFooter();
    }

    function syncControls() {
        const has = files.length > 0;
        $('prevBtn').disabled = !has;
        $('nextBtn').disabled = !has;
        $('playBtn').disabled = !has;
        $('playBtn').textContent = playing ? '⏸ Pause' : '▶ Play';
    }

    // Single status bar (see media.html .media-footer): auth + item count
    // live on the left (setAuthUI), slideshow state on the right here.
    // NOTE: no static "Every Xs" note — it duplicated the live countdown
    // ("Next in Xs"), so the interval only appears inside live messages.
    function updateFooter(overrideNote) {
        const dot = $('rotateDot'), note = $('rotateNote');
        if (!files.length) {
            if (dot) { dot.classList.add('paused'); dot.style.display = ''; }
            if (note) note.textContent = 'Sign in to load media';
            return;
        }
        // While browsing, the slideshow is suspended by design (see
        // setView) — the bottom-right note shows the last sync time instead.
        if (viewMode === 'browse' && !overrideNote) {
            if (dot) dot.style.display = 'none';
            if (note) note.textContent = lastSyncText ? 'Synced ' + lastSyncText : 'Browsing';
            return;
        }
        if (overrideNote) {
            if (dot) { dot.classList.remove('paused'); dot.style.display = ''; }
            if (note) note.textContent = overrideNote;
            return;
        }
        if (dot) { dot.classList.toggle('paused', !playing); dot.style.display = ''; }
        if (note) {
            if (!playing) note.textContent = 'Slideshow paused';
            else if (waitingAfterMedia) note.textContent = 'Next after ' + rotateSec + 's pause';
            else {
                const cur = files[currentIndex];
                note.textContent = (cur && (cur.kind === 'video' || cur.kind === 'audio'))
                    ? 'Advances ' + rotateSec + 's after playback'
                    : 'Next in ' + rotateSec + 's';
            }
        }
    }

    /* ---------------- view mode: viewer vs browse grid -------------------
       Entering Browse SUSPENDS the slideshow (timer cleared, hidden media
       paused); returning to Viewer resumes the current item's wait (see
       resumeCurrent). This fixes the bug where the 30s timer kept
       advancing the hidden viewer while browsing. */
    function setView(mode) {
        const next = (mode === 'browse') ? 'browse' : 'viewer';
        const changed = next !== viewMode;
        viewMode = next;
        try { localStorage.setItem(LOCAL_VIEW_KEY, viewMode); } catch (e) {}
        const viewer = $('viewerView'), browse = $('browseView');
        if (viewer) viewer.style.display = viewMode === 'viewer' ? 'flex' : 'none';
        if (browse) {
            browse.hidden = viewMode !== 'browse';
            browse.style.display = viewMode === 'browse' ? 'flex' : 'none';
        }
        if ($('viewerTab')) $('viewerTab').classList.toggle('active', viewMode === 'viewer');
        if ($('browseTab')) $('browseTab').classList.toggle('active', viewMode === 'browse');
        if (viewMode === 'browse') {
            // Suspend: no timer, no progress, hidden media paused. The
            // `playing` flag is left untouched so Viewer resumes cleanly.
            clearRotateTimer();
            stopProgress();
            try { $('videoEl').pause(); } catch (e) {}
            try { $('audioEl').pause(); $('audioDisc').classList.remove('playing'); } catch (e) {}
            renderBrowse();
            updateFooter();
        } else if (changed) {
            resumeCurrent();
        }
    }

    // Restart the current item's wait/playback after returning from Browse.
    // Photos restart their countdown; video/audio resume in place (no
    // re-download — the blob URL is cached) with a fresh safety backstop.
    function resumeCurrent() {
        if (!playing || !files.length) { updateFooter(); return; }
        const cur = files[currentIndex];
        if (!cur) { updateFooter(); return; }
        if (cur.kind === 'photo' && !$('photoEl').hidden && $('photoEl').src) {
            scheduleNext(rotateSec * 1000, false);
            return;
        }
        if ((cur.kind === 'video' || cur.kind === 'audio')) {
            // Docked: no autoplay on return either — fresh photo-style timer.
            if (!POPUP) { scheduleNext(rotateSec * 1000, false); return; }
            const el = cur.kind === 'video' ? $('videoEl') : $('audioEl');
            if (el && el.src && !el.ended) {
                stopProgress();
                updateFooter('Playing…');
                try {
                    const p = el.play();
                    if (p && p.catch) p.catch(function () {});
                } catch (e) {}
                if (cur.kind === 'audio') {
                    try { $('audioDisc').classList.add('playing'); } catch (e) {}
                }
                clearRotateTimer();
                rotateTimer = setTimeout(function () { step(1); },
                    Math.max(rotateSec * 1000, 5000) + (cur.kind === 'video' ? 120000 : 180000));
                return;
            }
        }
        showIndex(currentIndex);
    }

    function readLocalView() {
        try {
            return localStorage.getItem(LOCAL_VIEW_KEY) === 'browse' ? 'browse' : 'viewer';
        } catch (e) { return 'viewer'; }
    }

    /* ---------------- thumbnails: direct <img>, lazy ----------------------
       BUGFIX (CORS): thumbnailLink lives on lh3.googleusercontent.com,
       which rejects cross-origin fetch() with an Authorization header, so
       downloading thumbnails as blobs always fails. The fix is to NOT
       fetch at all: the thumbnailLink is a signed capability URL, and
       plain <img src> display is exempt from CORS. Tiles therefore render
       <img src="thumbnailLink"> directly (resized to =s400, a few KB).
       The Browse grid still NEVER downloads full files — those are only
       fetched when a tile is opened in the Viewer. Images are assigned
       lazily as tiles scroll into view (IntersectionObserver, 200px
       margin) with loading="lazy", so a 500-file folder doesn't fire 500
       requests at once. Audio has no Drive thumbnail -> icon tile. */
    function thumbSrc(file) {
        // Use Drive's thumbnailLink exactly as returned (native =s220, a few
        // KB — the same frame the Drive web UI shows, zero file download).
        // No size rewrite: mangling the URL params is what can turn a valid
        // video thumbnail into a broken image (icon fallback).
        try {
            const link = file && file.thumbnailLink;
            if (typeof link !== 'string' || !link) return null;
            return link;
        } catch (e) { return file && file.thumbnailLink; }
    }

    function thumbIcon(kind) {
        return kind === 'video' ? '🎬' : kind === 'audio' ? '🎵' : '🖼️';
    }

    function makeThumbImg(file, src) {
        const img = document.createElement('img');
        img.src = src;
        img.alt = file ? file.name : '';
        img.loading = 'lazy';
        // Broken/expired thumbnailLink -> fall back to the icon tile
        // instead of a broken-image glyph.
        img.onerror = function () {
            const holder = img.parentElement;
            if (!holder) return;
            img.remove();
            if (!holder.textContent) holder.textContent = thumbIcon(file && file.kind);
        };
        return img;
    }

    // Upgrade a single tile to the cached FULL blob (e.g. after the viewer
    // or neighbour preload downloaded it) without re-rendering the grid.
    // PHOTOS ONLY: a video/audio blob is unrenderable in <img> — swapping
    // it in fires onerror and destroys the working thumbnailLink tile.
    function paintThumb(fileId) {
        const grid = $('browseGrid');
        if (!grid || !objectUrls[fileId]) return;
        const f = files.find(function (x) { return x.id === fileId; });
        if (!f || f.kind !== 'photo') return;
        const cell = grid.querySelector('[data-file-id="' + fileId + '"] .browse-thumb');
        if (!cell) return;
        const img = cell.querySelector('img');
        if (img && img.src !== objectUrls[fileId]) img.src = objectUrls[fileId];
    }

    function ensureThumbObserver() {
        if (thumbObserver || !('IntersectionObserver' in window)) return thumbObserver;
        thumbObserver = new IntersectionObserver(function (entries) {
            entries.forEach(function (en) {
                if (!en.isIntersecting) return;
                const cell = en.target;
                thumbObserver.unobserve(cell);
                if (cell.getAttribute('data-thumb-loaded')) return;
                const id = cell.getAttribute('data-file-id');
                const file = files.find(function (f) { return f.id === id; });
                if (!file) return;
                cell.setAttribute('data-thumb-loaded', '1');
                const holder = cell.querySelector('.browse-thumb');
                if (!holder || holder.querySelector('img')) return;
                // Photo blobs render in <img>; video/audio blobs don't (they
                // would onerror and kill the thumbnailLink tile), so tiles
                // for those kinds always use thumbnailLink/icon.
                const full = (file.kind === 'photo') ? objectUrls[file.id] : null;
                const src = full || thumbSrc(file);
                if (!src) return;
                holder.textContent = '';
                holder.classList.remove('video', 'audio');
                holder.appendChild(makeThumbImg(file, src));
            });
        }, { root: $('browseGrid'), rootMargin: '200px', threshold: 0.01 });
        return thumbObserver;
    }

    // Thumbnail grid: tiles render instantly as icon placeholders; the
    // <img> is attached lazily on scroll (or immediately where
    // IntersectionObserver is unavailable). Tapping a tile jumps the
    // viewer to that item (full file downloads only then).
    function renderBrowse() {
        const grid = $('browseGrid'), count = $('browseCount');
        if (!grid) return;
        if (thumbObserver) { try { thumbObserver.disconnect(); } catch (e) {} thumbObserver = null; }
        grid.innerHTML = '';
        if (count) count.textContent = '';
        syncRefreshBtn();
        if (!files.length) {
            const s = document.createElement('div');
            s.className = 'browse-empty';
            s.innerHTML = POPUP ? 'Nothing here yet.<br>Tap Sign In above.'
                                : 'Nothing here yet.<br>Tap Sign In in the gallery.';
            grid.appendChild(s);
            return;
        }
        const observer = ensureThumbObserver();
        files.forEach(function (f, i) {
            const cell = document.createElement('button');
            cell.type = 'button';
            cell.className = 'browse-cell' + (i === currentIndex ? ' active' : '');
            cell.title = f.kind === 'video' && f.durationMs > 0
                ? f.name + ' (' + Math.round(f.durationMs / 1000) + 's)'
                : f.name;
            cell.setAttribute('data-file-id', f.id);

            const thumb = document.createElement('span');
            thumb.className = 'browse-thumb' + (f.kind === 'video' ? ' video' : f.kind === 'audio' ? ' audio' : '');
            // Only photo blobs are <img>-renderable; video/audio blobs would
            // onerror into the icon fallback (see paintThumb).
            const full = (f.kind === 'photo') ? objectUrls[f.id] : null;
            const link = thumbSrc(f);
            if (full) {
                // Already have the full file (viewed/preloaded): best quality.
                thumb.classList.remove('video', 'audio');
                thumb.appendChild(makeThumbImg(f, full));
                cell.setAttribute('data-thumb-loaded', '1');
            } else if (f.kind === 'audio' || !link) {
                thumb.textContent = thumbIcon(f.kind);
            } else {
                // Placeholder until the tile scrolls into view; the
                // observer then attaches the direct thumbnailLink <img>.
                // No fetch(), no CORS — plain image display is exempt.
                thumb.textContent = thumbIcon(f.kind);
                if (observer) observer.observe(cell);
                else {
                    thumb.textContent = '';
                    thumb.classList.remove('video', 'audio');
                    thumb.appendChild(makeThumbImg(f, link));
                    cell.setAttribute('data-thumb-loaded', '1');
                }
            }

            const name = document.createElement('span');
            name.className = 'browse-name';
            name.textContent = f.name;

            cell.appendChild(thumb);
            cell.appendChild(name);
            cell.addEventListener('click', function () {
                setView('viewer');
                showIndex(i);
            });
            grid.appendChild(cell);
        });
    }

    /* ---------------- rotation interval (parent-owned) -------------------
       Hard cap matches the parent (script.js slider, 5–120s) so the two
       sides can never disagree. */
    const ROTATE_MIN = 5, ROTATE_MAX = 120;
    function applyRotateSec(sec, persistLocal) {
        const n = Math.round(Number(sec));
        if (!isFinite(n)) return;
        rotateSec = Math.min(ROTATE_MAX, Math.max(ROTATE_MIN, n));
        if (persistLocal) {
            try { localStorage.setItem(LOCAL_INTERVAL_KEY, String(rotateSec)); } catch (e) {}
        }
        updateFooter();
        // Restart the current wait with the new interval when showing a photo.
        const cur = files[currentIndex];
        if (playing && cur && cur.kind === 'photo' && !$('photoEl').hidden) {
            scheduleNext(rotateSec * 1000, false);
        }
    }

    function readLocalInterval() {
        try {
            const raw = localStorage.getItem(LOCAL_INTERVAL_KEY);
            const n = Math.round(Number(raw));
            if (isFinite(n) && n >= ROTATE_MIN && n <= ROTATE_MAX) return n;
        } catch (e) {}
        return DEFAULT_ROTATE_SEC;
    }

    window.addEventListener('message', function (e) {
        const data = e.data;
        if (!data || typeof data !== 'object') return;
        if (data.type === 'media-config' && typeof data.rotateSec !== 'undefined') {
            applyRotateSec(data.rotateSec, false);
        } else if (data.type === 'media-auth' && typeof data.action === 'string') {
            if (data.action === 'signin' || data.action === 'reload') requestSignIn();
            else if (data.action === 'signout') signOut();
            else if (data.action === 'refresh') refreshLibrary();
            else if (data.action === 'status') {
                // Parent re-opened Settings and wants a fresh status push.
                const dot = $('authDot');
                setAuthUI(dot ? dot.classList.contains('signed') : !!getSess(),
                    $('authStatus') ? $('authStatus').textContent : undefined);
            }
        }
    });
    // Ask the parent for the persisted interval on boot (parent may have
    // loaded this iframe before attaching its own `load` bridge).
    function queryParentConfig() {
        try {
            if (window.parent && window.parent !== window) {
                window.parent.postMessage({ type: 'media-config-query' }, '*');
                window.parent.postMessage({ type: 'media-auth-query' }, '*');
            }
        } catch (e) {}
    }

    /* ---------------- boot ----------------------------------------------- */
    document.addEventListener('DOMContentLoaded', function () {
        let booted = false;
        function wireStaticOnce() {
            if (booted) return; booted = true;
            rotateSec = readLocalInterval();
            viewMode = readLocalView();
            $('prevBtn').addEventListener('click', function () { step(-1); });
            $('nextBtn').addEventListener('click', function () { step(1); });
            $('playBtn').addEventListener('click', function () { setPlaying(!playing); });
            if ($('viewerTab')) $('viewerTab').addEventListener('click', function () { setView('viewer'); });
            if ($('browseTab')) $('browseTab').addEventListener('click', function () { setView('browse'); });
            if ($('refreshBtn')) $('refreshBtn').addEventListener('click', refreshLibrary);
            // Header: pop-out opens the standalone full-tab (bus-panel pattern).
            if ($('popoutBtn')) $('popoutBtn').addEventListener('click', function () {
                try { window.open('media.html?popup=1', '_blank', 'noopener'); } catch (e) {}
            });
            // Header auth button is Sign Out only — Sign In is the real
            // GIS button (header popup + inline), always opening the chooser.
            if ($('authBtn')) $('authBtn').addEventListener('click', function () { signOut(); });
            if (POPUP) {
                const emptyTitle = document.querySelector('.media-header-subtitle');
                if (emptyTitle) emptyTitle.textContent = 'Photo · Audio · Video · Full Tab';
            }
            $('videoEl').addEventListener('ended', onMediaEnded);
            $('audioEl').addEventListener('ended', function () {
                $('audioDisc').classList.remove('playing');
                onMediaEnded();
            });
            // Manual playback must not disturb the slideshow UI. Popup:
            // playback owns rotation, so reflect it. Docked: the timer owns
            // rotation, so leave the countdown alone (disc still spins).
            $('videoEl').addEventListener('play', function () { if (POPUP) { stopProgress(); updateFooter('Playing…'); } });
            $('audioEl').addEventListener('play', function () {
                $('audioDisc').classList.add('playing');
                if (POPUP) { stopProgress(); updateFooter('Playing…'); }
            });
            $('videoEl').addEventListener('pause', function () {
                if (POPUP && playing && !$('videoEl').hidden && !$('videoEl').ended) updateFooter('Paused video — slideshow waits');
            });
            setView(viewMode);
            syncControls();
            renderBrowse();
            updateFooter();
            ['signInBtn', 'signInBtnBody'].forEach(function (id) {
                const btn = $(id);
                if (btn) btn.addEventListener('click', startRedirectSignIn);
            });
            queryParentConfig();
        }
        async function bootBroker() {
            wireStaticOnce();
            setAuthUI(!!getSess(), 'Connecting…');
            try {
                await loadBrokerConfig();
            } catch (e) {
                console.error('[Media] backend config failed:', e);
                setAuthUI(false, 'Backend not configured — check Script Properties');
                renderEmpty('Backend not configured.<br>Set CFG_CLIENT_ID / CFG_FOLDER_ID in Script Properties.');
                return;
            }
            if (await consumeRedirectToken()) return;
            if (getSess()) {
                const email = getEmail();
                setAuthUI(true, 'Signed in (restored)' + (email ? ' · ' + email : ''));
                loadLibrary();
            } else {
                setAuthUI(false, 'Not signed in — ' + signinHint());
            }
        }
        try { bootBroker(); }
        catch (err) { console.error('[Media] boot failed:', err); }
    });
})();
