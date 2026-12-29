"""Run with two Linux release executable arguments for the isolated, real server test."""

import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import time
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

import handoff as h


class Guards(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.session = h.Session(self.root / "herdr", "dryrun", self.root)
        self.session.bin.write_bytes(b"old")
        self.old = h.Build(self.root / "old", h.digest(self.session.bin))
        self.old.path.write_bytes(b"old")
        new = self.root / "new"
        new.write_bytes(b"new")
        self.new = h.Build(new, h.digest(new))

    def test_gate(self):
        agent = {"pane_id": "a", "agent_status": "working"}
        requests = []
        results = {"agent.list": {"agents": [agent]}, "agent.requests": {"requests": requests}}
        self.session.ask = lambda pid, method, **args: results[method]
        self.assertTrue(self.session.ready(42, {"a"}))
        for key, value in (("launch_pending", True), ("request_ids", ["q"]), ("agent_status", "blocked")):
            agent[key] = value
            self.assertFalse(self.session.ready(42, {"a"}))
            del agent[key]
        requests.append({"id": "permission"})
        self.assertFalse(self.session.ready(42, {"a"}))

    @patch("handoff.time.sleep")
    def test_wait(self, sleep):
        self.session.snapshot = Mock(side_effect=[{"a": 1}, None, {"a": 2}, {"a": 3}, {"a": 3}])
        self.assertEqual(self.session.wait(42), {"a": 3})
        self.assertEqual(sleep.call_count, 4)
        self.session.snapshot = Mock(return_value=None)
        with patch("handoff.time.monotonic", side_effect=[0, 0, 1801]):
            with self.assertRaises(TimeoutError):
                self.session.wait(42)
        self.assertEqual(self.session.bin.read_bytes(), b"old")

    def test_unconfirmed_result_never_repeats_or_reverses(self):
        self.session.pid = Mock(return_value=42)
        self.session.ask = Mock(side_effect=TimeoutError("unknown"))
        self.session.scope = Mock(return_value=None)
        with patch("handoff.image", return_value=h.identity(self.session.bin)), patch("handoff.cgroup", return_value=None):
            with self.assertRaises(h.Unknown):
                self.session.switch(42, self.old, self.new, 22, Mock())
        self.session.ask.assert_called_once()
        self.assertEqual(self.session.bin.read_bytes(), b"new")
        self.assertEqual(self.old.path.read_bytes(), b"old")

    def test_rejection_from_original_server_restores_file(self):
        self.session.pid = Mock(return_value=42)
        self.session.ask = Mock(side_effect=h.Rejected("rejected"))
        inode = self.session.bin.stat().st_ino
        self.session.scope = Mock(return_value=None)
        with patch("handoff.image", return_value=h.identity(self.session.bin)), patch("handoff.cgroup", return_value=None):
            with self.assertRaises(h.Rejected):
                self.session.switch(42, self.old, self.new, 22, Mock())
        self.assertEqual(self.session.bin.stat().st_ino, inode)
        self.assertEqual(self.session.bin.read_bytes(), b"old")

    def test_trial_failure_does_not_make_the_live_session_unknown(self):
        request = dict(previous=self.old.sha, sha256=self.new.sha, bin=str(self.session.bin),
                       protocol=22, session=self.session.name)
        (self.root / "request.json").write_text(json.dumps(request))
        with patch("handoff.Session", return_value=Mock()), patch("handoff.trial", side_effect=h.Unknown("timeout")):
            h.main(self.root)
        self.assertEqual(json.loads((self.root / "status.json").read_text())["state"], "failed")
        self.assertEqual(self.session.bin.read_bytes(), b"old")

    def test_verify_detects_a_reused_shell_pid(self):
        self.session.snapshot = Mock(return_value={"a": (42, 20, None)})
        with self.assertRaisesRegex(RuntimeError, "shell"):
            self.session.verify(42, {"a": (42, 19, None)})

    def test_corrupt_target(self):
        self.new.path.write_bytes(b"bad")
        with self.assertRaisesRegex(RuntimeError, "摘要"):
            self.new.check()
        self.assertEqual(self.session.bin.read_bytes(), b"old")

    @patch("handoff.MAC", False)
    def test_rejects_service_or_unknown_cgroup_before_installing(self):
        base = f"/user.slice/user-{os.getuid()}.slice/user@{os.getuid()}.service/app.slice/"
        for group in (base + "herdr.service", base + "herdr.service/workers", "/", base + "workers"):
            with self.subTest(group=group), patch("handoff.cgroup", return_value=group):
                with self.assertRaisesRegex(RuntimeError, "service|scope"):
                    self.session.scope(42)
        with patch("handoff.cgroup", return_value=f"/user.slice/user-{os.getuid()}.slice/session-3.scope"):
            self.assertIsNone(self.session.scope(42))
        for delegated in ("yes", "no"):
            group = base + "safe.scope"
            props = f"ActiveState=active\nSubState=running\nDelegate={delegated}\nControlGroup={group}"
            with patch("handoff.cgroup", return_value=group), patch("handoff.subprocess.check_output", return_value=props):
                self.assertEqual(self.session.scope(42), group if delegated == "yes" else None)

    @patch("handoff.MAC", True)
    @patch("handoff.subprocess.check_output")
    def test_refuses_launchd_job_main_pid_in_any_domain(self, command):
        domains = ["system", f"user/{os.getuid()}", f"gui/{os.getuid()}"]
        unmanaged = ("services = {\n  142 - org.example.other\n  0 42 org.example.idle\n}\n"
                     "unmanaged processes = {\n  42 herdr\n}\n")
        managed = "services = {\n  42 - org.example.server\n}\n"
        command.return_value = unmanaged
        self.assertIsNone(self.session.scope(42))
        self.assertEqual([call.args[0][-1] for call in command.call_args_list], domains)
        for domain in domains:
            command.side_effect = lambda args, **kw: managed if args[-1] == domain else unmanaged
            with self.assertRaisesRegex(RuntimeError, "launchd"):
                self.session.scope(42)
        command.side_effect = None
        for output in ("", "services = {\n invalid\n}", "services = {\n  142 - org.example.other"):
            command.return_value = output
            with self.assertRaisesRegex(RuntimeError, "launchd"):
                self.session.scope(42)

    @patch("handoff.MAC", True)
    @patch("handoff.subprocess.check_output", side_effect=PermissionError("denied"))
    def test_refuses_inaccessible_launchd_domain(self, command):
        with self.assertRaisesRegex(RuntimeError, "launchd.*system"):
            self.session.scope(42)

    def test_saved_panes_precede_replacement_and_survive_rollback(self):
        before = {"a": (45, "124", "/example.scope")}
        after = {"b": (46, "321", None)}
        self.session.wait = Mock(side_effect=[before, after])
        self.session.pid = Mock(return_value=42)
        self.session.confirm = Mock()
        self.session.verify = Mock(side_effect=[RuntimeError("injected"), None])
        saved = self.root / "panes.json"
        expected = {"a": dict(shell_pid=45, shell_start="124", cgroup="/example.scope")}

        def check_saved(pid, source, target, protocol, report):
            self.assertEqual(json.loads(saved.read_text()), expected)
            return pid + 1

        self.session.switch = check_saved
        with self.assertRaisesRegex(RuntimeError, "已退回"):
            self.session.update(self.old, self.new, 22, Mock())
        self.assertEqual(json.loads(saved.read_text()), expected)

    @patch("handoff.MAC", False)
    def test_scope_mismatch(self):
        with patch("handoff.cgroup", return_value="/app.slice/herdr-server-other.scope"):
            with self.assertRaisesRegex(RuntimeError, "scope"):
                self.session.scope(42)

    @patch("handoff.MAC", False)
    def test_hybrid_cgroup_prefers_the_systemd_hierarchy(self):
        with patch.object(Path, "read_text", return_value="0::/\n1:name=systemd:/app.slice/work.scope\n"):
            self.assertEqual(h.cgroup(42), "/app.slice/work.scope")

    @patch("handoff.MAC", False)
    def test_delegated_scope_with_a_custom_name_needs_wrapper(self):
        group = "/app.slice/work.scope"
        output = "ActiveState=active\nSubState=running\nDelegate=yes\nControlGroup=" + group
        with patch("handoff.cgroup", return_value=group), patch("handoff.subprocess.check_output", return_value=output):
            self.assertEqual(self.session.scope(42), group)

    @patch("handoff.MAC", True)
    @patch("handoff.subprocess.check_output")
    def test_process_identity_uses_fixed_locale(self, command):
        command.return_value = "Tue Jan  7 12:00:03 2025\n"
        self.assertEqual(h.started(42), "Tue Jan  7 12:00:03 2025")
        self.assertEqual(command.call_args.kwargs["env"]["LC_ALL"], "C")
        command.return_value = ""
        with self.assertRaisesRegex(RuntimeError, "启动时间"):
            h.started(42)
        command.return_value = "p42\nftxt\ni321\ni654\n"
        self.assertEqual(h.image(42), 321)


def managed_server(previous, target):
    with tempfile.TemporaryDirectory(dir="/tmp") as directory:
        home = Path(directory)
        job = home / "job"
        job.mkdir()
        name = "dry" + secrets.token_hex(6)
        unit = f"norn-herdr-{name}.service"
        session = h.Session(home / "herdr", name, home / ".config")
        session.config.mkdir(parents=True)
        (session.config / "config.toml").write_text("onboarding = false\n[update]\nmanifest_check = false\n")
        shutil.copy(previous, session.bin)
        shutil.copyfile(previous, job / "old")
        shutil.copyfile(target, job / "new")
        request = dict(bin=str(session.bin), session=name, protocol=22,
                       previous=h.digest(previous), sha256=h.digest(target))
        (job / "request.json").write_text(json.dumps(request))
        subprocess.run(["systemd-run", "--user", "--collect", "--unit=" + unit, "--property=Type=exec",
                        "--working-directory=" + directory, "/usr/bin/env", "-i", "HOME=" + directory,
                        "PATH=/usr/bin:/bin", "SHELL=/bin/sh", "TERM=xterm-256color",
                        str(session.bin), "--session", name, "server"], check=True)
        try:
            for _ in range(150):
                if Path(session.socket).is_socket():
                    break
                time.sleep(0.1)
            pid = session.pid()
            main_pid = subprocess.check_output(["systemctl", "--user", "show", unit, "-p", "MainPID", "--value"])
            assert pid == int(main_pid)
            pane = session.ask(pid, "workspace.create", focus=True)["root_pane"]["pane_id"]

            def identity():
                shell = session.ask(pid, "pane.process_info", pane_id=pane)["process_info"]["shell_pid"]
                return session.bin.stat().st_ino, h.image(pid), shell, h.started(shell)

            before = identity()
            with patch.dict(os.environ, HOME=directory, XDG_CONFIG_HOME=str(home / ".config")):
                h.main(job)
            status = json.loads((job / "status.json").read_text())
            print(status, flush=True)
            assert status["state"] == "failed" and unit in status["message"]
            assert not (job / "panes.json").exists()
            assert session.pid() == pid and identity() == before
        finally:
            # This is the unique transient test service just created by this function.
            subprocess.run(["systemctl", "--user", "stop", unit], check=True, timeout=30)


def real_server(previous, target, delegated):
    with tempfile.TemporaryDirectory(dir="/tmp") as directory:
        job = Path(directory)
        shutil.copyfile(previous, job / "old")
        shutil.copyfile(target, job / "new")
        old = h.Build(job / "old", h.digest(job / "old"))
        new = h.Build(job / "new", h.digest(job / "new"))
        assert old.sha != new.sha
        with h.trial(old, delegated=delegated) as session:
            pid = session.pid()
            for _ in range(3):
                session.ask(pid, "workspace.create", focus=False)
            before = session.snapshot(pid)
            assert len(before) >= 3
            request = dict(bin=str(session.bin), session=session.name, protocol=22)
            env = dict(HOME=str(session.bin.parent), XDG_CONFIG_HOME=str(session.config.parent))
            with patch.dict(os.environ, env):
                def run(source, target, expected):
                    request.update(previous=source.sha, sha256=target.sha)
                    (job / "request.json").write_text(json.dumps(request))
                    h.main(job)
                    status = json.loads((job / "status.json").read_text())
                    print(status, flush=True)
                    assert status["state"] == expected
                    assert json.loads((job / "panes.json").read_text()) == {
                        key: dict(shell_pid=shell, shell_start=start, cgroup=group)
                        for key, (shell, start, group) in before.items()
                    }

                run(old, new, "done")
                second = session.pid()
                assert pid != second and h.image(second) == new.sha
                assert session.snapshot(second) == before
                old.path.rename(job / "original")
                new.path.rename(old.path)
                (job / "original").rename(new.path)
                verify = h.Session.verify
                seen = []

                def inject(s, owner, panes):
                    verify(s, owner, panes)
                    if s.name == session.name:
                        seen.append((owner, h.image(owner)))
                        if len(seen) == 1:
                            raise RuntimeError("injected verification failure")

                with patch.object(h.Session, "verify", inject):
                    run(new, old, "failed")
                final = session.pid()
                assert len({pid, second, final, seen[0][0]}) == 4
                assert seen == [(seen[0][0], old.sha), (final, new.sha)]
                assert h.digest(session.bin) == h.digest(old.path) == new.sha
                assert session.snapshot(final) == before
                print("Server PIDs", pid, second, seen[0][0], final, "preserved shells", before)


if __name__ == "__main__":
    if len(sys.argv) == 3:
        assert sys.platform == "linux" and __debug__
        managed_server(Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve())
        for delegated in (True, False):
            real_server(Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve(), delegated)
    else:
        unittest.main()
