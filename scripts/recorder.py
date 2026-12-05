import argparse
import collections
import csv
import datetime as dt
import json
import os
import queue
import re
import secrets
import shutil
import signal
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit

from chrome_pipe import Browser

HERE = Path(__file__).resolve().parent
PLATFORMS = {
    "dy": {"name": "抖音", "domains": ["douyin.com"], "home": "https://live.douyin.com/"},
    "ks": {"name": "快手", "domains": ["kuaishou.com", "gifshow.com"], "home": "https://live.kuaishou.com/"}
}
DATA_DOMAINS = {"dy": ["jinritemai.com", "douyinec.com"], "ks": ["kwaixiaodian.com"]}
WORLD = "org.changji.visible-room"
KEYS = ("online", "likes", "views")
CHINESE = ("在线人数", "点赞", "累计观看")
MAX_CHUNK = 64 * 1024 * 1024


def clock_ms():
    return round(time.time() * 1000)


def iso(ms):
    return dt.datetime.fromtimestamp(ms / 1000).astimezone().isoformat(timespec="milliseconds")


def number(text):
    if not text:
        return None
    match = re.fullmatch(r"([\d,.]+)\s*(万|亿|[kKwW])?\+?", text.strip())
    if not match:
        return None
    factor = {"万":10000, "亿":100000000, "k":1000, "w":10000}.get((match[2] or "").lower(), 1)
    try:
        return round(float(match[1].replace(",", "")) * factor)
    except ValueError:
        return None


def metadata(folder, data):
    temp = folder / "场次.json.tmp"
    temp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    temp.replace(folder / "场次.json")


class Session:
    def __init__(self, root, room, start, extension):
        self.start = int(start)
        self.cutoff = None
        self.folder = root / (PLATFORMS[room.code]["name"] + "_" +
                              dt.datetime.fromtimestamp(start / 1000).strftime("%Y-%m-%d_%H-%M-%S") + "_" + secrets.token_hex(2))
        self.folder.mkdir()
        self.video_name = "直播录像." + extension
        self.video = (self.folder / self.video_name).open("xb", buffering=0)
        self.chat = (self.folder / "弹幕.jsonl").open("w", encoding="utf-8", buffering=1)
        self.stats = (self.folder / "直播数据.csv").open("w", encoding="utf-8-sig", newline="", buffering=1)
        self.csv = csv.writer(self.stats)
        self.csv.writerow(["视频时间_ms", "本地时间", *CHINESE, *[s + "_页面原文" for s in CHINESE]])
        self.seq = self.bytes = self.count = self.samples = 0
        self.info = {"format":"changji/1", "平台":PLATFORMS[room.code]["name"], "直播间":room.url,
                     "标题":room.title, "开始时间":iso(self.start), "开始时间_unix_ms":self.start,
                     "视频文件":self.video_name, "状态":"录制中",
                     "时间说明":"视频时间_ms 从本场开始录制算起。弹幕时间为本机看到消息的时间。",
                     "数据说明":"空白表示页面未显示或尚未识别。万、亿及带加号的数值按页面精度换算，原文另列。"}
        if room.data_page and room.data_page.ready:
            self.info["补充数据页"] = room.data_page.url.split("?")[0]
        metadata(self.folder, self.info)

    def event(self, e, initial=False):
        ms = self.start if initial else int(e["time"])
        if ms < self.start or (self.cutoff is not None and ms > self.cutoff):
            return
        if e["type"] == "chat":
            line = {"视频时间_ms":ms-self.start, "本地时间":iso(ms), "昵称":e["author"], "弹幕":e["text"]}
            self.chat.write(json.dumps(line, ensure_ascii=False) + "\n")
            self.count += 1
        elif e["type"] == "metrics":
            raw = [e["values"].get(k) for k in KEYS]
            self.csv.writerow([ms-self.start, iso(ms), *map(number, raw), *raw])
            self.samples += 1

    def chunk(self, seq, body):
        if seq < self.seq:
            return
        if seq != self.seq:
            raise ValueError("录像片段顺序异常，请停止并检查本场文件。")
        offset = self.video.tell()
        try:
            self.video.write(body)
        except OSError:
            self.video.truncate(offset)
            self.video.seek(offset)
            raise
        self.seq += 1
        self.bytes += len(body)

    def finish(self, end, status):
        for f in (self.chat, self.stats, self.video):
            f.close()
        if not self.bytes:
            status = "未取得视频"
        self.info.update({"结束时间":iso(end), "时长_ms":max(0, int(end)-self.start),
                          "弹幕条数":self.count, "指标采样数":self.samples, "视频字节数":self.bytes, "状态":status})
        metadata(self.folder, self.info)


class Room:
    def __init__(self, code):
        self.code = code
        self.target = self.session = self.url = self.title = self.handle = ""
        self.context = None
        self.ready = self.chat_matched = self.playing = False
        self.values = dict.fromkeys(KEYS)
        self.latest = collections.deque(maxlen=40)
        self.buffer = collections.deque(maxlen=4096)
        self.recording = None
        self.last_folder = ""
        self.error = ""
        self.feedback = ""
        self.opening = False
        self.data_page = None
        self.sample_time = 0
        self.metrics_only = False
        self.muted = False

    def merged_values(self):
        page = self.data_page
        if page and page.ready and clock_ms() - page.sample_time < 15000:
            return {k:page.values.get(k) or self.values.get(k) for k in KEYS}
        return self.values

    def state(self):
        active = self.recording
        return {"ready":self.ready, "opened":bool(self.target), "url":self.url, "title":self.title,
                "handle":self.handle, "playing":self.playing, "muted":self.muted, "values":self.merged_values(),
                "dataPage":bool(self.data_page and self.data_page.target),
                "dataReady":bool(self.data_page and self.data_page.ready), "chatMatched":self.chat_matched,
                "latest":list(self.latest), "start":active.start if active else None,
                "bytes":active.bytes if active else 0, "count":active.count if active else 0,
                "lastFolder":self.last_folder, "error":self.error, "feedback":self.feedback}


class Desk:
    def __init__(self, output):
        self.output = output
        output.mkdir(parents=True, exist_ok=True)
        self.token = secrets.token_urlsafe(32)
        self.rooms = {k:Room(k) for k in PLATFORMS}
        self.lock = threading.RLock()
        self.events = queue.Queue()
        self.done = threading.Event()
        self.dashboard = ""
        self.adopting = set()
        self.browser = None
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.server.desk = self
        self.origin = "http://127.0.0.1:" + str(self.server.server_port)
        self.collector = (HERE / "collector.js").read_text()
        # A recording interrupted before its final manifest was written remains available.
        for f in output.glob("*/场次.json"):
            try:
                info = json.loads(f.read_text())
                if info.get("format") == "changji/1" and info.get("状态") == "录制中":
                    info["状态"] = "上次中断 · 已保留写入的片段"
                    metadata(f.parent, info)
            except (ValueError, OSError):
                continue

    def launch(self, profile, extra=()):
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.browser = Browser(profile, self.origin + "/#" + self.token, self.events.put, extra)
        self.browser.call("Target.setDiscoverTargets", {"discover":True})
        threading.Thread(target=self._events, daemon=True).start()

    def _events(self):
        while not self.done.is_set():
            e = self.events.get()
            try:
                with self.lock:
                    self.event(e)
            except (ValueError, TypeError, RuntimeError, KeyError, OSError) as err:
                print("录制台事件", type(err).__name__, str(err)[:140], file=sys.stderr, flush=True)

    def event(self, e):
        method = e.get("method")
        p = e.get("params", {})
        if method == "Browser.disconnected":
            self.done.set()
            return
        if method in ("Target.targetCreated", "Target.targetInfoChanged"):
            info = p["targetInfo"]
            if info["type"] == "page" and info["url"].split("#")[0] == self.origin + "/":
                self.dashboard = info["targetId"]
            else:
                self.check_room_popup(info)
            return
        if method == "Target.targetDestroyed":
            if p["targetId"] == self.dashboard:
                self.done.set()
            for r in self.rooms.values():
                if r.data_page and p["targetId"] == r.data_page.target:
                    r.data_page = None
                if p["targetId"] == r.target:
                    r.target = r.session = ""
                    r.ready = False
                    r.error = "直播间已关闭。"
            return
        surfaces = [page for room in self.rooms.values() for page in (room, room.data_page) if page]
        r = next((r for r in surfaces if r.session and r.session == e.get("sessionId")), None)
        if not r:
            return
        if method == "Runtime.executionContextCreated":
            c = p["context"]
            if c.get("name") == WORLD and c.get("auxData",{}).get("frameId") == r.target:
                r.context = c["id"]
        elif method == "Page.frameNavigated" and p.get("frame", {}).get("id") == r.target:
            frame = p["frame"]
            if frame.get("unreachableUrl"):
                r.error = "直播页未能载入，请在直播间窗口检查网络后刷新。"
            elif frame.get("url", "").startswith(("https://","http://")):
                host = urlsplit(frame["url"]).hostname or ""
                domains = PLATFORMS[r.code]["domains"]
                if not any(host == d or host.endswith("." + d) for d in domains):
                    r.error = "此页面位于平台外。请在直播间窗口返回直播页。"
        elif method == "Runtime.executionContextsCleared":
            r.context = None
            r.ready = r.chat_matched = r.playing = False
            r.feedback = ""
            r.buffer.clear()
            r.latest.clear()
            r.values = dict.fromkeys(KEYS)
        elif method == "Runtime.bindingCalled" and p["name"] == "changjiEvent" and p["executionContextId"] == r.context:
            msg = json.loads(p["payload"])
            kind = msg.get("type")
            if kind == "ready":
                r.ready = True
                r.error = ""
                r.url, r.title = msg["url"], msg["title"]
            elif kind in ("metrics", "chat"):
                if kind == "metrics":
                    r.values = msg["values"]
                    r.sample_time = msg["time"]
                    if r.metrics_only:
                        return
                    msg = dict(msg, values=r.merged_values())
                    r.playing = msg.get("playing",False)
                    r.muted = msg.get("muted",False)
                    r.feedback = msg.get("feedback","")
                    r.chat_matched = msg["chatMatched"]
                    r.title = msg["title"]
                else:
                    r.latest.append(msg)
                    r.chat_matched = True
                r.buffer.append(msg)
                if r.recording:
                    try:
                        r.recording.event(msg)
                    except OSError:
                        r.error = "写入数据失败，请检查剩余磁盘空间并停止录制。"
            elif kind == "picked" and self.dashboard:
                threading.Thread(target=self.focus, daemon=True).start()

    def check_room_popup(self, info):
        if info["type"] != "page" or info["targetId"] in self.adopting:
            return
        url = urlsplit(info.get("url", ""))
        direct = (url.hostname == "live.douyin.com" and re.match(r"^/\d+", url.path)) or (
            url.hostname == "live.kuaishou.com" and url.path.startswith("/u/"))
        if not direct:
            return
        parent = next((r for r in self.rooms.values() if r.target and r.target == info.get("openerId")), None)
        if not parent or parent.recording or parent.opening:
            return
        self.adopting.add(info["targetId"])
        threading.Thread(target=self.adopt_popup, args=(parent, info), daemon=True).start()

    def attach_collector(self, room, existing=False):
        script = self.collector.replace("__ROOM_CONFIG__", json.dumps({
            "origin": self.origin, "platform": room.code,
            "domains": PLATFORMS[room.code]["domains"] + (DATA_DOMAINS[room.code] if room.metrics_only else []),
            "metricsOnly":room.metrics_only, "handle": room.handle}))
        for method, params in [
            ("Page.enable", {}), ("Runtime.enable", {}),
            ("Runtime.addBinding", {"name":"changjiEvent", "executionContextName":WORLD}),
            ("Page.addScriptToEvaluateOnNewDocument", {"source":script, "worldName":WORLD, "runImmediately":existing})]:
            self.browser.call(method, params, room.session)

    def adopt_popup(self, parent, info):
        target = info["targetId"]
        try:
            sid = self.browser.call("Target.attachToTarget", {"targetId":target,"flatten":True})["sessionId"]
            room = Room(parent.code)
            room.target, room.session, room.url, room.handle = target, sid, info["url"], secrets.token_hex(12)
            with self.lock:
                if self.rooms[parent.code] is not parent or parent.recording or parent.opening:
                    self.browser.call("Target.detachFromTarget", {"sessionId":sid})
                    return
                self.rooms[parent.code] = room
            self.attach_collector(room, existing=True)
        except (RuntimeError, OSError):
            with self.lock:
                if self.rooms[parent.code].target == target:
                    self.rooms[parent.code] = parent
        finally:
            with self.lock:
                self.adopting.discard(target)

    def focus(self):
        if self.browser and self.dashboard:
            try:
                self.browser.call("Target.activateTarget", {"targetId":self.dashboard})
            except RuntimeError:
                pass

    def open_room(self, code, entered):
        conf = PLATFORMS[code]
        matched = re.search(r'https?://[^\s<>"，。]+', entered.strip())
        url = matched[0] if matched else conf["home"] if not entered.strip() else ""
        parts = urlsplit(url)
        host = parts.hostname or ""
        if parts.scheme not in ("http", "https") or parts.username or parts.password or not any(
                host == d or host.endswith("." + d) for d in conf["domains"]):
            raise ValueError("请粘贴" + conf["name"] + "直播间链接，可直接粘贴平台的分享文字。")
        with self.lock:
            old = self.rooms[code]
            if old.recording or old.opening:
                raise ValueError("请先结束当前操作。")
            old.opening = True
        target = None
        try:
            target = self.browser.call("Target.createTarget", {"url":"about:blank","newWindow":True})["targetId"]
            sid = self.browser.call("Target.attachToTarget", {"targetId":target,"flatten":True})["sessionId"]
            r = Room(code)
            r.target, r.session, r.url, r.handle = target, sid, url, secrets.token_hex(12)
            with self.lock:
                self.rooms[code] = r
                r.opening = True
            self.attach_collector(r)
            self.browser.call("Page.navigate", {"url":url}, sid, timeout=30)
            if old.data_page and old.data_page.target:
                try:
                    self.browser.call("Target.closeTarget", {"targetId":old.data_page.target})
                except RuntimeError:
                    pass
            if old.target:
                try:
                    self.browser.call("Target.closeTarget", {"targetId":old.target})
                except RuntimeError:
                    pass
        except Exception:
            with self.lock:
                self.rooms[code] = old
            if target:
                try:
                    self.browser.call("Target.closeTarget", {"targetId":target})
                except RuntimeError:
                    pass
            raise
        finally:
            with self.lock:
                old.opening = self.rooms[code].opening = False

    def data_source(self, code, entered):
        url = entered.strip()
        domain = urlsplit(url)
        allowed = PLATFORMS[code]["domains"] + DATA_DOMAINS[code]
        if domain.scheme != "https" or not any(domain.hostname == d or (domain.hostname or "").endswith("." + d) for d in allowed):
            raise ValueError("请输入对应平台主播中心或电商后台的数据页 HTTPS 链接。")
        with self.lock:
            room = self.rooms[code]
            if not room.target:
                raise ValueError("请先打开本场直播间。")
            if room.data_page:
                raise ValueError("请先断开已连接的数据页。")
            page = Room(code)
            page.metrics_only = True
            page.url = url
            room.data_page = page
        try:
            page.target = self.browser.call("Target.createTarget", {"url":"about:blank","newWindow":True})["targetId"]
            page.session = self.browser.call("Target.attachToTarget", {"targetId":page.target,"flatten":True})["sessionId"]
            self.attach_collector(page)
            self.browser.call("Page.navigate", {"url":url}, page.session, timeout=30)
        except Exception:
            with self.lock:
                if room.data_page is page:
                    room.data_page = None
            if page.target:
                self.browser.call("Target.closeTarget", {"targetId":page.target})
            raise

    def action(self, route, body):
        if route == "state":
            with self.lock:
                return {"rooms":{k:r.state() for k,r in self.rooms.items()}, "output":str(self.output)}
        if route == "history":
            rows = []
            for f in sorted(self.output.glob("*/场次.json"), key=lambda p:p.parent.stat().st_mtime, reverse=True):
                try:
                    m = json.loads(f.read_text())
                    if m.get("format") == "changji/1":
                        rows.append({"folder":f.parent.name, "info":m})
                except (OSError, ValueError):
                    continue
            return {"rows":rows[:100]}
        if route == "reveal":
            name = body.get("folder","")
            path = self.output / name
            if (name and path.resolve().parent != self.output.resolve()) or not path.is_dir():
                raise ValueError("录制文件夹不存在。")
            subprocess.Popen(["/usr/bin/open", str(path)])
            return {}
        code = body.get("platform")
        if code not in self.rooms:
            raise ValueError("请选择直播平台。")
        if route == "open":
            self.open_room(code, body.get("url",""))
            return {}
        if route == "data":
            self.data_source(code, body.get("url",""))
            return {}
        with self.lock:
            r = self.rooms[code]
            if route == "drop-data" and r.data_page:
                page = r.data_page
                r.data_page = None
                if page.target:
                    self.browser.call("Target.closeTarget", {"targetId":page.target})
            elif route == "show-data" and r.data_page:
                self.browser.call("Target.activateTarget", {"targetId":r.data_page.target})
            elif route == "focus" and r.target:
                self.browser.call("Target.activateTarget", {"targetId":r.target})
            elif route == "pick" and r.ready and r.context and body.get("key") in (*KEYS, "chat"):
                if body["key"] != "chat" and r.data_page and r.data_page.ready:
                    r = r.data_page
                self.browser.call("Target.activateTarget", {"targetId":r.target})
                result = self.browser.call("Runtime.evaluate", {"expression":"globalThis.__changji.pick(" +
                    json.dumps(body["key"]) + ")", "contextId":r.context}, r.session)
                if "exceptionDetails" in result:
                    raise ValueError("页面已更新，请重新选择。")
            elif route == "start":
                if r.feedback:
                    raise ValueError("直播间提示「" + r.feedback + "」，请确认直播已恢复播放。")
                if not r.ready or body.get("handle") != r.handle or r.recording or r.opening:
                    raise ValueError("直播间尚未就绪或已有录制正在进行。")
                if shutil.disk_usage(self.output).free < 100 * 1024**2:
                    raise ValueError("磁盘可用空间不足 100 MB。")
                start = int(body["start"])
                if abs(start-clock_ms()) > 60000 or body["ext"] not in ("mp4","webm"):
                    raise ValueError("录制起点无效，请重试。")
                s = Session(self.output, r, start, body["ext"])
                r.recording = s
                r.last_folder = s.folder.name
                latest = next((e for e in reversed(r.buffer) if e["type"]=="metrics" and e["time"] <= start), None)
                if latest and start - latest["time"] < 12000:
                    s.event(latest, initial=True)
                for e in r.buffer:
                    if e["time"] >= start:
                        s.event(e)
                return {"folder":s.folder.name}
            elif route == "cut" and r.recording and body.get("folder") == r.recording.folder.name:
                r.recording.cutoff = int(body["end"])
            elif route == "stop" and r.recording and body.get("folder") == r.recording.folder.name:
                status = "已保存" if body.get("complete") else "中断 · 已保留写入的片段"
                s = r.recording
                s.finish(int(body["end"]), status)
                r.recording = None
                return {"folder":s.folder.name}
            else:
                raise ValueError("请先打开对应平台的直播间。")
        return {}

    def shutdown(self):
        self.done.set()
        with self.lock:
            for r in self.rooms.values():
                if r.recording:
                    r.recording.finish(clock_ms(), "中断 · 已保留写入的片段")
                    r.recording = None
        if self.browser:
            self.browser.stop()
        self.server.shutdown()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def respond(self, code, content, mime):
        self.send_response(code)
        self.send_header("Content-Type", mime)
        self.send_header("Cache-Control","no-store")
        self.send_header("X-Content-Type-Options","nosniff")
        self.send_header("Referrer-Policy","no-referrer")
        self.send_header("Content-Security-Policy","default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'")
        self.send_header("Content-Length",str(len(content)))
        self.end_headers()
        self.wfile.write(content)

    def do_GET(self):
        files = {"/":("index.html","text/html; charset=utf-8"), "/desk.js":("desk.js","text/javascript; charset=utf-8"),
                 "/style.css":("style.css","text/css; charset=utf-8"), "/mark.png":("mark.png","image/png")}
        if self.path not in files:
            self.send_error(404)
            return
        name,mime = files[self.path]
        self.respond(200,(HERE/name).read_bytes(),mime)

    def do_POST(self):
        desk = self.server.desk
        if self.headers.get("Host") != urlsplit(desk.origin).netloc or self.headers.get("Origin") != desk.origin or not secrets.compare_digest(self.headers.get("X-Desk-Key",""), desk.token):
            self.send_error(403)
            return
        try:
            length = int(self.headers.get("Content-Length","0"))
            if not (0 <= length <= (MAX_CHUNK if self.path == "/api/chunk" else 32768)):
                raise ValueError("录像片段过大或请求无效。")
            body = self.rfile.read(length)
            if len(body) != length:
                raise ValueError("录像片段传输中断。")
            if self.path == "/api/chunk":
                with desk.lock:
                    r = desk.rooms[self.headers["X-Platform"]]
                    s = r.recording
                    if not s or s.folder.name != unquote(self.headers.get("X-Folder","")):
                        raise ValueError("本场录制已结束。")
                    s.chunk(int(self.headers["X-Sequence"]),body)
                result = {}
            elif self.path.startswith("/api/"):
                result = desk.action(self.path[5:], json.loads(body or b"{}"))
            else:
                raise ValueError("未知操作。")
            self.respond(200, json.dumps(result, ensure_ascii=False).encode(), "application/json; charset=utf-8")
        except (ValueError, KeyError, TypeError, RuntimeError, OSError) as error:
            self.respond(400, json.dumps({"error":str(error)},ensure_ascii=False).encode(), "application/json; charset=utf-8")


def main():
    parser = argparse.ArgumentParser(description="场记直播录制台")
    parser.add_argument("--output", type=Path, default=HERE.parent / "录制结果",
                        help="场次文件保存目录")
    args = parser.parse_args()
    output = args.output.expanduser().resolve()
    support = Path.home() / "Library/Application Support/ChangjiRecorder"
    support.mkdir(parents=True, exist_ok=True)
    import fcntl
    guard = (support / "工作台.lock").open("w")
    try:
        fcntl.flock(guard, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        raise RuntimeError("录制台已在运行，请切换到「场记」窗口。")
    desk = Desk(output)
    signal.signal(signal.SIGTERM, lambda *_:desk.done.set())
    signal.signal(signal.SIGUSR1, lambda *_:threading.Thread(target=desk.focus, daemon=True).start())
    try:
        desk.launch(support / "直播浏览器")
        desk.done.wait()
    finally:
        desk.shutdown()


if __name__ == "__main__":
    main()
