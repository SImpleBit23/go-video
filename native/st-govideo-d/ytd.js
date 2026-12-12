'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// st-govideo-d daemon (Go Video): plays a video on the MGU. Audio goes through BMW's
// MediaPlayer over SOME/IP, video through
// ytdec, paced by the MediaPlayer clock. The app talks to it on /run/st-govideo-d/ctl.sock (JSON
// lines; README.md has the protocol). Node 8: no ?. / ?? / catch without binding.
// 0.1.6: feed{which, items, shelves:[{title, items}]}, items carry meta (the tile's second line).
// The car fetches (ytfetch.py), searches (InnerTube) and makes thumbs (thumb.js) itself, all as the fetch uid; playback starts while the video is still being fetched.
// 0.5.0: downloads (library / download / remove, cache/saved/<id>): kept until removed, played with no network.
// It never exits on its own: a stray exception is logged, audio is released, it goes idle.
const fs = require('fs');
const path = require('path');
const net = require('net');
const https = require('https');
const crypto = require('crypto');
const cp = require('child_process');
const readline = require('readline');

const ID_RE = /^-?[1-9][0-9]{0,19}_[1-9][0-9]{0,19}$/;
const isVid = (id) => typeof id === 'string' && ID_RE.test(id);   // (String(['x...']) would pass ID_RE, then break path.join)
const SOURCE_ID = 1046, SINK_ID = 1024;
const MEDIA_FILES = ['audio.m4a', 'index.bin', 'video.h264'];
// a video's folder: BMW's media engine (its own uid, no capabilities) opens audio.m4a in it, so it must be able to
// pass through; no read bit, so nobody lists it (and the cache above is 0711: the video ids aren't listed either)
const VIDEO_DIR_MODE = 0o711;
// thumb.rgba length -> [w, h]: 160x90 in caches from older proxies, 320x180 since 0.1.6
const THUMB_SIZES = { 57600: [160, 90], 230400: [320, 180] };
const VERSION = '0.1.6';   // component.json's (test_ytd.js checks): sent with a log report
// the day this build was released (UTC), bumped with VERSION at each release (tools/release.py refuses one in the
// future). A head unit clock before it is provably wrong: only then does TLS skip the certificate dates (certTime)
const BUILT = '2026-11-21';
// what `hello` says this build answers for real. The frozen names: health, related, hist (feed hist|liked), ytdlp,
// remote, proxy, stream, download (library, download, remove, auto_download). A package adds its name here (through the integrator) once its command works
const CAPS = ['related', 'hist', 'health', 'remote', 'ytdlp', 'download', 'vk'];
const LANG_RE = /^[a-z]{2}$/, REGION_RE = /^[A-Z]{2}$/;   // hello's lang ("ru") and region ("RU")
// the log relay (send_logs posts <REPORT_URL>/v1/report): the only place reports go. GO_VIDEO_REPORT_URL or opts.reportUrl override it
const REPORT_URL = null;
const RING_MAX = 1500, REPORT_MAX = 200 * 1024, OS_MAX = 2048; // log lines kept for a report; its log and os caps (bytes)

function defaults() {
    const env = process.env;
    const here = __dirname;
    return {
        someip: env.GO_VIDEO_SOMEIP || '/usr/lib/someip.node',
        srcGen: env.GO_VIDEO_SRCGEN || '/usr/lib/oap-mainapp/src-gen',
        // where a service MainApp's src-gen lacks is described from (Audio.descriptions): the unit's SOME/IP catalog, the
        // firmware's own generator (inside AppManagement.js), and kit/tools/oapgen/gen.js (shipped as oapgen.js) to load it
        catalog: env.GO_VIDEO_CATALOG || '/etc/oap/someip/someip-interfaces.json',
        appMgmt: '/usr/lib/oap-mainapp/src/AppManagement/AppManagement.js',
        oapgen: path.join(here, 'oapgen.js'),
        someipGenCmd: [process.execPath, __filename, '--someip-gen'],
        someipRetryMs: 5000, // the SOME/IP services not up yet (boot): tried again after this
        ytdec: env.GO_VIDEO_YTDEC || path.join(here, 'ytdec'),
        cacheDir: env.GO_VIDEO_CACHE || '/var/opt/st-govideo-d/cache',
        logDir: env.GO_VIDEO_LOGDIR || '/var/opt/st-govideo-d/log',
        sock: env.GO_VIDEO_SOCK || '/run/st-govideo-d/ctl.sock',
        sockGid: 12202, // tm_oap_app
        accountFile: env.GO_VIDEO_ACCOUNT || '/var/opt/st-govideo-d/state/account.json',
        reportUrl: env.GO_VIDEO_REPORT_URL || REPORT_URL,
        reportTimeoutMs: 30000,
        ytRequest: null,     // null: each request in a child as the fetch uid (fetchRequest)
        // the fetch uid's pick (pickFetchUid) and the helper it runs
        stateDir: env.GO_VIDEO_STATE || '/var/opt/st-govideo-d/state',
        etcDir: '/etc',
        oapRoot: '/var/opt/public/oap',
        mgrUid: 12201,       // MainApp's uid: its registry must be owned by it (or root)
        toolRoot: '/var/opt',
        procDir: '/proc',
        mainapps: MAINAPPS,
        fetchCmd: [process.execPath, '--max-http-header-size=65536', __filename, '--fetch'],
        fetcher: ['/var/opt/mgu-python/current/bin/python3', '-I', path.join(here, 'vkfetch.py')],
        thumbCmd: ['/var/opt/jap-node22/current/bin/node', path.join(here, 'thumb.js')],
        startVideoMs: 4000,  // video fetched ahead before playback starts (later the buffering pause covers a slow link)
        fetchRetryMs: [3000, 8000], // a fetch failing before playback (the network): tried again after these waits
        h264Only: true, // internal escape hatch: never VP9 (ytfetch.py --avc1)
        spare: true,         // keep a ytfetch.py serve (yt-dlp loaded) waiting while the app is in use
        warmMs: 600000,      // ... for this long after the app's last command
        infoMaxMs: 1500000,
        leaseFile: '/run/mgu-uplink/lease.json',
        ytdlpFirstMs: 120000,      // yt-dlp updates (ytfetch.py update): looked for this long after start,
        ytdlpEveryMs: 86400000,    // ... then once a day,
        ytdlpRetryMs: 3600000,     // ... an hour after a failed look, and after a failed play once this long has passed
        ytdlpMaxMs: 900000,        // ... and a look still running after this long is killed
        resume: true,        // a play starts where the video was left (positions.json)
        sponsorBlock: 'https://sponsor.ajay.app/api/skipSegments/',
        skip: ['sponsor', 'selfpromo', 'interaction', 'intro'], // SponsorBlock categories skipped (the play's own `skip` wins)
        sbCategories: ['sponsor', 'selfpromo', 'interaction', 'intro', 'outro', 'music_offtopic'], // looked up, sent in extras  // a prefetched stream lookup is used this long (ytfetch: 30 min, URLs: ~6 h)
        streamStallMs: 20000, // fall back if an exhausted VK buffer stops making progress
        headMarginMs: 1500,  // on the head file: wait for audio.m4a this close to the head's end
        audioRetryMs: 1000,  // the audio start (connect + playFile) failed: tried once more after this
        underrunWaitMs: 500, // the player ran dry (underrun): started again at the clock after this
        thumbMax: 150,
        ytTimeoutMs: 10000,
        keep: 0,             // played videos kept in the cache besides the downloads (0: deleted once played)
        minFreeMb: 4096,
        dlStopFreeMb: 1024,  // a download under way stops below this much free (it starts again from scratch with minFreeMb)     // a download starts only with this much free where the cache is (/var/opt, shared with the Store)
        freeMb: null,        // (tests) dir -> MB free; null: df
        heldStopMs: 3000,    // paused but the player plays on: STOP again at most this often, then release the audio
        dlNetWaitMs: 60000,  // a download failing for the network (not counted): the queue waits this long
        dlTries: 3,          // a download failing this often (network, not the video) is given up until it is asked again
        autoEveryMs: 1800000, // auto-downloads: Subscriptions looked at this often, on Wi-Fi only
        autoMaxS: 3600,      // ... and longer videos left out
        watchdogMs: 5000,
        tickMs: 5000,
        availWaitMs: 5000,
        log: function (m) { console.log(new Date().toISOString() + ' ' + m); }
    };
}

function monoMs() {
    const t = process.hrtime(); // CLOCK_MONOTONIC on Linux
    return Math.floor(t[0] * 1000 + t[1] / 1e6);
}
// the app's Video quality: 360 | 480 | 720, else auto: 720 on Wi-Fi (the uplink's wlan*) or no uplink known, 480 on phone data
function qualityHeight(q, lease) {
    if ([360, 480, 720].indexOf(Number(q)) >= 0) return Number(q);
    return lease && lease.interface && !/^wlan/.test(String(lease.interface)) ? 480 : 720;
}
// members-only (or members-first) videos: a badge somewhere in the tile, its shape unknown (no capture) - matched on the text
// shortcut: a JSON scan of the tile, swap for the badge's field once a real members tile is captured
const isMembers = (t) => /BADGE_STYLE_TYPE_MEMBERS|"Members (only|first)"/i.test(JSON.stringify(t));
// live now or upcoming (a premiere): the overlay's style (LIVE / UPCOMING) or its English text, a lockup's LIVE badge, a
// LIVE_NOW line badge; never a length
// shortcut: the values are YouTube's live enums from its other clients, no TVHTML5 live capture in test/; check on the first one
const LIVE_VALUES = ['LIVE', 'UPCOMING', 'THUMBNAIL_OVERLAY_BADGE_STYLE_LIVE', 'BADGE_STYLE_TYPE_LIVE_NOW'];
const isLive = (marks, duration) => duration === null && marks.some((x) => LIVE_VALUES.indexOf(x) >= 0);
// \bage\b: "confirm your age", "age-restricted"; never yt-dlp's "Unable to download API page / webpage" (the network)
const PERMANENT_RE = /unavailable|private|removed|terminated|copyright|members|\bage\b|not available in your country|can't be played|can't play|head unit clock|blocking this connection/i;   // the last: ytfetch.py BOT_MSG, no retry nor yt-dlp update
// a fetch that failed for the network (the car offline), not for the video
const NET_RE = /internet uid|name resolution|resolve|getaddrinfo|EAI_AGAIN|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|ECONNREFUSED|ECONNRESET|ETIMEDOUT|timed out|unreachable|No route to host|Connection refused|urlopen error|offline/i;
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
function withTimeout(p, ms, what) {
    return new Promise(function (resolve, reject) {
        const t = setTimeout(function () { reject(new Error(what + ' timed out')); }, ms);
        p.then(function (v) { clearTimeout(t); resolve(v); }, function (e) { clearTimeout(t); reject(e); });
    });
}
// root-owned trees only: a fetch-uid folder goes through Daemon.rmTree (a symlink swapped in between lstat and
// readdir would point root elsewhere)
function rmrf(p) {
    let st;
    try { st = fs.lstatSync(p); } catch (e) { return; }
    if (st.isDirectory()) {
        fs.readdirSync(p).forEach(function (n) { rmrf(path.join(p, n)); });
        fs.rmdirSync(p);
    } else {
        fs.unlinkSync(p);
    }
}
function mkdirp(p) {
    if (fs.existsSync(p)) return;
    mkdirp(path.dirname(p));
    fs.mkdirSync(p, 0o755);
}

// ---------------------------------------------------------------- playback cache (a played video goes, a download stays)
// the downloads asked for: cache/saved/<id> (root's, 0700), a JSON marker {title, channel, duration_s, height, at, auto?,
// failed?}; the files are the video's folder as a play leaves it. Kept until removed: prune and the thumbs' cap skip them
const SAVED_DIR = 'saved';
// null when saved/ is there but cannot be read: the cleanups then delete nothing (none would be known as a download)
function savedIds(cacheDir) {
    try { return fs.readdirSync(path.join(cacheDir, SAVED_DIR)).filter((n) => ID_RE.test(n)); } catch (e) { return e.code === 'ENOENT' ? [] : null; }
}
// MB free in dir's file system (Node 8 has no statfs: df -Pk), null when it cannot be read
function freeMb(dir) {
    try {
        const l = cp.execFileSync('df', ['-Pk', dir], { encoding: 'utf8', timeout: 3000 }).trim().split('\n').pop().trim().split(/\s+/);
        const kb = Number(l[l.length - 3]);
        return kb >= 0 ? Math.floor(kb / 1024) : null;
    } catch (e) { return null; }
}
// a file in a folder the fetch uid owns, read by root: no symlink (last component), only a regular file (a FIFO would
// block root, a device feed it forever), ok(size) true; read from that fd. null on anything else (treated as missing)
function readFetchFile(f, ok) {
    let fd = null;
    try {
        fd = fs.openSync(f, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const st = fs.fstatSync(fd);
        if (!st.isFile() || !ok(st.size)) return null;
        const b = Buffer.alloc(st.size);
        let n = 0, r = 1;
        while (n < b.length && r > 0) { r = fs.readSync(fd, b, n, b.length - n, n); n += r; }
        return n === b.length ? b : null;
    } catch (e) {
        return null;
    } finally {
        if (fd !== null) { try { fs.closeSync(fd); } catch (e) { /* closed */ } }
    }
}
const META_MAX = 64 << 10;
function readMeta(dir, id) {
    try {
        const b = readFetchFile(path.join(dir, 'meta.json'), (n) => n <= META_MAX); // ytfetch writes it
        if (!b) throw new Error('no meta');
        const m = JSON.parse(b.toString('utf8'));
        return { id: id, title: m.title || id, channel: m.channel || '', duration_s: m.duration_s || null };
    } catch (e) { return { id: id, title: id, channel: '', duration_s: null }; }
}
// enough to start without a fetch. No video.h264.part: play() stops any fetcher first, so a .part is a
// dead fetch's leftover that would never complete (fetched again instead)
function isPlayable(dir) {
    const has = (n) => fs.existsSync(path.join(dir, n));
    return has('audio.m4a') && !has('audio.m4a.part') && has('index.bin') && has('video.h264');
}
function isReady(dir) {
    let names;
    try { names = fs.readdirSync(dir); } catch (e) { return false; }
    if (names.some(function (n) { return /\.part$/.test(n); })) return false;
    return MEDIA_FILES.every(function (n) { return names.indexOf(n) >= 0; });
}
function listCache(cacheDir) {
    let names;
    try { names = fs.readdirSync(cacheDir); } catch (e) { return []; }
    const out = [];
    names.forEach(function (n) {
        if (!ID_RE.test(n)) return;
        const dir = path.join(cacheDir, n);
        let st;
        try { st = fs.statSync(dir); } catch (e) { return; }
        if (!st.isDirectory()) return;
        const item = readMeta(dir, n);
        item.ready = isReady(dir);
        item.mtime = st.mtime.getTime();
        out.push(item);
    });
    out.sort(function (a, b) { return b.mtime - a.mtime; });
    return out;
}
// SponsorBlock answers, cache/.sb/<id>.json: root's (0700), never in a video's folder, which the fetch uid owns
const SB_DIR = '.sb';
// Keep the `keep` most recent ids (dir mtime); never the protected ones (playing/preparing) nor the saved ones (downloads,
// not counted in keep). rm: how a folder goes (the daemon's rmTree; rmrf by default). .sb/<id>.json (SponsorBlock, root's)
// goes with its video's folder.
function pruneCache(cacheDir, keep, protect, log, rm, saved) {
    const items = listCache(cacheDir);
    const removed = [];
    let kept = 0;
    items.forEach(function (it) {
        if (saved && saved.indexOf(it.id) >= 0) return;
        if (protect.indexOf(it.id) >= 0) { kept++; return; }
        if (kept < keep) { kept++; return; }
        try { (rm || rmrf)(path.join(cacheDir, it.id)); removed.push(it.id); } catch (e) { log('lru: ' + it.id + ': ' + e.message); }
    });
    if (removed.length) log('lru removed ' + removed.join(','));
    const sb = path.join(cacheDir, SB_DIR);
    list(sb).forEach(function (n) {
        const id = n.replace(/\.json$/, '');
        if (protect.indexOf(id) < 0 && !fs.existsSync(path.join(cacheDir, id))) { try { fs.unlinkSync(path.join(sb, n)); } catch (e) { /* gone */ } }
    });
    return removed;
}

// ---------------------------------------------------------------- the fetch uid
// mgu-uplink lets out only the uids it lists, never root: every youtube.com request runs in a child
// as our own "fetch" uid, which the uplink learns from uids.d/st-govideo-d (written here, and by the deploy
// tool from state/internet-uids). Picked as mgu-updater's js/uids.js picks its own: the lowest free
// number above MainApp's app uid ranges, kept in state/uids.json while nothing else holds it.
const SELF = 'st-govideo-d';
const MAX_UID = 60000; // login.defs UID_MAX
const MAINAPPS = [{ root: '/usr/lib/oap-mainapp', hmi: 'HmiMain3D' }, { root: '/usr/lib/oap-mainapp21', hmi: 'Hmi8' }];
const lines = (f) => { try { return fs.readFileSync(f, 'utf8').split('\n'); } catch (e) { return []; } };
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return null; } };
const list = (d) => { try { return fs.readdirSync(d); } catch (e) { return []; } };
const isId = (n) => n > 0 && n === Math.floor(n);
const inRanges = (cfg, u) => !!cfg && cfg.ranges.some((r) => u >= r.min && u <= r.max);

// MainApp's app uid ranges [{min,max}] and own uids, from the config of the MainApp the unit runs; null unknown
function mainappRanges(o) {
    const have = o.mainapps.filter((m) => fs.existsSync(path.join(m.root, 'config', 'base.json')));
    let m = have.length === 1 ? have[0] : null;
    if (have.length > 1) {
        const running = list(o.procDir).filter((n) => /^\d+$/.test(n)).map((n) => (lines(path.join(o.procDir, n, 'comm'))[0] || '').trim());
        const which = have.filter((x) => running.indexOf(x.hmi) >= 0);
        m = which.length === 1 ? which[0] : null;
    }
    const c = m && readJson(path.join(m.root, 'config', 'base.json'));
    if (!c) return null;
    const rse = c.usableUidsAndGidsRse || {};
    const ranges = [c.usableUidsAndGids].concat(Object.keys(rse).map((k) => rse[k]))
        .filter((r) => r && isId(Number(r.min)) && Number(r.max) >= Number(r.min)).map((r) => ({ min: Number(r.min), max: Number(r.max) }));
    return ranges.length ? { ranges: ranges, own: (Array.isArray(c.mainAppUids) ? c.mainAppUids : []).map(Number).filter(isId) } : null;
}
// every uid and gid in use: /etc/passwd and group, OAP apps (oap_<uid> folders, MainApp's registry and
// uids.txt), other components' uplink drop-ins, mgu-updater's uids.json, MainApp's own; procs: running ones
function takenIds(o, cfg, procs) {
    const ids = {};
    const add = (v) => { const n = Number(v); if (String(v).trim() !== '' && isId(n)) ids[n] = true; };
    lines(path.join(o.etcDir, 'passwd')).forEach((l) => { const f = l.split(':'); add(f[2] || ''); add(f[3] || ''); });
    lines(path.join(o.etcDir, 'group')).forEach((l) => add(l.split(':')[2] || ''));
    list(o.oapRoot).forEach((n) => { const m = /^oap_(\d+)$/.exec(n); if (m) add(m[1]); });
    const mgr = path.join(o.oapRoot, 'oap_12201');
    list(path.join(mgr, 'data', 'apps')).forEach((n) => { const e = readJson(path.join(mgr, 'data', 'apps', n)); add(e && e.userId !== undefined ? e.userId : ''); });
    lines(path.join(mgr, 'security', 'uids.txt')).forEach((l) => add(l.split('=')[0]));
    const dropins = path.join(o.toolRoot, 'mgu-uplink', 'uids.d');
    list(dropins).filter((n) => n !== SELF && !/^\./.test(n))
        .forEach((n) => lines(path.join(dropins, n)).forEach((l) => l.split('#')[0].split(/[\s,]+/).forEach(add)));
    const upd = readJson(path.join(o.toolRoot, 'mgu-updater', 'state', 'uids.json')) || {};
    Object.keys(upd).forEach((k) => add(upd[k]));
    (cfg ? cfg.own : []).forEach(add);
    if (procs) {
        list(o.procDir).filter((n) => /^\d+$/.test(n)).forEach((pid) => lines(path.join(o.procDir, pid, 'status')).forEach((l) => {
            const m = /^[UG]id:\s+(.*)$/.exec(l);
            if (m) m[1].split(/\s+/).forEach(add);
        }));
    }
    return ids;
}
function writeIfChanged(file, text, mode) {
    try { if (fs.readFileSync(file, 'utf8') === text) return; } catch (e) { /* not there yet */ }
    fs.writeFileSync(file + '.tmp', text, { mode: mode });
    fs.renameSync(file + '.tmp', file);
}
// the kept uid of a role ('fetch', or 'web': the phone remote's server, remote.js) while nothing else holds it, else a
// new pick; kept in state/uids.json ({fetch, web}). Only the fetch uid is written for the uplink (internet-uids, uids.d):
// the web uid has no internet. Each role's uid counts as taken for the other. The fetch uid: the lowest free above
// MainApp's app uid ranges, as mgu-updater picks its own; the web uid: the highest free below MAX_UID, so a later pick
// by another component going up (which cannot see a uid in no uplink drop-in) does not land on it. null: none (logged)
function pickUid(o, key) {
    const map = readJson(path.join(o.stateDir, 'uids.json')) || {};
    const kept = Number(map[key]), name = key === 'fetch' ? 'internet uid' : key + ' uid';
    const others = Object.keys(map).filter((k) => k !== key).map((k) => Number(map[k])).filter(isId);
    const cfg = mainappRanges(o);
    const inRange = (u) => inRanges(cfg, u);
    const taken = (procs) => { const t = takenIds(o, cfg, procs); others.forEach((u) => { t[u] = true; }); return t; };
    let uid = null;
    if (isId(kept) && (key === 'fetch' || kept <= MAX_UID) && !taken(false)[kept] && !inRange(kept)) uid = kept;   // (a fetch uid kept from before 0.4.1 may sit above)
    else if (cfg) {
        const all = taken(true), up = key === 'fetch', step = up ? 1 : -1, low = Math.max.apply(null, cfg.ranges.map((r) => r.max)) + 1;
        let u = up ? low : MAX_UID;
        while (u <= MAX_UID && u >= low && (all[u] || inRange(u))) u += step;
        if (u <= MAX_UID && u >= low) { uid = u; o.log(name + ': ' + u + (isId(kept) ? ' (' + kept + ' is taken)' : '')); }
    }
    if (uid === null) {
        o.log(name + ': none: ' + (cfg ? 'no free uid below ' + MAX_UID : "MainApp's config/base.json (its app uid ranges) cannot be read"));
        return null;
    }
    if (!fs.existsSync(o.stateDir)) { mkdirp(path.dirname(o.stateDir)); fs.mkdirSync(o.stateDir, 0o700); }
    const next = {};
    Object.keys(map).forEach((k) => { if (/^[a-z]{1,16}$/.test(k) && isId(Number(map[k]))) next[k] = Number(map[k]); });
    next[key] = uid;
    writeIfChanged(path.join(o.stateDir, 'uids.json'), JSON.stringify(next) + '\n', 0o644);
    if (key !== 'fetch') return uid;
    writeIfChanged(path.join(o.stateDir, 'internet-uids'), uid + '\n', 0o644);
    const uplink = path.join(o.toolRoot, 'mgu-uplink');
    if (fs.existsSync(path.join(uplink, 'current')) || fs.existsSync(path.join(uplink, 'uids.d'))) {
        try { mkdirp(path.join(uplink, 'uids.d')); writeIfChanged(path.join(uplink, 'uids.d', SELF), uid + '\n', 0o644); } catch (e) { o.log('internet uid: uplink drop-in: ' + e.message); }
    }
    return uid;
}
function pickFetchUid(o) { return pickUid(o, 'fetch'); }
// one request in a child as uid (fetchCmd: ytd.js --fetch). The request, secrets and all, goes on its stdin
// (argv and env show in ps); {status, body} or {error} comes back on its stdout. Killed past the timeout.
function fetchRequest(o, uid, req) {
    return new Promise(function (resolve, reject) {
        let child;
        try {
            // (o.noSetuid: tests not run as root, which cannot switch uid)
            const ids = o.noSetuid ? {} : { uid: uid, gid: uid };
            child = cp.spawn(o.fetchCmd[0], o.fetchCmd.slice(1), Object.assign(ids, { cwd: '/', env: {}, stdio: ['pipe', 'pipe', 'ignore'] }));
        } catch (e) { return reject(e); }
        const chunks = [];
        let size = 0, done = false;
        const finish = function (e, v) {
            if (done) return;
            done = true;
            clearTimeout(timer);
            if (e) { try { child.kill('SIGKILL'); } catch (x) { /* gone */ } reject(e); } else resolve(v);
        };
        const timer = setTimeout(function () { finish(new Error('timeout')); }, (req.timeoutMs || 10000) + 1000);
        child.on('error', finish);
        child.stdin.on('error', function () { /* it died: close says */ });
        child.stdout.on('data', function (c) {
            size += c.length;
            if (size > 24 << 20) return finish(new Error('answer too big')); // 8 MiB of body, JSON-escaped
            chunks.push(c);
            return undefined;
        });
        child.on('close', function () {
            let r = null;
            try { r = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (e) { /* none */ }
            if (!r) return finish(new Error('fetch helper gave no answer'));
            if (r.error) return finish(new Error(r.error));
            return finish(null, { status: r.status, body: String(r.body) });
        });
        child.stdin.end(JSON.stringify(req));
    });
}

// ---------------------------------------------------------------- YouTube account: the TV device sign-in (as SmartTube does)
// The car itself talks to www.youtube.com: the TV page's client id + secret (scraped at run time, never
// shipped), a device code the user enters at google.com/device, then TVHTML5 browse for the feeds.
// Tokens live in accountFile (0600, written atomically) and never cross the ctl socket or the log.
const YT = 'https://www.youtube.com';
const TV_UA = 'Mozilla/5.0 (Linux; Tizen 2.4.0) AppleWebKit/538.1 (KHTML, like Gecko) Version/2.4.0 TV Safari/538.1';
const TV_CLIENT = { clientName: 'TVHTML5', clientVersion: '7.20251101.10.00', hl: 'en' };
// TV_CLIENT in hello's language and region (feeds, search, related); English and no region when the app sent none
function tvClient(hl, gl) { return Object.assign({}, TV_CLIENT, hl ? { hl: hl } : {}, gl ? { gl: gl } : {}); }
const CRED_RE = /clientId:"([-\w]+\.apps\.googleusercontent\.com)",\n?[$\w]+:"([-\w]+)"/;
const SCOPE = 'http://gdata.youtube.com https://www.googleapis.com/auth/youtube-paid-content';
const TOKEN_URL = YT + '/o/oauth2/token';
const FEEDS = { home: 'FEwhat_to_watch', subs: 'FEsubscriptions', wl: 'VLWL', hist: 'FEhistory', liked: 'VLLL' };
const FEED_MAX = 100;   // a feed's, channel's, playlist's, search's or related list's videos (a full feed line stays far under the app's 1 MiB)
const PLAYLIST_MAX = 1000; // a playlist's (and Watch later's, Liked's) videos, ~150 B each on the line, read 15 a page
const PAGES_MAX = 70;      // next pages read for one playlist (70 x 15 > PLAYLIST_MAX); shortcut: a longer playlist stops at PLAYLIST_MAX

// method, url, headers, body (JSON or null) -> {status, body (utf8)}; no redirects (none seen on these URLs)
function ytRequest(method, url, headers, body, timeoutMs, lookup) {
    return new Promise(function (resolve, reject) {
        const u = require('url').parse(url);
        const data = body ? Buffer.from(JSON.stringify(body)) : null;
        const h = Object.assign({ 'User-Agent': TV_UA }, headers || {});
        if (data) { h['Content-Type'] = 'application/json'; h['Content-Length'] = data.length; }
        let done = false, size = 0;
        const fail = function (e) { if (!done) { done = true; clearTimeout(timer); reject(e); } };
        // plain http only to this machine (a test's fake relay); any other http: URL still goes out as TLS
        const loop = u.protocol === 'http:' && /^(127\.0\.0\.1|localhost)$/.test(u.hostname);
        const req = (loop ? require('http') : https).request({ hostname: u.hostname, port: u.port, path: u.path, method: method, headers: h, lookup: lookup }, function (res) {
            const chunks = [];
            res.on('data', function (c) {
                size += c.length;
                if (size > 8 << 20) { fail(new Error('answer too big')); req.abort(); return; }
                chunks.push(c);
            });
            res.on('end', function () {
                if (done) return;
                done = true;
                clearTimeout(timer);
                resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') });
            });
            res.on('error', fail);
        });
        const timer = setTimeout(function () { fail(new Error('timeout')); req.abort(); }, timeoutMs || 10000);
        req.on('error', fail);
        if (data) req.write(data);
        req.end();
    });
}

const runsText = (x) => (!x ? '' : typeof x.simpleText === 'string' ? x.simpleText
    : Array.isArray(x.runs) ? x.runs.map((r) => (r && r.text) || '').join('') : '');
function hms(s) { return /^\d+(:\d{1,2}){1,2}$/.test(s) ? s.split(':').reduce((a, p) => a * 60 + Number(p), 0) : null; }
// One TVHTML5 tileRenderer -> {id,title,channel,duration_s,meta}, or null when it is not a video (channels,
// playlists). A short (reelWatchEndpoint) is a video with short:true: the app decides whether it shows them. A live
// stream or an upcoming premiere (isLive) has live:true and no length.
// meta: the texts of the second line, without its "РІР‚Сћ" and badges ("4K").
function tileItem(t) {
    const sel = t.onSelectCommand || {}, short = t.contentType === 'TILE_CONTENT_TYPE_SHORTS';
    const ep = short ? sel.reelWatchEndpoint : sel.watchEndpoint;
    const id = t.contentId || (ep && ep.videoId);
    if ((t.contentType !== 'TILE_CONTENT_TYPE_VIDEO' && !short) || !ID_RE.test(String(id))) return null;
    const m = (t.metadata && t.metadata.tileMetadataRenderer) || {};
    const lines = (Array.isArray(m.lines) ? m.lines : []).map((l) => ((l && l.lineRenderer && l.lineRenderer.items) || [])
        .map((i) => runsText(i && i.lineItemRenderer && i.lineItemRenderer.text)));
    const ovs = (t.header && t.header.tileHeaderRenderer && t.header.tileHeaderRenderer.thumbnailOverlays) || [];
    const ov = ovs.map((x) => x && x.thumbnailOverlayTimeStatusRenderer).filter(Boolean)[0];
    const rp = ovs.map((x) => x && x.thumbnailOverlayResumePlaybackRenderer).filter(Boolean)[0];   // the account's own progress
    const it = { id: id, title: runsText(m.title) || id, channel: (lines[0] || []).join(''), duration_s: hms(runsText(ov && ov.text)),
        meta: (lines[1] || []).filter((x) => x && x.trim() !== '\u2022') };
    if (short) it.short = true;
    if (rp && rp.percentDurationWatched > 0) it.watched_pct = Math.min(100, Number(rp.percentDurationWatched) || 0);
    if (ep && ep.startTimeSeconds > 0) it.start_s = Number(ep.startTimeSeconds);
    if (isMembers(t)) it.members = true;
    const badges = [].concat.apply([], (Array.isArray(m.lines) ? m.lines : []).map((l) => ((l && l.lineRenderer && l.lineRenderer.items) || [])
        .map((i) => { const b = i && i.lineItemRenderer && i.lineItemRenderer.badge; return b && b.metadataBadgeRenderer && b.metadataBadgeRenderer.style; })));
    if (isLive([ov && ov.style, runsText(ov && ov.text).toUpperCase()].concat(badges), it.duration_s)) it.live = true;
    return it;
}
// One TVHTML5 lockupViewModel (search answers, 2026-11) -> the same, or null when not a video: playlists
// (contentId a list) and channels (no watchEndpoint). A short (LOCKUP_CONTENT_TYPE_SHORT, a reelWatchEndpoint) has
// short:true, a live one live:true. meta: the second metadata row, without badges.
function lockupItem(l) {
    const cc = l.rendererContext && l.rendererContext.commandContext;
    const cmd = (cc && cc.onTap && cc.onTap.innertubeCommand) || {};
    const ep = cmd.watchEndpoint || cmd.reelWatchEndpoint, id = ep && ep.videoId;
    if (!ID_RE.test(String(id)) || id !== l.contentId) return null;
    const m = (l.metadata && l.metadata.lockupMetadataViewModel) || {};
    const cm = m.metadata && m.metadata.contentMetadataViewModel;
    const rows = ((cm && cm.metadataRows) || []).map((r) => ((r && r.metadataParts) || []).map((x) => (x && x.text && x.text.content) || '').filter(Boolean));
    const tv = (l.contentImage && l.contentImage.thumbnailViewModel) || {};
    const ov = (tv.overlays || []).map((x) => x && x.thumbnailBottomOverlayViewModel).filter(Boolean)[0];
    const bvs = ((ov && ov.badges) || []).map((x) => x && x.thumbnailBadgeViewModel).filter(Boolean);
    const len = bvs.map((b) => b.text).filter(Boolean)[0];
    const it = { id: id, title: (m.title && m.title.content) || id, channel: (rows[0] || []).join(''), duration_s: hms(String(len)), meta: rows[1] || [] };
    if (!cmd.watchEndpoint) it.short = true;
    if (isMembers(l)) it.members = true;
    if (isLive([].concat.apply([], bvs.map((b) => [b.badgeStyle, String(b.text || '').toUpperCase()])), it.duration_s)) it.live = true;
    return it;
}
// every video tile (or lockup) under o, in page order, each id once
function videoTiles(o) {
    const out = [], seen = {};
    (function walk(o) {
        if (!o || typeof o !== 'object') return;
        const t = o.tileRenderer || o.lockupViewModel;
        if (t && typeof t === 'object') {
            const it = o.tileRenderer ? tileItem(t) : lockupItem(t);
            if (it && !seen[it.id]) { seen[it.id] = true; out.push(it); }
            return;
        }
        Object.keys(o).forEach((k) => walk(o[k]));
    })(o);
    return out;
}
// A TVHTML5 browse answer -> its video tiles wherever they sit (shelves, tabs, the playlist), each id once.
// root may be an array of pages (a playlist and its continuations): walked the same way, page order.
function feedItems(root) { return videoTiles(root); }
// A playlist page's (or a continuation's) next-page token, or null. TVHTML5 sends 15 videos a page (2026-11, #17).
function nextPageToken(root) {
    let tok = null;
    (function walk(o) {
        if (tok || !o || typeof o !== 'object') return;
        const l = o.playlistVideoListRenderer || o.playlistVideoListContinuation;
        const c = l && l.continuations && l.continuations[0], n = c && (c.nextContinuationData || c.reloadContinuationData);
        if (n && typeof n.continuation === 'string') { tok = n.continuation; return; }
        Object.keys(o).forEach((k) => walk(o[k]));
    })(root);
    return tok;
}
const SHELF_MAX = 8, SHELF_TILES = 12;
// A TVHTML5 browse answer -> [{title, items}], one per shelfRenderer with video tiles, page order. An untitled
// shelf (Subscriptions' per-channel groups) is named after its channel when all its tiles share one.
// No shelfRenderer (Watch later is a playlist): [].
function feedShelves(root) {
    const out = [];
    (function walk(o) {
        if (!o || typeof o !== 'object') return;
        const s = o.shelfRenderer;
        if (s && typeof s === 'object') {
            const items = videoTiles(s.content);
            if (!items.length) return;
            const h = (s.headerRenderer && s.headerRenderer.shelfHeaderRenderer) || {};
            const al = h.avatarLockup && h.avatarLockup.avatarLockupRenderer;
            let title = runsText(al && al.title) || runsText(h.title);
            if (!title && items.every((i) => i.channel === items[0].channel)) title = items[0].channel;
            out.push({ title: title, items: items.slice(0, SHELF_TILES) });
            return;
        }
        Object.keys(o).forEach((k) => walk(o[k]));
    })(root);
    return out.slice(0, SHELF_MAX);
}

// FEchannels (the TV app's "Channels" page: every subscription, A-Z) -> [{id, title, handle}], each channel once
const CHAN_RE = /^-?[1-9][0-9]{0,19}$/;
function channelTiles(root) {
    const out = [], seen = {};
    (function walk(o) {
        if (!o || typeof o !== 'object') return;
        const t = o.tileRenderer;
        if (t && typeof t === 'object') {
            const ep = t.onSelectCommand && t.onSelectCommand.browseEndpoint, id = t.contentId || (ep && ep.browseId);
            if (t.contentType !== 'TILE_CONTENT_TYPE_CHANNEL' || !CHAN_RE.test(String(id)) || seen[id]) return;
            const m = (t.metadata && t.metadata.tileMetadataRenderer) || {};
            const lines = (Array.isArray(m.lines) ? m.lines : []).map((l) => ((l && l.lineRenderer && l.lineRenderer.items) || [])
                .map((i) => runsText(i && i.lineItemRenderer && i.lineItemRenderer.text)).join(''));
            seen[id] = true;
            out.push({ id: id, title: runsText(m.title) || id, handle: lines.filter((x) => x.charAt(0) === '@')[0] || '' });
            return;
        }
        Object.keys(o).forEach((k) => walk(o[k]));
    })(root);
    return out;
}

// The TV app's Playlists page (FEplaylist_aggregation) -> the account's playlists [{id, title, count, meta, thumb}], each once, page order.
// A tileRenderer (TILE_CONTENT_TYPE_PLAYLIST) or a lockupViewModel (LOCKUP_CONTENT_TYPE_PLAYLIST). id: the playlist's
// (its browse id without "VL"); count: the "N videos" text, null when none; meta: the other texts ("Private", "Updated
// today"); thumb: the video whose picture the tile shows (thumb{id} makes it), null when none. Watch later is skipped:
// the app has it as a page of its own.
const PL_RE = /^[\w-]{2,64}$/;
const isPl = (x) => typeof x === 'string' && PL_RE.test(x);
function playlistTiles(root) {
    const out = [], seen = { WL: true };
    const plId = (c) => {
        const be = c && c.browseEndpoint, wp = c && (c.watchPlaylistEndpoint || c.watchEndpoint);
        if (be && /^VL[\w-]{2,64}$/.test(String(be.browseId))) return be.browseId.slice(2);
        return (wp && wp.playlistId) || null;
    };
    const vidOf = (url) => { const m = /\/vi(?:_webp)?\/([\w-]{11})\//.exec(String(url || '')); return m ? m[1] : null; };
    const firstVid = (o) => {                      // the first thumbnail URL under o that names a video
        let v = null;
        (function walk(x) {
            if (v || !x || typeof x !== 'object') return;
            if (typeof x.url === 'string') v = vidOf(x.url);
            Object.keys(x).forEach((k) => walk(x[k]));
        })(o);
        return v;
    };
    const add = (id, title, texts, thumb) => {
        if (!isPl(id) || seen[id]) return;
        seen[id] = true;
        const COUNT = /^(?:([\d.,\s]+)|no)\s+videos?$/i, n = texts.map((s) => COUNT.exec(s.trim())).filter(Boolean)[0];
        out.push({ id: id, title: title || id, count: n ? Number((n[1] || '0').replace(/[^\d]/g, '')) : null,
            meta: texts.filter((s) => s && s.trim() !== 'РІР‚Сћ' && !COUNT.test(s.trim())), thumb: thumb || null });
    };
    (function walk(o) {
        if (!o || typeof o !== 'object') return;
        const t = o.tileRenderer, l = o.lockupViewModel;
        if (t && typeof t === 'object' && /PLAYLIST/.test(String(t.contentType))) {
            const m = (t.metadata && t.metadata.tileMetadataRenderer) || {};
            const texts = [].concat(...(Array.isArray(m.lines) ? m.lines : []).map((x) => ((x && x.lineRenderer && x.lineRenderer.items) || [])
                .map((i) => runsText(i && i.lineItemRenderer && i.lineItemRenderer.text))));
            const ov = ((t.header && t.header.tileHeaderRenderer && t.header.tileHeaderRenderer.thumbnailOverlays) || [])
                .map((x) => runsText(x && x.thumbnailOverlayTimeStatusRenderer && x.thumbnailOverlayTimeStatusRenderer.text)).filter(Boolean);
            const ep = t.onSelectCommand || {};
            add(plId(ep) || t.contentId, runsText(m.title), ov.concat(texts).filter(Boolean),
                (ep.watchEndpoint && ID_RE.test(String(ep.watchEndpoint.videoId)) && ep.watchEndpoint.videoId) || firstVid(t.header));
            return;
        }
        if (l && typeof l === 'object' && /PLAYLIST/.test(String(l.contentType))) {
            const m = (l.metadata && l.metadata.lockupMetadataViewModel) || {};
            const cm = m.metadata && m.metadata.contentMetadataViewModel;
            const texts = [].concat(...((cm && cm.metadataRows) || []).map((r) => ((r && r.metadataParts) || []).map((x) => (x && x.text && x.text.content) || '')));
            const badges = [];
            (function walk(x) {
                if (!x || typeof x !== 'object') return;
                if (x.thumbnailBadgeViewModel && typeof x.thumbnailBadgeViewModel.text === 'string') badges.push(x.thumbnailBadgeViewModel.text);
                Object.keys(x).forEach((k) => walk(x[k]));
            })(l.contentImage);
            const cc = l.rendererContext && l.rendererContext.commandContext, cmd = (cc && cc.onTap && cc.onTap.innertubeCommand) || {};
            add(plId(cmd) || l.contentId, m.title && m.title.content, badges.concat(texts).filter(Boolean), firstVid(l.contentImage));
            return;
        }
        Object.keys(o).forEach((k) => walk(o[k]));
    })(root);
    return out;
}
// A playlist page's name (its header: TVHTML5's entityMetadataRenderer, 2026-11), or ''
function playlistTitle(root) {
    let t = '';
    (function walk(o) {
        if (t || !o || typeof o !== 'object') return;
        const h = o.entityMetadataRenderer || o.playlistHeaderRenderer || o.pageHeaderViewModel;
        if (h) { t = runsText(h.title) || (h.title && h.title.dynamicTextViewModel && h.title.dynamicTextViewModel.text && h.title.dynamicTextViewModel.text.content) || ''; if (t) return; }
        Object.keys(o).forEach((k) => walk(o[k]));
    })(root);
    return t;
}
// playlist/get_add_to_playlist (the Save to playlist list: the playlists the account owns) -> as playlistTiles, with
// no count; meta: its privacy ("Private"); thumb: the video its picture shows, when it names one. Watch later skipped.
function addToPlaylistItems(root) {
    const out = [], seen = { WL: true };
    (function walk(o) {
        if (!o || typeof o !== 'object') return;
        const p = o.playlistAddToOptionRenderer;
        if (p && typeof p === 'object') {
            const id = p.playlistId;
            if (!isPl(id) || seen[id]) return;
            seen[id] = true;
            const pv = String(p.privacy || ''), m = /\/vi(?:_webp)?\/([\w-]{11})\//.exec(JSON.stringify(p.thumbnailRenderer || {}));
            out.push({ id: id, title: runsText(p.title) || id, count: null, meta: pv ? [pv.charAt(0) + pv.slice(1).toLowerCase()] : [], thumb: m ? m[1] : null });
            return;
        }
        Object.keys(o).forEach((k) => walk(o[k]));
    })(root);
    return out;
}

// emit(o): to the app. Every method answers with an event and never rejects (a rejection would be a fault).
// client(): the InnerTube client of this connection's language (tvClient); TV_CLIENT when not given
function Account(opts, emit, client) {
    this.opts = opts;
    this.log = opts.log;
    this.emit = emit;
    this.client = client || (() => TV_CLIENT);
    this.pending = null;     // the device code shown: {cid, sec, device, code, url, interval, expires, timer}
    this.starting = false;
    this.refreshing = null;
    this.feeding = Object.create(null); // which -> the browse in flight, shared by later asks
    this.cred = null;        // the TV page's client id + secret, scraped once a process (again when refused)
    this.gen = 0;            // bumped by sign_out: work started before it saves, shows and re-arms nothing
}
Account.prototype.load = function () {
    try {
        const a = JSON.parse(fs.readFileSync(this.opts.accountFile, 'utf8'));
        return a && (a.refresh || a.access) ? a : null;
    } catch (e) { return null; }
};
Account.prototype.save = function (a) {
    const f = this.opts.accountFile, tmp = f + '.tmp', dir = path.dirname(f);
    if (!fs.existsSync(dir)) { mkdirp(path.dirname(dir)); fs.mkdirSync(dir, 0o700); }
    try { fs.unlinkSync(tmp); } catch (e) { /* none */ }
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try { fs.writeSync(fd, JSON.stringify(a)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, f);
};
Account.prototype.json = function (method, url, body, headers) {
    return this.opts.ytRequest(method, url, headers || null, body || null, this.opts.ytTimeoutMs).then((r) => {
        let j = null;
        try { j = JSON.parse(r.body); } catch (e) { /* not JSON */ }
        return { status: r.status, j: j };
    });
};
Account.prototype.status = function () {
    if (this.load()) return { ev: 'auth', state: 'signed_in' };
    const p = this.pending;
    if (p && Date.now() < p.expires) return { ev: 'auth', state: 'code', code: p.code, url: p.url, expires: Math.round((p.expires - Date.now()) / 1000) };
    return { ev: 'auth', state: 'signed_out' };
};
// the TV page's client id + secret: inline in the page (2026-11), else in its base script
Account.prototype.creds = async function () {
    const get = (u) => this.opts.ytRequest('GET', u, null, null, this.opts.ytTimeoutMs).then((r) => {
        if (r.status !== 200) throw new Error('tv page ' + r.status);
        return r.body;
    });
    const page = await get(YT + '/tv');
    let m = CRED_RE.exec(page);
    const re = /src="(\/s\/[^"]+(?:\/base\.js|m=base))"/g;
    let s;
    while (!m && (s = re.exec(page))) m = CRED_RE.exec(await get(YT + s[1]));
    if (!m) throw new Error('no client id in the TV page');
    return { cid: m[1], sec: m[2] };
};
// `auth`: signed in or a code still valid -> said again; else a new device code, then polled until used or expired
Account.prototype.start = async function () {
    if (this.status().state !== 'signed_out') return this.emit(this.status());
    if (this.starting) return undefined; // its answer comes
    this.starting = true;
    const g = this.gen;
    const ask = (c) => this.json('POST', YT + '/o/oauth2/device/code',
        { client_id: c.cid, scope: SCOPE, device_id: crypto.randomBytes(16).toString('hex'), device_model: 'ytlr::' });
    try {
        const cached = !!this.cred;
        let c = this.cred || (this.cred = await this.creds());
        if (g !== this.gen) return undefined;
        let r = await ask(c);
        if (g !== this.gen) return undefined;
        if (cached && !(r.j && r.j.device_code)) { // the cached client refused: scrape the page again, once
            this.cred = null;
            c = this.cred = await this.creds();
            if (g !== this.gen) return undefined;
            r = await ask(c);
            if (g !== this.gen) return undefined;
        }
        const j = r.j || {};
        if (!j.user_code || !j.device_code) throw new Error('device code refused: ' + (j.error || r.status));
        this.pending = { cid: c.cid, sec: c.sec, device: j.device_code, code: String(j.user_code), url: j.verification_url || 'https://www.google.com/device',
            interval: Number(j.interval) > 0 ? Number(j.interval) * 1000 : 5000, expires: Date.now() + (Number(j.expires_in) || 1800) * 1000 };
        this.log('sign-in: code issued');
        this.emit(this.status());
        this.poll(this.pending);
    } catch (e) {
        this.log('sign-in: ' + e.message);
        if (g === this.gen) this.emit({ ev: 'auth', state: 'error', msg: e.message });
    } finally {
        this.starting = false;
    }
    return undefined;
};
Account.prototype.poll = function (p) {
    p.timer = setTimeout(() => this.pollOnce(p).catch((e) => {
        this.log('sign-in: ' + e.message);
        if (this.pending === p) { this.pending = null; this.emit({ ev: 'auth', state: 'error', msg: e.message }); }
    }), p.interval);
};
Account.prototype.pollOnce = async function (p) {
    if (this.pending !== p) return undefined;
    if (Date.now() >= p.expires) {
        this.pending = null;
        this.log('sign-in: code expired');
        return this.emit({ ev: 'auth', state: 'signed_out' });
    }
    let r;
    try {
        r = await this.json('POST', TOKEN_URL, { client_id: p.cid, client_secret: p.sec, code: p.device, grant_type: 'http://oauth.net/grant_type/device/1.0' });
    } catch (e) {
        this.log('sign-in poll: ' + e.message); // offline a moment: ask again until the code expires
        return this.pending === p ? this.poll(p) : undefined;
    }
    if (this.pending !== p) return undefined;
    const j = r.j || {};
    if (j.access_token) {
        this.pending = null;
        this.save({ cid: p.cid, sec: p.sec, access: j.access_token, refresh: j.refresh_token || null, exp: Date.now() + (Number(j.expires_in) || 3600) * 1000 });
        this.log('sign-in: signed in');
        return this.emit({ ev: 'auth', state: 'signed_in' });
    }
    if (j.error === 'slow_down') p.interval += 5000;
    if (j.error === 'authorization_pending' || j.error === 'slow_down') return this.poll(p);
    this.pending = null;
    this.log('sign-in: ' + (j.error || 'token ' + r.status));
    return this.emit(j.error === 'access_denied' || j.error === 'expired_token' ? { ev: 'auth', state: 'signed_out' } : { ev: 'auth', state: 'error', msg: j.error || 'token ' + r.status });
};
Account.prototype.signOut = function () {
    this.gen++;
    this.refreshing = null;
    if (this.pending) clearTimeout(this.pending.timer);
    this.pending = null;
    this.drop('asked');
};
Account.prototype.drop = function (why) {
    try { fs.unlinkSync(this.opts.accountFile); } catch (e) { /* none */ }
    this.log('account: signed out (' + why + ')');
    this.emit({ ev: 'auth', state: 'signed_out' });
};
// an access token with 5 min left at least: refreshed when not (force: anyway), one refresh at a time
Account.prototype.token = function (force) {
    const a = this.load();
    const out = new Error('signed out');
    out.signedOut = true;
    if (!a) return Promise.reject(out);
    if (!force && a.access && a.exp - Date.now() > 5 * 60000) return Promise.resolve(a.access);
    if (!this.refreshing) {
        const p = this.refresh(a, out), done = () => { if (this.refreshing === p) this.refreshing = null; };
        this.refreshing = p;
        p.then(done, done);
    }
    return this.refreshing;
};
Account.prototype.refresh = async function (a, out) {
    if (!a.refresh) { this.drop('token expired'); throw out; }
    const g = this.gen;
    const r = await this.json('POST', TOKEN_URL, { client_id: a.cid, client_secret: a.sec, refresh_token: a.refresh, grant_type: 'refresh_token' });
    if (g !== this.gen) throw out; // signed out meanwhile: the new token is not kept
    const j = r.j || {};
    if (j.access_token) {
        a.access = j.access_token;
        a.exp = Date.now() + (Number(j.expires_in) || 3600) * 1000;
        if (j.refresh_token) a.refresh = j.refresh_token;
        this.save(a);
        this.log('account: token refreshed');
        return a.access;
    }
    if (j.error === 'invalid_grant') { this.drop('invalid_grant'); throw out; } // revoked or expired: sign in again
    throw new Error('refresh: ' + (j.error || r.status));
};
Account.prototype.browse = function (browseId, token, client) {
    return this.json('POST', YT + '/youtubei/v1/browse', { context: { client: client || this.client() }, browseId: browseId }, { Authorization: 'Bearer ' + token });
};
// A playlist's first page plus its next pages until `max` videos -> [pages] (just [first] when it has no next one).
// A next page that fails ends the list there: the videos already read still show. early([first]): called once, before
// the next pages are read, so the first 15 show at once (a 1000-video playlist is ~70 requests)
Account.prototype.morePages = async function (first, token, max, early) {
    const pages = [first];
    if (early && nextPageToken(first)) early(pages.slice());
    for (let tok = nextPageToken(first), n = 0; tok && n < PAGES_MAX && feedItems(pages).length < max; n++) {
        let r;
        try { r = await this.json('POST', YT + '/youtubei/v1/browse', { context: { client: this.client() }, continuation: tok }, { Authorization: 'Bearer ' + token }); } catch (e) { r = { status: e.message }; }
        if (r.status !== 200 || !r.j) { this.log('next page: browse ' + r.status); break; }
        pages.push(r.j);
        tok = nextPageToken(r.j);
    }
    return pages;
};
// `feed` {which: home|subs|wl|hist|liked} -> feed{which, items, shelves} or feed{which, error}; hist is the account's
// watch history (FEhistory), liked its Liked videos (VLLL). Signed out: error 'signed out', as every feed
Account.prototype.feed = function (which) {
    which = String(which);
    if (typeof FEEDS[which] !== 'string') { this.emit({ ev: 'feed', which: which, error: 'unknown feed' }); return Promise.resolve(); }
    if (!this.feeding[which]) {
        const done = () => { delete this.feeding[which]; };
        this.feeding[which] = this.loadFeed(which);
        this.feeding[which].then(done, done);
    }
    return this.feeding[which];
};
Account.prototype.loadFeed = async function (which) {
    const g = this.gen;
    try {
        let tok = await this.token(false), r = await this.browse(FEEDS[which], tok);
        if (r.status === 401) r = await this.browse(FEEDS[which], tok = await this.token(true)); // the token died early
        if (g !== this.gen) throw Object.assign(new Error('signed out'), { signedOut: true });
        if (r.status !== 200 || !r.j) throw new Error('browse ' + r.status);
        const pl = which === 'wl' || which === 'liked', max = pl ? PLAYLIST_MAX : FEED_MAX;   // playlists: read page by page
        const pages = !pl ? [r.j] : await this.morePages(r.j, tok, max, (p) => this.emit({ ev: 'feed', which: which, items: feedItems(p).slice(0, max), shelves: [], partial: true }));
        if (g !== this.gen) throw Object.assign(new Error('signed out'), { signedOut: true });
        this.emit({ ev: 'feed', which: which, items: feedItems(pages).slice(0, max), shelves: feedShelves(r.j) });
    } catch (e) {
        if (!e.signedOut) this.log('feed ' + which + ': ' + e.message);
        this.emit({ ev: 'feed', which: which, error: e.signedOut ? 'signed out' : e.noUid ? e.message : 'feed offline' });
    }
    return undefined;
};
// `channels` -> channels{items:[{id,title,handle}]} or channels{error}; the list is kept 10 min
// `channel` {id} -> channel{id, items, shelves} (its page: Videos, Popular...) or channel{id, error}
Account.prototype.channels = function () { return this.browseEv({ ev: 'channels' }, 'FEchannels', (j) => ({ items: channelTiles(j) }), 600000); };
Account.prototype.channel = function (id) {
    if (!CHAN_RE.test(String(id))) { this.emit({ ev: 'channel', id: String(id), error: 'bad channel' }); return Promise.resolve(); }
    return this.browseEv({ ev: 'channel', id: id }, id, (j) => ({ items: feedItems(j).slice(0, FEED_MAX), shelves: feedShelves(j) }), 0);
};
// `playlists` -> playlists{items:[{id,title,count,meta,thumb}]} or playlists{error}, never kept. The TV Playlists page;
// when it refuses (seen 2026-11: 404 for an account a while, then 200) or lists none (a page we no longer read:
// every account has Liked videos at least), the Save to playlist list (no counts). That one failing after the
// page's 200: the page's (empty) answer.
// `playlist` {id} -> playlist{id, title, items} (its videos, at most PLAYLIST_MAX, read page by page) or playlist{id, error}
const ANY_VIDEO = 'jNQXAC9IVRw';   // get_add_to_playlist lists the playlists for a video; any public one does
Account.prototype.playlists = async function () {
    const g = this.gen, call = async (fn) => {
        let r = await fn(await this.token(false));
        if (r.status === 401) r = await fn(await this.token(true));
        if (g !== this.gen) throw Object.assign(new Error('signed out'), { signedOut: true });
        return r;
    };
    try {
        const r = await call((tok) => this.browse('FEplaylist_aggregation', tok, TV_CLIENT));   // English: playlistTiles reads "N videos"
        let items = r.status === 200 && r.j ? playlistTiles(r.j) : null;
        if (!items || !items.length) {
            const q = await call((tok) => this.json('POST', YT + '/youtubei/v1/playlist/get_add_to_playlist',
                { context: { client: TV_CLIENT }, videoIds: [ANY_VIDEO] }, { Authorization: 'Bearer ' + tok }));
            if (q.status === 200 && q.j) items = addToPlaylistItems(q.j);
            else if (!items) throw new Error('playlists ' + r.status + ', save list ' + q.status);
            else this.log('playlists: none on the page, save list ' + q.status);
        }
        this.emit({ ev: 'playlists', items: items });
    } catch (e) {
        if (!e.signedOut) this.log('playlists: ' + e.message);
        this.emit({ ev: 'playlists', error: e.signedOut ? 'signed out' : e.noUid ? e.message : 'feed offline' });
    }
    return undefined;
};
Account.prototype.playlist = function (id) {
    if (!isPl(id)) { this.emit({ ev: 'playlist', id: String(id), error: 'bad playlist' }); return Promise.resolve(); }
    if (/^RD/.test(id)) return this.mix(id);
    return this.browseEv({ ev: 'playlist', id: id }, 'VL' + id, (j) => ({ title: playlistTitle(j), items: feedItems(j).slice(0, PLAYLIST_MAX) }), 0, PLAYLIST_MAX);
};
// A Mix (RD + the video it grew from: a saved "Mix - ..." in Playlists) has no browse page (VLRD... -> 400, seen on the
// owner's car 2026-11-20): its videos are the watch page's playlist shelf (/next with playlistId), its title the panel's
Account.prototype.mix = async function (id) {
    const head = { ev: 'playlist', id: id }, g = this.gen;
    const body = { playlistId: id };
    if (/^RD[\w-]{11}$/.test(id)) body.videoId = id.slice(2);
    const next = (tok) => this.json('POST', YT + '/youtubei/v1/next', Object.assign({ context: { client: this.client() } }, body), { Authorization: 'Bearer ' + tok });
    try {
        let r = await next(await this.token(false));
        if (r.status === 401) r = await next(await this.token(true));
        if (g !== this.gen) throw Object.assign(new Error('signed out'), { signedOut: true });
        if (r.status !== 200 || !r.j) throw new Error('next ' + r.status);
        const w = (r.j.contents && r.j.contents.singleColumnWatchNextResults) || {};
        const shelves = (w.pivot && w.pivot.sectionListRenderer && w.pivot.sectionListRenderer.contents) || [];
        const shelf = shelves.find((s) => JSON.stringify(s).indexOf('playlistPanelVideoWrapperRenderer') >= 0);
        const pl = (w.playlist && w.playlist.playlist) || {};
        this.emit(Object.assign({}, head, { title: typeof pl.title === 'string' ? pl.title : '', items: shelf ? feedItems(shelf).slice(0, PLAYLIST_MAX) : [] }));
    } catch (e) {
        if (!e.signedOut) this.log('playlist: ' + e.message);
        this.emit(Object.assign({}, head, { error: e.signedOut ? 'signed out' : e.noUid ? e.message : 'feed offline' }));
    }
    return undefined;
};
// pagesMax: follow a playlist's next pages up to that many videos; parse then gets the array of pages, and the
// first page goes out at once with partial: true (the whole list follows, without it)
Account.prototype.browseEv = async function (head, browseId, parse, keepMs, pagesMax) {
    const g = this.gen, c = this.kept || (this.kept = {}), k = c[browseId];
    try {
        if (k && keepMs && Date.now() - k.t < keepMs && k.g === g) { this.emit(Object.assign({}, head, k.v)); return undefined; }
        let tok = await this.token(false), r = await this.browse(browseId, tok);
        if (r.status === 401) r = await this.browse(browseId, tok = await this.token(true));
        if (g !== this.gen) throw Object.assign(new Error('signed out'), { signedOut: true });
        if (r.status !== 200 || !r.j) throw new Error('browse ' + r.status);
        const j = pagesMax ? await this.morePages(r.j, tok, pagesMax, (p) => this.emit(Object.assign({}, head, parse(p), { partial: true }))) : r.j;
        if (g !== this.gen) throw Object.assign(new Error('signed out'), { signedOut: true });
        const v = parse(j);
        if (keepMs) c[browseId] = { t: Date.now(), g: g, v: v };
        this.emit(Object.assign({}, head, v));
    } catch (e) {
        if (!e.signedOut) this.log(head.ev + ': ' + e.message);
        this.emit(Object.assign({}, head, { error: e.signedOut ? 'signed out' : e.noUid ? e.message : 'feed offline' }));
    }
    return undefined;
};
Account.prototype.close = function () {
    if (this.pending) clearTimeout(this.pending.timer);
    this.pending = null;
};

// ---------------------------------------------------------------- audio: BMW MediaPlayer
// The player's own reading of the item playing (currentItemMetadata: newer firmware's MediaPlayer has it, read-only;
// the older OAP one has only playFile/setTime). Logged, to see whether it found the tags ytfetch writes into the
// file - what the cluster and the media screen show. Keys come as names or as their numbers. Text values are logged
// as their length only: titles and channels must not reach the log a report sends (redactLog matches them whole).
const META_KEYS = { 3: 'TITLE', 5: 'ARTIST', 7: 'ALBUM', 17: 'COVER_FILE', 44: 'LENGTH' };
function metadataLine(v) {
    const out = [];
    (Array.isArray(v) ? v : []).forEach((e) => {
        const k = e && (typeof e.key === 'number' ? META_KEYS[e.key] : e.key);
        if (!k || ['TITLE', 'ARTIST', 'ALBUM', 'COVER_FILE', 'LENGTH'].indexOf(k) < 0) return;
        const x = (e.value && typeof e.value === 'object') ? e.value : { v: e.value };
        const val = x.stringValue !== undefined ? x.stringValue : x.numeric !== undefined ? x.numeric : Object.keys(x).map((n) => x[n])[0];
        out.push(k + (typeof val === 'string' ? '(' + val.length + ' chars)' : '=' + String(val)));
    });
    return out.length ? out.join(' ') : 'no title, artist, album or cover';
}
// The two SOME/IP services' descriptions (the JSON someip.buildProxy takes). Per service, the first source that has it:
// 1. 'MainApp': MainApp's src-gen, made from MainApp's own manifest when MainApp was built (2021 MainApps list neither
//    service: their src-gen has no such file);
// 2. 'catalog': made at start from the unit's catalog (/etc/oap/someip/someip-interfaces.json) by the firmware's own
//    generator, the way MainApp's installer makes an app's someipInterfaces/ (kit/tools/oapgen/gen.js loads it; in a
//    child, ytd.js --someip-gen: the catalog is 5 MB of JSON). The catalog is searched by service id, its name may differ;
// 3. 'built-in': BUILTIN below.
const IFACES = [
    { key: 'CommandControl', id: 'org.genivi.am.commandinterface.CommandControl', serviceId: 0xB020, inst: '1',
        proxy: { instances: '1', attributes: { listOfMainConnections: 'rs' }, methods: ['connect', 'disconnect'] },
        uses: { methods: ['connect', 'disconnect'], fields: ['listOfMainConnections'], events: [] } },
    { key: 'MediaPlayer', id: 'de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer', serviceId: 0xB042, inst: 'OapGenericMedia', proxy: '*',
        uses: { methods: ['sendButtonEvent', 'playFile', 'setTime'], fields: ['playerState', 'currentItemTime'], events: ['playbackErrorEvent'] } }
];
// what a description lacks of our instance and of what this file calls, subscribes to or reads ([]: usable)
function lacking(d, i) {
    if (!d || typeof d !== 'object') return ['everything'];
    const out = d.instances && typeof d.instances[i.inst] === 'number' ? [] : ['instance ' + i.inst];
    Object.keys(i.uses).forEach((kind) => i.uses[kind].forEach((n) => { if (!(d[kind] && d[kind][n])) out.push(n); }));
    return out;
}
const usable = (d, i) => lacking(d, i).length === 0;
// Last resort, used only when MainApp's src-gen and the catalog both lack a service: our own minimal description of the
// two services as our P18_23w44 unit (MainApp 8.3.2) has them, limited to what this file uses (the enums it decodes in
// full, the button enum to the three it sends). Ids, versions or instances may differ on other firmware: then the
// service never answers, and Audio.why says the car does not offer it.
const seqEnum = (names) => ({ t: 'Enum', w: 1, e: names.split(' ').reduce((o, n, i) => { o[n] = i; return o; }, {}) });
const named = (n, t) => Object.assign({ n: n }, t);
const struct = function () { return { t: 'Struct', e: Array.prototype.slice.call(arguments) }; };
const u16 = (n) => ({ n: n, t: 'UInt16' }), u32 = (n) => ({ n: n, t: 'UInt32' });
function builtin(key) {
    const amError = () => named('amError', seqEnum('E_OK E_UNKNOWN E_OUT_OF_RANGE E_NOT_USED E_DATABASE_ERROR E_ALREADY_EXISTS E_NO_CHANGE E_NOT_POSSIBLE E_NON_EXISTENT E_ABORTED E_WRONG_FORMAT E_MAX'));
    const ent = () => struct(named('EntError', seqEnum('OK GENERAL_ERROR BAD_ARGUMENT NOT_SUPPORTED NOT_AVAILABLE DESTINATION_FULL NOT_BOOKMARKABLE NOT_ENOUGH_SIMILAR_MUSIC METADATA_PROVIDER_OUT_OF_DATE MAX_NUMBER_DOWNLOADS_REACHED')));
    const rel = (o) => Object.assign(o, { reliable: true });
    if (key === 'CommandControl') {
        return { name: 'CommandControl', serviceId: 0xB020, version: { major: 1, minor: 1 }, instances: { 1: 1 },
            methods: {
                connect: { id: 1, schema: struct(u16('sourceID'), u16('sinkID')), retSchema: struct(u16('mainConnectionID'), amError()) },
                disconnect: { id: 2, schema: struct(u16('mainConnectionID')), retSchema: struct(amError()) }
            },
            fields: { listOfMainConnections: { schema: { n: 'am_MainConnection_L', t: 'ArrayD', nl: 0, xl: 100,
                e: struct(u16('mainConnectionID'), u16('sourceID'), u16('sinkID'), { n: 'delay', t: 'Int16' },
                    named('connectionState', seqEnum('CS_UNKNOWN CS_CONNECTING CS_CONNECTED CS_DISCONNECTING CS_DISCONNECTED CS_SUSPENDED CS_MAX'))) },
            getter: { id: 22 }, event: { id: 32769, groups: [1] } } },
            events: {},
            eventGroups: { fields: { 32769: [1] }, events: {} } };
    }
    return { name: 'MediaPlayer', serviceId: 0xB042, version: { major: 2, minor: 0 }, instances: { OapGenericMedia: 40 },
        methods: {
            sendButtonEvent: rel({ id: 257, schema: struct(named('button', { t: 'Enum', w: 1, e: { PLAY: 0, PAUSE: 1, STOP: 2 } }), named('action', seqEnum('PRESS RELEASE'))), retSchema: ent() }),
            playFile: rel({ id: 258, schema: struct({ n: 'path', t: 'Utf16D', bo: true }, u32('languageCode')), retSchema: ent() }),
            setTime: rel({ id: 264, schema: struct(u32('newTimeElapsed')), retSchema: ent() })
        },
        fields: {
            playerState: { schema: seqEnum('PLAYER_STATE_UNKNOWN PLAYER_STATE_PLAY PLAYER_STATE_STOP PLAYER_STATE_PAUSE PLAYER_STATE_FAST_FORWARD PLAYER_STATE_FAST_BACKWARD'),
                getter: rel({ id: 1 }), event: rel({ id: 32769, groups: [1] }) },
            currentItemTime: { schema: struct(u32('elapsed'), u32('total')), getter: rel({ id: 15 }), event: rel({ id: 32783, groups: [1] }) }
        },
        events: { playbackErrorEvent: rel({ id: 33025, groups: [101],
            schema: struct(named('event', seqEnum('NO_ERROR ITEM_UNPLAYABLE ITEM_CORRUPTED ITEM_CHANGE_DELAYED ITEM_NO_DATA NO_NETWORK DRM PLAYLIST_EMPTY ITEM_BUFFER_UNDERRUN'))) }) },
        eventGroups: { fields: { 32769: [1], 32783: [1] }, events: { 33025: [101] } } };
}
// os-release's VERSION ("P18_23w44.2-1-3"), for the line saying this car's software lacks the services
function osVersion(etcDir) {
    const m = /^VERSION="?([\w.-]{1,40})"?\s*$/m.exec(String(lines(path.join(etcDir, 'os-release')).join('\n')));
    return m ? m[1] : 'unknown';
}
// "v8.3.2-pr-847.1" (the v: a four-part version would read as an IP address to redactLog and health.clean)
function mainappVersion(srcGen) {
    const dir = path.dirname(srcGen);
    const v = (readJson(path.join(dir, 'package.json')) || {}).version || (readJson(path.join(dir, 'manifest.json')) || {}).version;
    return typeof v === 'string' && /^[\w.+-]{1,40}$/.test(v) ? 'v' + v : 'unknown';
}
const hex = (n) => (typeof n === 'number' ? '0x' + n.toString(16).toUpperCase() : '?');
const ver = (v) => (v && v.major !== undefined ? 'v' + v.major + '.' + v.minor : 'v?');
const instText = (m) => (m && typeof m === 'object' ? Object.keys(m).map((k) => k + '=' + m[k]).join(' ') : 'none');
// ytd.js --someip-gen <catalog> <out.json> <oapgen.js> <keys JSON> (root, OAP_APPMGMT: the generator's bundle): what the
// catalog says of the two services (names and ids only) and, for the keys asked, their descriptions -> out.json
function someipGen(catalog, out, oapgen, keys) {
    const r = { info: {}, descs: {} };
    try {
        const db = JSON.parse(fs.readFileSync(catalog, 'utf8'));
        const ifs = db.interfaces || {}, manifest = { proxies: {} };
        r.db = String(db.version);
        IFACES.forEach((i) => {
            const name = Object.keys(ifs).filter((n) => ifs[n] && ifs[n].serviceId === i.serviceId)[0];
            if (!name) return;
            r.info[i.key] = { name: name, serviceId: i.serviceId, version: ifs[name].version, instances: (db.instanceIDs || {})[name] || null };
            if (keys.indexOf(i.key) >= 0) manifest.proxies[name] = i.proxy;
        });
        if (Object.keys(manifest.proxies).length) {
            const gen = require(oapgen).load('IFConfigGenerator').generate(db, manifest);
            IFACES.forEach((i) => { if (r.info[i.key] && manifest.proxies[r.info[i.key].name]) r.descs[i.key] = gen[r.info[i.key].name] || null; });
        }
    } catch (e) { r.error = String(e && e.message || e).slice(0, 200); }
    fs.writeFileSync(out, JSON.stringify(r), { mode: 0o600 });
}

function Audio(opts, handlers) {
    this.opts = opts;
    this.h = handlers; // {time(v), state(v), error(v)}
    this.cc = null;
    this.mp = null;
    this.connId = null;
    this.descP = null;     // the descriptions, found once (descriptions)
    this.from = null;      // {CommandControl, MediaPlayer}: 'MainApp' | 'catalog' | 'built-in'
    this.diag = [];        // what the report says of the services: the lines logged once
    this.unsupported = null; // the line saying this car lacks the services (why), while it does
}
// -> {CommandControl, MediaPlayer}: each from the first source that has it; once a daemon, never rejects
Audio.prototype.descriptions = function () {
    if (!this.descP) this.descP = this.resolve();
    return this.descP;
};
Audio.prototype.resolve = async function () {
    const o = this.opts, out = {}, from = {};
    const missing = IFACES.filter((i) => {
        const d = readJson(path.join(o.srcGen, i.id.replace(/\./g, '_') + '.json'));
        if (!d) return true;
        out[i.key] = d;
        from[i.key] = 'MainApp';
        return false;
    });
    const hasCatalog = fs.existsSync(o.catalog);
    const cat = missing.length && hasCatalog ? await this.fromCatalog(missing.map((i) => i.key)) : null;
    missing.forEach((i) => {
        const d = cat && cat.descs && cat.descs[i.key];
        if (usable(d, i)) { out[i.key] = d; from[i.key] = 'catalog'; } else { out[i.key] = builtin(i.key); from[i.key] = 'built-in'; }
    });
    this.from = from;
    const diag = IFACES.map((i) => 'someip: ' + i.key + ' from ' + from[i.key]);
    diag.push('someip: MainApp ' + mainappVersion(o.srcGen) + ', catalog ' + (!hasCatalog ? 'missing' : !cat ? 'present, not needed'
        : (cat.db ? 'db v' + cat.db : 'not read') + (cat.error ? ', ' + cat.error : '')));
    if (cat && cat.info) {
        IFACES.forEach((i) => {
            const x = cat.info[i.key];
            diag.push('someip: catalog ' + i.key + ' ' + (!x ? 'none with service id ' + hex(i.serviceId) : (x.name === i.id ? '' : 'named ' + x.name + ' ') + hex(x.serviceId) +
                ' ' + ver(x.version) + ' instances ' + instText(x.instances)));
        });
    }
    // what goes to buildProxy, whatever its source (a src-gen file is used unchecked, as before)
    IFACES.forEach((i) => {
        const d = out[i.key] || {}, miss = lacking(d, i);
        diag.push('someip: in use ' + i.key + ' ' + hex(d.serviceId) + ' ' + ver(d.version) + ' ' + i.inst + '=' +
            (d.instances && d.instances[i.inst] !== undefined ? d.instances[i.inst] : 'none') + (miss.length ? ', lacks ' + miss.join(' ') : ''));
    });
    this.diag = diag;
    diag.forEach((l) => o.log(l));
    return out;
};
// the catalog route (child: ytd.js --someip-gen), into the root-only state folder, made again at each start (a firmware
// update changes the catalog) -> its out.json, or {error}
Audio.prototype.fromCatalog = function (keys) {
    const o = this.opts, f = path.join(o.stateDir, 'someip.json');
    return new Promise((resolve) => {
        try {
            if (!fs.existsSync(o.stateDir)) { mkdirp(path.dirname(o.stateDir)); fs.mkdirSync(o.stateDir, 0o700); }
            try { fs.unlinkSync(f); } catch (e) { /* none yet */ }
        } catch (e) { return resolve({ error: 'state dir: ' + e.message }); }
        return cp.execFile(o.someipGenCmd[0], o.someipGenCmd.slice(1).concat([o.catalog, f, o.oapgen, JSON.stringify(keys)]),
            { timeout: 60000, cwd: '/', env: { OAP_APPMGMT: o.appMgmt }, maxBuffer: 64 << 10 }, (e, stdout, stderr) => {
                const r = readJson(f);
                if (r) return resolve(r);
                const last = String(stderr || '').trim().split('\n').pop();
                return resolve({ error: e && e.killed ? 'generator: no answer in 60 s' : 'generator: ' + (last || (e && e.message) || 'no result').slice(0, 200) });
            });
    });
};
// a failed start -> the reason logged: with a built-in description, the car most likely lacks the service
Audio.prototype.why = function (e) {
    const f = this.from || {};
    const guess = IFACES.some((i) => f[i.key] === 'built-in');
    this.unsupported = guess ? 'This car\'s software (' + osVersion(this.opts.etcDir) + ') does not offer the audio connection Go Video uses' : null;
    return this.unsupported ? this.unsupported + ' (' + e.message + ')' : e.message;
};
// "CommandControl from catalog, MediaPlayer from MainApp; MainApp v8.3.2-pr-847.1" (the health check's audio row), '' before
Audio.prototype.sources = function () {
    if (!this.from) return '';
    return IFACES.map((i) => i.key + ' from ' + this.from[i.key]).join(', ') + '; MainApp ' + mainappVersion(this.opts.srcGen);
};
Audio.prototype.init = async function () {
    if (this.cc && this.mp) return;
    const someip = typeof this.opts.someip === 'string' ? require(this.opts.someip) : this.opts.someip;
    const d = await this.descriptions();
    const cc = await someip.buildProxy(d.CommandControl, IFACES[0].inst);
    await cc.init();
    const mp = await someip.buildProxy(d.MediaPlayer, IFACES[1].inst);
    await mp.init();
    const h = this.h;
    const safe = (fn) => (v) => { try { fn(v); } catch (e) { this.opts.log('someip handler: ' + (e && e.stack || e)); } };
    mp.subscribe({ name: 'playerState', onReceive: safe(h.state) });
    mp.subscribe({ name: 'currentItemTime', onReceive: safe(h.time) });
    mp.subscribe({ name: 'playbackErrorEvent', onReceive: safe(h.error) });
    try {
        const r = mp.subscribe({ name: 'currentItemMetadata', onReceive: safe((v) => this.opts.log('player metadata: ' + metadataLine(v))) });
        if (r && typeof r.catch === 'function') r.catch(() => {});
    } catch (e) { /* not in this firmware's MediaPlayer */ }
    this.cc = cc;
    this.mp = mp;
};
Audio.prototype.waitAvailable = async function () {
    const end = Date.now() + this.opts.availWaitMs;
    while (!(await this.cc.isAvailable())) {
        if (Date.now() > end) throw new Error('CommandControl not available');
        await sleep(100);
    }
};
// At start: a connection from our source left by a killed daemon would hold the sink.
Audio.prototype.dropLeftovers = async function () {
    await this.waitAvailable();
    const list = await this.cc.getValue('listOfMainConnections');
    const ours = (Array.isArray(list) ? list : []).filter((c) => c && c.sourceID === SOURCE_ID);
    for (const c of ours) {
        const r = await this.cc.callMethod('disconnect', { mainConnectionID: c.mainConnectionID }, 5000).catch((e) => String(e));
        this.opts.log('leftover connection ' + c.mainConnectionID + ' disconnect ' + JSON.stringify(r));
    }
    return ours.length;
};
// release() waits for a play in flight, so a stop during connect/playFile still finds connId
Audio.prototype.play = function (file) {
    const p = this.playNow(file);
    this.pending = p.catch(() => {});
    return p;
};
Audio.prototype.playNow = async function (file) {
    await this.init();
    await this.waitAvailable();
    const r = await this.cc.callMethod('connect', { sourceID: SOURCE_ID, sinkID: SINK_ID }, 5000);
    this.opts.log('connect ' + JSON.stringify(r));
    if (!r || (r.amError !== 'E_OK' && r.amError !== 'E_ALREADY_EXISTS')) throw new Error('audio connect: ' + (r && r.amError));
    this.connId = r.mainConnectionID;
    if (this.connId === undefined || this.connId === null) this.connId = -1; // id unknown: release sweeps by source
    const p = await this.mp.callMethod('playFile', { path: file, languageCode: 7695972 }, 5000);
    this.opts.log('playFile ' + JSON.stringify(p));
    if (!p || p.EntError !== 'OK') throw new Error('playFile: ' + (p && p.EntError));
};
// playFile again on the live connection: after a STOP the player needs the file, not PLAY
Audio.prototype.replay = function (file) {
    const p = this.mp.callMethod('playFile', { path: file, languageCode: 7695972 }, 5000).then((r) => {
        this.opts.log('replay ' + JSON.stringify(r));
        if (!r || r.EntError !== 'OK') throw new Error('playFile: ' + (r && r.EntError));
    });
    this.pending = p.catch(() => {}); // release() waits for it, as for play()
    return p;
};
Audio.prototype.button = function (b) {
    if (!this.mp) return Promise.resolve();
    return this.mp.callMethod('sendButtonEvent', { button: b, action: 'PRESS' }, 3000)
        .catch((e) => this.opts.log(b + ' failed: ' + e));
};
// setTime(0) is ignored by the car's player (seen on the car: back to the start, the sound plays on where it was and
// the picture follows it back a second later), so the start is asked as 1 ms
Audio.prototype.seek = function (ms) {
    if (!this.mp) return Promise.resolve();
    return this.mp.callMethod('setTime', { newTimeElapsed: Math.max(1, Math.round(ms)) }, 3000).catch((e) => this.opts.log('setTime failed: ' + e));
};
// Every exit path ends here. Safe to call twice.
Audio.prototype.release = async function () {
    if (this.pending) await this.pending;
    if (this.releasing) await this.releasing;   // one under way (a paused player that plays on): its disconnect first
    if (this.connId === null) return;
    const id = this.connId;
    this.connId = null;
    const p = this.releasing = this.disconnect(id);
    try { await p; } finally { if (this.releasing === p) this.releasing = null; }
};
Audio.prototype.disconnect = async function (id) {
    await this.button('STOP');
    try {
        if (id === -1) throw new Error('no connection id');
        this.opts.log('disconnect ' + JSON.stringify(await this.cc.callMethod('disconnect', { mainConnectionID: id }, 5000)));
    } catch (e) {
        this.opts.log('disconnect failed: ' + e + '; sweeping source ' + SOURCE_ID);
        await this.dropLeftovers().catch((e2) => this.opts.log('sweep failed: ' + e2));
    }
};

// ---------------------------------------------------------------- log reports: what leaves the car (send_logs)
// text -> the same text with nothing that names the account, the car, the user or what was watched. k: what the daemon
// knows {secrets, titles, ids: {id: 'v'|'p'|'c'}}; salt: one report's, so a video keeps one tag (v#1a2b) in it, and
// reports can't be matched to each other. Node 8: no lookbehind, no named groups, no replaceAll.
function redactLog(text, k, salt, cacheDir) {
    const tag = (kind, id) => kind + '#' + crypto.createHash('sha256').update(salt + id).digest('hex').slice(0, 4);
    const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const longest = (a, min) => a.filter((x, i) => typeof x === 'string' && x.length >= min && a.indexOf(x) === i).sort((x, y) => y.length - x.length);
    let s = String(text);
    // what the daemon knows, word for word (min lengths: a short value would shred ordinary words)
    longest(k.secrets || [], 6).forEach((x) => { s = s.split(x).join('[secret]'); });
    longest(k.titles || [], 6).forEach((x) => { s = s.split(x).join('[title]'); });
    const ids = k.ids || {};
    longest(Object.keys(ids), 10).forEach((x) => { s = s.split(x).join(tag(ids[x], x)); });
    // tokens, cookies, e-mails
    s = s.replace(/\b(Bearer|OAuth)\s+[\w.~+\/-]+=*/gi, '$1 [secret]')
        .replace(/\bya29\.[\w.-]+/g, '[secret]').replace(/\b1\/\/[\w.-]{20,}/g, '[secret]')
        .replace(/\b((?:access_token|refresh_token|device_code|user_code|client_secret|id_token)["']?\s*[:=]\s*["']?)[^"'&\s,;}]+/gi, '$1[secret]')
        .replace(/\b(Set-Cookie|Cookie)\b\s*[:=].*/gi, '$1: [secret]')
        .replace(/\b(SAPISID|APISID|HSID|SSID|SID|LOGIN_INFO|VISITOR_INFO1_LIVE|YSC|__Secure-[\w-]+)=[^;\s"']+/g, '$1=[secret]')
        .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '[email]');
    // a URL: its scheme and host only (googlevideo URLs carry ip= and signatures; paths carry ids)
    s = s.replace(/\b([a-z][a-z0-9+.-]*:\/\/)(?:[^\/\s"'<>@]*@)?([^\/\s"'<>?#]+)[^\s"'<>]*/gi, '$1$2')
        // a path with a query and no scheme (urllib3's "with url: /videoplayback?...&ip=..."), a lone ip= value
        .replace(/\/[^\s"'()<>?]*\?[^\s"'()<>]+/g, '/[path]').replace(/\bip=[^&\s"'()]+/gi, 'ip=[ip]');
    // ids by their context: a cache path, the log lines that name one, yt-dlp's "[youtube] <id>:", JSON keys
    if (cacheDir) {
        s = s.replace(new RegExp(esc(cacheDir) + '([^\\s"\']*)', 'g'),
            (x, rest) => cacheDir + rest.replace(/\/([\w-]{11})(?=[\/.]|$)/g, (y, id) => '/' + tag('v', id)));
    }
    s = s.replace(/((?:\bv=|\bwatch\/|\/vi\/|youtu\.be\/|\/shorts\/|\/embed\/|\[youtube\]\s+|\b(?:fetch|thumb|prefetch|play|lru:)\s+|"(?:id|videoId|video_id)"\s*:\s*"))([\w-]{11})(?![\w-])/g,
        (x, pre, id) => pre + tag('v', id))
        .replace(/(lru removed )([\w#,-]+)/g, (x, pre, l) => pre + l.split(',').map((id) => (ID_RE.test(id) ? tag('v', id) : id)).join(','))
        .replace(/((?:\blist=|"playlistId"\s*:\s*"))([\w-]{2,64})/g, (x, pre, id) => pre + tag('p', id))
        .replace(/\bUC[\w-]{22}(?![\w-])/g, (id) => tag('c', id));
    // the car's VIN (17 characters, a letter among them), public IP addresses (v4: not 127/8, 10/8, 172.16/12, 192.168/16)
    s = s.replace(/\b[A-HJ-NPR-Z0-9]{17}\b/g, (x) => (/[A-Z]/.test(x) ? '[vin]' : x))
        .replace(/\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g, (x, a, b) => {
            a = Number(a); b = Number(b);
            const own = a === 127 || a === 10 || a === 0 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
            return own || x.split('.').some((n) => Number(n) > 255) ? x : '[ip]';
        })
        .replace(/\b[0-9a-f]{1,4}(?::[0-9a-f]{0,4}){3,7}\b/gi, (x) => (/^(fe80|fc|fd)/i.test(x) ? x : '[ip]'));
    return s;
}
// the newest lines that fit in max bytes (a line on its own past max: none)
function lastBytes(ls, max) {
    let size = 0, i = ls.length;
    while (i > 0 && size + Buffer.byteLength(ls[i - 1]) + 1 <= max) size += Buffer.byteLength(ls[--i]) + 1;
    return ls.slice(i);
}
// a file's last n lines (from its last 256 KiB); [] when it can't be read
function tailLines(f, n) {
    try {
        const fd = fs.openSync(f, 'r');
        try {
            const size = fs.fstatSync(fd).size, len = Math.min(size, 256 << 10), b = Buffer.alloc(len);
            fs.readSync(fd, b, 0, len, size - len);
            const ls = b.toString('utf8').split('\n');
            if (len < size) ls.shift();   // cut mid-line
            return ls.filter(Boolean).slice(-n);
        } finally { fs.closeSync(fd); }
    } catch (e) { return []; }
}

// ---------------------------------------------------------------- daemon
function Daemon(o) {
    this.opts = Object.assign(defaults(), o || {});
    // every log line (the daemon's, Account's, Audio's: they all log through opts.log) also goes to a ring for send_logs
    const out = this.opts.log;
    this.ring = [];
    this.opts.log = (m) => {
        this.ring.push(new Date().toISOString() + ' ' + m);
        if (this.ring.length > RING_MAX) this.ring.shift();
        out(m);
    };
    this.log = this.opts.log;
    this.seen = {};        // video/playlist/channel ids the app sent: a log report tags them (see report)
    this.reporting = false;
    this.state = 'idle';
    this.cur = null;      // {id, title, dir, rect, fill, gen}
    this.gen = 0;         // bumps on every play/stop: stale async work checks it
    this.client = null;
    this.child = null;
    this.deaths = 0;
    // VP9 failed on this car (ytdec exit 4, or a VP9 stream ytfetch could not read): kept in state/codec.json (setAvc1),
    // so later starts go straight to H.264 (deleting the file tries VP9 again)
    const codec = readJson(path.join(this.opts.stateDir, 'codec.json'));
    this.avc1Only = !!this.opts.h264Only || !!(codec && codec.avc1 === true);
    this.codecRetry = null; // the video last fetched again as H.264 after ytdec's exit 4 (once a video)
    this.videoOn = true;
    this.paused = false;
    this.elapsed = 0;
    this.total = 0;
    this.stoppedAt = null;
    this.lastTimeEv = 0;
    this.sawPlay = false;
    this.ticking = false;
    this.preparing = null; // id the fetcher is writing
    this.fetcher = null;   // ytfetch.py, as the fetch uid
    this.fetchedMs = Infinity; // video fetched up to there (pts ms)
    this.ytdecKnew = Infinity; // fetchedMs when the running ytdec started (its index then)
    this.videoBehind = false; // its last seek went past the video fetched: a new ytdec at the clock once it is there
    this.buffering = false;
    this.head = null;      // {ms}: playing audio.head.m4a (the first ms of the audio) until audio.m4a is ready
    this.fullReady = false; // audio.m4a complete
    this.headWait = false; // past the head, waiting for audio.m4a: the player is paused, the state buffering
    this.switching = false; // head -> full: the player's events until the seek are the restart's, not ours
    this.replaying = null; // {gen} of the replayAt under way (onTime drops the restarting file's times)
    this.settle = null;    // {ms, until}: after the switch, ignore the player's stale times below ms
    this.lastTickAt = 0;
    this.thumbQ = [Promise.resolve(), Promise.resolve(), Promise.resolve()];
    this.thumbN = 0;
    this.timers = [];
    this.ready = new Promise((r) => { this.readyResolve = r; }); // leftover check done
    this.audio = new Audio(this.opts, {
        time: (v) => this.onTime(v),
        state: (v) => this.onPlayerState(v),
        error: (v) => this.onPlaybackError(v)
    });
    this.childFetch = !this.opts.ytRequest;
    if (this.childFetch) this.opts.ytRequest = (m, u, h, b, t) => this.fetch({ method: m, url: u, headers: h, body: b, timeoutMs: t });
    this.fetchUid = null;
    this.webUid = null;    // the phone remote's server (remote.js), picked when it is first turned on
    this.rc = new (require('./remote.js').Remote)(this.opts, {
        log: this.log, emit: (o) => this.emit(o), hasApp: () => !!this.client, shared: () => this.sockShared(), idRe: ID_RE,
        uid: () => this.remoteUid(),
        authFinish: (callback) => this.account.finish(callback).catch((e)=>{this.emit({ev:'auth',state:'error',msg:require('./vk').errorText(e)});throw e;}),
        status: () => ({ state: this.state, id: this.cur ? this.cur.id : null, title: this.cur ? this.cur.title : null, elapsed: this.elapsed, total: this.total })
    });
    this.account = new (require('./vk').VKAccount)(this, (o) => this.emit(o));
}
// the fetch uid (picked on first need; none: an error naming why, never a crash)
Daemon.prototype.uid = function () {
    if (this.fetchUid === null) {
        try { this.fetchUid = pickFetchUid(this.opts); } catch (e) { this.log('internet uid: ' + e.message); }
    }
    if (this.fetchUid === null) throw Object.assign(new Error('no internet uid on the car (see the log)'), { noUid: true });
    return this.fetchUid;
};
// youtube.com, as the fetch uid. The clock wrong: ytfetch.py makes the request (`request`, the same answer), because
// Node 8 has no way to skip only the certificate dates, and rejectUnauthorized:false would skip the whole check
Daemon.prototype.fetch = function(req) {
    try { return fetchRequest(this.opts, this.uid(), req); }
    catch(e) { return Promise.reject(e); }
};
// the head unit's date while its clock is wrong (TLS then skips the certificate dates), else null; asked at each
// fetcher spawn, since the clock may be set while driving. A change after hello is told to the app (`clock`)
Daemon.prototype.certTime = function () {
    const c = clockBehind((this.opts.now || Date.now)());
    if (this.clockSaid === undefined) return null;   // no hello on this connection: no app could warn, so dates checked
    if (this.clockSaid !== undefined && c !== this.clockSaid) {
        this.clockSaid = c;
        this.log(c ? 'clock wrong (' + c + '): certificate dates not checked' : 'clock right again: certificate dates checked');
        this.emit({ ev: 'clock', clock: c });
    }
    return c;
};
// a helper (ytfetch.py, thumb.js) as the fetch uid, as fetchRequest spawns its child
Daemon.prototype.spawnFetchUid = function (cmd, args, stdin) {
    const ids = this.opts.noSetuid ? {} : { uid: this.uid(), gid: this.uid() };
    return cp.spawn(cmd[0], cmd.slice(1).concat(args), Object.assign(ids, { cwd: '/', env: {}, stdio: [stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'] }));
};
// yt-dlp's cache dir (5 chars: listCache's 11-char id filter skips it), the fetch uid's. Root makes and chowns only
// this folder (in root's cache/, so it cannot be swapped); everything below it (info/, yt-dlp's files) is the fetcher's
Daemon.prototype.ytc = function () {
    const ytc = path.join(this.opts.cacheDir, 'ytdlp');
    if (!fs.existsSync(ytc)) fs.mkdirSync(ytc, 0o700);
    this.chownFetch(ytc);
    return ytc;
};
// ---- the account's history and resume point, as SmartTube keeps them: /player (signed in) gives the playbackTracking
// URLs; a playback ping at the start, watchtime pings (st..et) every minute, on pause and at the stop (final when done)
Daemon.prototype.trackStart = async function (c) {
    if (this.account.status().state !== 'signed_in') return;
    try {
        const r = await this.account.json('POST', YT + '/youtubei/v1/player', { context: { client: TV_CLIENT }, videoId: c.id },
            { Authorization: 'Bearer ' + await this.account.token(false) });
        const pt = (r.j && r.j.playbackTracking) || {};
        const pb = pt.videostatsPlaybackUrl && pt.videostatsPlaybackUrl.baseUrl, wt = pt.videostatsWatchtimeUrl && pt.videostatsWatchtimeUrl.baseUrl;
        if (!/^https:\/\/s\.youtube\.com\//.test(pb) || !/^https:\/\/s\.youtube\.com\//.test(wt) || this.cur !== c) return;
        const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
        c.track = { pb: pb, wt: wt, st: 0, at: Date.now(), cpn: Array.from(require('crypto').randomBytes(16), (b) => A[b & 63]).join('') };
        await this.ping(c, false);
    } catch (e) { if (!e.signedOut) this.log('history: ' + e.message); }
};
// watch: false = the playback ping (the start), true = a watchtime ping up to now
Daemon.prototype.ping = async function (c, watch, final) {
    const t = c.track;
    if (!t) return;
    const len = Math.round((c.durationMs || this.total || 0) / 1000), pos = Math.max(0, this.elapsed / 1000).toFixed(1);
    const q = { ns: 'yt', ver: 2, cpn: t.cpn, len: len, cmt: pos };
    if (watch) { q.st = t.st; q.et = pos; t.st = pos; }
    if (final) { q.final = 1; if (watch) q.st = q.et = q.cmt = len; }
    t.at = Date.now();
    const url = (watch ? t.wt : t.pb) + '&' + Object.keys(q).map((k) => k + '=' + encodeURIComponent(q[k])).join('&');
    try {
        const r = await this.opts.ytRequest('GET', url, { Authorization: 'Bearer ' + await this.account.token(false), Referer: 'https://www.youtube.com/tv' }, null, 8000);
        if (r.status >= 300) this.log('history ping ' + r.status);
    } catch (e) { this.log('history ping: ' + e.message); }
};

// ---- where each video was left (positions.json, kept after its files go): resume, Continue watching, progress bars
Daemon.prototype.positions = function () {
    if (!this.pos) this.pos = readJson(path.join(this.opts.cacheDir, 'positions.json')) || {};
    return this.pos;
};
Daemon.prototype.savePos = function (force) {
    const c = this.cur;
    if (!c || !this.total || (this.head || this.headFile) && !c.durationMs) return;   // (the head's own ~60 s total is no length)
    if (!force && Date.now() - (this.posAt || 0) < 15000) return;
    this.posAt = Date.now();
    const p = this.positions(), m = readMeta(c.dir, c.id);
    p[c.id] = { ms: this.elapsed, total: this.total, done: this.total - this.elapsed < Math.max(5000, this.total * 0.05),
        at: Date.now(), title: c.title || m.title, channel: m.channel, duration_s: Math.round(this.total / 1000) };
    const ids = Object.keys(p).sort((a, b) => p[b].at - p[a].at);
    ids.slice(300).forEach((id) => { delete p[id]; });
    try {
        const f = path.join(this.opts.cacheDir, 'positions.json');
        fs.writeFileSync(f + '.tmp', JSON.stringify(p), { mode: 0o600 }); // the watch history: root only
        fs.renameSync(f + '.tmp', f);
    } catch (e) { this.log('positions: ' + e.message); }
};
Daemon.prototype.sendPositions = function () {
    const p = this.positions();
    this.emit({ ev: 'positions', items: Object.keys(p).sort((a, b) => p[b].at - p[a].at).map((id) => Object.assign({ id: id }, p[id])) });
};
// ---- chapters (ytfetch's meta) and SponsorBlock segments of the playing video, sent as one 'extras' event
Daemon.prototype.sendExtras = function () {
    const c = this.cur;
    if (c) this.emit({ ev: 'extras', id: c.id, chapters: c.chapters || [], segments: (c.segs || []).map((x) => [x.s, x.e, x.cat]) });
};
Daemon.prototype.loadSegments = async function (c) {
    // root's own folder: a sb.json in the video's folder (0.3.x) is the fetch uid's to plant a symlink in, never read
    const sb = path.join(this.opts.cacheDir, SB_DIR), f = path.join(sb, c.id + '.json');
    let segs = readJson(f);
    if (!Array.isArray(segs)) {
        const pre = require('crypto').createHash('sha256').update(c.id).digest('hex').slice(0, 4);
        const url = this.opts.sponsorBlock + pre + '?categories=' + encodeURIComponent(JSON.stringify(this.opts.sbCategories)) + '&actionTypes=' + encodeURIComponent('["skip"]');
        let r;
        try { r = await this.opts.ytRequest('GET', url, { 'User-Agent': 'st-govideo-d (BMW head unit)' }, null, 8000); } catch (e) { this.log('sponsorblock: ' + e.message); return; }
        segs = [];
        if (r.status === 200) {
            let all = [];
            try { all = JSON.parse(r.body); } catch (e) { /* none */ }
            const v = Array.isArray(all) && all.find((x) => x && x.videoID === c.id);
            ((v && v.segments) || []).forEach((g) => {
                if (g && g.actionType === 'skip' && this.opts.sbCategories.indexOf(g.category) >= 0 && Array.isArray(g.segment))
                    segs.push({ s: Math.round(g.segment[0] * 1000), e: Math.round(g.segment[1] * 1000), cat: g.category });
            });
        } else if (r.status !== 404) return; // 404: none for this video (cached as such); else asked again next play
        try {
            if (!fs.existsSync(sb)) fs.mkdirSync(sb, 0o700);
            fs.writeFileSync(f, JSON.stringify(segs), { mode: 0o600 });
        } catch (e) { this.log('sponsorblock cache: ' + e.message); }
    }
    if (this.cur !== c) return;
    c.segs = segs.filter((x) => x && x.e - x.s >= 1000).sort((a, b) => a.s - b.s);
    if (c.segs.length) this.sendExtras();
};
// a segment the clock entered: seek past it, once per play (a seek back into it plays it)
Daemon.prototype.skipSegments = function () {
    const skip = (this.cur && this.cur.skip) || this.opts.skip;   // the others: the app's (a Skip button, or nothing)
    const seg = ((this.cur && this.cur.segs) || []).find((x) => !x.done && skip.indexOf(x.cat) >= 0 && this.elapsed >= x.s && this.elapsed < x.e - 1000);
    if (!seg) return false;
    seg.done = true;
    this.log('skip ' + seg.cat + ' ' + seg.s + '-' + seg.e);
    this.emit({ ev: 'skipped', category: seg.cat, ms: seg.e - seg.s });
    this.seek(seg.e).catch((e) => this.log('skip: ' + e));
    return true;
};

// ---- speed: a warm ytfetch.py (yt-dlp loaded: ~1.2 s on the car) takes the next job, and the stream lookup
// (~2.5 s) runs while the controller rests on a tile (prefetch), so a play skips both
Daemon.prototype.spawnJob = function (job) {
    if (this.certTime()) job = [job[0], '--no-cert-time'].concat(job.slice(1));
    const s = this.spare;
    this.spare = null;
    if (s && s.child.exitCode === null && s.child.signalCode === null) { // still loading: serve reads the job once warm
        s.child.stdin.end(JSON.stringify(job) + '\n');
        return s.child;
    }
    if (s) { try { s.child.kill('SIGKILL'); } catch (e) { /* gone */ } }
    return this.spawnFetchUid(this.opts.fetcher, job);
};
// from tick: a spare while the app is in use and no fetch is starting; none past warmMs
Daemon.prototype.keepWarm = function () {
    const want = this.opts.spare && this.client && Date.now() < (this.usedAt || 0) + this.opts.warmMs;
    if (!want) {
        if (this.spare) { try { this.spare.child.kill('SIGKILL'); } catch (e) { /* gone */ } this.spare = null; }
        return;
    }
    if (this.spare || (this.preparing && this.state === 'preparing')) return;
    let child;
    try { child = this.spawnFetchUid(this.opts.fetcher, ['serve', '--cache-dir', this.ytc()].concat(this.pyzArgs()), true); } catch (e) { this.log('spare: ' + e.message); return; }
    const s = this.spare = { child: child, warm: false };
    child.stdin.on('error', () => { /* it died: close says */ });
    readline.createInterface({ input: child.stdout }).on('line', (l) => { if (/"ev": ?"warm"/.test(l)) s.warm = true; });
    child.on('error', (e) => this.log('spare: ' + e.message));
    child.on('close', () => { if (this.spare === s) this.spare = null; });
};

// ---- yt-dlp updates: ytfetch.py update (as the fetch uid) puts the newest yt-dlp release, checked and loaded once, in
// <ytc>/pyz and names it in current.json; fetch, extract and serve load it (--pyz) instead of the service's ytdlp.pyz
// while updates are on (the app's setting, kept in state/ytdlp.json; on by default). Looked for ytdlpFirstMs after the
// start, then daily, an hour after a failed look, and after a failed play (the usual sign of a YouTube change) once
// ytdlpRetryMs has passed; only with the uplink's lease (online) and not while a play is preparing.
Daemon.prototype.ytdlpDir = function () { return path.join(this.opts.cacheDir, 'ytdlp', 'pyz'); };
Daemon.prototype.ytdlpAuto = function () {
    if (this.ytdlpOn === undefined) { const s = readJson(path.join(this.opts.stateDir, 'ytdlp.json')); this.ytdlpOn = !(s && s.auto === false); }
    return this.ytdlpOn;
};
// ['--pyz', the update] while on and there (only a file inside ytdlpDir), else [] (ytdlp.pyz)
// current.json is the fetch uid's: read as readFetchFile reads (no symlink, a small regular file); the pyz is only
// ever passed to a fetch-uid child (as --pyz), never read or run by root
Daemon.prototype.ytdlpCurrent = function () {
    const b = readFetchFile(path.join(this.ytdlpDir(), 'current.json'), (n) => n <= 4096);
    try { const c = b && JSON.parse(b.toString('utf8')); return c && typeof c === 'object' ? c : null; } catch (e) { return null; }
};
Daemon.prototype.pyzArgs = function () {
    if (!this.ytdlpAuto()) return [];
    const dir = this.ytdlpDir(), cur = this.ytdlpCurrent();
    const p = cur && typeof cur.pyz === 'string' ? path.resolve(cur.pyz) : '';
    return p.indexOf(dir + path.sep) === 0 && fs.existsSync(p) ? ['--pyz', p] : [];
};
Daemon.prototype.sendYtdlp = function () {
    const args = this.pyzArgs(), cur = args.length ? this.ytdlpCurrent() : null;
    const v = cur && typeof cur.version === 'string' && /^\d{4}\.\d\d\.\d\d(\.\d+)?$/.test(cur.version) ? cur.version : null;
    return this.emit({ ev: 'ytdlp', auto: this.ytdlpAuto(), version: v || this.ytdlpBundled || null,
        bundled: this.ytdlpBundled || null, checking: !!this.ytdlpRun });
};
Daemon.prototype.dropSpare = function () {
    if (this.spare) { try { this.spare.child.kill('SIGKILL'); } catch (e) { /* gone */ } this.spare = null; }
};
Daemon.prototype.setYtdlpAuto = function (on) {
    if (on !== this.ytdlpAuto()) {
        this.ytdlpOn = on;
        try { if (!fs.existsSync(this.opts.stateDir)) { mkdirp(path.dirname(this.opts.stateDir)); fs.mkdirSync(this.opts.stateDir, 0o700); } writeIfChanged(path.join(this.opts.stateDir, 'ytdlp.json'), JSON.stringify({ auto: on }) + '\n', 0o644); } catch (e) { this.log('yt-dlp updates: ' + e.message); }
        this.log('yt-dlp updates ' + (on ? 'on' : 'off'));
        this.dropSpare();   // it loaded the other yt-dlp
        if (on) this.ytdlpNext = Math.min(this.ytdlpNext || 0, Date.now() + this.opts.ytdlpFirstMs);
    }
    return this.sendYtdlp();
};
// a play failed after its retries (not a refused video): look now, unless a look ran within ytdlpRetryMs
Daemon.prototype.ytdlpSoon = function () {
    if (Date.now() - (this.ytdlpAt || 0) >= this.opts.ytdlpRetryMs) this.ytdlpNext = 0;
};
Daemon.prototype.ytdlpTick = function () {
    if (this.ytdlpRun || Date.now() < this.ytdlpNext || !this.ytdlpAuto()) return;
    if (this.state === 'preparing' || !fs.existsSync(this.opts.leaseFile)) return;   // a play is fetching, or offline
    this.updateYtdlp();
};
Daemon.prototype.updateYtdlp = function () {
    this.ytdlpAt = Date.now();
    this.ytdlpNext = this.ytdlpAt + this.opts.ytdlpRetryMs;   // a failed look: again in an hour (one that answered: a day)
    let child;
    try { child = this.spawnFetchUid(this.opts.fetcher, ['update', '--cache-dir', this.ytc()]); } catch (e) { return this.log('yt-dlp update: ' + e.message); }
    const run = this.ytdlpRun = { child: child };
    const kill = setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) { /* gone */ } }, this.opts.ytdlpMaxMs);
    let last = null;
    readline.createInterface({ input: child.stdout }).on('line', (l) => { try { last = JSON.parse(l); } catch (e) { /* not an event */ } });
    readline.createInterface({ input: child.stderr }).on('line', (l) => this.log('yt-dlp update: ' + l));
    child.on('error', (e) => this.log('yt-dlp update: ' + e.message));
    child.on('close', (code) => {
        clearTimeout(kill);
        if (this.ytdlpRun !== run) return undefined;
        this.ytdlpRun = null;
        // a release that fails its checks (sha256, does not load or compile) fails the same way in an hour: a day
        if (last && last.ev === 'error' && /^yt-dlp \d/.test(last.msg || '')) this.ytdlpNext = Date.now() + this.opts.ytdlpEveryMs;
        if (!last || last.ev !== 'ytdlp') return this.log('yt-dlp update: ' + ((last && last.msg) || 'exit ' + code));
        this.ytdlpNext = Date.now() + this.opts.ytdlpEveryMs;
        const ver = (v) => (typeof v === 'string' && /^\d{4}\.\d\d\.\d\d(\.\d+)?$/.test(v) ? v : null);   // the fetch uid's words
        this.ytdlpBundled = ver(last.bundled);
        this.log('yt-dlp update: ' + (last.state === 'updated' ? 'updated' : 'current') + ' ' + ver(last.version) + ' (the service has ' + this.ytdlpBundled + ')');
        if (last.state === 'updated') this.dropSpare();   // the next one loads the new yt-dlp
        return this.sendYtdlp();
    });
    return this.sendYtdlp();
};
Daemon.prototype.infoFile = function (id) { return path.join(this.opts.cacheDir, 'ytdlp', 'info', id + '.json'); };
Daemon.prototype.freshInfo = function (id) {
    try { return Date.now() - fs.statSync(this.infoFile(id)).mtime.getTime() < this.opts.infoMaxMs; } catch (e) { return false; }
};
Daemon.prototype.prefetch = function (id) {
    if (!ID_RE.test(String(id)) || !this.opts.spare) return undefined;
    if (this.extracting) { if (this.extracting.id !== id) this.nextPrefetch = id; return undefined; }
    if (isPlayable(path.join(this.opts.cacheDir, id)) || this.preparing === id || this.freshInfo(id)) return undefined;
    // info/ and its stale files: the fetcher makes and prunes them (extract), root never writes below ytdlp/
    const child = this.spawnJob(['extract', '--cache-dir', this.ytc()].concat(this.pyzArgs(), ['--', id, this.infoFile(id)]));
    this.keepWarm(); // the play after this lookup finds a spare, not a cold start (the 5 s poll was too late)
    const x = this.extracting = { id: id, child: child, done: null };
    x.done = new Promise((r) => child.on('close', r)).then(() => {
        if (this.extracting === x) this.extracting = null;
        const n = this.nextPrefetch;
        this.nextPrefetch = null;
        if (n) this.prefetch(n);
    });
    child.on('error', (e) => this.log('prefetch: ' + e.message));
    child.stdout.resume();
    readline.createInterface({ input: child.stderr }).on('line', (l) => this.log('ytfetch (prefetch): ' + l));
    return undefined;
};
// hands a folder root just made to the fetch uid. chownSync follows symlinks, so only a direct child of root's
// cache/ (nobody else can swap it); never a path below a fetch-owned folder (a symlink there: any file to the fetch uid)
Daemon.prototype.chownFetch = function (p) {
    if (path.dirname(path.resolve(p)) !== path.resolve(this.opts.cacheDir)) throw new Error('chownFetch outside the cache: ' + p);
    if (!this.opts.noSetuid) fs.chownSync(p, this.uid(), this.uid());
};
// a folder under cache/: a fetch-uid tree is emptied by its owner (rm -rf runs as that uid, so a symlink in it
// reaches nothing that uid could not already touch), then root removes the empty folder (rmdir: never follows one).
// A root-owned tree (or a file) as before. Throws if it stays (logged by the callers), never falls back to root's walk.
Daemon.prototype.rmTree = function (p) {
    let st;
    try { st = fs.lstatSync(p); } catch (e) { return; }
    if (!st.isDirectory() || st.uid === 0) { rmrf(p); return; }   // root's own: rm never runs as root
    if (inRanges(this.appRanges(), st.uid)) throw new Error('rm ' + p + ': owned by app uid ' + st.uid + ', left alone');
    // the owner (the fetch uid, or one it had before); its gid as every fetch spawn's: the same number
    const ids = this.opts.noSetuid ? {} : { uid: st.uid, gid: st.uid };
    const r = cp.spawnSync('/bin/rm', ['-rf', '--', p], Object.assign(ids, { cwd: '/', env: {}, stdio: 'ignore', timeout: 30000 }));
    if (r.error) this.log('rm ' + p + ': ' + r.error.message);   // (exit 1 is normal: it cannot remove p itself, root's cache/ holds it)
    try { fs.rmdirSync(p); } catch (e) { if (e.code !== 'ENOENT') throw e; }
};

// cache/ must be root's own real folder, else a swapped one points every root step in it elsewhere: refuse to start.
// 0711: the fetch uid reaches its own folders in it, nobody else can list what was watched (a wider mode is fixed)
Daemon.prototype.checkCacheDir = function () {
    const dir = this.opts.cacheDir, me = process.getuid();   // root on the car (a test: its own uid)
    try { mkdirp(dir); } catch (e) { this.log('cache dir: ' + e.message); }
    const refuse = (why) => Object.assign(new Error('cache dir ' + dir + ' ' + why + ': not starting'), { refuse: true });
    let st;
    try { st = fs.lstatSync(dir); } catch (e) { throw refuse(e.message); }
    if (!st.isDirectory()) throw refuse('is not a folder (a symlink?)');
    if (st.uid !== me) throw refuse('is owned by uid ' + st.uid + ', not ' + me);
    if (st.mode & 0o022) this.log('SECURITY: cache dir ' + dir + ' was ' + (st.mode & 0o777).toString(8) + ' (group/other writable): set to 711');
    fs.chmodSync(dir, 0o711);
};
// MainApp's app uid ranges (mainappRanges), kept once read: they do not change while it runs. null: unknown
Daemon.prototype.appRanges = function () {
    if (!this.ranges) this.ranges = mainappRanges(this.opts);
    return this.ranges;
};
Daemon.prototype.start = async function () {
    this.checkCacheDir();
    try { mkdirp(this.opts.logDir); } catch (e) { this.log('log dir: ' + e.message); }
    this.listen();
    this.rc.cleanup();   // a phone remote rule an earlier run left (a crash): removed; nothing listens until it is turned on
    // the uplink learns our fetch uid at start (its 5 s rescan), before anyone signs in
    if (this.childFetch && this.fetchUid === null) { try { this.fetchUid = pickFetchUid(this.opts); } catch (e) { this.log('internet uid: ' + e.message); } }
    this.timers.push(setInterval(() => this.guard(() => this.watchdog()), 1000));
    this.timers.push(setInterval(() => this.guard(() => this.keepWarm()), this.opts.tickMs));
    this.timers.push(setInterval(() => this.guard(() => this.lockSocket()), this.opts.tickMs));   // a reinstall can change the app's uid
    this.ytdlpNext = Date.now() + this.opts.ytdlpFirstMs;
    this.timers.push(setInterval(() => this.guard(() => this.ytdlpTick()), this.opts.tickMs));
    this.timers.push(setInterval(() => this.guard(() => this.downloadTick()), this.opts.tickMs));
    this.keepWarm();
    this.prune();
    // The SOME/IP services may come up after us at boot: retry until the leftover check ran (logged when the reason changes)
    for (let last = null; ;) {
        try {
            await this.audio.init();
            await this.audio.dropLeftovers();
            this.audio.unsupported = null;
            if (last) this.log('someip ready');
            this.readyResolve();
            break;
        } catch (e) {
            const why = this.audio.why(e);
            if (why !== last) this.log('someip not ready: ' + why);
            last = why;
            await sleep(this.opts.someipRetryMs);
        }
    }
};
Daemon.prototype.guard = function (fn) {
    try {
        const r = fn();
        if (r && r.catch) r.catch((e) => this.fault(e));
    } catch (e) {
        this.fault(e);
    }
};
// uncaughtException / unhandledRejection / handler errors: log, release audio, idle.
Daemon.prototype.fault = function (e) {
    this.log('fault: ' + (e && e.stack || e));
    this.emit({ ev: 'error', msg: 'internal error: ' + (e && e.message || e) });
    this.stop('idle').catch((e2) => this.log('stop after fault: ' + e2));
};

// ---- control socket
Daemon.prototype.listen = function () {
    const sock = this.opts.sock;
    try { mkdirp(path.dirname(sock)); } catch (e) { this.log('socket dir: ' + e.message); }
    try { fs.unlinkSync(sock); } catch (e) { /* none */ }
    this.server = net.createServer((c) => this.guard(() => this.onClient(c)));
    this.server.on('error', (e) => this.log('ctl server: ' + e.message));
    this.server.listen(sock, () => {
        this.sockUid = undefined;   // nothing applied yet: lockSocket sets the mode and logs it
        this.lockSocket();
        this.log('listening on ' + sock);
    });
};
// the uid MainApp's registry gives Go Video's app (apps/st_go_video.json userId), null if it cannot be read or is
// not an app's: an integer (or all-digit string) inside MainApp's app uid ranges (unchecked while those are unknown),
// never the fetch uid
Daemon.prototype.appUid = function () {
    const f = path.join(this.opts.oapRoot, 'oap_12201', 'data', 'apps', 'st_go_video.json');
    const e = this.regOk(f) ? readJson(f) : null;
    const v = e && e.userId;
    const u = typeof v === 'number' || typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : NaN;
    return this.okAppUid(u) ? u : null;
};
Daemon.prototype.okAppUid = function (u) {
    const cfg = this.appRanges();
    return isId(u) && u <= MAX_UID && u !== this.fetchUid && u !== this.webUid && (!cfg || inRanges(cfg, u));
};
// the last good app uid, kept in state/app-uid.json (root's): a failed registry read keeps it, a restart too
Daemon.prototype.knownAppUid = function () {
    const f = path.join(this.opts.stateDir, 'app-uid.json');
    if (this.lastAppUid === undefined) {
        const k = Number((readJson(f) || {}).uid);
        this.lastAppUid = this.okAppUid(k) ? k : null;
    }
    const u = this.appUid();
    if (u === null && this.lastAppUid !== null && this.appRemoved()) {
        // uninstalled (or mid-reinstall): its old uid may go to another app, so root only until an entry comes back
        if (!this.regGone) this.log('ctl.sock: Go Video is no longer in MainApp\'s registry: root only');
        this.regGone = true;
        return 0;
    }
    this.regGone = false;
    if (u === null) {
        if (this.lastAppUid !== null && !this.regBad) this.log('ctl.sock: no valid app uid in MainApp\'s registry: kept ' + this.lastAppUid);
        this.regBad = true;
        return this.lastAppUid;
    }
    this.regBad = false;
    if (u !== this.lastAppUid) {
        this.lastAppUid = u;
        try {
            if (!fs.existsSync(this.opts.stateDir)) { mkdirp(path.dirname(this.opts.stateDir)); fs.mkdirSync(this.opts.stateDir, 0o700); }
            writeIfChanged(f, JSON.stringify({ uid: u }) + '\n', 0o600);
        } catch (e) { this.log('app uid: ' + e.message); }
    }
    return u;
};
// true when MainApp's apps folder lists fine and has no st_go_video.json (a read error is not a removal)
Daemon.prototype.appRemoved = function () {
    const d = path.join(this.opts.oapRoot, 'oap_12201', 'data', 'apps');
    try { return this.regOk(d) && fs.readdirSync(d).indexOf('st_go_video.json') < 0; }
    catch (e) { return false; }
};
// every app can write /var/opt/public/oap (group mgu_persist), so one could rename oap_12201 and plant its own
// registry: trust a path only when each part from oap_12201 down is no symlink, owned by MainApp (or root) and not
// world-writable
Daemon.prototype.regOk = function (p) {
    const top = path.join(this.opts.oapRoot, 'oap_12201'), parts = path.relative(top, p).split(path.sep);
    let cur = top;
    for (let i = 0; i <= parts.length; i++) {
        if (i > 0) cur = path.join(cur, parts[i - 1]);
        let st;
        try { st = fs.lstatSync(cur); } catch (e) { return false; }
        if (st.isSymbolicLink() || (st.uid !== this.opts.mgrUid && st.uid !== 0) || (st.mode & 0o002)) {
            if (!this.regUntrusted) this.log('ctl.sock: MainApp\'s registry is not MainApp\'s (' + cur + '): ignored');
            this.regUntrusted = true;
            return false;
        }
    }
    this.regUntrusted = false;
    return true;
};
// ctl.sock belongs to the app's uid alone (<uid>:root 0600): no other app can play, read feeds or sign out. Shared
// (0660 root:tm_oap_app, every app can connect) only while no app uid was ever known (a fresh install whose registry
// cannot be read). Applied only when it changes, logged then; a connection made before a change is dropped (the app
// reconnects every 2 s under the new owner). A failed chown keeps the previous owner (root only if none), never shared.
// sockUid (read it through sockShared()): the uid it is locked to, 0 root only, null while shared, undefined before listen
Daemon.prototype.lockSocket = function () {
    if (!this.server || !this.server.listening) return;
    const u = this.knownAppUid() || 0, sock = this.opts.sock, was = this.sockUid;
    if (u === was) return;
    try {
        if (u === null) { fs.chmodSync(sock, 0o660); fs.chownSync(sock, 0, this.opts.sockGid); }
        else { fs.chmodSync(sock, 0o600); fs.chownSync(sock, u, 0); }   // closed first, then handed over
        this.log(u === null ? 'ctl.sock: shared with every app (0660 root:tm_oap_app): no app uid known' : u === 0 ? 'ctl.sock: root only (0600)' : 'ctl.sock: app uid ' + u + ' only (0600)');
        this.sockUid = u;
        this.sockErr = null;
    } catch (e) {
        if (u === null) {
            this.sockUid = null;   // shared anyway (0660); the group is best effort (not root: tests)
        } else {
            let back = 0;
            try { if (typeof was === 'number' && was > 0) { fs.chownSync(sock, was, 0); back = was; } } catch (e2) { /* root only */ }
            this.sockUid = back;
        }
        if (e.message !== this.sockErr) this.log('ctl.sock: ' + e.message + (u === null ? ': shared with every app (0660 root:tm_oap_app)' : this.sockUid ? ': kept app uid ' + this.sockUid : ': root only (0600)'));
        this.sockErr = e.message;   // once, not every tick
    }
    if (this.sockUid !== was && was !== undefined && this.client) {
        this.log('ctl.sock: owner changed: the connected client is dropped');
        this.client.destroy();
    }
};
// true while any app on the unit can use the socket (health: "socket: shared with other apps")
Daemon.prototype.sockShared = function () { return typeof this.sockUid !== 'number'; };
Daemon.prototype.onClient = function (c) {
    if (this.client) {
        this.log('new client replaces the old one');
        const old = this.client;
        this.client = null; // its close must not stop playback for the new one
        old.destroy();
    }
    this.client = c;
    this.hl = this.gl = null;   // hello's lang and region hold for this connection only
    this.clockSaid = undefined; // what hello (then `clock`) told this connection about the clock; undefined: no hello yet
    c.setEncoding('utf8');
    let buf = '';
    c.on('data', (d) => {
        buf += d;
        if (buf.length > 65536) { this.log('client line too long'); c.destroy(); return; }
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i).trim();
            buf = buf.slice(i + 1);
            if (line) this.guard(() => this.onLine(line));
        }
    });
    c.on('error', (e) => this.log('client: ' + e.message));
    c.on('close', () => {
        if (this.client !== c) return;
        this.client = null;
        this.log('client gone: stop');
        this.rc.off('the app went away');
        this.stop('idle').catch((e) => this.log('stop: ' + e));
    });
};
Daemon.prototype.emit = function (o) {
    if (!this.client) return;
    try { this.client.write(JSON.stringify(o) + '\n'); } catch (e) { this.log('emit: ' + e.message); }
};
Daemon.prototype.onLine = function (line) {
    let m;
    try { m = JSON.parse(line); } catch (e) { return this.emit({ ev: 'error', msg: 'bad json' }); }
    if (!m || typeof m.cmd !== 'string') return this.emit({ ev: 'error', msg: 'no cmd' });
    this.usedAt = Date.now();
    if (typeof m.id === 'string') this.see(m.cmd === 'playlist' ? 'p' : m.cmd === 'channel' ? 'c' : 'v', m.id);
    switch (m.cmd) {
    case 'prefetch': return this.prefetch(m.id);
    case 'positions': return this.sendPositions();
    case 'status': this.sendState(); if (this.total) this.emit({ ev: 'time', elapsed: this.elapsed, total: this.total }); return undefined;
    case 'ytdlp': return typeof m.auto === 'boolean' ? this.setYtdlpAuto(m.auto) : this.sendYtdlp();
    case 'search': return this.search(m.q);
    case 'thumb': return this.thumb(m.id);
    case 'play': return this.play(m.id, m.rect, !!m.fill, m.at, m.quality, m.skip);
    case 'pause': return this.pause();
    case 'resume': return this.resume();
    case 'seek': return this.seek(m.ms);
    case 'stop': return this.stop('idle');
    case 'video': return this.setVideo(!!m.on);
    case 'fill': return this.setFill(!!m.on);
    case 'quality': return this.requality(m.quality);
    case 'auth': return this.account.start();
    case 'auth_status': return this.emit(this.account.status());
    case 'sign_out': return this.account.signOut();
    case 'feed': return this.account.feed(m.which);
    case 'channels': return this.account.channels();
    case 'channel': return this.account.channel(m.id);
    case 'playlists': return this.account.playlists();
    case 'playlist': return this.account.playlist(m.id);
    case 'send_logs': return this.sendLogs(m.app);
    case 'hello': return this.hello(m);
    case 'health': return this.health();
    case 'related': return this.related(m.id);
    case 'remote': return this.remote(m.on, m.lang);   // 0.4.1
    case 'proxy': return this.proxy(m.mode);   // later
    case 'library': return this.sendLibrary();   // 0.5.0
    case 'download': return this.download(m.id, m.meta, m.quality);
    case 'remove': return this.remove(m.id);
    case 'auto_download': return this.setAutoMax(m.max);
    default: return this.emit({ ev: 'error', msg: 'unknown cmd ' + m.cmd });
    }
};
// `hello` {app, lang?, region?} -> hello{service, caps}. A lang or region that does not match is dropped (logged), never
// refused: the app still learns the caps. Kept for this connection (onClient clears them) as the hl / gl of its requests
Daemon.prototype.hello = function (m) {
    this.hl = typeof m.lang === 'string' && LANG_RE.test(m.lang) ? m.lang : null;
    this.gl = typeof m.region === 'string' && REGION_RE.test(m.region) ? m.region : null;
    const bad = (m.lang !== undefined && !this.hl ? ' (bad lang dropped)' : '') + (m.region !== undefined && !this.gl ? ' (bad region dropped)' : '');
    this.log('hello: app ' + (/^\d+(\.\d+){0,3}$/.test(String(m.app)) ? m.app : 'unknown') + ', lang ' + (this.hl || '-') + ', region ' + (this.gl || '-') + bad);
    const clk = clockBehind((this.opts.now || Date.now)());
    this.clockSaid = clk;
    if (clk) this.log('clock wrong (' + clk + '): certificate dates not checked');
    return this.emit(Object.assign({ ev: 'hello', service: VERSION, caps: CAPS.slice() }, clk ? { clock: clk } : {}));
};
// commands of the frozen protocol whose package has not landed: each answers this until its package replaces the body
Daemon.prototype.notImplemented = function (cmd) { return this.emit({ ev: 'error', cmd: cmd, msg: 'not implemented ' + cmd }); };
Daemon.prototype.health = function () { return require('./health.js').run(this, VERSION, (o) => this.emit(o)); };   // WP4: health.js, never rejects
// `related` {id} -> related{id, items} (what YouTube plays after it: the TVHTML5 watch-next answer's video tiles, the
// video itself left out) or related{id, error}. Signed in when we can, anonymous otherwise (as search); kept 10 min
// per video and language, dropped at sign-out. After marilykinson-glitch's fork (GPL-3.0)
const RELATED_KEEP = 600000;
Daemon.prototype.related = async function (id) {
    if (!ID_RE.test(String(id))) return this.emit({ ev: 'related', id: String(id), error: 'bad id' });
    const key = id + '/' + (this.hl || '') + '/' + (this.gl || ''), g = this.account.gen;
    const c = this.relatedKept || (this.relatedKept = {}), k = c[key];
    if (k && k.g === g && Date.now() - k.t < RELATED_KEEP) return this.emit({ ev: 'related', id: id, items: k.items });
    const body = { context: { client: tvClient(this.hl, this.gl) }, videoId: id };
    const ask = (tok) => this.account.json('POST', YT + '/youtubei/v1/next', body, tok ? { Authorization: 'Bearer ' + tok } : null);
    let r;
    try {
        const tok = await this.account.token(false).catch(() => null);
        r = await ask(tok);
        if (r.status === 401 && tok) r = await ask(null);
        if (r.status !== 200 || !r.j) throw new Error('next ' + r.status);
    } catch (e) {
        this.log('related: ' + e.message);
        return this.emit({ ev: 'related', id: id, error: e.noUid ? e.message : 'related offline' });
    }
    const items = feedItems(r.j).filter((x) => x.id !== id).slice(0, FEED_MAX);
    Object.keys(c).forEach((x) => { if (Date.now() - c[x].t >= RELATED_KEEP) delete c[x]; });   // old ones go: no unbounded map
    c[key] = { t: Date.now(), g: g, items: items };
    return this.emit({ ev: 'related', id: id, items: items });
};
// `remote` {on} -> remote{on, url, expires} (remote.js; on not a bool: only the state). WP9, 0.4.1
Daemon.prototype.remote = function (on, lang) { return this.rc.set(on, lang); };
// the web uid (remote.js's server): its own, never the fetch uid nor an app's; throws when there is none
Daemon.prototype.remoteUid = function () {
    if (this.opts.noSetuid) return process.getuid() || 1;   // (tests, not root: the child runs as ourselves)
    if (this.webUid === null) this.webUid = pickUid(this.opts, 'web');
    if (this.webUid === null || this.webUid === this.fetchUid) throw new Error('no web uid on the car (see the log)');
    return this.webUid;
};
Daemon.prototype.proxy = function (mode) { return this.notImplemented('proxy'); };            // WP11, later
Daemon.prototype.setState = function (s) {
    this.state = s;
    this.sendState();
};
Daemon.prototype.sendState = function (pct) {
    this.buffering = this.isBuffering();
    const o = { ev: 'state', state: this.state, pct: pct === undefined ? (this.state === 'preparing' ? this.pct || 0 : null) : pct,
        id: this.cur ? this.cur.id : null, title: this.cur ? this.cur.title : null, buffering: this.buffering };
    this.emit(o);
};
// playing ahead of the video fetched so far, while the fetcher still writes it
Daemon.prototype.isBuffering = function () {
    return this.state === 'playing' && (this.headWait || (!!this.fetcher && this.elapsed + 1000 > this.fetchedMs));
};
Daemon.prototype.checkBuffering = function () {
    if (this.isBuffering() !== this.buffering) this.sendState();
    if (this.videoBehind && this.child && this.state === 'playing' && !this.paused && !this.headWait && !this.replayingNow()) { // ytdecSeek
        const at = Math.round(this.elapsed + (Date.now() - this.lastTickAt));
        if (at + 1000 < this.fetchedMs) {
            this.log('video: ' + this.fetchedMs + ' fetched, past the seek: ytdec again at ' + at);
            this.killYtdec();
            this.spawnYtdec(at);
        }
    }
};

Daemon.prototype.prune = function () {
    const protect = [];
    if (this.cur) protect.push(this.cur.id);
    if (this.preparing) protect.push(this.preparing);
    if (this.dl) protect.push(this.dl.id);
    if (this.dlStopping) protect.push(this.dlStopping.id);   // stopped, its fetcher not gone yet: still writing there
    const saved = savedIds(this.opts.cacheDir);
    if (!saved) { this.log('lru: the downloads cannot be read, nothing removed'); return []; }
    return pruneCache(this.opts.cacheDir, this.opts.keep, protect, this.log, (p) => this.rmTree(p), saved);
};
// ---- downloads (0.5.0): `download` {id, meta: {title, channel, duration_s}, quality} queues id (a saved/<id> marker),
// `remove` {id} forgets it and deletes its files, `library` -> library{items: [{id, title, channel, duration_s, ready, pct?,
// error?: 'download failed' | 'not enough space', auto?}]}, newest first, also sent on every change. One at a time, as the
// fetch uid into the video's folder as a play fetches it, only with minFreeMb free, never while a play starts, plays or is
// paused: playing always wins (play() stops it; it starts again from scratch later). A cut one (a reboot, a failure) is
// never counted: ready needs every file and no .part (ytfetch.py renames each file once complete). A downloaded video
// plays from its files (play() fetches nothing for a playable folder), so with no network too.
Daemon.prototype.savedFile = function (id) { return path.join(this.opts.cacheDir, SAVED_DIR, id); };
Daemon.prototype.savedMeta = function (id) { const m = readJson(this.savedFile(id)); return m && typeof m === 'object' ? m : null; };
// a download: its marker is there (one that cannot be read too: its files are kept, its failures counted)
Daemon.prototype.isSaved = function (id) { return fs.existsSync(this.savedFile(id)); };
Daemon.prototype.writeSaved = function (id, m) {
    const sd = path.join(this.opts.cacheDir, SAVED_DIR), f = this.savedFile(id);
    if (!fs.existsSync(sd)) fs.mkdirSync(sd, 0o700);   // root's, in root's cache/: the fetch uid never reaches a marker
    fs.writeFileSync(f + '.tmp', JSON.stringify(m), { mode: 0o600 });
    fs.renameSync(f + '.tmp', f);
};
// the markers as {id, ...}, newest asked first
Daemon.prototype.saved = function () {
    return (savedIds(this.opts.cacheDir) || []).map((id) => Object.assign({}, this.savedMeta(id), { id: id })).sort((a, b) => (b.at || 0) - (a.at || 0));
};
Daemon.prototype.libraryItems = function () {
    return this.saved().map((m) => {
        const ready = isReady(path.join(this.opts.cacheDir, m.id));
        const o = { id: m.id, title: String(m.title || m.id), channel: String(m.channel || ''), duration_s: m.duration_s > 0 ? m.duration_s : null, ready: ready };
        if (m.auto) o.auto = true;
        if (!ready && m.failed) o.error = 'download failed';
        else if (!ready && this.dl && this.dl.id === m.id) o.pct = this.dl.pct;
        else if (!ready && this.dlFull) o.error = 'not enough space';
        return o;
    });
};
Daemon.prototype.sendLibrary = function () {
    const items = this.libraryItems();
    this.libSig = JSON.stringify(items);
    return this.emit({ ev: 'library', items: items });
};
// the tick: the auto-downloads, the queue, and the library again when it changed (a play's own fetch completing one)
Daemon.prototype.downloadTick = function () {
    this.autoExpire();
    if (this.dl) {   // the space while one downloads: under dlStopFreeMb it stops (an unreadable df lets it go on)
        const free = this.opts.freeMb ? this.opts.freeMb(this.opts.cacheDir) : freeMb(this.opts.cacheDir);
        if (free !== null && free < this.opts.dlStopFreeMb) {
            this.log('download ' + this.dl.id + ': ' + free + ' MB free, under ' + this.opts.dlStopFreeMb + ' - stopped');
            this.dlFull = true;
            this.dlFullAt = Date.now();
            this.stopDownload();   // (its close handler removes the cut files and says not enough space)
        }
    }
    this.autoTick().catch((e) => { this.autoBusy = false; this.log('auto-download: ' + e.message); });
    this.pumpDownload();
    if (this.client && JSON.stringify(this.libraryItems()) !== this.libSig) this.sendLibrary();
};
Daemon.prototype.download = function (id, meta, quality) {
    if (!isVid(id)) return this.emit({ ev: 'error', msg: 'bad id' });
    const m = meta && typeof meta === 'object' ? meta : {}, was = this.savedMeta(id) || {}, f = readMeta(path.join(this.opts.cacheDir, id), id);
    const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
    try {   // asked by hand: no longer an auto one, nor a failed one
        this.writeSaved(id, { title: (f.title !== id && f.title) || str(m.title, 300) || was.title || id, channel: f.channel || str(m.channel, 200) || was.channel || '',
            duration_s: f.duration_s || (Number(m.duration_s) > 0 ? Math.round(Number(m.duration_s)) : null) || was.duration_s || null,
            height: qualityHeight(quality, readJson(this.opts.leaseFile)), at: Date.now() });
    } catch (e) { this.log('download ' + id + ': ' + e.message); return this.sendLibrary(); }
    (this.dlFails || (this.dlFails = {}))[id] = 0;
    this.log('download asked: ' + id);
    this.thumbData(id).catch((e) => this.log('thumb ' + id + ': ' + e.message));   // kept for the library, offline
    this.sendLibrary();
    this.pumpDownload();
    return undefined;
};
Daemon.prototype.remove = async function (id) {
    if (!isVid(id)) return this.emit({ ev: 'error', msg: 'bad id' });
    const was = this.savedMeta(id);
    if (was && was.auto) (this.autoBad || (this.autoBad = {}))[id] = true;   // not brought back by the next Subscriptions look
    try { fs.unlinkSync(this.savedFile(id)); } catch (e) { /* not saved */ }
    try { fs.unlinkSync(path.join(this.opts.cacheDir, 'thumbs', id + '.rgba')); } catch (e) { /* none */ }
    this.log('download removed: ' + id);
    if (this.dl && this.dl.id === id) await this.stopDownload();
    if (!(this.cur && this.cur.id === id) && this.preparing !== id && !this.isSaved(id)) {   // its files go (the one playing: once it stops)
        try { this.rmTree(path.join(this.opts.cacheDir, id)); } catch (e) { this.log('download ' + id + ': ' + e.message); }
    }
    this.prune();
    this.sendLibrary();
    this.pumpDownload();
    return undefined;
};
// the oldest asked download not on the car yet, when nothing plays or starts and there is room
Daemon.prototype.pumpDownload = function () {
    if (this.closed || this.dl || this.dlStopping || this.fetcher || this.preparing || this.restart || ['preparing', 'playing', 'paused'].indexOf(this.state) >= 0) return undefined;
    // (dlStopping: its close handler pumps once the fetcher is gone, never an rm -rf under it)
    // offline (no lease) none starts: every one would fail for the network; after a network failure, a minute's wait
    const lease = readJson(this.opts.leaseFile);
    if (!lease || Date.now() < (this.dlNetAt || 0)) return undefined;
    const wifi = /^wlan/.test(String(lease.interface));   // the auto ones on Wi-Fi only, as autoTick picks them
    const fails = this.dlFails || (this.dlFails = {}), cache = this.opts.cacheDir;
    const next = this.saved().reverse().find((m) => !m.failed && (wifi || !m.auto) && (fails[m.id] || 0) < this.opts.dlTries && !isReady(path.join(cache, m.id)));
    if (!next) { this.dlFull = false; return undefined; }
    const id = next.id, dir = path.join(cache, id);
    const failed = (e) => {
        fails[id] = (fails[id] || 0) + 1;
        this.log('download ' + id + ': ' + e.message + ' (' + fails[id] + '/' + this.opts.dlTries + ')');
        return this.sendLibrary();
    };
    // a cut download's leftovers go first (also while waiting for space: they take it): from scratch, ytfetch.py cannot
    // go on from a .part
    try { this.rmTree(dir); } catch (e) { return failed(e); }
    if (this.dlFull && Date.now() - this.dlFullAt < 60000) return undefined;   // (df once a minute while full)
    const free = this.opts.freeMb ? this.opts.freeMb(cache) : freeMb(cache);
    if (!(free >= this.opts.minFreeMb)) {   // unreadable: no start either (the eMMC is shared with the Store and the car's tools)
        this.dlFullAt = Date.now();
        if (!this.dlFull) { this.dlFull = true; this.log('download ' + next.id + ': ' + free + ' MB free, under ' + this.opts.minFreeMb + ' - waiting'); this.sendLibrary(); }
        return undefined;
    }
    this.dlFull = false;
    let child;
    try {
        mkdirp(dir);
        fs.chmodSync(dir, VIDEO_DIR_MODE);
        this.chownFetch(dir);
        child = this.spawnJob(['fetch', '--cache-dir', this.ytc(), '--height', String(next.height || 720)].concat(this.avc1Only ? ['--avc1'] : [], this.pyzArgs(), ['--', id, dir]));
    } catch (e) {
        return failed(e);
    }
    const d = this.dl = { id: id, child: child, pct: 0, stopped: false };
    this.log('download ' + id + ': started');
    let err = null, sentPct = 0;
    readline.createInterface({ input: child.stdout }).on('line', (l) => this.guard(() => {
        let e;
        try { e = JSON.parse(l); } catch (x) { return; }
        if (e.ev === 'error') {
            err = String(e.msg);
            if (/^vp9:/.test(err) && !this.avc1Only) { this.setAvc1(); this.log('download: ' + err + ' - H.264 only from now on'); }
        } else if (e.ev === 'video' && Number(e.pct) >= 0 && this.dl === d) {
            d.pct = Math.min(99, Math.round(Number(e.pct)));
            if (d.pct - sentPct >= 5) { sentPct = d.pct; this.sendLibrary(); }
        }
    }));
    readline.createInterface({ input: child.stderr }).on('line', (l) => this.log('ytfetch (download): ' + l));
    child.on('error', (e) => { err = err || e.message; });
    child.on('close', (code, sig) => this.guard(() => {
        if (this.dl === d) this.dl = null;
        const saved = this.isSaved(id), m = this.savedMeta(id) || {};
        if (isReady(dir)) {
            this.log('download ' + id + ': done');
            const f = readMeta(dir, id);
            if (saved) { try { this.writeSaved(id, Object.assign(m, { title: f.title !== id ? f.title : m.title, channel: f.channel || m.channel, duration_s: f.duration_s || m.duration_s })); } catch (e) { this.log('download ' + id + ': ' + e.message); } }
            this.thumbData(id).catch((e) => this.log('thumb ' + id + ': ' + e.message));
        } else if (!d.stopped && saved && NET_RE.test(err || '')) {   // the network, not the video: not counted
            this.dlNetAt = Date.now() + this.opts.dlNetWaitMs;
            this.log('download ' + id + ': ' + err + ' - the network, again in ' + Math.round(this.opts.dlNetWaitMs / 1000) + ' s');
        } else if (!d.stopped && saved) {
            fails[id] = (fails[id] || 0) + 1;
            const why = err || (sig ? 'killed ' + sig : 'exit ' + code), last = PERMANENT_RE.test(why) || fails[id] >= this.opts.dlTries;
            this.log('download ' + id + ': ' + why + ' (' + fails[id] + '/' + this.opts.dlTries + ')' + (last ? ', given up' : ''));
            if (last) {   // kept as failed (asked again by hand: tried again), so a reboot does not retry it; an auto one goes
                try {
                    if (m.auto) { (this.autoBad || (this.autoBad = {}))[id] = true; fs.unlinkSync(this.savedFile(id)); } else this.writeSaved(id, Object.assign(m, { failed: true }));
                } catch (e) { this.log('download ' + id + ': ' + e.message); }
                if (!(this.cur && this.cur.id === id) && this.preparing !== id) { try { this.rmTree(dir); } catch (e) { this.log('download ' + id + ': ' + e.message); } }
            }
        }
        if (!saved) this.prune();   // no longer asked (an auto one gone meanwhile): its files go, now that the fetcher has
        this.sendLibrary();
        this.pumpDownload();
    }));
    this.sendLibrary();
    return undefined;
};
// a play starts, or the download was removed: the fetcher goes (SIGTERM, SIGKILL after 3 s); resolves once it is gone
Daemon.prototype.stopDownload = function () {
    const d = this.dl;
    if (!d) return Promise.resolve();
    this.dl = null;
    d.stopped = true;
    this.dlStopping = d;   // prune keeps its folder until the fetcher is gone
    this.log('download ' + d.id + ': stopped');
    return new Promise((resolve) => {
        const gone = () => { clearTimeout(t); if (this.dlStopping === d) this.dlStopping = null; resolve(); };
        const t = setTimeout(() => { try { d.child.kill('SIGKILL'); } catch (e) { /* gone */ } }, 3000);
        d.child.on('exit', gone);
        if (d.child.exitCode !== null || d.child.signalCode !== null) gone();
        try { d.child.kill('SIGTERM'); } catch (e) { /* gone */ }
    });
};
// ---- auto-downloads (the app's setting `auto_download` {max}, kept in state/autodl.json; absent: off): the max newest
// Subscriptions videos not watched to the end (no Shorts, live or members-only, up to autoMaxS long), looked for every
// autoEveryMs while signed in and on Wi-Fi (the uplink's wlan*: never on phone data, never with no lease). Their markers
// carry auto: true; one goes once watched, or when newer videos push it out, or when the setting goes down
Daemon.prototype.autoMax = function () {
    if (this.autoN === undefined) { const s = readJson(path.join(this.opts.stateDir, 'autodl.json')); this.autoN = s && s.max > 0 && s.max <= 10 ? Math.floor(s.max) : 0; }
    return this.autoN;
};
Daemon.prototype.setAutoMax = function (n) {
    n = Number(n) > 0 && Number(n) <= 10 ? Math.floor(Number(n)) : 0;
    if (n !== this.autoMax()) {
        this.autoN = n;
        this.autoAt = 0;   // looked for at the next tick
        try {
            if (!fs.existsSync(this.opts.stateDir)) { mkdirp(path.dirname(this.opts.stateDir)); fs.mkdirSync(this.opts.stateDir, 0o700); }
            writeIfChanged(path.join(this.opts.stateDir, 'autodl.json'), JSON.stringify({ max: n }) + '\n', 0o644);
        } catch (e) { this.log('auto-downloads: ' + e.message); }
        this.log('auto-downloads: ' + (n ? 'the ' + n + ' newest' : 'off'));
        if (this.autoExpire()) this.sendLibrary();
    }
    return this.emit({ ev: 'auto_download', max: n });
};
// the auto ones past the count (the newest kept) or watched to the end go, never the one playing; true when one went
Daemon.prototype.autoExpire = function () {
    const n = this.autoMax(), pos = this.positions();
    let gone = 0;
    this.saved().filter((m) => m.auto).forEach((m, i) => {
        if ((i < n && !(pos[m.id] && pos[m.id].done)) || (this.cur && this.cur.id === m.id)) return;
        try { fs.unlinkSync(this.savedFile(m.id)); gone++; } catch (e) { return; }
        this.log('auto-download ' + m.id + ': ' + (i < n ? 'watched' : 'over the count'));
        if (this.dl && this.dl.id === m.id) this.stopDownload();
    });
    if (gone) this.prune();
    return gone > 0;
};
Daemon.prototype.autoTick = async function () {
    const n = this.autoMax();
    if (!n || this.autoBusy || Date.now() - (this.autoAt || 0) < this.opts.autoEveryMs) return;
    const lease = readJson(this.opts.leaseFile);
    if (!lease || !/^wlan/.test(String(lease.interface)) || this.account.status().state !== 'signed_in') return;
    this.autoAt = Date.now();
    this.autoBusy = true;
    try {
        const tok = await this.account.token(false);
        let r = await this.account.browse(FEEDS.subs, tok);
        if (r.status === 401) r = await this.account.browse(FEEDS.subs, await this.account.token(true));
        if (r.status !== 200 || !r.j) { this.log('auto-download: Subscriptions ' + r.status); return; }
        const items = feedItems(r.j);
        if (!items.length) { this.log('auto-download: Subscriptions empty, nothing changed'); return; }   // (a bad answer must not drop them all)
        const pos = this.positions(), bad = this.autoBad || {}, now = Date.now();
        const want = items.filter((x) => !x.short && !x.live && !x.members && x.duration_s > 0 && x.duration_s <= this.opts.autoMaxS
            && !(pos[x.id] && pos[x.id].done) && !bad[x.id]).slice(0, n);
        const had = this.saved();
        let changed = 0;
        want.forEach((x, k) => {
            const m = had.find((h) => h.id === x.id);
            if (m && !m.auto) return;   // asked by hand: stays that
            if (!m) changed++;
            this.writeSaved(x.id, Object.assign(m || { title: x.title, channel: x.channel, duration_s: x.duration_s, height: qualityHeight(null, lease) },
                { at: now - k, auto: true }));   // in the feed's order, newest first
        });
        const stops = [];
        had.filter((m) => m.auto && !want.some((x) => x.id === m.id) && !(this.cur && this.cur.id === m.id)).forEach((m) => {
            try { fs.unlinkSync(this.savedFile(m.id)); changed++; this.log('auto-download ' + m.id + ': no longer among the newest'); } catch (e) { /* gone */ }
            if (this.dl && this.dl.id === m.id) stops.push(this.stopDownload());
        });
        await Promise.all(stops);   // its fetcher gone before the prune
        if (!changed) return;
        this.log('auto-download: ' + want.map((x) => x.id).join(' '));
        this.prune();
        this.sendLibrary();
        this.pumpDownload();
    } finally { this.autoBusy = false; }
};
// ---- send_logs {app}: the ring and ytdec.log's tail, redacted (redactLog), to the log relay as the fetch uid
// -> logs_sent{id} (the code the user quotes) or logs_error{msg: closed|busy|offline|failed}. One at a time.
Daemon.prototype.see = function (kind, id) {
    if (!/^[\w-]{2,64}$/.test(id) || this.seen[id]) return;
    this.seen[id] = kind;
    const all = Object.keys(this.seen);
    if (all.length > 2000) delete this.seen[all[0]];
};
// what a report must not carry: the account (the file, and a sign-in under way), titles and ids the daemon knows
Daemon.prototype.known = function () {
    const secrets = [], titles = [], ids = Object.assign({}, this.seen);
    const walk = (o) => {
        if (typeof o === 'string' || typeof o === 'number') secrets.push(String(o));
        else if (o && typeof o === 'object') Object.keys(o).forEach((key) => { if (key !== 'timer') walk(o[key]); });
    };
    walk(readJson(this.opts.accountFile));
    walk(this.account.cred);
    walk(this.account.pending);
    const vid = (id) => { if (ID_RE.test(String(id))) ids[id] = 'v'; };
    const meta = (m) => { [m.title, m.channel].forEach((x) => { if (typeof x === 'string' && x !== m.id) titles.push(x); }); };
    if (this.cur) { vid(this.cur.id); meta(this.cur); }
    [this.preparing, this.nextPrefetch, this.extracting && this.extracting.id].forEach(vid);
    listCache(this.opts.cacheDir).forEach((it) => { vid(it.id); meta(it); });
    (savedIds(this.opts.cacheDir) || []).forEach((id) => { vid(id); meta(Object.assign({}, this.savedMeta(id), { id: id })); });   // auto-downloads never passed see()
    const pos = this.positions();
    Object.keys(pos).forEach((id) => { vid(id); meta(Object.assign({ id: id }, pos[id])); });
    list(path.join(this.opts.cacheDir, 'thumbs')).concat(list(path.join(this.opts.cacheDir, 'ytdlp', 'info'))).forEach((n) => vid(n.split('.')[0]));
    return { secrets: secrets, titles: titles, ids: ids };
};
// health: health.js's lines, last in the log (lastBytes keeps the newest), through the same redaction as the rest
Daemon.prototype.report = function (app, health) {
    const k = this.known(), salt = crypto.randomBytes(16).toString('hex');
    const red = (ls) => redactLog(ls.join('\n'), k, salt, this.opts.cacheDir).split('\n');
    const ytdec = tailLines(path.join(this.opts.logDir, 'ytdec.log'), 300);
    const hl = (health || []).map((h) => 'health ' + h.key + ' ' + (h.ok ? 'ok' : 'FAIL') + ' ' + h.text);
    const log = ['--- ytdec.log, last ' + ytdec.length + ' lines'].concat(ytdec, ['--- st-govideo-d ' + VERSION + ', last ' + this.ring.length + ' lines'], this.ring,
        this.audio.diag.length ? ['--- someip'].concat(this.audio.diag) : [], hl.length ? ['--- health'].concat(hl) : []);
    return { app: /^[\d.]{1,12}$/.test(String(app)) ? String(app) : 'unknown', service: VERSION,
        os: lastBytes(red(lines(path.join(this.opts.etcDir, 'os-release')).slice(0, 5)), OS_MAX).join('\n'),
        log: lastBytes(red(log), REPORT_MAX).join('\n') };
};
Daemon.prototype.sendLogs = async function (app) {
    if (this.reporting) return undefined;
    this.reporting = true;
    try {
        // the health page's lines ride in the report (no clipboard in the car): up to healthMs (8 s) before the POST
        const body = this.report(app, await require('./health.js').run(this, VERSION));
        this.log('logs: sending ' + body.log.length + ' characters');
        const r = await this.opts.ytRequest('POST', String(this.opts.reportUrl).replace(/\/+$/, '') + '/v1/report',
            { 'User-Agent': 'st-govideo-d/' + VERSION }, body, this.opts.reportTimeoutMs);
        let id = null;
        try { id = JSON.parse(r.body).id; } catch (e) { /* not JSON */ }
        if (r.status === 200 && /^[A-Za-z0-9]{4,16}$/.test(String(id))) {
            this.log('logs: sent');
            return this.emit({ ev: 'logs_sent', id: String(id) });
        }
        this.log('logs: relay ' + r.status);
        return this.emit({ ev: 'logs_error', msg: r.status === 410 ? 'closed' : r.status === 429 ? 'busy' : 'failed' });
    } catch (e) {
        this.log('logs: ' + e.message);
        // no answer at all (no network, no internet uid, the relay down): offline; else something on our side
        return this.emit({ ev: 'logs_error', msg: e.noUid || /timeout|\bE[A-Z]{3,}\b|socket hang up/.test(e.message) ? 'offline' : 'failed' });
    } finally {
        this.reporting = false;
    }
};
// ---- search / thumbs
// TVHTML5 search: signed in when we can (as feed), anonymous otherwise (it answers lockupViewModels)
Daemon.prototype.search = async function (q) {
    q = typeof q === 'string' ? q.trim() : '';
    if (!q) return this.emit({ ev: 'error', msg: 'empty search' });
    const ask = (tok) => this.account.json('POST', YT + '/youtubei/v1/search', { context: { client: tvClient(this.hl, this.gl) }, query: q },
        tok ? { Authorization: 'Bearer ' + tok } : null);
    let r;
    try {
        const tok = await this.account.token(false).catch(() => null);
        r = await ask(tok);
        if (r.status === 401 && tok) r = await ask(null);
        if (r.status !== 200 || !r.j) throw new Error('search ' + r.status);
    } catch (e) {
        this.log('search: ' + e.message);
        return this.emit({ ev: 'error', msg: e.noUid ? e.message : 'search offline' });
    }
    return this.emit({ ev: 'results', q: q, items: feedItems(r.j).slice(0, FEED_MAX) });
};
Daemon.prototype.thumb = async function (id) {
    if (!isVid(id)) return this.emit({ ev: 'error', msg: 'bad id' });
    let data;
    try { data = await this.thumbData(id); } catch (e) {
        this.log('thumb ' + id + ': ' + e.message);
        return undefined; // no thumb: the app keeps its placeholder
    }
    const wh = THUMB_SIZES[data.length];
    if (!wh) { this.log('thumb ' + id + ': ' + data.length + ' bytes, not 160x90 or 320x180 RGBA'); return undefined; }
    return this.emit({ ev: 'thumb', id: id, w: wh[0], h: wh[1], rgba: data.toString('base64') });
};
// id's thumb: the cached one, else fetched (thumb.js) and kept in thumbs/ (a download's stays there, offline too)
Daemon.prototype.thumbData = async function (id) {
    const tdir = path.join(this.opts.cacheDir, 'thumbs'), tf = path.join(tdir, id + '.rgba');
    const read = (f) => readFetchFile(f, (n) => !!THUMB_SIZES[n]);   // the video folder's is the fetch uid's
    let data = read(path.join(this.opts.cacheDir, id, 'thumb.rgba')) || read(tf);
    if (data) return data;
    // at most 3 helpers at once: each is a Node 22 process, and a page asks for 20 thumbs
    const i = this.thumbN++ % this.thumbQ.length;
    const p = this.thumbQ[i].then(() => this.thumbFetch(id));
    this.thumbQ[i] = p.catch(() => {});
    data = await p;
    try { mkdirp(tdir); fs.chmodSync(tdir, 0o700); fs.writeFileSync(tf, data, { mode: 0o600 }); this.pruneThumbs(tdir); } catch (e) { this.log('thumb cache: ' + e.message); }
    return data;
};
// thumb.js <id> as the fetch uid: exactly 320x180 RGBA on stdout, exit 0; killed after 10 s
Daemon.prototype.thumbFetch = function (id) {
    return new Promise((resolve, reject) => {
        const item = this.account.catalog[id] || {};
        const child = this.spawnFetchUid(this.opts.thumbCmd, [id, '--cache-dir', this.ytc()],true);
        child.stdin.on('error',()=>{});child.stdin.end(JSON.stringify({source:item.thumbnail || ''}));
        const out = [], err = [];
        let size = 0;
        const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) { /* gone */ } }, 10000);
        child.stdout.on('data', (c) => { size += c.length; if (size <= 230400) out.push(c); });
        child.stderr.on('data', (c) => err.push(c));
        child.on('error', (e) => { clearTimeout(timer); reject(e); });
        child.on('close', (code, sig) => {
            clearTimeout(timer);
            if (code === 0 && size === 230400) return resolve(Buffer.concat(out));
            return reject(new Error('thumb helper ' + (sig || 'exit ' + code) + ', ' + size + ' bytes: ' + Buffer.concat(err).toString('utf8', 0, 200).trim()));
        });
    });
};
// thumbs/ keeps the newest thumbMax (mtime), the downloads' besides
Daemon.prototype.pruneThumbs = function (tdir) {
    const saved = savedIds(this.opts.cacheDir), names = saved ? list(tdir).filter((n) => saved.indexOf(n.replace(/\.rgba$/, '')) < 0) : [];
    if (names.length <= this.opts.thumbMax) return;
    names.map((n) => { try { return { n: n, t: fs.statSync(path.join(tdir, n)).mtime.getTime() }; } catch (e) { return { n: n, t: 0 }; } })
        .sort((x, y) => y.t - x.t).slice(this.opts.thumbMax)
        .forEach((x) => { try { fs.unlinkSync(path.join(tdir, x.n)); } catch (e) { /* gone */ } });
};

// ---- playback
// restore: {ms, paused, fill, height}, a quality restart of the same video: back to ms (even under 10 s), paused if it was.
// Every play keeps its start in this.restart until its first tick puts it there; a pause, resume, seek (or fill) sent
// meanwhile changes it (the last word counts), a stop or another play replaces it.
Daemon.prototype.play = async function (id, rect, fill, at, quality, skip, restore) {
    if (!isVid(id)) return this.emit({ ev: 'error', msg: 'bad id' });
    if (!/^\d{2,4}x\d{2,4}$/.test(String(rect))) rect = '1280x720';
    const own = restore || { ms: 0, paused: false, height: qualityHeight(quality, readJson(this.opts.leaseFile)) };
    this.restart = own;
    await Promise.all([this.stop(null), this.stopDownload()]);   // playing always wins: a download starts again later
    if (this.restart !== own) return undefined;   // stopped, or replaced, while the one before stopped
    if (own.fill !== undefined) fill = own.fill;
    const gen = ++this.gen;
    const dir = path.join(this.opts.cacheDir, id);
    try { fs.chmodSync(dir, VIDEO_DIR_MODE); } catch (e) { /* not fetched yet: fetchVideo makes it */ }   // (0700 before 0.3.9)
    const meta0 = readMeta(dir, id);
    // the chapters too: meta.json is the fetch uid's (a symlink or a FIFO there is no meta, never followed or waited on)
    const mb = readFetchFile(path.join(dir, 'meta.json'), (n) => n <= META_MAX);
    let chapters;
    try { chapters = mb ? JSON.parse(mb.toString('utf8')).chapters : undefined; } catch (e) { /* none */ }
    this.cur = { id: id, title: meta0.title, durationMs: meta0.duration_s > 0 ? meta0.duration_s * 1000 : undefined, dir: dir, rect: rect, fill: fill, gen: gen, height: qualityHeight(quality, readJson(this.opts.leaseFile)), auto: [360, 480, 720].indexOf(Number(quality)) < 0,
        skip: Array.isArray(skip) ? skip.filter((x) => typeof x === 'string') : null, chapters: chapters };
    const was = this.positions()[id];
    // where it was left (here, else YouTube's own position the tile carried: at): seek there on the first tick
    if (!restore && !own.sought) own.ms = !this.opts.resume ? 0 : was ? (!was.done && was.ms > 10000 ? was.ms : 0) : (Number(at) > 10000 ? Math.floor(Number(at)) : 0);
    const askedAt = this.posAt = Date.now();
    this.pct = 0;
    this.fetchedMs = Infinity;
    this.head = null;
    this.underruns = [];   // the recoveries of the last minute (onPlaybackError)
    this.timeSent = false; // a `time` of this play went out (onTime)
    this.recovering = false;
    this.headWait = false;
    this.headStop = null;
    this.streamProgressAt = 0;
    this.switching = false;
    this.settle = null;
    this.fullReady = true;
    let headMs = null;
    if (!isPlayable(dir)) {
        this.fullReady = false;
        this.setState('preparing');
        const waits = this.opts.fetchRetryMs || [];
        let vp9Again = false, splitAgain = false;
        for (let k = 0; ; k++) {
            try {
                const x = this.extracting;   // its lookup is nearly there: wait for it rather than redo it
                if (x && x.id === id) await withTimeout(x.done, 8000, 'prefetch').catch(() => undefined);
                if (gen !== this.gen) return undefined;
                headMs = await this.fetchVideo(id, dir, k || own.full || this.streamFallbackId === id ? 'retry' : undefined);
                break;
            } catch (e) {
                if (gen !== this.gen) return undefined;
                if (/^vp9:/.test(e.message) && !vp9Again) { vp9Again = true; k--; continue; } // again at once, as H.264
                if (/^split:/.test(e.message) && !splitAgain) { splitAgain = true; k--; continue; } // again at once, the combined file
                // the video itself refused (gone, private, members, age): no retry; else the network, maybe back soon
                if (k >= waits.length || PERMANENT_RE.test(e.message)) {
                    if (!PERMANENT_RE.test(e.message)) this.ytdlpSoon();   // after the retries: maybe a YouTube change
                    return this.failPlayback('fetch: ' + e.message);
                }
                // the retry extracts again (its stream URLs may be what failed: another uplink), without --info. Root never
                // unlinks info/<id>.json: info/ is the fetch uid's, a symlink there would point the unlink anywhere
                this.log('fetch ' + id + ': ' + e.message + ' - again in ' + waits[k] + ' ms');
                this.emit({ ev: 'retry', id: id, n: k + 1, msg: e.message });
                await sleep(waits[k]);
                if (gen !== this.gen) return undefined;
            }
        }
        if (gen !== this.gen) return undefined;
    }
    try { const now = new Date(); fs.utimesSync(dir, now, now); } catch (e) { /* LRU recency only */ }
    this.sendExtras();
    this.loadSegments(this.cur).catch((e) => this.log('sponsorblock: ' + e));
    this.trackStart(this.cur).catch((e) => this.log('history: ' + e));
    this.prune();
    this.deaths = 0;
    this.paused = false;
    this.elapsed = 0;
    this.total = 0;
    this.stoppedAt = null;
    this.heldAt = null;
    this.headFile = false;
    this.sawPlay = false;
    this.ticking = false;
    this.lastTickAt = Date.now();
    try {
        // never connect before the leftover sweep; a car without the services: the line that says so
        await withTimeout(this.ready, 10000, 'audio service').catch((e) => { throw this.audio.unsupported ? new Error(this.audio.unsupported) : e; });
        if (gen !== this.gen) return undefined;
        if (headMs !== null && !this.fullReady) this.head = { ms: headMs };
        if (own.paused) { // paused while it started (a paused quality restart): no sound until resume starts it at ms
            if (this.restart === own) this.restart = null;
            this.paused = true;
            this.stoppedAt = this.elapsed = own.ms;
            this.ticking = true;
            this.spawnYtdec(own.ms);
            this.setState('paused');
            return undefined;
        }
        await this.startAudio(path.join(dir, this.head ? 'audio.head.m4a' : 'audio.m4a'), gen);
    } catch (e) {
        if (gen !== this.gen) return this.audio.release();
        return this.failPlayback(e.message);
    }
    if (gen !== this.gen) return this.audio.release(); // stopped while connecting
    this.ticking = true;
    this.spawnYtdec(null);
    this.setState('playing');
    this.log('play ' + id + ': started after ' + (Date.now() - askedAt) + ' ms' + (this.head ? ' on ' + this.head.ms + ' ms of sound' : ''));
    if (this.head && this.fullReady) await this.switchToFull(); // audio.m4a came during the connect
    return undefined;
};
// connect + playFile, once more after a wait (BMW can refuse a route just after a disconnect: E_NOT_POSSIBLE, seen on
// marilykinson-glitch's car); gen: the play or resume it belongs to, gone stale -> the first error, no second try
Daemon.prototype.startAudio = async function (file, gen) {
    this.headFile = path.basename(file) === 'audio.head.m4a'; // the player's file: paused on the head, onFullAudio drops `head` first
    try {
        return await this.audio.play(file);
    } catch (e) {
        if (gen !== this.gen) throw e;
        this.log('audio start: ' + e.message + ' - again in ' + this.opts.audioRetryMs + ' ms');
        await this.audio.release();   // (connect may have worked before playFile failed)
        await sleep(this.opts.audioRetryMs);
        if (gen !== this.gen) throw e;
        return this.audio.play(file);
    }
};
// audio.m4a is complete. On the head: switch now; paused: resume() switches (as after a STOP mid-file)
Daemon.prototype.onFullAudio = function () {
    this.fullReady = true;
    if (!this.head || !this.ticking || this.switching) return undefined; // not playing yet: play() picks it
    if (this.paused && !this.headWait) {
        this.stoppedAt = this.elapsed;
        this.head = null;
        this.headWait = false;
        return undefined;
    }
    return this.switchToFull();
};
// playFile(audio.m4a) on the live connection, then setTime at the extrapolated clock (ytdec keeps its own meanwhile).
// Waiting (waitFull stopped the player): audio.m4a on a new connection instead, as resume() does - the stopped player
// ignores playFile on its own (car, 2026-11-20: replay OK, then no tick, the clock frozen at a quality restart's place).
Daemon.prototype.switchToFull = async function () {
    if (this.headWait) {
        const gen = this.gen;
        this.switching = true;
        await this.headStop;
        if (gen !== this.gen) return undefined;
        this.switching = false;
        if (this.paused) {
            this.stoppedAt = this.elapsed;
            this.head = null;
            this.headWait = false;
            return undefined;
        }
        this.log('audio: head -> full at ' + this.elapsed + ' (waiting)');
        this.stoppedAt = this.elapsed;
        this.head = null;
        this.headWait = false;
        this.checkBuffering();
        await this.replayAt('audio switch');
        try { fs.unlinkSync(path.join(this.cur.dir, 'audio.head.m4a')); } catch (e) { /* gone, or stopped meanwhile */ }
        return undefined;
    }
    const gen = this.gen;
    this.switching = true;
    this.head = null;
    this.sawPlay = false;
    this.log('audio: head -> full at ' + this.elapsed);
    let target;
    try {
        await this.audio.replay(path.join(this.cur.dir, 'audio.m4a'));
        this.headFile = false;
        if (gen !== this.gen) return undefined;
        target = this.elapsed + (Date.now() - this.lastTickAt);
        if (this.total) target = Math.min(target, Math.max(0, this.total - 1000));
        await this.audio.seek(target);
    } catch (e) {
        if (gen !== this.gen) return undefined;
        this.switching = false;
        return this.failPlayback('audio switch: ' + e.message);
    }
    if (gen !== this.gen) return undefined;
    this.switching = false;
    this.elapsed = target;
    this.lastTickAt = Date.now();
    this.settle = { ms: target, until: Date.now() + 3000 };
    if (this.paused) await this.hold(target); // paused during the switch: the playFile started it
    this.checkBuffering();
    try { fs.unlinkSync(path.join(this.cur.dir, 'audio.head.m4a')); } catch (e) { /* the player keeps reading it until then */ }
    return undefined;
};
// past the head before audio.m4a: pause the player and ytdec at ms, buffering until onFullAudio switches
Daemon.prototype.waitFull = function (ms) {
    this.log('audio: past the head at ' + ms + ', waiting for audio.m4a');
    this.headWait = true;
    this.streamProgressAt = Date.now();
    this.elapsed = ms;
    this.firstTime(ms);
    this.toYtdec('pause');
    this.checkBuffering();
    this.sawPlay = false;             // (STOP: PAUSE leaves the player playing; switchToFull plays the full file anyway)
    this.headStop = Promise.resolve(this.audio.button('STOP')).catch((e) => this.log('audio stop on buffer: ' + e.message));
    return this.headStop;
};
Daemon.prototype.fallbackStream = function () {
    const c = this.cur;
    const restore = this.restart || { ms: this.elapsed, paused: this.paused };
    restore.full = true;
    this.streamFallbackId = c.id;
    this.log('VK: restarting with full download at ' + restore.ms + ' ms');
    return this.play(c.id, c.rect, c.fill, null, c.height, c.skip, restore);
};
// ytfetch.py into a fresh dir; resolves once playable (audio complete or its head, and startVideoMs of video,
// or all of it), rejects if it ends before. Resolves with the head's ms when it starts on the head only, else null.
// It keeps writing the video (and the rest of the audio) after that, while we play.
// how: 'retry' (play's next try: a new extraction, no --info) or 'again' (resumeFetch: playing, into the folder as it is)
Daemon.prototype.fetchVideo = function (id, dir, how) {
    return new Promise((resolve, reject) => {
        const again = how === 'again';
        if (!again) {
            this.rmTree(dir); // a killed fetch's leftovers
            mkdirp(dir);
            fs.chmodSync(dir, VIDEO_DIR_MODE);
            this.chownFetch(dir);
        }
        const info = !how && this.freshInfo(id) ? ['--info', this.infoFile(id)] : [];
        const child = this.spawnJob(['fetch', '--cache-dir', this.ytc(), '--height', String(this.cur.height || 720)].concat(!how ? ['--early'] : [], this.cur.auto ? ['--auto'] : [], this.combinedId === id ? ['--combined'] : [], this.avc1Only ? ['--avc1'] : [], info, this.pyzArgs(), ['--', id, dir]));
        this.fetcher = child;
        this.preparing = id;
        this.fetchedMs = 0;
        let audio = again && this.fullReady, head = null, done = false, started = again, err = null, ytdecAgain = again, streamFallback = false;
        const pct = (p) => {
            p = Math.min(99, Math.max(this.pct, Math.round(p)));
            if (p !== this.pct && this.state === 'preparing') { this.pct = p; this.sendState(); }
        };
        const check = () => {
            if (!started && (audio || head !== null) && (done || this.fetchedMs >= this.opts.startVideoMs)) { started = true; resolve(audio ? null : head); }
        };
        const end = (why) => {
            if (child === this.fetcher) {
                this.fetcher = null;
                this.preparing = null;
                if (streamFallback && started) {
                    this.fallbackStream().catch((e) => this.log(e));
                    return;
                }
                if (done && why === 'exit 0') this.fetchedMs = Infinity;
                else if (started && this.resumeFetch(id, dir, err || why)) { /* fetched again after a wait */ }
                else if (started && !this.fullReady) { // playing the head: the rest of the audio never comes
                    this.failPlayback('fetch: ' + (err || why)).catch((e) => this.log(e));
                    return;
                } else if (started) {
                    this.log('fetch ' + id + ': ' + (err || why));
                    this.emit({ ev: 'error', msg: 'video incomplete: ' + (err || why) });
                }
                this.checkBuffering();
            }
            if (!started) { started = true; reject(new Error(err || why)); }
        };
        readline.createInterface({ input: child.stdout }).on('line', (l) => this.guard(() => {
            if (child !== this.fetcher) return;
            let m;
            try { m = JSON.parse(l); } catch (e) { return; }
            if (m.ev === 'meta') {
                if (m.title) this.cur.title = String(m.title);
                if (m.duration_s > 0) this.cur.durationMs = m.duration_s * 1000;
                if (Array.isArray(m.chapters)) this.cur.chapters = m.chapters;
                this.cur.split = m.split === true;   // separate tracks: the fetcher goes on by itself after a lost connection
            } else if (m.ev === 'audio') pct(0.7 * (Number(m.pct) || 0));
            else if (m.ev === 'audio_head' && Number(m.ms) > 0) { if (head === null) { head = Number(m.ms); pct(70); } }
            else if (m.ev === 'audio_ready') {
                audio = true;
                pct(70);
                if (started) {
                    const gen = this.gen;
                    Promise.resolve(this.onFullAudio()).catch((e) => {
                        if (gen === this.gen) return this.failPlayback('audio switch: ' + e.message);
                    });
                }
                else this.fullReady = true;
            }
            else if (m.ev === 'video') {
                const fetched = Number(m.ms) || 0;
                if (fetched > this.fetchedMs) this.streamProgressAt = Date.now();
                this.fetchedMs = fetched;
                if (ytdecAgain && this.child && this.ticking) { // the index begun again: a ytdec reading it from the start, at the clock
                    ytdecAgain = false;
                    this.killYtdec();
                    this.spawnYtdec(this.paused || this.headWait ? this.elapsed : this.elapsed + (Date.now() - this.lastTickAt));
                }
                if (audio || head !== null) pct(70 + 29 * Math.min(1, this.fetchedMs / this.opts.startVideoMs));
            } else if (m.ev === 'stream_reset') this.fetchedMs = 0;
            else if (m.ev === 'stream_fallback') streamFallback = true;
            else if (m.ev === 'done') done = true;
            else if (m.ev === 'error') {
                err = String(m.msg);
                if (/^split:/.test(err)) { this.combinedId = id; this.log('fetch: ' + err + ' - the combined file for this video'); }
                // "vp9: ..." = a VP9 stream it could not read: H.264 from now on (play fetches again at once)
                if (/^vp9:/.test(err) && !this.avc1Only) { this.setAvc1(); this.log('fetch: ' + err + ' - H.264 only from now on'); }
            }
            check();
            this.checkBuffering();
        }));
        readline.createInterface({ input: child.stderr }).on('line', (l) => this.log('ytfetch: ' + l));
        child.on('error', (e) => end(e.message));
        child.on('close', (code, sig) => end(sig ? 'killed ' + sig : 'exit ' + code)); // close: after its last line
    });
};
// The fetcher ended early while playing (the network, mostly): fetched again into the same folder after a wait, twice a
// video at most, then as before. The sound plays on meanwhile (the player holds audio.m4a; the new one replaces it whole,
// on the head its audio_ready switches as usual), ytdec again once the new index starts. False: not this time.
// shortcut: it fetches from 0 again (ytfetch.py has no start position), audio included; WP8's streaming fetcher brings `pos`
Daemon.prototype.resumeFetch = function (id, dir, why) {
    const c = this.cur, n = (c && c.fetchAgain) || 0;
    if (!c || n >= 2 || PERMANENT_RE.test(why) || /storage almost full/.test(why)) return false;
    c.fetchAgain = n + 1;
    const gen = this.gen, wait = (this.opts.fetchRetryMs || [])[n] || 0;
    this.log('fetch ' + id + ': ' + why + ' - fetched again in ' + wait + ' ms (' + c.fetchAgain + ' of 2)');
    sleep(wait).then(() => (gen === this.gen ? this.fetchVideo(id, dir, 'again') : undefined)).catch((e) => { // (could not spawn): as before
        if (gen !== this.gen) return undefined;
        if (!this.fullReady) return this.failPlayback('fetch: ' + e.message);
        return this.emit({ ev: 'error', msg: 'video incomplete: ' + e.message });
    }).catch((e) => this.log(e));
    return true;
};
// SIGTERM (it leaves .part files), SIGKILL after 3 s; resolves when it is gone
Daemon.prototype.stopFetch = function () {
    const c = this.fetcher;
    if (!c) return Promise.resolve();
    this.fetcher = null;
    this.preparing = null;
    return new Promise((resolve) => {
        const t = setTimeout(() => { try { c.kill('SIGKILL'); } catch (e) { /* gone */ } }, 3000);
        c.on('exit', () => { clearTimeout(t); resolve(); });
        if (c.exitCode !== null || c.signalCode !== null) { clearTimeout(t); resolve(); }
        try { c.kill('SIGTERM'); } catch (e) { /* gone */ }
    });
};
Daemon.prototype.failPlayback = async function (msg) {
    this.log('error: ' + msg);
    const g = ++this.gen;   // what a resume, recovery or start under way checks: none may open the audio again
    this.restart = null;
    this.ticking = false;
    this.killYtdec();
    await Promise.all([this.audio.release(), this.stopFetch()]);
    if (g !== this.gen) return;   // a new video (or a stop) came in meanwhile: the error was the old one's
    this.setState('error');
    // offline: no uplink lease, or the network's own words (the app then points to the downloads)
    const offline = !fs.existsSync(this.opts.leaseFile) || NET_RE.test(msg);
    this.emit(Object.assign({ ev: 'error', msg: msg }, offline ? { offline: true } : {}));
    this.pumpDownload();
};
// reason: 'idle' | 'ended' | null (internal, before a new play: no state event)
Daemon.prototype.stop = async function (reason) {
    if (reason) {   // a stop cancels a start under way (a quality restart's too), and none starts while it tears down
        this.restart = null;
        if (this.cur) this.cur.stopped = true;
    }
    if (this.ticking) {
        this.savePos(true);
        if (reason === 'ended' && this.pos && this.cur && this.pos[this.cur.id]) this.pos[this.cur.id].done = true;
        const p = this.cur && this.pos && this.pos[this.cur.id];
        if (this.cur && this.cur.track) this.ping(this.cur, true, !!(p && p.done));
    }
    const g = ++this.gen;
    this.ticking = false;
    this.killYtdec();
    await Promise.all([this.audio.release(), this.stopFetch()]);
    if (g !== this.gen) return;   // another stop or a play came in while this one waited: the late tail would wipe it
    if (reason) {
        this.setState(reason);
        if (this.pos) this.sendPositions();
        this.cur = null;
        this.prune();          // a played video goes (not a download)
        this.pumpDownload();
    }
};
// a start under way that pause, resume and seek leave to this.restart (its first tick applies it): a play not at the
// player yet, or a quality restart until that tick (a setTime before it is dropped)
Daemon.prototype.waiting = function () { return !!(this.restart && (this.restart.restore || !this.ticking)); };
Daemon.prototype.pause = async function () {
    if (this.restart) this.restart.paused = true;
    if (this.waiting()) return;
    if (this.state !== 'playing') return;
    this.paused = true;
    this.toYtdec('pause');
    this.setState('paused'); // at once: the button's reply can take seconds, and a second tap must not send it twice
    // the MediaPlayer answers OK to PAUSE (and PLAY) and plays on (car, 2026-11-03); STOP does stop it, and resume()
    // starts the file again where it stopped
    this.savePos(true);
    if (this.cur && this.cur.track) this.ping(this.cur, true);
    if (this.headWait) { this.firstTime(this.elapsed); return; } // already stopped, waiting for audio.m4a
    let at = this.elapsed; // (the last tick: at most a fraction of a second back)
    if (this.restart && !this.restart.restore) { // before the play's first tick: resume() starts at its place
        if (this.restart.ms > 0) at = Math.floor(this.restart.ms);
        this.restart = null;
    }
    this.firstTime(at);
    await this.hold(at);
};
// the app's bar and clock need one `time` per play, tick or not (car, 0.6.0: a pause, or a wait for audio.m4a, at the
// start left none). The head's own ~60 s total is no length
Daemon.prototype.firstTime = function (at) {
    const total = this.cur && (this.cur.durationMs || (this.head || this.headFile ? 0 : this.total));
    if (this.timeSent || !(total > 0)) return;
    this.timeSent = true;
    if (!this.total) this.total = total;
    this.emit({ ev: 'time', elapsed: at, total: total });
};
// the player stopped at ms (STOP: our own, not the end of the file), for resume() to start it there again
Daemon.prototype.hold = function (ms) {
    this.stoppedAt = ms;
    this.elapsed = ms;
    this.sawPlay = false;
    this.heldAt = ms;   // the player's place at our STOP: a tick well past it, it plays on (heldOn)
    this.heldStops = 1;
    this.heldStopAt = Date.now();
    return this.audio.button('STOP');
};
// a tick at ms while paused past heldAt: the player ignored our STOP (car, 0.4.9: the head file played to its end, the
// clock moving on under "paused"). STOP again (at most every heldStopMs); still playing after that one: the connection
// goes (no sound), resume() connects again at stoppedAt as after any STOP mid-file
Daemon.prototype.heldOn = function (ms) {
    if (this.heldStops > 2 || Date.now() - this.heldStopAt < this.opts.heldStopMs) return undefined;
    this.heldStopAt = Date.now();
    if (this.heldStops++ < 2) {
        this.log('audio: the player plays on at ' + ms + ' while paused at ' + this.stoppedAt + ': STOP again');
        return this.audio.button('STOP');
    }
    this.log('audio: the player still plays at ' + ms + ' after a second STOP: audio released, resume connects again at ' + this.stoppedAt);
    return this.audio.release().catch((e) => this.log('release: ' + e));
};
Daemon.prototype.resume = async function () {
    if (this.restart) this.restart.paused = false;
    if (this.waiting()) return;
    if (this.state !== 'paused') return;
    this.paused = false;
    this.heldAt = null;
    this.lastProgress = Date.now(); this.played = 0;
    this.setState('playing');
    if (this.headWait) return; // still past the head: ytdec and the player stay paused until the switch
    if (this.stoppedAt !== null && this.stoppedAt !== undefined) return this.replayAt('resume'); // the player stopped mid-file
    this.toYtdec('resume');
    await this.audio.button('PLAY');
};
// The player stopped (our STOP, or it ran dry): start the file again at stoppedAt. Stopped, it ignores playFile and PLAY
// (car, 2026-11-03): a new connection, as a new video starts. why: the error's prefix if that fails.
// Until our setTime the new file's times (from 0) are not the place (QJZ9TX). A newer replayAt (a second resume, an
// underrun) takes over: the older one stops at its next await, without failing the play or taking stoppedAt.
Daemon.prototype.replayAt = async function (why) {
    const me = { gen: this.gen };
    this.replaying = me;
    try { await this.replayFile(why, me); } finally { if (this.replaying === me) this.replaying = null; }
};
Daemon.prototype.replayingNow = function () { return !!this.replaying && this.replaying.gen === this.gen; };
Daemon.prototype.replayFile = async function (why, me) {
    const gen = me.gen, gone = () => gen !== this.gen || this.replaying !== me;
    this.sawPlay = false; // the new file's own STOP/PLAY is not a stop mid-file
    this.ytdecSeek(this.stoppedAt);
    this.toYtdec('resume');
    try {
        await this.audio.release();
        if (gone()) return;
        await this.startAudio(path.join(this.cur.dir, this.head ? 'audio.head.m4a' : 'audio.m4a'), gen);
    } catch (e) {
        if (!gone()) await this.failPlayback(why + ': ' + e.message);
        return;
    }
    // (connected after a teardown had released: let it go too)
    if (gen !== this.gen && (this.state === 'error' || this.state === 'idle')) await this.audio.release().catch(() => undefined);
    if (gone() || this.state !== 'playing') return; // stopped, paused again or taken over meanwhile
    // a setTime before the new file's first tick is dropped (it started at 0 on the car): wait for one (3 s at most)
    let w;
    await new Promise((r) => { w = r; this.tickWaiter = r; setTimeout(r, 3000); });
    if (this.tickWaiter === w) this.tickWaiter = null;
    if (gone() || this.state !== 'playing') return;
    const at = this.stoppedAt;  // (a seek meanwhile moved it: seek() keeps it while the file restarts)
    this.stoppedAt = null;
    this.settle = { ms: at, until: Date.now() + 3000 };
    this.lastTickAt = Date.now(); // the clock extrapolates from here, not from before the stop
    await this.audio.seek(at);
};
Daemon.prototype.seek = async function (ms) {
    ms = Math.max(0, Math.floor(Number(ms) || 0));
    if (this.restart) { this.restart.ms = ms; this.restart.sought = true; } // the start under way ends there, not where it was left
    if (this.waiting()) return;
    if (this.state !== 'playing' && this.state !== 'paused') return;
    if (this.total) ms = Math.min(ms, Math.max(0, this.total - 1000));
    this.elapsed = ms;
    this.lastProgress = Date.now(); this.played = 0;
    this.lastTickAt = Date.now();
    this.settle = null; // a seek back right after the switch: its times are ours
    this.ytdecSeek(ms);
    // shortcut: once waiting, a seek back into the head still waits for audio.m4a (a few s), simpler than replaying the head
    if (this.headWait) return this.checkBuffering();
    if (this.head && !this.switching && ms > this.head.ms - this.opts.headMarginMs) return this.waitFull(ms);
    this.checkBuffering();
    if (this.stoppedAt !== null && this.stoppedAt !== undefined) { this.stoppedAt = ms; return undefined; } // resume() replays there
    await this.audio.seek(ms);
};
Daemon.prototype.setVideo = function (on) {
    this.videoOn = on;
    this.lastProgress = Date.now(); this.played = 0;
    this.toYtdec('video ' + (on ? 1 : 0));
};

// zoom while playing: ytdec again at the clock with the other mode (the sound plays on)
Daemon.prototype.setFill = function (on) {
    const c = this.cur;
    if (!c || c.fill === on) return;
    c.fill = on;
    if (!this.child) return; // the next ytdec takes it
    this.killYtdec();
    this.spawnYtdec(this.paused || this.headWait ? this.elapsed : this.elapsed + (Date.now() - this.lastTickAt));
};
// Video quality while playing: the same video fetched again at that height, from where it is (under 10 s too), paused
// if it was. A restart already under way carries its place and mode over; the last quality asked wins.
Daemon.prototype.requality = async function (quality) {
    const c = this.cur, h = qualityHeight(quality, readJson(this.opts.leaseFile)), was = this.restart;
    if (!c || c.stopped || h === (was ? was.height : c.height)) return undefined;
    if (this.isSaved(c.id) && isReady(c.dir)) return undefined;   // a download keeps its file (and plays offline)
    return this.refetch(quality, h);
};
// the same video fetched again at quality (height h) from where it is, paused if it was (a restart under way: its place)
Daemon.prototype.refetch = async function (quality, h) {
    const c = this.cur, was = this.restart;
    const restore = { ms: was ? was.ms : this.elapsed, paused: was ? was.paused : this.state === 'paused', fill: was ? was.fill : undefined, height: h, restore: true };
    this.restart = restore;
    await this.stop(null);
    if (this.restart !== restore) return undefined;   // stopped, replaced or asked again meanwhile: this one is cancelled
    this.rmTree(c.dir);
    return this.play(c.id, c.rect, c.fill, null, quality, c.skip, restore);
};

// ---- MediaPlayer events
Daemon.prototype.onTime = function (v) {
    if (!this.ticking || !v || typeof v.elapsed !== 'number') return;
    if (!(v.total > 1)) return; // {elapsed:0,total:1} right after playFile
    if (this.tickWaiter) { this.tickWaiter(); return; } // resume(): the restarted file plays, its setTime can follow
    if (this.replayingNow()) return; // replayAt: the file restarts at 0, our setTime is still to come
    if (this.switching) return; // the restart's times
    if (this.paused && this.stoppedAt !== null && this.stoppedAt !== undefined) { // paused: the place is stoppedAt, not the player's
        if (this.heldAt !== null && v.elapsed > this.heldAt + 1500) this.heldOn(v.elapsed);   // (also waiting past the head)
        if (!this.total && !this.head && !this.headFile) this.total = v.total; // no length known at the pause: this tick's
        this.firstTime(this.stoppedAt);
        return;
    }
    if (this.headWait) return; // a paused player
    if (this.settle && Date.now() < this.settle.until && v.elapsed < this.settle.ms - 2000) return; // before our setTime landed
    const step = v.elapsed - this.elapsed;
    if (step > 0 && step < 2000) this.played = (this.played || 0) + step;   // the watchdog's audio time (seeks excluded)
    this.elapsed = v.elapsed;
    this.lastTickAt = Date.now();
    this.total = this.head || this.headFile ? (this.cur.durationMs || v.total) : v.total; // the head's own total is ~60 s
    if (this.head && !this.fullReady && v.elapsed >= this.head.ms - this.opts.headMarginMs) {
        this.waitFull(v.elapsed).catch((e) => this.log(e));
        return;
    }
    if (this.restart) { // the play's start: where it was left (or the quality restart's place), paused if asked meanwhile
        const r = this.restart, at = Math.floor(r.ms) || 0;
        this.restart = null;
        (at > 0 ? this.seek(at) : Promise.resolve()).then(() => (r.paused && this.state === 'playing' ? this.pause() : undefined))
            .catch((e) => this.log('resume at: ' + e));
        if (at > 0) {
            // the player's next times can still be the old place: none of them goes out as `time` (the app's first one
            // after a play says where it resumed: "Resumed at 12:34")
            this.settle = { ms: at, until: Date.now() + 3000 };
            return;
        }
    }
    if (this.skipSegments()) {
        // a play from the start landing in a segment: its first `time` is still this tick's, not the segment's end
        // (past 10 s, the app would read the play as resumed there)
        if (!this.timeSent) { this.timeSent = true; this.emit({ ev: 'time', elapsed: v.elapsed, total: this.total }); }
        return;
    }
    this.savePos(false);
    if (this.cur.track && Date.now() - this.cur.track.at > 60000) this.ping(this.cur, true);
    this.toYtdec('clock ' + v.elapsed + ' ' + monoMs());
    this.checkBuffering();
    const now = Date.now();
    if (now - this.lastTimeEv >= 240) { // <= 4/s
        this.lastTimeEv = now;
        this.timeSent = true;
        this.emit({ ev: 'time', elapsed: v.elapsed, total: this.total });
    }
};
Daemon.prototype.onPlayerState = function (v) {
    if (!this.ticking) return;
    if (v === 'PLAYER_STATE_PLAY') this.sawPlay = true; // also mid-switch: the full file's own PLAY arms its end
    if (this.switching) return;
    // paused with the place kept (a STOP heeded late, or the file ran out while it played on): resume() starts it there
    if (v === 'PLAYER_STATE_STOP' && this.paused && this.stoppedAt !== null && this.stoppedAt !== undefined) { this.sawPlay = false; return; }
    // the head file ran out (before onTime saw its end): wait for audio.m4a, never `ended`
    if (v === 'PLAYER_STATE_STOP' && this.head && this.sawPlay) {
        this.sawPlay = false;
        if (!this.headWait) this.waitFull(this.elapsed).catch((e) => this.log(e));
        return;
    }
    // STOP we did not ask for, after it played: the end of the file when near it, else the player
    // stopped mid-file (seen after a PLAY sent while playing): hold as paused, resume restarts it there.
    if (v === 'PLAYER_STATE_STOP' && this.sawPlay) {
        this.sawPlay = false;
        if (!this.total || this.total - this.elapsed < 4000) {
            this.log('audio ended');
            this.stop('ended').catch((e) => this.log('stop: ' + e));
            return;
        }
        this.log('audio stopped at ' + this.elapsed + ' of ' + this.total + ': held as paused');
        this.stoppedAt = this.elapsed;
        this.heldAt = null;   // stopped by itself: no STOP of ours to repeat
        this.paused = true;
        this.toYtdec('pause');
        this.setState('paused');
    }
};
// ITEM_BUFFER_UNDERRUN (marilykinson-glitch's car, 2026-11-18, {event: ...} on a long video): the player ran dry, not the
// end. On the head before audio.m4a: wait for it, as at the head's end. During the head -> full switch (or the wait for it),
// a recovery under way, or paused: the same stall, ignored. Else the player again at the clock after a short wait, 3 times
// in a rolling minute, then an error. Any other error event: an error, as before.
// shortcut: matched as UNDERRUN anywhere in the event (one capture), check the exact shape on the car
const UNDERRUN_MAX = 3;
Daemon.prototype.onPlaybackError = function (v) {
    if (!this.ticking) return undefined;
    const msg = 'playback error ' + JSON.stringify(v);
    const fail = (m) => this.failPlayback(m).catch((e) => this.log(e));
    if (!/UNDERRUN/.test(msg)) return fail(msg);
    if (this.switching || this.headWait || this.recovering || this.paused || this.replayingNow()) {
        this.log('audio: underrun at ' + this.elapsed + (this.recovering ? ' while recovering' : this.paused ? ' while paused' : this.switching || this.headWait ? ' during the head -> full switch' : ' while the file restarts') + ', ignored');
        return undefined;
    }
    if (this.head && !this.fullReady) {
        this.log('audio: underrun on the head at ' + this.elapsed + ', waiting for audio.m4a');
        return this.waitFull(this.elapsed).catch((e) => this.log(e));
    }
    const now = Date.now();
    this.underruns = this.underruns.filter((t) => now - t < 60000);
    if (this.underruns.length >= UNDERRUN_MAX) return fail('audio underrun: ' + UNDERRUN_MAX + ' recoveries in a minute, stopped');
    this.underruns.push(now);
    return this.recover().catch((e) => this.log('underrun recovery: ' + e));
};
Daemon.prototype.recover = async function () {
    const gen = this.gen;
    this.recovering = true;
    this.sawPlay = false;   // the dry player's own STOP is neither the end nor a stop mid-file
    this.toYtdec('pause');
    this.log('audio: underrun at ' + this.elapsed + ', the player again there in ' + this.opts.underrunWaitMs + ' ms');
    try {
        await sleep(this.opts.underrunWaitMs);
        if (gen !== this.gen || this.state !== 'playing' || this.paused) return; // stopped, failed or paused meanwhile
        this.stoppedAt = this.elapsed;
        await this.replayAt('underrun recovery');
    } finally {
        if (gen === this.gen) this.recovering = false;
    }
};

// ---- ytdec
Daemon.prototype.spawnYtdec = function (seekMs) {
    const c = this.cur;
    const args = ['--dir', c.dir, '--rect', c.rect];
    if (c.fill) args.push('--fill');
    args.push('--log', path.join(this.opts.logDir, 'ytdec.log'));
    let child;
    try {
        child = cp.spawn(this.opts.ytdec, args, { stdio: ['pipe', 'pipe', 'ignore'] });
    } catch (e) {
        return this.ytdecDied(null, 'spawn: ' + e.message);
    }
    this.child = child;
    this.lastProgress = Date.now(); this.played = 0;
    this.lastDecoded = -1;
    this.eof = false;
    child.stdin.on('error', () => { /* EPIPE when it dies: handled by exit */ });
    child.on('error', (e) => this.ytdecDied(child, e.message));
    child.on('exit', (code, sig) => (code === 4 ? this.ytdecCodec(child) : this.ytdecDied(child, 'exit ' + (sig || code))));
    readline.createInterface({ input: child.stdout }).on('line', (l) => this.guard(() => this.onYtdecLine(child, l)));
    this.ytdecKnew = this.fetchedMs;   // its index at the start: the video fetched so far
    this.videoBehind = seekMs !== null && seekMs + 1000 >= this.fetchedMs;
    if (seekMs !== null) this.toYtdec('seek ' + seekMs);
    if (this.paused || this.headWait) this.toYtdec('pause');
    if (!this.videoOn) this.toYtdec('video 0');
    this.log('ytdec ' + args.join(' ') + (seekMs !== null ? ' (restart at ' + seekMs + ')' : ''));
};
// ytdec reads its index again only when it runs out of frames, and a seek past the frames it has starts at its last
// keyframe and decodes up to the target unseen (car, 2026-11-20: ~100 s of a frozen picture, the sound playing, after a
// quality restart at 23 min; the whole index was there after 12 s). So past what this ytdec knew at its start: a new one
// there, which reads all of it; past the video fetched: the seek now, a new ytdec at the clock once it is (checkBuffering)
Daemon.prototype.ytdecSeek = function (ms) {
    if (!this.child) return;
    if (ms + 1000 < this.ytdecKnew) { this.toYtdec('seek ' + ms); return; }
    if (ms + 1000 < this.fetchedMs) { this.killYtdec(); this.spawnYtdec(ms); return; }
    this.videoBehind = true;
    this.toYtdec('seek ' + ms);
};
Daemon.prototype.toYtdec = function (line) {
    if (!this.child) return;
    try { this.child.stdin.write(line + '\n'); } catch (e) { /* dying */ }
};
Daemon.prototype.onYtdecLine = function (child, l) {
    if (child !== this.child) return;
    let m;
    try { m = JSON.parse(l); } catch (e) { return; }
    if (m.ev === 'stats') {
        if (typeof m.decoded === 'number' && m.decoded !== this.lastDecoded) {
            this.lastDecoded = m.decoded;
            this.lastProgress = Date.now(); this.played = 0;
        }
    } else if (m.ev === 'ready') {
        this.lastProgress = Date.now(); this.played = 0;
    } else if (m.ev === 'eof') {
        this.eof = true;
    } else if (m.ev === 'error') {
        this.log('ytdec error: ' + m.msg);
    }
};
Daemon.prototype.killYtdec = function () {
    const c = this.child;
    if (!c) return;
    this.child = null;
    try { c.stdin.write('quit\n'); } catch (e) { /* gone */ }
    try { c.stdin.end(); } catch (e) { /* gone */ }
    const t = setTimeout(() => { try { c.kill('SIGKILL'); } catch (e) { /* gone */ } }, 1000);
    c.on('exit', () => clearTimeout(t));
};
// Child died on its own (or the watchdog killed it): restart once at the clock, then audio only.
Daemon.prototype.ytdecDied = function (child, why) {
    if (child && child !== this.child) return; // a child we already let go
    this.child = null;
    if (!this.ticking) return;
    this.deaths++;
    this.log('ytdec died (' + why + '), death ' + this.deaths);
    if (this.deaths === 1) return this.spawnYtdec(this.elapsed);
    this.emit({ ev: 'error', msg: 'video failed, audio only' });
    return undefined;
};
// ytdec exit 4: it cannot decode this video's VP9 here (the plugin, or no frame out of it). H.264 from now on, and this
// video fetched again as H.264 from where it is, once (a quality restart at the same height); again: audio only
Daemon.prototype.setAvc1 = function () {
    this.avc1Only = true;
    try {
        if (!fs.existsSync(this.opts.stateDir)) { mkdirp(path.dirname(this.opts.stateDir)); fs.mkdirSync(this.opts.stateDir, 0o700); }
        writeIfChanged(path.join(this.opts.stateDir, 'codec.json'), JSON.stringify({ avc1: true }) + '\n', 0o644);
    } catch (e) { this.log('codec: ' + e.message); }
};
Daemon.prototype.ytdecCodec = function (child) {
    if (child !== this.child) return undefined;
    this.child = null;
    const c = this.cur;
    if (!this.ticking || !c) return undefined;
    this.setAvc1();
    this.log('ytdec: cannot decode ' + c.id + ' here (VP9), H.264 from now on');
    // a download offline is not fetched again: its files are all there is, so audio only, as a retry. Online it is, as
    // H.264 (its marker stays: an H.264 download once that fetch completes)
    if (this.codecRetry === c.id || this.isSaved(c.id) && isReady(c.dir) && !fs.existsSync(this.opts.leaseFile)) { this.emit({ ev: 'error', msg: 'video failed, audio only' }); return undefined; }
    this.codecRetry = c.id;
    return this.refetch(c.height, c.height).catch((e) => this.log('h264 again: ' + e));
};
Daemon.prototype.watchdog = function () {
    if (this.cur && !this.cur.split && this.headWait && this.fetcher && !this.fullReady && this.streamProgressAt
        && Date.now() - this.streamProgressAt >= this.opts.streamStallMs) {
        this.streamProgressAt = 0;
        this.fallbackStream().catch((e) => this.log(e));
        return;
    }
    if (!this.child || this.state !== 'playing' || !this.videoOn || this.eof) return;
    // waiting for video not fetched yet (buffering, or the fetcher ended early): not a stall
    if (this.headWait || this.elapsed + 1000 > this.fetchedMs) { this.lastProgress = Date.now(); this.played = 0; return; }
    // ytdec holds while the audio clock holds (a slow player, an announcement): a stall is watchdogMs of AUDIO played
    // with no frame decoded, not of wall time (20/11: 3 plays went audio only on audio that ran ~3x slower than the clock)
    if (Date.now() - this.lastProgress < this.opts.watchdogMs || (this.played || 0) < this.opts.watchdogMs) return;
    this.log('watchdog: no decoded frames for ' + this.opts.watchdogMs + ' ms of audio');
    const c = this.child;
    try { c.kill('SIGKILL'); } catch (e) { /* gone */ }
    this.lastProgress = Date.now(); this.played = 0;
};

Daemon.prototype.close = async function () {
    this.closed = true;   // no download starts from here (a stop, a late client-gone)
    this.timers.forEach(clearInterval);
    [this.spare, this.extracting, this.ytdlpRun].forEach((x) => { if (x) { try { x.child.kill('SIGKILL'); } catch (e) { /* gone */ } } });
    this.spare = this.extracting = this.ytdlpRun = null;
    this.account.close();
    const rc = this.rc.close();   // the phone remote off and its rule removed, alongside the audio release (4 s exit)
    await Promise.all([this.stop(null), this.stopDownload()]);   // (a cut download starts again from scratch at the next start)
    await rc;
    if (this.client) this.client.destroy();
    if (this.server) this.server.close();
};

module.exports = { BUILT: BUILT, nextPageToken: nextPageToken, clockBehind: clockBehind, qualityHeight: qualityHeight, channelTiles: channelTiles, playlistTiles: playlistTiles, playlistTitle: playlistTitle, addToPlaylistItems: addToPlaylistItems, Daemon: Daemon, Audio: Audio, Account: Account, feedItems: feedItems, isPlayable: isPlayable, redactLog: redactLog, VERSION: VERSION, CAPS: CAPS, REPORT_URL: REPORT_URL, feedShelves: feedShelves, ytRequest: ytRequest, uplinkLookup: uplinkLookup, pickFetchUid: pickFetchUid, pickUid: pickUid, fetchRequest: fetchRequest, listCache: listCache, pruneCache: pruneCache, isReady: isReady };

// the head unit's date (YYYY-MM-DD) when its clock is provably wrong (before BUILT), else null. A clock ahead of real
// time cannot be proven wrong: it gets nothing
function clockBehind(now) { return now < Date.parse(BUILT) ? new Date(now).toISOString().slice(0, 10) : null; }

// the uplink's DNS servers (its lease): the system resolver (127.0.0.1) answers no internet names. No
// lease (uplink down or not installed): the system resolver, as before
function uplinkLookup(leaseFile) {
    const servers = ((readJson(leaseFile || '/run/mgu-uplink/lease.json') || {}).dns || []).filter((x) => typeof x === 'string');
    if (!servers.length) return undefined;
    const r = new (require('dns').Resolver)();
    r.setServers(servers);
    return function (host, opts, cb) {
        if (typeof opts === 'function') cb = opts;
        r.resolve4(host, (e, a) => (e ? cb(e) : cb(null, a[0], 4)));
    };
}

require('./vk').install(Daemon);

if (require.main === module && process.argv[2] === '--someip-gen') {
    someipGen(process.argv[3], process.argv[4], process.argv[5], JSON.parse(process.argv[6] || '[]'));
} else if (require.main === module && process.argv[2] === '--fetch') {
    // the fetch helper (as the fetch uid): one request from stdin, its answer on stdout
    let input = '';
    const out = (o) => process.stdout.write(JSON.stringify(o), () => process.exit(0));
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => { input += d; });
    process.stdin.on('end', () => {
        let q;
        try { q = JSON.parse(input); } catch (e) { return out({ error: 'bad request' }); }
        return ytRequest(q.method, q.url, q.headers, q.body, q.timeoutMs, uplinkLookup()).then(out, (e) => out({ error: e.message }));
    });
} else if (require.main === module) {
    const d = new Daemon();
    process.on('uncaughtException', (e) => d.fault(e));
    process.on('unhandledRejection', (e) => d.fault(e));
    let exiting = false;
    ['SIGTERM', 'SIGINT', 'SIGHUP'].forEach((s) => process.on(s, () => {
        if (exiting) return;
        exiting = true;
        d.log(s + ': releasing audio');
        setTimeout(() => process.exit(0), 4000); // TimeoutStopSec=5
        d.close().then(() => process.exit(0), () => process.exit(0));
    }));
    d.start().catch((e) => {
        if (!(e && e.refuse)) return d.fault(e);
        d.log(e.message);
        process.exit(1);
    });
}
