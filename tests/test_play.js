'use strict';
// The daemon's real playback state machine with a scripted fetcher, player and decoder. No car or internet.
// Runs on Node 8 too, as the daemon does in the car: vendor-artifacts/node8.exe tests/test_play.js
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const { EventEmitter } = require('events'), { PassThrough } = require('stream');
const { Daemon } = require('../native/st-govideo-d/ytd');
const ID = '-123_456', sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rm = (p) => { if (fs.lstatSync(p).isDirectory()) { fs.readdirSync(p).forEach((n) => rm(path.join(p, n))); fs.rmdirSync(p); } else fs.unlinkSync(p); };
let checks = 0;
const ok = (v, m) => { assert.ok(v, m); checks++; };

function setup(name) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'govideo-play-'));
    const d = new Daemon({ stateDir: path.join(tmp, 'state'), cacheDir: path.join(tmp, 'cache'), logDir: path.join(tmp, 'log'), leaseFile: path.join(tmp, 'lease'),
        log: () => {}, noSetuid: true, streamStallMs: 50, fetchRetryMs: [5000, 5000] });
    fs.mkdirSync(d.opts.cacheDir);
    const x = { d, tmp, events: [], fetches: [], player: [], decoder: [] };
    d.emit = (e) => x.events.push(e);
    d.readyResolve();
    d.spawnJob = (args) => {
        const c = new EventEmitter();
        Object.assign(c, { args, stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null });
        c.say = async (...es) => { es.forEach((e) => c.stdout.write(JSON.stringify(e) + '\n')); await sleep(20); };
        c.end = async (code) => { c.exitCode = code; c.stdout.end(); c.stderr.end(); c.emit('exit', code, null); c.emit('close', code, null); await sleep(20); };
        c.kill = () => { if (c.exitCode === null) { c.exitCode = 0; setImmediate(() => { c.emit('exit', 0, null); c.emit('close', 0, null); }); } };
        x.fetches.push(c);
        return c;
    };
    const act = (n) => async (v) => { x.player.push([n, typeof v === 'string' ? path.basename(v) : v]); };
    d.audio = { play: act('play'), replay: act('replay'), seek: act('seek'), button: act('button'), release: act('release'), diag: [] };
    d.spawnYtdec = (at) => { x.decoder.push(at); };
    x.state = () => d.state;
    x.did = (n) => x.player.filter((p) => p[0] === n).map((p) => p[1]);
    x.done = async () => { await d.stop('idle'); rm(tmp); };
    return x;
}
const META = { ev: 'meta', title: 'T', duration_s: 600, chapters: [], split: true };

async function main() {
    // separate tracks: starts on the first seconds, goes over to the whole sound while the video still downloads
    let x = setup(), f;
    x.d.play(ID, '1280x720', false, null, 'auto');
    await sleep(20);
    f = x.fetches[0];
    ok(f.args.includes('--early') && f.args.includes('--auto') && !f.args.includes('--combined'), 'a first play asks for the separate tracks');
    await f.say(META, { ev: 'audio_head', ms: 15000 });
    ok(x.state() === 'preparing', 'sound alone does not start it');
    await f.say({ ev: 'video', ms: 5000 });
    ok(x.state() === 'playing' && x.did('play')[0] === 'audio.head.m4a', 'one 5 s fragment is enough');
    x.d.onTime({ elapsed: 3000, total: 15000 });
    await f.say({ ev: 'video', ms: 20000 }, { ev: 'audio_ready' });
    ok(x.did('replay')[0] === 'audio.m4a' && x.did('seek')[0] >= 3000, 'the whole sound takes over at the clock');
    ok(x.events.some((e) => e.ev === 'time' && e.total === 600000), 'the bar shows the whole length');

    // a long tunnel with separate tracks: past the head it waits, and is never started from scratch
    await x.done();
    x = setup();
    x.d.play(ID, '1280x720', false, null, 720);
    await sleep(20);
    f = x.fetches[0];
    ok(!f.args.includes('--auto'), 'a quality chosen by hand is kept');
    await f.say(META, { ev: 'audio_head', ms: 15000 }, { ev: 'video', ms: 12000 });
    x.d.onTime({ elapsed: 14000, total: 15000 });
    await sleep(80);
    x.d.watchdog();
    await sleep(20);
    ok(x.d.headWait && x.fetches.length === 1, 'the fetcher goes on by itself');
    await f.say({ ev: 'audio_ready' });
    await sleep(20);
    ok(!x.d.headWait && x.did('play').pop() === 'audio.m4a', 'the sound goes on once it is there');

    // the combined file keeps its stall recovery
    await x.done();
    x = setup();
    x.d.play(ID, '1280x720', false, null, 720);
    await sleep(20);
    await x.fetches[0].say(Object.assign({}, META, { split: undefined }), { ev: 'audio_head', ms: 15000 }, { ev: 'video', ms: 15000 });
    x.d.onTime({ elapsed: 14000, total: 15000 });
    await sleep(80);
    x.d.watchdog();
    await sleep(60);
    ok(x.fetches.length === 2 && !x.fetches[1].args.includes('--early'), 'a stalled combined stream is fetched whole');

    // tracks that cannot be read: the combined file at once, not after the network waits, and for this video only
    await x.done();
    x = setup();
    x.d.play(ID, '1280x720', false, null, 720);
    await sleep(20);
    await x.fetches[0].say(META, { ev: 'error', msg: 'split: video: not fragmented' });
    await x.fetches[0].end(1);
    await sleep(30);
    ok(x.fetches.length === 2 && x.fetches[1].args.includes('--combined') && x.fetches[1].args.includes('--early'), 'combined file at once');
    x.d.play('-123_457', '1280x720', false, null, 720);
    await sleep(40);
    ok(!x.fetches[2].args.includes('--combined'), 'another video has its separate tracks');

    // the catalog through the warm helper, and cold without one
    await x.done();
    x = setup();
    x.d.spare = { warm: true, child: {} };
    let warmed = 0;
    x.d.keepWarm = () => { warmed++; };
    const asked = x.d.account.web('search', 'БМВ');
    await sleep(20);
    f = x.fetches[0];
    ok(JSON.parse(f.args[f.args.indexOf('--request') + 1]).q === 'БМВ', 'the request travels in the warm helper\'s job');
    await f.say({ ev: 'warm' }, { items: [], groups: [] });
    await f.end(0);
    ok((await asked).items.length === 0 && warmed === 1, 'answered, and the next helper warms up');

    // Home, while a video plays: the catalog comes, is kept, and never touches the playback
    await x.done();
    x = setup();
    x.d.play(ID, '1280x720', false, null, 720);
    await sleep(20);
    await x.fetches[0].say(META, { ev: 'audio_ready' }, { ev: 'video', ms: 12000 });
    x.d.account.web = () => Promise.resolve({ items: [{ owner_id: -1, id: 2, title: 'Видео', image: [] }], groups: [] });
    x.d.guard(() => x.d.onLine('{"cmd":"feed","which":"home"}'));
    await sleep(50);
    ok(x.events.some((e) => e.ev === 'feed' && e.items.length === 1 && !e.partial) && x.state() === 'playing', 'Home loads and the video plays on');
    x.d.account.web = () => Promise.reject(new Error('offline'));
    x.d.guard(() => x.d.onLine('{"cmd":"feed","which":"home"}'));
    await sleep(50);
    ok(x.events[x.events.length - 1].items.length === 1 && x.state() === 'playing', 'offline: the kept catalog');
    await x.done();
    console.log(JSON.stringify({ checks, vehicleAccessed: false }));
    process.exit(0);
}
main().catch((e) => { console.error(e.stack); process.exit(1); });