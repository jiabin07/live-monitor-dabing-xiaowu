"""Chrome DevTools transport over inherited pipes in a dedicated recording profile."""
import itertools
import json
import os
import queue
import signal
import threading
from pathlib import Path

CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"


class Browser:
    def __init__(self, profile, url, on_event, extra=()):
        if not Path(CHROME).exists():
            raise RuntimeError("请先安装 Google Chrome，再打开录制台。")
        profile.mkdir(parents=True, exist_ok=True)
        # Duplicate the child endpoints to high descriptors before remapping to 3 / 4.
        import fcntl
        child_read, self.writer = os.pipe()
        self.reader, child_write = os.pipe()
        source = fcntl.fcntl(child_read, fcntl.F_DUPFD_CLOEXEC, 10)
        sink = fcntl.fcntl(child_write, fcntl.F_DUPFD_CLOEXEC, 10)
        actions = [(os.POSIX_SPAWN_DUP2, source, 3), (os.POSIX_SPAWN_DUP2, sink, 4)]
        args = [CHROME, "--user-data-dir=" + str(profile), "--remote-debugging-pipe",
                "--no-first-run", "--no-default-browser-check", "--disable-background-mode",
                "--disable-background-timer-throttling", "--disable-renderer-backgrounding",
                "--window-size=1190,840", "--lang=zh-CN", *extra, "--app=" + url]
        try:
            self.pid = os.posix_spawn(CHROME, args, os.environ.copy(), file_actions=actions)
        finally:
            for fd in (child_read, child_write, source, sink):
                os.close(fd)
        self.pending = {}
        self.lock = threading.Lock()
        self.sequence = itertools.count(1)
        self.closed = False
        self.on_event = on_event
        threading.Thread(target=self._read, daemon=True).start()

    def call(self, method, params=None, session=None, timeout=12):
        result = queue.Queue(1)
        with self.lock:
            if self.closed:
                raise RuntimeError("录制专用 Chrome 窗口已关闭，请重新打开录制台。")
            ident = next(self.sequence)
            data = dict(id=ident, method=method, params=params or {})
            if session:
                data["sessionId"] = session
            self.pending[ident] = result
            buffer = memoryview(json.dumps(data, ensure_ascii=False).encode() + b"\0")
            while buffer:
                buffer = buffer[os.write(self.writer, buffer):]
        try:
            message = result.get(timeout=timeout)
        except queue.Empty:
            raise RuntimeError("Chrome 响应超时，请重试。")
        finally:
            with self.lock:
                self.pending.pop(ident, None)
        if "error" in message:
            raise RuntimeError(message["error"]["message"])
        return message.get("result", {})

    def _read(self):
        buffer = bytearray()
        try:
            while True:
                part = os.read(self.reader, 65536)
                if not part:
                    break
                packets = (buffer + part).split(b"\0")
                buffer = packets.pop()
                for packet in packets:
                    data = json.loads(packet)
                    if "id" in data:
                        with self.lock:
                            item = self.pending.get(data["id"])
                        if item:
                            item.put_nowait(data)
                    else:
                        self.on_event(data)
        except (OSError, ValueError):
            pass
        finally:
            with self.lock:
                self.closed = True
                for item in self.pending.values():
                    if item.empty():
                        item.put_nowait({"error": {"message": "录制专用 Chrome 窗口已关闭。"}})
            self.on_event({"method": "Browser.disconnected"})

    def stop(self):
        if not self.closed:
            try:
                self.call("Browser.close", timeout=2)
            except (RuntimeError, OSError):
                try:
                    os.kill(self.pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
