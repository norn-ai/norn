"""Run one Herdr update outside the client and its pane."""

from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shlex
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import time
from typing import NamedTuple

MAC = sys.platform == "darwin"


class Unknown(RuntimeError):
    """The owner could not be confirmed. Do not issue another handoff."""


class Rejected(RuntimeError):
    """The server explicitly refused a request."""


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def write_json(path, value):
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(value, ensure_ascii=False))
    temporary.replace(path)


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


class Build(NamedTuple):
    path: Path
    sha: str

    def check(self):
        require(digest(self.path) == self.sha, f"{self.path.name} 摘要不符")


def peer(conn):
    if MAC:
        # Darwin LOCAL_PEERPID is 2 at SOL_LOCAL.
        pid, = struct.unpack("i", conn.getsockopt(0, 2, 4))
    else:
        pid, uid, _ = struct.unpack("3i", conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
        require(uid == os.getuid(), "服务用户不符")
    require(pid > 1, "服务 PID 异常")
    return pid


def image(pid):
    # After an atomic replace, the path already points to the next image.
    if not MAC:
        return digest(Path(f"/proc/{pid}/exe"))
    output = subprocess.check_output(["lsof", "-a", "-p", str(pid), "-d", "txt", "-Fi"],
                                     text=True, timeout=10)
    return next(int(line[1:]) for line in output.splitlines() if line.startswith("i"))


def identity(path):
    return path.stat().st_ino if MAC else digest(path)


def started(pid):
    if not MAC:
        return Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[19]
    stamp = subprocess.check_output(
        ["ps", "-o", "lstart=", "-p", str(pid)], env=dict(os.environ, LC_ALL="C", TZ="UTC"),
        text=True, timeout=10).strip()
    require(stamp, f"无法确定进程 {pid} 的启动时间")
    return stamp


def cgroup(pid):
    if MAC:
        return None
    # On hybrid hosts the unified entry can be "/" even for a delegated systemd scope.
    groups = {}
    for line in Path(f"/proc/{pid}/cgroup").read_text().splitlines():
        _, controller, group = line.split(":", 2)
        groups[controller] = group
    group = groups.get("name=systemd") or groups.get("")
    require(group, f"无法确定进程 {pid} 的 cgroup")
    return group


def check_launchd(pid):
    # PPID 1 also covers orphaned processes. Only the first column in services
    # names a job's main PID. launchd can restart that job when the PID exits.
    for domain in ("system", f"user/{os.getuid()}", f"gui/{os.getuid()}"):
        error = f"无法核实 launchd 的 {domain} 服务列表，拒绝交接"
        try:
            output = subprocess.check_output(["launchctl", "print", domain], text=True, timeout=10)
        except (OSError, subprocess.SubprocessError, UnicodeError) as cause:
            raise RuntimeError(f"{error}（{cause}）") from cause
        lines = [line.strip() for line in output.splitlines()]
        require(lines.count("services = {") == 1, error)
        for line in lines[lines.index("services = {") + 1:]:
            if line == "}":
                break
            fields = line.split(maxsplit=2)
            require(len(fields) == 3 and fields[0].isdigit(), error)
            require(int(fields[0]) != pid, f"Herdr 是 launchd 任务 {domain}/{fields[2]} 的主进程，拒绝交接")
        else:
            raise RuntimeError(error)


def wrapper(path, binary, parent, group):
    # Herdr starts its successor itself. A delegated server may import only in its own scope.
    path.write_text(f"""#!/bin/bash
set -eu
test "$PPID" = {parent}
test "$#" = 4
test "$1" = server
test "$2" = --handoff-import
for p in "$$" "$PPID"; do
  awk -F: -v group={shlex.quote(group)} '
    $2=="name=systemd" {{systemd=$3}}
    $2=="" {{unified=$3}}
    END {{exit ((systemd ? systemd : unified) != group)}}
  ' "/proc/$p/cgroup"
done
exec {shlex.quote(str(binary))} "$@"
""")
    path.chmod(0o700)
    return path


class Session:
    def __init__(self, binary, name, config):
        self.bin = binary
        self.name = name
        self.config = config / "herdr"
        root = self.config if name == "default" else self.config / "sessions" / name
        self.socket = str(root / "herdr.sock")

    def pid(self):
        with socket.socket(socket.AF_UNIX) as conn:
            conn.settimeout(10)
            conn.connect(self.socket)
            return peer(conn)

    def ask(self, pid, method, **params):
        with socket.socket(socket.AF_UNIX) as conn:
            conn.settimeout(120 if method == "server.live_handoff" else 10)
            conn.connect(self.socket)
            require(peer(conn) == pid, "会话所属服务变动")
            request = dict(id="update", method=method, params=params)
            conn.sendall((json.dumps(request) + "\n").encode())
            with conn.makefile("rb") as stream:
                reply = json.loads(stream.readline())
        require(reply.get("id") == "update", f"{method} 回答不符")
        if "error" in reply:
            raise Rejected(f"{method} 失败：{reply['error']['message']}")
        return reply["result"]

    def scope(self, pid):
        if MAC:
            check_launchd(pid)
            return None
        group = cgroup(pid)
        path = Path(group)
        unit = path.name
        require(not unit.endswith(".service"), f"Herdr 位于 {unit}，主进程退出可能清除整个 cgroup，拒绝交接")
        require(unit.endswith(".scope"), f"无法确认 Herdr 位于安全的 scope，拒绝交接（{group}）")
        # A login scope belongs to the system manager and can outlive the login.
        if (path.parent == Path(f"/user.slice/user-{os.getuid()}.slice")
                and re.fullmatch(r"session-[A-Za-z0-9]+\.scope", unit)):
            return None
        standard = unit.startswith("herdr-server-")
        if standard:
            require(group.endswith(f"/app.slice/herdr-server-{self.name}.scope"), "服务 scope 不符")
        output = subprocess.check_output(
            ["systemctl", "--user", "show", unit, "-p", "ActiveState", "-p", "SubState",
             "-p", "Delegate", "-p", "ControlGroup"], text=True, timeout=10)
        props = dict(line.split("=", 1) for line in output.splitlines())
        require(props["ActiveState"] == "active" and props["SubState"] == "running"
                and props["ControlGroup"] == group, "服务 scope 状态或路径不符")
        if not standard and props["Delegate"] == "no":
            return None
        require(props["Delegate"] == "yes", "服务 scope 未委派")
        return group

    def ready(self, pid, panes):
        for agent in self.ask(pid, "agent.list")["agents"]:
            pane = agent["pane_id"]
            if (pane not in panes or agent.get("agent_status") == "blocked" or agent.get("launch_pending")
                    or agent.get("request_ids") or self.ask(pid, "agent.requests", target=pane)["requests"]):
                return False
        return True

    def snapshot(self, pid, gate=False):
        group = self.scope(pid)
        panes = {}
        for pane in self.ask(pid, "pane.list")["panes"]:
            key = pane["pane_id"]
            require(key not in panes, "窗格 ID 重复")
            shell = self.ask(pid, "pane.process_info", pane_id=key)["process_info"]["shell_pid"]
            membership = cgroup(shell)
            require(not group or membership == group, f"窗格 {key} 的 scope 不符")
            panes[key] = (shell, started(shell), membership)
        if gate and not self.ready(pid, panes):
            return None
        return panes

    def wait(self, pid):
        deadline = time.monotonic() + 1800
        previous = None
        while True:
            current = self.snapshot(pid, gate=True)
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("等待请求结束及窗格稳定超过 30 分钟")
            if current is not None and current == previous:
                return current
            previous = current
            time.sleep(min(remaining, 5))

    def verify(self, pid, panes):
        current = self.snapshot(pid)
        for key, shell in panes.items():
            require(current.get(key) == shell, f"窗格 {key} 的 shell 身份变动")

    def confirm(self, pid, build):
        expected = identity(self.bin) if MAC else build.sha
        require(self.pid() == pid and digest(self.bin) == build.sha and image(pid) == expected,
                "安装文件、会话服务或运行映像不符")

    def switch(self, pid, source, target, protocol, report):
        source.check()
        group = cgroup(pid)
        delegated = self.scope(pid)
        with tempfile.TemporaryDirectory(dir=self.bin.parent) as scratch:
            root = Path(scratch)
            imported = wrapper(root / "import", self.bin, pid, delegated) if delegated else self.bin
            staged = root / "next"
            shutil.copyfile(target.path, staged)
            staged.chmod(self.bin.stat().st_mode & 0o777)
            require(digest(staged) == target.sha, "待安装程序摘要不符")
            self.confirm(pid, source)
            # Keep the original inode for macOS if the server rejects the request.
            saved = root / "previous"
            os.link(self.bin, saved)
            report("正在原子替换程序并交接会话")
            staged.replace(self.bin)
            try:
                try:
                    self.ask(pid, "server.live_handoff", import_exe=str(imported), expected_protocol=protocol)
                except Rejected:
                    if self.pid() == pid and image(pid) == identity(saved):
                        saved.replace(self.bin)
                        self.confirm(pid, source)
                        raise
                    raise Unknown("交接被拒绝，但无法确认原服务")
                report("正在核对服务映像和窗格身份")
                owner = self.pid()
                require(owner != pid and cgroup(owner) == group, "交接后的服务 PID 或 cgroup 不符")
                self.confirm(owner, target)
                return owner
            except Rejected:
                raise
            except Exception as error:
                raise Unknown(f"无法确认交接结果，已停止：{error}") from error

    def update(self, old, new, protocol, report):
        pid = self.pid()
        self.confirm(pid, old)
        report("等待请求处理完毕并核对两次窗格快照")
        panes = self.wait(pid)
        # Keep the original shell identities for manual checks even if rollback fails.
        write_json(old.path.parent / "panes.json", {
            key: dict(shell_pid=shell, shell_start=start, cgroup=group)
            for key, (shell, start, group) in panes.items()
        })
        owner = self.switch(pid, old, new, protocol, report)
        try:
            self.verify(owner, panes)
        except Exception as failure:
            report(f"核对失败，准备交还原版本：{failure}")
            try:
                self.wait(owner)
                restored = self.switch(owner, new, old, protocol, lambda step: report("回退中，" + step))
                self.verify(restored, panes)
            except Exception as error:
                raise Unknown(f"回退未能核实：{error}") from error
            raise RuntimeError(f"已退回原版本并核实窗格：{failure}") from failure


@contextmanager
def trial(old, delegated):
    with tempfile.TemporaryDirectory(dir="/tmp") as directory:
        home = Path(directory)
        name = "dry" + secrets.token_hex(6)
        session = Session(home / "herdr", name, home / ".config")
        session.config.mkdir(parents=True)
        (session.config / "config.toml").write_text("onboarding = false\n[update]\nmanifest_check = false\n")
        shutil.copyfile(old.path, session.bin)
        session.bin.chmod(0o755)
        require(digest(session.bin) == old.sha, "演练程序摘要不符")
        command = [str(session.bin), "--session", name, "server"]
        env = dict(HOME=directory, SHELL="/bin/sh", PATH="/usr/bin:/bin", TERM="xterm-256color")
        if not MAC:
            scope = ("herdr-server-" if delegated else "herdr-rehearsal-") + name
            command = ["systemd-run", "--user", "--scope", "--collect", "--slice=app.slice",
                       "--unit=" + scope, "--property=Delegate=" + ("yes" if delegated else "no"),
                       "/usr/bin/env", "-i", *(f"{k}={v}" for k, v in env.items()), *command]
            for key in ("XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"):
                if key in os.environ:
                    env[key] = os.environ[key]
        process = subprocess.Popen(command, cwd=directory, env=env, start_new_session=True,
                                   stdin=subprocess.DEVNULL)
        try:
            for _ in range(150):
                if Path(session.socket).is_socket():
                    break
                require(process.poll() is None, "演练服务启动失败")
                time.sleep(0.1)
            session.confirm(session.pid(), old)
            yield session
        finally:
            # Only this freshly created HOME and random session can reach server.stop.
            if Path(session.socket).is_socket():
                session.ask(session.pid(), "server.stop")
            process.wait(timeout=15)
            for _ in range(150):
                if not Path(session.socket).exists():
                    break
                time.sleep(0.1)
            require(not Path(session.socket).exists(), "演练会话未退出")


def main(job):
    def report(message, state="running"):
        write_json(job / "status.json", dict(state=state, message=message))

    rehearsing = True
    try:
        request = json.loads((job / "request.json").read_text())
        old = Build(job / "old", request["previous"])
        new = Build(job / "new", request["sha256"])
        protocol = request["protocol"]
        old.check()
        new.check()
        config = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config")
        live = Session(Path(request["bin"]), request["session"], config)
        pid = live.pid()
        live.confirm(pid, old)
        report("正在临时会话中演练往返交接")
        with trial(old, bool(live.scope(pid))) as test:
            owner = test.pid()
            test.ask(owner, "workspace.create", focus=True)
            panes = test.snapshot(owner)
            require(panes, "演练会话没有窗格")
            for source, target in ((old, new), (new, old)):
                owner = test.switch(owner, source, target, protocol, lambda step: report("演练中，" + step))
                test.verify(owner, panes)
        rehearsing = False
        live.update(old, new, protocol, report)
        report("交接完成，服务映像和窗格身份已核实", "done")
    except Unknown as error:
        if rehearsing:
            report(f"演练失败：{error}", "failed")
        else:
            report(str(error), "unknown")
    except Exception as error:
        report(str(error), "failed")


if __name__ == "__main__":
    main(Path(sys.argv[1]))
