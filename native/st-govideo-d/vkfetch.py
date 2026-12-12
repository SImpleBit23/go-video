#!/usr/bin/env python3
"""Go Video fetcher. Uses RideTube's MGYI writer.

First choice: VK's separate H.264 and AAC tracks, copied without FFmpeg.
Otherwise one combined A/V file through a local FFmpeg demuxer, its sound prepared
for BMW MediaPlayer. All helpers run as the service's dedicated network uid.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import contextlib
import http.client
import json
import os
from pathlib import Path
import re
import shutil
import signal
import struct
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
sys.path.insert(0, str(Path(__file__).resolve().parent))
import ytfetch as base

VID = re.compile(r'-?[1-9][0-9]{0,19}_[1-9][0-9]{0,19}\Z')
CHILDREN = set()
FFMPEG = str(Path(__file__).with_name('ffmpeg'))
LIBC = None
if sys.platform.startswith('linux'):
    import ctypes
    LIBC = ctypes.CDLL(None, use_errno=True)


def stop(signum, frame):
    for child in list(CHILDREN):
        try:
            child.kill()
        except OSError:
            pass
    raise SystemExit(128 + signum)


def spawn(args, **kw):
    if LIBC is not None:
        parent = os.getpid()
        def parent_death_signal():
            # The daemon may SIGKILL this fetcher on Stop. FFmpeg must die too,
            # even when Python's own signal handler cannot run.
            if LIBC.prctl(1, signal.SIGKILL, 0, 0, 0) != 0 or os.getppid() != parent:
                os._exit(127)
        kw['preexec_fn'] = parent_death_signal
    child = subprocess.Popen(args, **kw)
    CHILDREN.add(child)
    return child


def call(args):
    child = spawn(args, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    _, err = child.communicate()
    CHILDREN.discard(child)
    if child.returncode:
        # Avoid leaking expiring URLs or credentials through an ffmpeg error line.
        raise ValueError('Не удалось подготовить звук VK (FFmpeg exit %s)' % child.returncode)


def params(a, hook=None):
    return dict(base.ydl_params(a, None, hook),
                format='best[height<=%d][fps<=?30][vcodec!^=av01][vcodec!^=vp9]/best[height<=%d][fps<=?30]' % (a.height, a.height),
                socket_timeout=15, retries=2, fragment_retries=2,
                ffmpeg_location=FFMPEG, max_filesize=2 * 1024 ** 3)


def metadata(info, vid):
    if info.get('is_live') or info.get('has_drm'):
        raise ValueError('Прямой эфир или защищённое видео не поддерживается этим плеером')
    return dict(id=vid, title=info.get('title') or 'VK Видео',
                channel=info.get('uploader') or 'VK Видео',
                duration_s=info.get('duration') or 0,
                chapters=[[int(float(c.get('start_time') or 0) * 1000), str(c.get('title') or '')[:80]]
                          for c in (info.get('chapters') or [])[:100]])


# ---------------------------------------------------------------- separate tracks
# VK also offers H.264 and AAC as separate fragmented MP4 files (its DASH manifest), as YouTube does. The sound is ~1 MB a
# minute, so all of it is here long before the picture: the player never waits for the whole video, and nothing is
# transcoded on the head unit. The combined file below is for the videos without such tracks.
PATIENCE = 90          # s without a byte (a tunnel) before a track gives up; until then it goes on from the same byte
HEAD_MIN_MS = 15000    # audio.head.m4a covers at least this,
HEAD_MARGIN = 2.5      # ... and this many times the estimated time the rest of the sound takes
VIDEO_AHEAD_MS = 12000 # the picture waits here until the sound can start: both share one uplink
MEDIA_MAX = 2 * 1024 ** 3
RATE_MAX_S = 1800      # a measured download speed is used this long


class Remote:
    """One HTTPS file, read in order. A dropped or silent connection is opened again at the same byte."""

    def __init__(self, track, patience=None, timeout=12):
        self.url, self.headers = track['url'], dict(track.get('http_headers') or {}, **{'Accept-Encoding': 'identity'})
        self.patience, self.timeout = PATIENCE if patience is None else patience, timeout
        self.ctx = base.tls_ctx()
        self.pos, self.total, self.busy, self.lost_at, self.tries = 0, None, 0.0, None, 0
        self.response = None
        self.open()

    def open(self):
        request = urllib.request.Request(self.url, headers=dict(self.headers, Range='bytes=%d-' % self.pos))
        response = urllib.request.urlopen(request, timeout=self.timeout, context=self.ctx)
        found = re.fullmatch(r'bytes (\d+)-\d+/(\d+)', response.headers.get('Content-Range') or '')
        if response.status != 206 or not found or int(found[1]) != self.pos or self.total not in (None, int(found[2])):
            response.close()
            raise ValueError('VK media range refused')
        self.response, self.total = response, int(found[2])

    def lost(self, error):
        self.close()
        now = time.monotonic()
        if self.lost_at is None:
            self.lost_at, self.tries = now, 0
            print('VK: connection lost at %d of %d (%s), going on' % (self.pos, self.total, type(error).__name__), file=sys.stderr, flush=True)
        if now - self.lost_at >= self.patience:
            raise OSError('VK connection timed out')
        time.sleep(min(0.25 * 2 ** self.tries, 5) if self.tries else 0)  # the first time at once
        self.tries += 1

    def read(self, size):
        """Exactly size bytes, fewer only at the end of the file."""
        out, began = bytearray(), time.monotonic()
        while len(out) < size and self.pos < self.total:
            try:
                if self.response is None:
                    self.open()
                data = self.response.read(min(size - len(out), 65536))
                if not data:
                    raise OSError('short read')
            except urllib.error.HTTPError as error:
                error.close()
                if error.code < 500 and error.code != 429:
                    raise OSError('VK media HTTP %d' % error.code) from None  # the link expired: a new extraction
                self.lost(error)
                continue
            except (OSError, http.client.HTTPException) as error:
                self.lost(error)
                continue
            self.lost_at = None
            self.pos += len(data)
            out += data
        self.busy += time.monotonic() - began
        return bytes(out)

    def close(self):
        if self.response is not None:
            self.response.close()
            self.response = None


def rate_file(a):
    return Path(a.cache_dir) / 'rate.json'


def load_rate(a):
    """The last download speed in kbit/s, None when there is no recent one."""
    try:
        value = json.loads(rate_file(a).read_text(encoding='utf8'))
        return float(value['kbps']) if 0 <= time.time() - value['at'] < RATE_MAX_S else None
    except (OSError, ValueError, KeyError, TypeError):
        return None


def save_rate(a, stream):
    if stream.busy < 2 or stream.pos < 1 << 20:
        return  # too short to say anything
    try:
        temp = rate_file(a).with_suffix('.tmp')
        temp.write_text(json.dumps(dict(kbps=round(stream.pos * 8 / stream.busy / 1000), at=time.time())), encoding='utf8')
        os.replace(temp, rate_file(a))
    except OSError:
        pass


def pick_tracks(info, height, rate=None):
    """(H.264 track, AAC-LC track) or None. height is the quality's name, so a vertical video counts its short side.
    rate (kbit/s): the best quality that downloads faster than it plays, else the smallest from 360 up."""
    plain = [f for f in info.get('formats') or [] if str(f.get('url') or '').startswith('https://')
             and f.get('protocol') in (None, 'https') and not f.get('fragments') and not f.get('has_drm')]
    side = lambda f: min(f.get('width') or f.get('height') or 0, f.get('height') or 0)
    video = [f for f in plain if f.get('ext') == 'mp4' and f.get('acodec') == 'none'
             and str(f.get('vcodec') or '').startswith('avc1') and 0 < side(f) <= height]
    audio = [f for f in plain if f.get('ext') == 'm4a' and f.get('vcodec') == 'none'
             and str(f.get('acodec') or '').startswith('mp4a.40.2')]
    if not video or not audio:
        return None
    video.sort(key=lambda f: (side(f), f.get('tbr') or 0))
    best = video[-1]
    if rate:
        watchable = [f for f in video if side(f) >= 360] or video[-1:]
        fits = [f for f in watchable if f.get('tbr') and f['tbr'] * 1.2 + 140 <= rate]
        best = fits[-1] if fits else watchable[0]
    audio.sort(key=lambda f: f.get('tbr') or 0)
    return best, next((f for f in reversed(audio) if (f.get('tbr') or 0) <= 160), audio[0])


@contextlib.contextmanager
def split_only():
    """yt-dlp reads up to five manifests a video, one after another; the separate tracks need one."""
    try:
        from yt_dlp.extractor.vk import VKIE
        mpd = VKIE._extract_mpd_formats_and_subtitles
    except (ImportError, AttributeError):
        yield
        return
    VKIE._extract_m3u8_formats_and_subtitles = lambda self, *args, **kw: ([], {})
    VKIE._extract_mpd_formats_and_subtitles = lambda self, *args, **kw: (
        mpd(self, *args, **kw) if kw.get('mpd_id', 'dash_sep') == 'dash_sep' else ([], {}))
    try:
        yield
    finally:
        del VKIE._extract_m3u8_formats_and_subtitles, VKIE._extract_mpd_formats_and_subtitles


def split_info(yt_dlp, a):
    with split_only(), yt_dlp.YoutubeDL(params(a)) as ydl:
        info = ydl.extract_info('https://vkvideo.ru/video' + a.id, download=False, process=False)
        # process=False leaves these out, and VK ties a link to the browser that asked for it (HTTP 400 without)
        for f in info.get('formats') or []:
            f['http_headers'] = dict(ydl.params.get('http_headers') or {}, **(f.get('http_headers') or {}))
        return info


def load_info(path, vid):
    """What `extract` (the prefetch) left for this video, if fresh."""
    try:
        if path and time.time() - os.path.getmtime(path) < base.INFO_MAX_S:
            info = json.loads(Path(path).read_text(encoding='utf8'))
            if info.get('id') == vid and info.get('formats'):
                return info
    except (OSError, ValueError, AttributeError):
        pass
    return None


def check_space(folder):
    if shutil.disk_usage(folder).free < base.MIN_FREE:
        raise OSError('Недостаточно свободного места на MGU (storage almost full)')


def fetch_audio(stream, folder, meta, ready):
    """The AAC file as it comes; its beginning (audio.head.m4a) once the rest is sure to arrive before that ends."""
    source, part, head_part = folder / 'audio.src.m4a', folder / 'audio.m4a.part', folder / 'audio.head.m4a.part'
    tags = base.tags_udta(meta['title'], meta['channel'], None)
    length, began, tick, try_at, head = (meta['duration_s'] or 0) * 1000, time.monotonic(), base.Throttle(), 0, False
    try:
        with open(source, 'wb') as out:
            while data := stream.read(65536):
                out.write(data)
                if tick():
                    base.emit(ev='audio', pct=min(99, stream.pos * 100 // stream.total))
                if head or not length or stream.pos >= stream.total:
                    continue
                have = length * stream.pos / stream.total
                rest = (stream.total - stream.pos) * (time.monotonic() - began) / stream.pos
                if have < max(HEAD_MIN_MS, HEAD_MARGIN * 1000 * rest, try_at):
                    continue
                try_at = have + 5000
                out.flush()
                try:
                    made = base.flatten_m4a(source, head_part, limit=stream.pos, udta=tags)
                except (ValueError, struct.error):
                    continue
                if made and made[1] >= HEAD_MIN_MS * 0.9:
                    os.replace(head_part, folder / 'audio.head.m4a')
                    head = True
                    base.emit(ev='audio_head', ms=made[1], bytes=made[0])
                    ready.set()
        size, ms = base.flatten_m4a(source, part, udta=tags)
        if ms and length and ms + 3000 < length:
            raise ValueError('audio track too short')
        os.replace(part, folder / 'audio.m4a')
        base.emit(ev='audio_ready', bytes=size)
    finally:
        for file in (source, part, head_part):
            file.unlink(missing_ok=True)


def fetch_split(a, streams, folder, meta):
    video, audio = streams
    (folder / 'meta.json').write_text(json.dumps(meta, ensure_ascii=False), encoding='utf8')
    base.emit(ev='meta', title=meta['title'], duration_s=meta['duration_s'], chapters=meta['chapters'], split=True)
    ready, failed, length = threading.Event(), [], (meta['duration_s'] or 0) * 1000

    def sound():
        try:
            fetch_audio(audio, folder, meta, ready)
        except Exception as error:
            failed.append(error)
        finally:
            ready.set()

    def progress(ms, frames, size):
        check_space(folder)
        base.emit(ev='video', ms=ms, frames=frames, bytes=size, pct=min(100, round(ms * 100 / length)) if length else 0)
        if ms >= VIDEO_AHEAD_MS and not ready.is_set():
            ready.wait(60)
        if failed:
            raise failed[0]

    worker = threading.Thread(target=sound, daemon=True)
    worker.start()
    try:
        base.demux_video(video, str(folder), meta['duration_s'], progress)
        worker.join()
        if failed:
            raise failed[0]
        if not base.validate(str(folder / 'index.bin'), str(folder / 'video.h264')):
            raise ValueError('empty video track')
    except (ValueError, struct.error, IndexError) as error:
        raise ValueError('split: %s' % error)  # not the network: the daemon asks for the combined file
    finally:
        save_rate(a, video)
        video.close()
    base.emit(ev='done')


def try_split(yt_dlp, a, folder):
    """False when VK offers no separate tracks for this video."""
    info, failures = load_info(a.info, a.id), 0
    cached = info is not None
    while True:
        try:
            info = info or split_info(yt_dlp, a)
            tracks = pick_tracks(info, a.height, load_rate(a) if a.auto else None)
            if not tracks and not cached:
                return False
            if tracks:
                meta = metadata(info, a.id)
                with ThreadPoolExecutor(2) as pool:
                    streams = list(pool.map(Remote, tracks))
                break
        except Exception as error:  # one lost request must not send the video down the slow path
            print('VK: separate tracks: %s: %s' % (type(error).__name__, re.sub(r'https?://\S+', '[url]', str(error))[:200]), file=sys.stderr, flush=True)
            failures += not cached
            if failures == 2:
                return False  # the combined file extracts again, and reports what is wrong with the video
            if not cached:
                time.sleep(0.5)
        info, cached = None, False  # (the prefetch's links may no longer work: another network)
    if sum(s.total for s in streams) > MEDIA_MAX:
        raise ValueError('VK media size limit')
    print('VK: separate tracks, %dp %d kbit/s' % (min(tracks[0].get('width') or 9999, tracks[0]['height']), tracks[0].get('tbr') or 0), file=sys.stderr, flush=True)
    fetch_split(a, streams, folder, meta)
    return True


# ---------------------------------------------------------------- combined file

def prepare_media(source, folder, meta, ffmpeg=FFMPEG):
    """Same files/events consumed by RideTube's unchanged playback state machine."""
    audio_part = str(folder / 'audio.m4a.part')
    audio_error = []
    def audio():
        try:
            call([ffmpeg, '-nostdin', '-v', 'error', '-i', str(source), '-map', '0:a:0',
                  '-vn', '-c:a', 'aac', '-b:a', '128k', '-threads', '1', '-movflags', '+faststart',
                  '-metadata', 'title=' + meta['title'], '-metadata', 'artist=' + meta['channel'],
                  '-f', 'ipod', '-y', audio_part])
            os.replace(audio_part, folder / 'audio.m4a')
            base.emit(ev='audio_ready', bytes=(folder / 'audio.m4a').stat().st_size)
        except Exception as e:
            audio_error.append(e)
    worker = threading.Thread(target=audio)
    worker.start()
    child = spawn([ffmpeg, '-nostdin', '-v', 'error', '-i', str(source), '-map', '0:v:0',
                   '-an', '-c:v', 'copy', '-movflags', '+frag_keyframe+empty_moov+default_base_moof',
                   '-f', 'mp4', 'pipe:1'], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    try:
        base.demux_video(child.stdout, str(folder), meta['duration_s'],
                         lambda ms, frames, size: base.emit(ev='video', ms=ms, frames=frames, bytes=size))
        child.stdout.close()
        if child.wait():
            raise ValueError('Не удалось подготовить H.264 для MGU')
    finally:
        if child.poll() is None:
            child.kill()
        child.wait(); CHILDREN.discard(child)
        worker.join()
    if audio_error:
        raise audio_error[0]
    n = base.validate(str(folder / 'index.bin'), str(folder / 'video.h264'))
    if not n:
        raise ValueError('Пустой видеопоток VK')
    base.emit(ev='done')


def read_mp4_prefix(source):
    """Reject a tail-moov MP4 before spending time downloading it to a pipe."""
    prefix = bytearray()
    offset = 0
    while offset + 16 <= 1024 * 1024:
        while len(prefix) < offset + 16:
            chunk = source.read(min(65536, offset + 16 - len(prefix)))
            if not chunk:
                return None
            prefix.extend(chunk)
        size, kind = struct.unpack_from('>I4s', prefix, offset)
        if kind == b'moov':
            return bytes(prefix)
        if kind == b'mdat':
            return None
        if size == 1:
            size = struct.unpack_from('>Q', prefix, offset + 8)[0]
            if size < 16:
                return None
        if size < 8:
            return None
        offset += size
    return None


class StreamInterrupted(ValueError):
    pass


def prepare_stream(source, folder, meta, ffmpeg=FFMPEG, prefix=b''):
    """Demux one sequential input into a growing video index and an AAC head."""
    audio_frag = folder / 'audio.stream.part'
    audio_part = folder / 'audio.m4a.part'
    head_part = folder / 'audio.head.m4a.part'
    tags = base.tags_udta(meta['title'], meta['channel'], None)
    child = spawn([ffmpeg, '-nostdin', '-v', 'error', '-i', 'pipe:0',
                   '-map', '0:a:0', '-c:a', 'aac', '-b:a', '128k', '-threads', '1',
                   '-movflags', '+empty_moov+default_base_moof', '-frag_duration', '1000000',
                   '-flush_packets', '1', '-f', 'mp4', '-y', str(audio_frag),
                   '-map', '0:v:0', '-c:v', 'copy',
                   '-movflags', '+frag_keyframe+empty_moov+default_base_moof',
                   '-flush_packets', '1', '-f', 'mp4', 'pipe:1'],
                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    input_error = []
    head_sent = False
    next_check = 12000
    content_length = getattr(source, 'headers', {}).get('Content-Length')
    began, received = time.monotonic(), len(prefix)

    def feed():
        nonlocal received
        try:
            with child.stdin:
                child.stdin.write(prefix)
                while chunk := source.read(128 * 1024):
                    received += len(chunk)
                    if received > 2 * 1024 ** 3:
                        raise ValueError('VK media size limit')
                    child.stdin.write(chunk)
                if content_length and received != int(content_length):
                    raise ValueError('VK media transfer incomplete')
        except Exception as error:
            input_error.append(error)

    def progress(ms, frames, size):
        nonlocal head_sent, next_check
        if shutil.disk_usage(folder).free < base.MIN_FREE:
            raise ValueError('VK media storage limit')
        base.emit(ev='video', ms=ms, frames=frames, bytes=size)
        if head_sent or ms < next_check:
            return
        next_check = ms + 2000
        if content_length and received:
            # the whole sound ends with the whole file: start only when that comes before the head runs out
            rest = (int(content_length) - received) * (time.monotonic() - began) / received
            if ms < HEAD_MARGIN / 2 * 1000 * rest:
                return
        try:
            result = base.flatten_m4a(audio_frag, head_part, limit=audio_frag.stat().st_size, udta=tags)
        except (OSError, ValueError, struct.error):
            return
        if result and result[1] >= 10000:
            os.replace(head_part, folder / 'audio.head.m4a')
            head_sent = True
            base.emit(ev='audio_head', ms=result[1], bytes=result[0])

    worker = threading.Thread(target=feed)
    worker.start()
    try:
        base.demux_video(child.stdout, str(folder), meta['duration_s'], progress)
        if child.wait():
            raise ValueError('VK streaming demux failed')
        worker.join()
        if input_error:
            raise ValueError('VK streaming input incomplete')
        size, audio_ms = base.flatten_m4a(audio_frag, audio_part, udta=tags)
        if meta['duration_s'] and audio_ms + 3000 < meta['duration_s'] * 1000:
            raise ValueError('VK streaming audio incomplete')
        if not base.validate(str(folder / 'index.bin'), str(folder / 'video.h264')):
            raise ValueError('VK streaming video incomplete')
        os.replace(audio_part, folder / 'audio.m4a')
        base.emit(ev='audio_ready', bytes=size)
        base.emit(ev='done')
        return True
    except Exception:
        if head_sent:
            # The daemon has opened these files. Let it stop playback before replacing them.
            base.emit(ev='stream_fallback')
            raise StreamInterrupted('VK streaming interrupted')
        return False
    finally:
        if child.poll() is None:
            child.kill()
        child.stdout.close()
        child.wait()
        CHILDREN.discard(child)
        worker.join()
        for file in (audio_frag, audio_part, head_part):
            file.unlink(missing_ok=True)


def try_stream(ydl, url, folder, vid, height):
    from yt_dlp.networking import Request

    try:
        info = ydl.extract_info(url, download=False)
        meta = metadata(info, vid)
        formats = info.get('formats') or [info]
        fmt = next((f for f in reversed(formats)
                    if f.get('protocol') == 'https' and f.get('url', '').startswith('https://')
                    and 0 < (f.get('height') or 0) <= height and (f.get('fps') or 0) <= 30
                    and f.get('ext') == 'mp4' and not f.get('has_drm')
                    and (not f.get('vcodec') or f['vcodec'].startswith(('avc1', 'h264')))
                    and f.get('acodec') != 'none'), None)
        if not fmt:
            return False
        headers = dict(fmt.get('http_headers') or {})
        headers['Accept-Encoding'] = 'identity'
        with ydl.urlopen(Request(fmt['url'], headers=headers)) as source:
            encoding = source.headers.get('Content-Encoding', 'identity')
            if encoding.lower() != 'identity':
                return False
            prefix = read_mp4_prefix(source)
            if prefix is None:
                return False
            (folder / 'meta.json').write_text(json.dumps(meta, ensure_ascii=False), encoding='utf8')
            base.emit(ev='meta', title=meta['title'], duration_s=meta['duration_s'], chapters=meta['chapters'])
            return prepare_stream(source, folder, meta, prefix=prefix)
    except StreamInterrupted:
        raise
    except Exception:
        return False


def extract(a, download=False):
    if not a.id or not VID.fullmatch(a.id):
        raise ValueError('Некорректный идентификатор VK')
    base.install_dns(a.lease)
    yt_dlp = base.load_ytdlp(a.pyz, a.cache_dir)
    folder = Path(a.dir) if download else None
    p = params(a)
    if download:
        folder.mkdir(parents=True, exist_ok=True)
        p['outtmpl'] = {'default': str(folder / 'source.%(ext)s')}
        tick = base.Throttle()
        def hook(st):
            if shutil.disk_usage(folder).free < base.MIN_FREE:
                raise ValueError('Недостаточно свободного места на MGU')
            if st['status'] == 'downloading' and tick():
                total = st.get('total_bytes') or st.get('total_bytes_estimate') or 0
                base.emit(ev='audio', pct=min(90, int(90 * st.get('downloaded_bytes', 0) / total)) if total else 0)
        p['progress_hooks'] = [hook]
    with yt_dlp.YoutubeDL(p) as ydl:
        url = 'https://vkvideo.ru/video' + a.id
        if download and not a.combined and try_split(yt_dlp, a, folder):
            return
        if download and a.early:
            if try_stream(ydl, url, folder, a.id, a.height):
                return
            for name in ('video.h264', 'video.h264.part', 'index.bin'):
                (folder / name).unlink(missing_ok=True)
            base.emit(ev='stream_reset')
            print('VK: using full download', file=sys.stderr, flush=True)
        info = ydl.extract_info(url, download=True) if download else split_info(yt_dlp, a)
        meta = metadata(info, a.id)
        if not download:
            base.info_dir(a.dir)
            temp = a.dir + '.tmp'
            Path(temp).write_text(json.dumps(ydl.sanitize_info(info)), encoding='utf8')
            os.replace(temp, a.dir)
            base.emit(ev='info', id=a.id, title=meta['title'], duration_s=meta['duration_s'])
            return
        (folder / 'meta.json').write_text(json.dumps(meta, ensure_ascii=False), encoding='utf8')
        base.emit(ev='meta', title=meta['title'], duration_s=meta['duration_s'], chapters=meta['chapters'])
        source = (info.get('requested_downloads') or [{}])[0].get('filepath') or ydl.prepare_filename(info)
        source = Path(source)
        if not source.is_file():
            raise ValueError('VK не вернул готовый медиафайл')
        try:
            prepare_media(source, folder, meta)
        finally:
            try:
                source.unlink()
            except OSError:
                pass


def check(a):
    ok_all=[]
    def emit(**value):
        ok_all.append(value.get('ok') is True);base.emit(**value)
    try:
        yt = base.load_ytdlp(a.pyz, a.cache_dir)
        from yt_dlp.version import __version__
        emit(ev='check', name='ytdlp', ok=True, info='loaded', version=__version__, s=0)
    except Exception:
        emit(ev='check', name='ytdlp', ok=False, info='failed', s=0)
    try:
        base.install_dns(a.lease)
        import socket
        socket.getaddrinfo('api.vk.com',443)
        emit(ev='check', name='dns', ok=True, info='resolved', s=0)
    except Exception:
        emit(ev='check', name='dns', ok=False, info='name not resolved', s=0)
    try:
        with urllib.request.urlopen('https://api.vk.com/method/users.get?v=5.199', context=base.tls_ctx(), timeout=4) as response:
            emit(ev='check', name='tls', ok=True, info='HTTP %d' % response.status, s=0)
    except Exception:
        emit(ev='check', name='tls', ok=False, info='failed', s=0)
    base.emit(ev='done', ok=all(ok_all))


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument('cmd', choices=['fetch','extract','serve','check','update','request','oauth','info','web'])
    ap.add_argument('id', nargs='?'); ap.add_argument('dir', nargs='?')
    ap.add_argument('--cache-dir', required=True); ap.add_argument('--height', type=int, default=720)
    ap.add_argument('--lease', default=base.LEASE); ap.add_argument('--node', default=base.NODE)
    ap.add_argument('--pyz'); ap.add_argument('--info'); ap.add_argument('--avc1', action='store_true')
    ap.add_argument('--early', action='store_true')
    ap.add_argument('--auto', action='store_true', help='quality by the last measured download speed')
    ap.add_argument('--combined', action='store_true', help='skip the separate tracks')
    ap.add_argument('--request')
    ap.add_argument('--json', action='store_true'); ap.add_argument('--no-cert-time', action='store_true')
    ap.add_argument('--releases')
    a = ap.parse_args(argv)
    # Keep certificate verification enabled for every VK request, including token exchange.
    base.cert_time = True
    if a.cmd == 'web':
        base.install_dns(a.lease)
        from webguest import Guest
        request = json.loads(a.request or sys.stdin.read(4097))
        yt = base.load_ytdlp(a.pyz, a.cache_dir)
        print(json.dumps(Guest(yt, a.cache_dir).call(request.get('operation'), request.get('q',''))), flush=True)
        return
    if a.cmd == 'oauth':
        from urllib.parse import urlencode
        payload=json.loads(sys.stdin.read(16385))
        fields = payload.get('fields', {})
        credential_field = {'authorization_code': 'code', 'refresh_token': 'refresh_token'}[fields['grant_type']]
        credential = fields.pop(credential_field)
        request = urllib.request.Request(
            'https://id.vk.com/oauth2/auth?' + urlencode(fields),
            data=urlencode({credential_field: credential}).encode(),
            headers={'Content-Type': 'application/x-www-form-urlencoded'})
        base.install_dns(a.lease)
        with urllib.request.urlopen(request,context=base.tls_ctx(),timeout=12) as response:
            result=json.loads(response.read(65537))
        print(json.dumps(result),flush=True)
        return
    if a.cmd == 'info':
        if not a.id or not VID.fullmatch(a.id): raise ValueError('bad id')
        base.install_dns(a.lease)
        yt=base.load_ytdlp(a.pyz,a.cache_dir)
        with yt.YoutubeDL(params(a)) as ydl:
            value=ydl.extract_info('https://vkvideo.ru/video'+a.id,download=False)
        print(json.dumps({'thumbnail':value.get('thumbnail')}),flush=True)
        return
    if a.cmd == 'update': return base.update(a)
    if a.cmd == 'request':
        base.install_dns(a.lease); return base.request_cmd()
    if a.cmd == 'check': return check(a)
    if a.cmd == 'serve':
        # the slow part of every job on the car's CPU: yt-dlp, its VK extractor and the CA bundle
        yt = base.load_ytdlp(a.pyz, a.cache_dir)
        from yt_dlp.extractor.vk import VKIE  # noqa: F401
        yt.YoutubeDL({'quiet': True}).close()
        base.tls_ctx()
        base.emit(ev='warm')
        job = json.loads(sys.stdin.readline())
        if not isinstance(job,list) or not job or job[0] not in ('fetch','extract','web'): raise ValueError('bad job')
        return main(job)
    if a.height not in (360,480,720) or not a.dir: raise ValueError('Некорректные параметры воспроизведения')
    return extract(a, a.cmd == 'fetch')


if __name__ == '__main__':
    for sig in (signal.SIGTERM, signal.SIGINT): signal.signal(sig, stop)
    try:
        main()
    except Exception as error:
        # yt-dlp errors can contain signed source URLs; only a bounded, URL-redacted summary leaves the helper.
        message = re.sub(r'https?://\S+', '[url]', str(error))[:500]
        base.emit(ev='error', msg=message or 'Ошибка получения видео VK')
        sys.exit(1)
