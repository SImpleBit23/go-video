"""Separate VK tracks: resume after a lost connection, quality choice, guest session. A local server, no car or internet."""
import argparse
import http.server
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import threading
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'native/st-govideo-d'))
import vkfetch
import webguest


class Server(http.server.ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, files, cut=0, refuse_after=None):
        self.files, self.cut, self.refuse_after, self.ranges = files, cut, refuse_after, []
        super().__init__(('127.0.0.1', 0), Handler)
        threading.Thread(target=self.serve_forever, daemon=True).start()

    def track(self, name):
        return dict(url='http://127.0.0.1:%d/%s' % (self.server_address[1], name))


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        body, start = self.server.files[self.path[1:]], int(re.match(r'bytes=(\d+)-', self.headers['Range'])[1])
        self.server.ranges.append((self.path[1:], start))
        if self.server.refuse_after is not None and len(self.server.ranges) > self.server.refuse_after:
            return self.send_error(403)
        self.send_response(206)
        self.send_header('Content-Range', 'bytes %d-%d/%d' % (start, len(body) - 1, len(body)))
        self.send_header('Content-Length', str(len(body) - start))
        self.end_headers()
        self.wfile.write(body[start:start + self.server.cut] if self.server.cut else body[start:])  # cut: the connection drops


def video(side, tbr, vertical=False):
    size = dict(width=side, height=side * 16 // 9) if vertical else dict(width=side * 16 // 9, height=side)
    return dict(size, url='https://cdn.test/v%d' % side, ext='mp4', vcodec='avc1.640020', acodec='none', tbr=tbr)


def audio(tbr, **kw):
    return dict(dict(url='https://cdn.test/a%d' % tbr, ext='m4a', vcodec='none', acodec='mp4a.40.2', tbr=tbr), **kw)


class SplitTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.events, self.emit = [], vkfetch.base.emit
        vkfetch.base.emit = lambda **event: self.events.append(event)

    def tearDown(self):
        vkfetch.base.emit = self.emit
        self.tmp.cleanup()

    def test_lost_connections_go_on_from_the_same_byte(self):
        body = os.urandom(300000)
        server = Server(dict(v=body), cut=70000)
        stream = vkfetch.Remote(server.track('v'))
        self.assertEqual(stream.read(8) + stream.read(10 ** 6), body)
        self.assertEqual([start for _, start in server.ranges], [0, 70000, 140000, 210000, 280000])
        self.assertEqual(stream.read(8), b'')

    def test_expired_link_ends_at_once_and_a_dead_network_after_the_patience(self):
        server = Server(dict(v=b'x' * 200000), cut=50000, refuse_after=1)
        began = time.monotonic()
        with self.assertRaisesRegex(OSError, '403'):
            vkfetch.Remote(server.track('v')).read(200000)
        self.assertLess(time.monotonic() - began, 5)
        server = Server(dict(v=b'x' * 200000), cut=50000)
        stream = vkfetch.Remote(server.track('v'), patience=1)
        server.shutdown()
        server.server_close()
        with self.assertRaisesRegex(OSError, 'timed out'):  # ytd.js NET_RE: the network, not the video
            stream.read(200000)

    def test_quality(self):
        formats = [video(144, 200), video(360, 600), video(480, 900), video(720, 1600), video(1080, 3000),
                   audio(36), audio(134), audio(266), dict(video(720, 9000), protocol='m3u8_native')]
        pick = lambda height, rate=None, fs=formats: [f['tbr'] for f in vkfetch.pick_tracks(dict(formats=fs), height, rate)]
        self.assertEqual(pick(720), [1600, 134])
        self.assertEqual(pick(480), [900, 134])
        self.assertEqual(pick(720, 8000), [1600, 134])
        self.assertEqual(pick(720, 1700), [900, 134])
        self.assertEqual(pick(720, 300), [600, 134])  # never under 360 while there is one
        self.assertEqual(pick(720, None, [video(480, 900, True), video(720, 1600, True), audio(134)]), [1600, 134])
        self.assertIsNone(vkfetch.pick_tracks(dict(formats=formats[:5]), 720))
        self.assertIsNone(vkfetch.pick_tracks(dict(formats=[video(720, 1), audio(134, acodec='opus')]), 720))
        self.assertIsNone(vkfetch.pick_tracks({}, 720))

    @unittest.skipIf(os.name == 'nt', 'os.pwrite: the target is Linux')
    def test_real_tracks_over_a_bad_connection(self):
        ffmpeg = os.environ.get('GO_VIDEO_TEST_FFMPEG') or 'ffmpeg'
        frag = ['-movflags', '+frag_keyframe+empty_moov+default_base_moof']
        subprocess.run([ffmpeg, '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25', '-t', '60',
                        '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '50', *frag, '-y', str(self.dir / 'v.mp4')], check=True)
        subprocess.run([ffmpeg, '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'anoisesrc=sample_rate=48000', '-t', '60',
                        '-c:a', 'aac', '-b:a', '128k', *frag, '-frag_duration', '1000000', '-f', 'mp4', '-y', str(self.dir / 'a.m4a')], check=True)
        server = Server(dict(v=(self.dir / 'v.mp4').read_bytes(), a=(self.dir / 'a.m4a').read_bytes()), cut=400000)
        out = self.dir / 'out'
        out.mkdir()
        streams = [vkfetch.Remote(server.track(n)) for n in 'va']
        vkfetch.fetch_split(argparse.Namespace(cache_dir=str(self.dir)), streams, out, dict(title='T', channel='C', duration_s=60, chapters=[]))
        kinds = [e['ev'] for e in self.events]
        self.assertIs(self.events[0].get('split'), True)
        self.assertLess(kinds.index('audio_head'), kinds.index('audio_ready'))
        self.assertEqual(kinds[-1], 'done')
        self.assertGreater(len(server.ranges), 4)
        self.assertEqual(vkfetch.base.validate(str(out / 'index.bin'), str(out / 'video.h264')), 1500)
        self.assertEqual(sorted(p.name for p in out.iterdir()), ['audio.head.m4a', 'audio.m4a', 'index.bin', 'meta.json', 'video.h264'])
        for name in ('audio.head.m4a', 'audio.m4a', 'video.h264'):
            done = subprocess.run([ffmpeg, '-nostdin', '-v', 'error', '-i', str(out / name), '-f', 'null', '-'], capture_output=True)
            self.assertEqual((done.returncode, done.stderr), (0, b''), name)

    def test_guest_session_is_kept_and_read_again_when_refused(self):
        guest = object.__new__(webguest.Guest)
        guest.file, guest.config_file = self.dir / 'vk-guest.json', self.dir / 'vk-guest-config.json'
        asked, refuse = [], []
        class Site:
            def _download_webpage(self, url, *args):
                asked.append('script' if url.endswith('.js') else 'home')
                return '(a=0x%x,b="SECRET")' % webguest.CLIENT if url.endswith('.js') else '<script src="https://st.vkvideo.ru/x.js">'
            def _download_json(self, url, *args, **kw):
                asked.append('login')
                if refuse:
                    raise ValueError(refuse.pop())
                return dict(data=dict(access_token='T', expired_at=int(time.time()) + 86000))
        guest.ie = Site()
        self.assertEqual(guest.session()['token'], 'T')
        self.assertEqual(asked, ['home', 'script', 'login'])
        self.assertGreater(guest.session()['until'], time.time() + 80000)
        self.assertEqual(len(asked), 3)
        guest.file.unlink()                       # the token ran out: no scripts again
        guest.session()
        self.assertEqual(asked[3:], ['login'])
        guest.file.unlink()
        refuse.append('old secret')               # VK changed its site
        guest.session()
        self.assertEqual(asked[4:], ['login', 'home', 'script', 'login'])


if __name__ == '__main__':
    unittest.main(verbosity=2)