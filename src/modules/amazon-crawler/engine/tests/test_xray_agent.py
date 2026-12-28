import asyncio
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import AsyncMock, patch

from engine.distributed import xray_agent as agent

A, B, C = ("B000000001", "B000000002", "B000000003")
CSV = (f"Display Order,ASIN,ASIN Sales,ASIN Revenue,Sponsored\n1.,{A},0.121,11,\n"
       f"1.1.,{B},0,0,\n2.,{C},12,50,Sponsored\n").encode()


class ProfileCheckTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.object(subprocess, "CREATE_NO_WINDOW", 0, create=True))
        self.enterContext(patch.dict(os.environ, {"SystemRoot": "", "ProgramFiles": ""}))

    def test_use_inbox_powershell_for_missing_or_unlaunchable_pwsh(self):
        for available in (False, True):
            with self.subTest(available=available), patch("shutil.which") as which, patch.object(subprocess, "run") as run:
                which.side_effect = lambda exe: exe if available or exe == "powershell.exe" else None
                success = subprocess.CompletedProcess([], 0, stdout=b"INACTIVE_TAB\r\n")
                run.side_effect = [FileNotFoundError(), success] if available else [success]
                self.assertEqual(agent.check_profile("Sang Test"), "INACTIVE_TAB")
                command = run.call_args.args[0]
                self.assertEqual(command[0], "powershell.exe")
                self.assertIn("Sang Test", command)
                self.assertIn("-CheckOnly", command)
                self.assertNotIn("-ExecutionPolicy", command)
                self.assertEqual(run.call_count, 2 if available else 1)

    def test_prefers_pwsh_and_never_retries_chrome_or_policy_errors(self):
        with patch("shutil.which", side_effect=lambda exe: exe), patch.object(subprocess, "run") as run:
            run.return_value = subprocess.CompletedProcess([], 1, stdout=b"PIN_HELIUM\n")
            self.assertEqual(agent.check_profile("Test"), "PIN_HELIUM")
            self.assertEqual(run.call_args.args[0][0], "pwsh.exe")
            run.assert_called_once()
            run.reset_mock()
            run.return_value = subprocess.CompletedProcess([], 1, stdout=b"", stderr=b"PSSecurityException")
            self.assertEqual(agent.check_profile("Test"), "XRAY_SCRIPT_BLOCKED")
            run.assert_called_once()

    def test_missing_installation_is_distinct_from_missing_shell(self):
        with patch("shutil.which", return_value=None):
            self.assertEqual(agent.check_profile("Test"), "POWERSHELL_UNAVAILABLE")
            with patch.object(Path, "is_file", return_value=False):
                self.assertEqual(agent.check_profile("Test"), "XRAY_SCRIPT_MISSING")

    def test_inbox_shell_is_detected_outside_path(self):
        with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ, {"SystemRoot": folder}), \
                patch("shutil.which", return_value=None), patch.object(subprocess, "run") as run:
            executable = Path(folder) / "System32/WindowsPowerShell/v1.0/powershell.exe"
            executable.parent.mkdir(parents=True)
            executable.touch()
            run.return_value = subprocess.CompletedProcess([], 0, stdout=b"")
            self.assertEqual(agent.check_profile("Test"), "PINNED")
            self.assertEqual(Path(run.call_args.args[0][0]), executable)

    def test_driver_supports_windows_powershell_with_vietnamese_controls(self):
        driver = Path(agent.__file__).resolve().parents[5] / "scripts/export-xray.ps1"
        self.assertTrue(driver.read_bytes().startswith(b"\xef\xbb\xbf#Requires -Version 5.1"))
        self.assertIn("Thẻ mới", driver.read_text(encoding="utf-8-sig"))

    def test_check_only_reports_pinned_inactive_busy_and_timeout(self):
        with patch("shutil.which", side_effect=lambda exe: exe), \
                patch.object(subprocess, "run") as run:
            for code, output, status in [(0, b"", "PINNED"), (0, b"INACTIVE_TAB\r\n", "INACTIVE_TAB"),
                                         (1, b"AGENT_BUSY\n", "AGENT_BUSY"), (1, b"unknown", "CHROME_ACCESS")]:
                run.return_value = subprocess.CompletedProcess([], code, stdout=output)
                self.assertEqual(agent.check_profile("Test"), status)
                self.assertEqual(run.call_args.args[0][-1], "-CheckOnly")
            run.side_effect = subprocess.TimeoutExpired("pwsh", 15)
            self.assertEqual(agent.check_profile("Test"), "TIMEOUT")


class ExportShellTests(unittest.IsolatedAsyncioTestCase):
    async def test_export_falls_back_before_start_only(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(Path, "home", return_value=Path(folder)), \
                patch.dict(os.environ, {"SystemRoot": "", "ProgramFiles": ""}), \
                patch.object(subprocess, "CREATE_NO_WINDOW", 0, create=True), \
                patch("shutil.which", side_effect=lambda exe: exe), patch.object(asyncio, "create_subprocess_exec") as launch:
            (Path(folder) / "Downloads").mkdir()
            process = AsyncMock()
            process.returncode = 1
            process.stdout = asyncio.StreamReader()
            process.stdout.feed_data(b"XRAY_LIMIT\r\n")
            process.stdout.feed_eof()
            launch.side_effect = [FileNotFoundError(), process]
            with self.assertRaisesRegex(ValueError, "XRAY_LIMIT"):
                await agent.run_export("Test", A, True, lambda _: None)
            first, second = [call.args for call in launch.await_args_list]
            self.assertEqual((first[0], second[0]), ("pwsh.exe", "powershell.exe"))
            self.assertEqual(first[1:], second[1:])
            self.assertIn("-RequireVariations", second)


class WorkerTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.queue = asyncio.Queue()
        self.worker = agent.XrayWorker("http://local", self.queue)
        self.profile = {"id": "Default", "name": "Test"}
        self.enterContext(patch.object(agent, "selected_profile", return_value=self.profile))
        self.export = self.enterContext(patch.object(agent, "run_export", new_callable=AsyncMock, return_value=CSV))
        self.work = {"id": "run", "ticket": "test", "profile": "Default", "groups": [[A, B], [C]], "index": 2}
        self.addAsyncCleanup(self.worker.shutdown)

    async def reply(self):
        return await asyncio.wait_for(self.queue.get(), 2)

    async def test_etsy_assignment_uses_own_profile_and_shared_chrome_lease(self):
        listing = "12345678901234567890"
        with patch.object(agent, "etsy_profile", return_value=self.profile), patch.object(
                agent, "read_listing", return_value=({listing: {"orders24h": 0}}, "")) as read:
            await self.worker.start({**self.work, "provider": "heyetsy", "groups": [[listing]]})
            reply = await self.reply()
            self.assertEqual(reply["metrics"][listing]["orders24h"], 0)
            await self.worker.start(self.work)
            self.assertEqual((await self.reply())["reason"], "AGENT_BUSY")
            self.worker.ack({**reply, "accepted": True})
            await self.worker.task
            read.assert_awaited_once()
            self.export.assert_not_awaited()
            await self.worker.start({**self.work, "provider": "heyetsy", "groups": [["../invalid"]]})
            self.assertEqual((await self.reply())["reason"], "WORKER_ERROR")

    async def test_manual_check_notifies_once_and_continues_same_export(self):
        async def simulate(name, asin, multiple, on_captcha):
            stream = asyncio.StreamReader()
            stream.feed_data(b"WAITING_CAPTCHA\r\nWAITING_CAPTCHA\nCAPTCHA_CLEARED\n")
            stream.feed_eof()
            await agent.read_export_status(stream, on_captcha)
            return CSV
        self.export.side_effect = simulate
        transitions = []
        self.worker.on_status = lambda: transitions.append(self.worker.waiting_captcha)
        await self.worker.start(self.work)
        for waiting in (True, False):
            notice = await self.reply()
            self.assertEqual((notice["type"], notice["index"], notice["waiting"]), ("sales_captcha", 2, waiting))
        self.assertEqual((await self.reply())["index"], 2)
        self.assertEqual(transitions, [True, False])
        self.export.assert_awaited_once()

    async def test_stop_during_challenge_clears_agent_status(self):
        async def block(name, asin, multiple, on_captcha):
            on_captcha(True)
            await asyncio.Event().wait()
        self.export.side_effect = block
        await self.worker.start(self.work)
        notice = await self.reply()
        self.assertTrue(self.worker.waiting_captcha)
        await self.worker.stop(notice)
        self.assertFalse(self.worker.waiting_captcha)

    async def test_one_export_per_parent_acknowledged_before_next(self):
        await self.worker.start(self.work)
        first = await self.reply()
        self.assertEqual(first["index"], 2)
        self.assertEqual(first["metrics"], {A: {"units": 0.121, "revenue": 11}, B: {"units": 0, "revenue": 0}})
        self.worker.ack({**first, "ticket": "stale", "accepted": True})
        self.assertEqual(self.export.await_count, 1)
        self.worker.ack({**first, "accepted": True})
        last = await self.reply()
        self.assertEqual(last["index"], 3)
        self.assertFalse(last["metrics"])
        self.assertEqual(self.export.await_count, 2)
        self.worker.ack({**last, "accepted": True})
        await self.worker.task

    async def test_pause_on_human_check_leaves_other_groups_untouched(self):
        self.export.side_effect = ValueError("USER_CHECK")
        await self.worker.start(self.work)
        self.assertEqual((await self.reply())["reason"], "USER_CHECK")
        await self.worker.task
        self.export.assert_awaited_once()

    async def test_pause_on_quota_never_consumes_next_group(self):
        self.export.side_effect = ValueError("XRAY_LIMIT")
        await self.worker.start(self.work)
        self.assertEqual((await self.reply())["reason"], "XRAY_LIMIT")
        await self.worker.task
        self.assertEqual(self.export.await_count, 1)

    async def test_reject_unselected_profile_and_malformed_codes(self):
        for override in ({"profile": "Profile 2"}, {"groups": [[A + "/bad"]]}):
            await self.worker.start({**self.work, **override})
            self.assertIn((await self.reply())["reason"], ("CHROME_PROFILE", "WORKER_ERROR"))
        self.export.assert_not_called()

    async def test_stop_requires_matching_lease(self):
        await self.worker.start(self.work)
        first = await self.reply()
        await self.worker.stop({**first, "ticket": "old"})
        self.assertTrue(self.worker.busy)
        await self.worker.stop(first)
        self.assertFalse(self.worker.busy)
        self.assertEqual(self.export.await_count, 1)
