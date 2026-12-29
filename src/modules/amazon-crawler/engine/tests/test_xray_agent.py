import asyncio
from pathlib import Path
import tempfile
import unittest
from unittest.mock import AsyncMock, patch

from engine.distributed import xray_agent as agent
from engine.distributed.chrome_sales import DriverResult
from engine.distributed.heyetsy_agent import read_listing


A, B, C = ("B000000001", "B000000002", "B000000003")
CSV = (f"Display Order,ASIN,ASIN Sales,ASIN Revenue,Sponsored\n1.,{A},0.121,11,\n"
       f"1.1.,{B},0,0,\n2.,{C},12,50,Sponsored\n").encode()


class NativeDriverTests(unittest.IsolatedAsyncioTestCase):
    async def test_missing_directory_pauses_before_using_xray(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(agent, "run_sales") as launch:
            with self.assertRaisesRegex(ValueError, "CHECK_SAVE_DIALOG"):
                await agent.run_export("Test", A, False, None, folder=Path(tmp) / "missing")
            launch.assert_not_called()

    async def test_export_runs_once_and_propagates_quota(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(Path, "home", return_value=Path(folder)), \
                patch.object(agent, "run_sales", return_value=DriverResult("XRAY_LIMIT")) as launch:
            (Path(folder) / "Downloads").mkdir()
            with self.assertRaisesRegex(ValueError, "XRAY_LIMIT"):
                await agent.run_export("Test", A, True, lambda _: None, folder=Path(folder) / "Downloads")
            launch.assert_awaited_once()
            self.assertTrue(launch.call_args.kwargs["multiple"])

    async def test_reads_only_the_verified_new_report_and_keeps_user_downloads(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(Path, "home", return_value=Path(folder)):
            downloads = Path(folder) / "Downloads"
            downloads.mkdir()
            user_report = downloads / "Helium_10_Xray_other.csv"
            user_report.write_bytes(b"user")

            async def export(*args, **kwargs):
                kwargs["destination"].write_bytes(CSV)
                return DriverResult("EXPORTED", report=kwargs["destination"].name)

            with patch.object(agent, "run_sales", side_effect=export):
                self.assertEqual(await agent.run_export("Test", A, False, lambda _: None, folder=downloads), CSV)
            self.assertEqual(list(downloads.iterdir()), [user_report])
            self.assertEqual(user_report.read_bytes(), b"user")
            with patch.object(agent, "run_sales", return_value=DriverResult("EXPORTED", report=user_report.name)):
                with self.assertRaisesRegex(ValueError, "CHECK_SAVE_DIALOG"):
                    await agent.run_export("Test", A, False, lambda _: None, folder=downloads)

    async def test_custom_directory_accepts_only_requested_new_report_and_keeps_browser_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp) / "Báo cáo riêng"
            folder.mkdir()
            name = "Helium_10_Xray_2026-01-01 (2).csv"

            async def export(*args, **kwargs):
                self.assertEqual(kwargs["destination"].parent, folder)
                (folder / name).write_bytes(CSV)
                (folder / "Helium_10_Xray_unrelated.csv").write_bytes(CSV.replace(A.encode(), C.encode()))
                return DriverResult("EXPORTED", report=name)

            with patch.object(agent, "run_sales", side_effect=export):
                self.assertEqual(await agent.run_export("Test", A, False, None, folder=folder), CSV)
            self.assertEqual(len(list(folder.iterdir())), 2)
            with patch.object(agent, "run_sales", return_value=DriverResult("EXPORTED", report="../" + name)):
                with self.assertRaisesRegex(ValueError, "CHECK_SAVE_DIALOG"):
                    await agent.run_export("Test", A, False, None, folder=folder)

    async def test_etsy_rejects_unrelated_listing_and_preserves_zero(self):
        with patch("engine.distributed.heyetsy_agent.run_sales") as launch:
            launch.return_value = DriverResult("READY", stats={"id": "123456", "sold": "0"})
            self.assertEqual(await read_listing("Test", "123456", None), ({"123456": {"orders24h": 0}}, ""))
            with self.assertRaisesRegex(ValueError, "NO_DATA"):
                await read_listing("Test", "234567", None)


class WorkerTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.queue = asyncio.Queue()
        self.worker = agent.XrayWorker("http://local", self.queue)
        self.profile = {"id": "Default", "name": "Test"}
        self.enterContext(patch.object(agent, "selected_profile", return_value=self.profile))
        self.enterContext(patch.object(agent, "export_folder", return_value=Path("fixture")))
        self.export = self.enterContext(patch.object(agent, "run_export", new_callable=AsyncMock, return_value=CSV))
        self.work = {"id": "run", "ticket": "test", "profile": "Default", "groups": [[A, B], [C]], "index": 2}
        self.addAsyncCleanup(self.worker.shutdown)

    async def reply(self):
        return await asyncio.wait_for(self.queue.get(), 2)

    async def test_pause_shows_folder_only_on_machine_and_next_attempt_refreshes_it(self):
        self.export.side_effect = [ValueError("NO_NEW_EXPORT"), CSV]
        work = {**self.work, "groups": [[A]]}
        with patch.object(agent, "export_folder", side_effect=[Path("local-one"), Path("local-two")]):
            await self.worker.start(work)
            paused = await self.reply()
            await self.worker.task
            self.assertEqual(paused["reason"], "NO_NEW_EXPORT")
            self.assertNotIn("local-one", str(paused))
            self.assertEqual(self.worker.download_issue, "local-one")
            await self.worker.start(work)
            result = await self.reply()
            self.worker.ack({**result, "accepted": True})
            await self.worker.task
            self.assertFalse(self.worker.download_issue)
            self.assertEqual(self.export.await_args.kwargs["folder"], Path("local-two"))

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
        async def simulate(name, asin, multiple, on_captcha, **kwargs):
            on_captcha(True)
            on_captcha(True)
            on_captcha(False)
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
        async def block(name, asin, multiple, on_captcha, **kwargs):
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
