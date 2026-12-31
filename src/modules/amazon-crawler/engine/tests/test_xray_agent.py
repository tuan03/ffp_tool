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
    async def test_lost_access_before_and_after_product_load_have_different_scope(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(agent, "run_sales") as launch:
            for steps, reason in [(["UIA"], "CHROME_ACCESS"), (["TOOLBAR", "PRODUCT"], "TIMEOUT")]:
                launch.return_value = DriverResult("CHROME_ACCESS", steps=steps)
                with self.assertRaisesRegex(ValueError, reason):
                    await agent.run_export("Test", A, False, None, folder=Path(folder))

    async def test_csv_click_prevents_duplicate_export_on_driver_failure(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(agent, "run_sales",
                return_value=DriverResult("CHROME_ACCESS", steps=["CSV_REQUESTED"])) as launch:
            with self.assertRaisesRegex(ValueError, "CHECK_SAVE_DIALOG"):
                await agent.run_export("Test", A, False, None, folder=Path(folder))
            launch.assert_awaited_once()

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

    async def test_browser_directory_fallback_keeps_original_and_verifies_asin(self):
        with tempfile.TemporaryDirectory() as tmp:
            chosen = Path(tmp) / "manual"
            chosen.mkdir()
            report = Path(tmp) / "Helium_10_Xray_2026-01-01 (3).csv"
            async def export(*args, **kwargs):
                self.assertEqual(kwargs["secondary"], report.parent)
                report.write_bytes(CSV)
                return DriverResult("EXPORTED", report=str(report))
            with patch.object(agent, "run_sales", side_effect=export):
                self.assertEqual(await agent.run_export("Test", A, False, None, folder=chosen,
                                                        secondary=report.parent), CSV)
            self.assertEqual(report.read_bytes(), CSV)
            self.assertEqual([f.read_bytes() for f in chosen.glob("*.csv")], [CSV])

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
        self.enterContext(patch.object(agent, "chrome_downloads", return_value=Path("fixture")))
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

    async def test_split_only_absent_children_once_after_ack(self):
        self.export.side_effect = [CSV, CSV.replace(A.encode(), C.encode())]
        await self.worker.start({**self.work, "splitMissing": True, "groups": [[A, B, C]]})
        first = await self.reply()
        self.assertEqual(first["missingAsins"], [C])
        self.assertEqual(first["metrics"][B]["units"], 0)
        self.assertEqual(self.export.await_count, 1)
        self.worker.ack({**first, "accepted": True})
        last = await self.reply()
        self.assertEqual(self.export.await_args.args[1:3], (C, False))
        self.assertNotIn("missingAsins", last)
        self.assertEqual(last["metrics"][C]["units"], 0.121)
        self.worker.ack({**last, "accepted": True})
        await self.worker.task
        self.assertEqual(self.export.await_count, 2)

    async def test_no_extra_export_for_present_child_without_sales_or_legacy_server(self):
        for split, group in [(True, [A, B]), (False, [A, C])]:
            self.export.return_value = CSV.replace(b",0,0,", b",-,0,")
            await self.worker.start({**self.work, "splitMissing": split, "groups": [group]})
            first = await self.reply()
            self.assertNotIn("missingAsins", first)
            self.worker.ack({**first, "accepted": True})
            await self.worker.task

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

    async def test_third_group_recovers_without_restarting_five_groups(self):
        ids = [A, B, C, "B000000004", "B000000005"]
        async def drive(name, asin, *args, **kwargs):
            if self.export.await_count == 3:
                raise ValueError("CHROME_ACCESS")
            return f"Display Order,ASIN,ASIN Sales\n1.,{asin},5\n".encode()
        self.export.side_effect = drive
        with patch.object(agent, "RETRY_DELAYS", (0, 0), create=True):
            await self.worker.start({**self.work, "groups": [[asin] for asin in ids]})
            for index, asin in enumerate(ids, 2):
                reply = await self.reply()
                self.assertEqual(reply["index"], index)
                self.assertEqual(reply.get("metrics"), {asin: {"units": 5}})
                self.worker.ack({**reply, "accepted": True})
            await self.worker.task
        self.assertEqual([call.args[1] for call in self.export.await_args_list], ids[:3] + ids[2:])

    async def test_timeout_only_skips_affected_group_after_two_retries(self):
        self.export.side_effect = [ValueError("XRAY_NOT_READY") for _ in range(3)] + [CSV.replace(b",Sponsored\n", b",\n")]
        with patch.object(agent, "RETRY_DELAYS", (0, 0)):
            await self.worker.start(self.work)
            first = await self.reply()
            self.assertEqual((first["reason"], first["metrics"]), ("TIMEOUT", {}))
            self.worker.ack({**first, "accepted": True})
            last = await self.reply()
            self.assertIn(C, last["metrics"])
            self.worker.ack({**last, "accepted": True})
            await self.worker.task
        self.assertEqual(self.export.await_count, 4)

    async def test_operator_pause_stops_retries(self):
        self.export.side_effect = ValueError("WINDOW_NOT_ACTIVE")
        def pause():
            return self.export.await_count > 0
        self.worker.paused = pause
        with patch.object(agent, "RETRY_DELAYS", (0, 0)):
            await self.worker.start(self.work)
            self.assertEqual((await self.reply())["reason"], "AGENT_PAUSED")
            await self.worker.task
        self.export.assert_awaited_once()

    async def test_persistent_browser_failure_pauses_same_group_after_bounded_retries(self):
        self.export.side_effect = ValueError("CHROME_ACCESS")
        with patch.object(agent, "RETRY_DELAYS", (0, 0)):
            await self.worker.start(self.work)
            reply = await self.reply()
            self.assertEqual((reply["index"], reply["reason"]), (2, "CHROME_ACCESS"))
            await self.worker.task
        self.assertEqual([call.args[1] for call in self.export.await_args_list], [A, A, A])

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
