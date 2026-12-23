"""UE editor Python entry point. Only the ticker calls Unreal APIs."""
import hmac
import json
import math
import os
import queue
import re
import runpy
import socket
import threading
import time
from collections import OrderedDict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path, PureWindowsPath

import unreal

TOKEN = os.environ.pop("TASKFLOW_UE_DAEMON_TOKEN")
if not TOKEN:
    raise RuntimeError("Missing daemon credentials")
BUILD = os.environ.get("TASKFLOW_UE_BUILD_ID")
IDLE = float(os.environ.get("TASKFLOW_UE_IDLE_TIMEOUT_SEC", "600"))
START = last = time.monotonic()
pending = queue.Queue(maxsize=16)
cache = OrderedDict()
operations = {"ping", "inspect_level", "capture_views", "run_named_scenario", "reset_session", "shutdown", "run_automation_tests"}
root = Path(unreal.Paths.convert_relative_path_to_full(unreal.Paths.project_dir())).resolve()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def setup(self):
        super().setup()
        self.connection.settimeout(10)

    def reply(self, code, value):
        data = json.dumps(value).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        if self.path != "/" or not hmac.compare_digest(
                self.headers.get("Authorization", "").encode(), ("Bearer " + TOKEN).encode()):
            return self.reply(401, {"ok": False})
        try:
            size = int(self.headers.get("Content-Length", "-1"))
            if not 0 < size <= 256 * 1024 or self.headers.get("Transfer-Encoding"):
                # Send the rejection before draining unread bytes to avoid a TCP reset on Windows.
                self.reply(413, {"ok": False})
                self.connection.shutdown(socket.SHUT_WR)
                self.connection.settimeout(0.25)
                remaining = min(size, 512 * 1024)
                while remaining > 0:
                    chunk = self.rfile.read(min(8192, remaining))
                    if not chunk:
                        break
                    remaining -= len(chunk)
                return
            msg = json.loads(self.rfile.read(size))
            if not isinstance(msg, dict) or msg.get("op") not in operations:
                raise ValueError()
            if not isinstance(msg.get("requestId"), str) or not 0 < len(msg["requestId"]) <= 128:
                raise ValueError()
            if not isinstance(msg.get("args", {}), dict):
                raise ValueError()
            response = queue.Queue(1)
            pending.put_nowait((msg, response))
        except (ValueError, TypeError, RecursionError):
            return self.reply(400, {"ok": False})
        except queue.Full:
            return self.reply(503, {"ok": False, "dispatched": False})
        result, sent = response.get()
        try:
            self.reply(200, result)
        finally:
            sent.set()


def world():
    return unreal.get_editor_subsystem(unreal.UnrealEditorSubsystem).get_editor_world()


def capture(actors, origin, output):
    folder = (root / output).resolve()
    if not folder.is_relative_to(root / "visual-qa"):
        raise ValueError()
    folder.mkdir(parents=True, exist_ok=True)
    render = unreal.RenderingLibrary
    target = render.create_render_target2d(world(), 960, 540, unreal.TextureRenderTargetFormat.RTF_RGBA8)
    camera = actors.spawn_actor_from_class(unreal.SceneCapture2D, origin, transient=True)
    shots = []
    try:
        comp = camera.capture_component2d
        comp.texture_target = target
        comp.capture_source = unreal.SceneCaptureSource.SCS_FINAL_COLOR_LDR
        focus = origin + unreal.Vector(500, 0, 180)
        for i, offset in enumerate([(-450, 0, 240), (1200, -900, 320),
                                    (-1800, -1800, 2200), (1600, 1200, 750)], 1):
            pos = origin + unreal.Vector(*offset)
            camera.set_actor_location_and_rotation(pos, unreal.MathLibrary.find_look_at_rotation(pos, focus), False, True)
            comp.capture_scene()
            name = f"shot_{i:02}_resident.png"
            (folder / name).unlink(missing_ok=True)
            render.export_render_target(world(), target, str(folder), name)
            if not (folder / name).is_file():
                raise RuntimeError()
            shots.append((folder / name).relative_to(root).as_posix())
    finally:
        actors.destroy_actor(camera)
        render.release_render_target2d(target)
    return shots


def xyz(v):
    return [v.x, v.y, v.z]


def default_map():
    current = world().get_path_name().split(".")[0]
    if current.startswith("/Game/"):
        return None
    candidates = []
    ini = root / "Config/DefaultEngine.ini"
    if ini.is_file():
        text = ini.read_text(encoding="utf-8", errors="ignore")
        for key in ("EditorStartupMap", "GameDefaultMap"):
            match = re.search(rf"^\s*{key}\s*=\s*(/Game/[\w/]+)", text, re.M)
            if match:
                candidates.append(match.group(1))
    lib = unreal.EditorAssetLibrary
    for candidate in (*candidates, "/Game/ThirdPerson/Lvl_ThirdPerson", "/Game/VehicleTemplate/Maps/Lvl_VehicleBasic"):
        if lib.does_asset_exist(candidate):
            return candidate
    for item in lib.list_assets("/Game/Maps", recursive=True) or []:
        pkg = item.split(".")[0]
        if not pkg.endswith("_BuiltData") and lib.does_asset_exist(pkg):
            return pkg
    return None


def execute(op, args):
    if op == "ping":
        return dict(ok=True, pid=os.getpid(), world=world().get_name(),
                    uptimeSec=time.monotonic() - START, buildId=BUILD)
    if op == "shutdown":
        return {"ok": True}
    if op == "run_named_scenario":
        if args.get("name") != "run_ue_verification":
            raise ValueError()
        script = root / "Scripts/ue_verify_and_capture.py"
        if not script.resolve().is_relative_to(root):
            raise ValueError()
        return {"ok": True, "result": runpy.run_path(str(script))["run_ue_verification"]()}
    asset = args.get("mapPath")
    if op == "reset_session":
        asset = asset or world().get_path_name().split(".")[0]
    elif op in ("inspect_level", "capture_views") and not asset:
        asset = default_map()
    if asset:
        if not re.fullmatch(r"/Game/[\w/]+(?:\.\w+)?", asset):
            raise ValueError()
        if not unreal.get_editor_subsystem(unreal.LevelEditorSubsystem).load_level(asset):
            raise RuntimeError()
    actors = unreal.get_editor_subsystem(unreal.EditorActorSubsystem)
    if op == "reset_session":
        actors.set_selected_level_actors([])
        return {"ok": True}
    items = actors.get_all_level_actors()
    starts = [a for a in items if isinstance(a, unreal.PlayerStart)]
    volumes = [a for a in items if isinstance(a, unreal.PostProcessVolume)]
    bounds = [xyz(v) for v in unreal.GameplayStatics.get_actor_array_bounds(items, False)]
    result = dict(ok=True, actorCount=len(items), bounds=bounds, playerStartCount=len(starts),
                  postProcessVolumeCount=len(volumes), mapPath=world().get_path_name().split(".")[0])
    if op == "capture_views":
        origin = starts[0].get_actor_location() if starts else unreal.Vector(0, 0, 0)
        result["shots"] = capture(actors, origin, args.get("outputDir", "visual-qa"))
    return result


stopping = None
active_job = None


def report_file(name):
    parts = PureWindowsPath(name)
    if parts.anchor or ".." in parts.parts or ":" in name:
        raise ValueError()
    candidate = root.joinpath(*parts.parts)
    file = candidate.resolve()
    if file != candidate:
        raise ValueError()
    if not any(file != root / base and file.is_relative_to(root / base)
               for base in ("Saved", "visual-qa")):
        raise ValueError()
    return file


def start_automation(args, rid, response):
    test_filter = args.get("filter")
    if not isinstance(test_filter, str) or not re.fullmatch(r"[A-Za-z0-9_.*+-]{1,128}", test_filter):
        raise ValueError()
    timeout = args.get("timeoutSec", 240)
    if type(timeout) not in (float, int) or not math.isfinite(timeout):
        raise ValueError()
    file = report_file(args["reportPath"]) if args.get("reportPath") is not None else None
    if args.get("mapPath") is not None:
        asset = args["mapPath"]
        if not isinstance(asset, str) or not re.fullmatch(r"/Game/[\w/]+(?:\.\w+)?", asset):
            raise ValueError()
        if not unreal.get_editor_subsystem(unreal.LevelEditorSubsystem).load_level(asset):
            raise RuntimeError()
    if file and args.get("clearReport") is True:
        file.unlink(missing_ok=True)
    job = dict(rid=rid, response=response, filter=test_filter, timeout=max(10, min(timeout, 420)),
               file=file, name=args.get("reportPath"), saw_running=False,
               start=time.monotonic(), wall=time.time())
    unreal.SystemLibrary.execute_console_command(world(), f"Automation RunTests {test_filter}")
    return job


def fresh_report(job):
    try:
        file = report_file(job["name"])
        return file == job["file"] and file.is_file() and file.stat().st_mtime >= job["wall"]
    except (OSError, ValueError, RuntimeError):
        return False


def poll_automation(job):
    elapsed = time.monotonic() - job["start"]
    result = dict(filter=job["filter"], durationMs=int(elapsed * 1000))
    if elapsed >= job["timeout"]:
        return dict(result, ok=False, error="automation_timeout")
    if unreal.AutomationLibrary.are_automated_tests_running():
        job["saw_running"] = True
        return None
    if not job["saw_running"] and elapsed < 8:
        if elapsed < 2 or not job["file"] or not fresh_report(job):
            return None
    if job["file"]:
        result["reportPath"] = job["name"]
        try:
            if not fresh_report(job):
                raise ValueError()
            result["report"] = json.loads(job["file"].read_text(encoding="utf-8-sig"))
            json.dumps(result, allow_nan=False)
        except (OSError, ValueError, RecursionError):
            result.pop("report", None)
            return dict(result, ok=False, error="missing_report")
    return dict(result, ok=True)


def finish(rid, response, result):
    cache[rid] = result
    if len(cache) > 64:
        cache.popitem(last=False)
    response.put_nowait((result, stopping or threading.Event()))


def tick(delta_seconds):
    global last, stopping, active_job
    if active_job is not None:
        last = time.monotonic()
        try:
            result = poll_automation(active_job)
        except Exception:
            result = {"ok": False, "error": "operation_failed"}
        if result is not None:
            finish(active_job["rid"], active_job["response"], result)
            active_job = None
        return True
    if stopping is None:
        try:
            msg, response = pending.get_nowait()
        except queue.Empty:
            if time.monotonic() - last < IDLE:
                return True
        else:
            rid = msg["requestId"]
            if rid in cache:
                result = cache[rid]
            else:
                try:
                    if msg["op"] == "run_automation_tests":
                        active_job = start_automation(msg.get("args", {}), rid, response)
                        last = time.monotonic()
                        return True
                    result = execute(msg["op"], msg.get("args", {}))
                    json.dumps(result, allow_nan=False)
                except Exception:
                    result = {"ok": False, "error": "operation_failed"}
                if msg["op"] == "shutdown":
                    stopping = threading.Event()
            finish(rid, response, result)
            last = time.monotonic()
            return True
    elif not stopping.is_set() and time.monotonic() - last < 2:
        return True
    unreal.unregister_ticker_callback(handle)
    server.shutdown()
    server.server_close()
    unreal.EditorPythonScripting.set_keep_python_script_alive(False)
    unreal.SystemLibrary.quit_editor()
    return False


server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
unreal.EditorPythonScripting.set_keep_python_script_alive(True)
handle = unreal.register_ticker_callback(tick, 0.0)
threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True).start()
print(json.dumps(dict(ready=True, port=server.server_port, pid=os.getpid())), flush=True)
