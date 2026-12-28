import datetime as dt
import unittest
from unittest.mock import patch

from test_site_sweep import expiry_reason, inventory, main

CHECKER = "ts-kofra-mcp-releasecanary-checker-0123456789abcdef01234567"


class InventoryTests(unittest.TestCase):
    @patch("test_site_sweep.request")
    def test_worker_inventory_can_exceed_one_page_without_page_metadata(self, request):
        workers = [{"id": f"worker-{n}"} for n in range(102)]
        request.return_value = (200, {"success": True, "result": workers})
        self.assertEqual(inventory("https://example.com", "workers/scripts", "fixture"), workers)
        request.assert_called_once()

    @patch("test_site_sweep.request")
    def test_domain_inventory_reads_every_page(self, request):
        request.side_effect = [
            (200, {"success": True, "result": [{"id": identifier}], "result_info": {"total_count": 2}})
            for identifier in ("first", "second")
        ]
        self.assertEqual(
            inventory("https://example.com", "workers/domains", "fixture"),
            [{"id": "first"}, {"id": "second"}],
        )


class ExpiryTests(unittest.TestCase):
    now = dt.datetime(2026, 1, 5, tzinfo=dt.timezone.utc)

    def test_release_checker_expires_one_hour_after_creation(self):
        expiry = self.now + dt.timedelta(hours=1)
        checker = {
            "id": CHECKER,
            "created_on": self.now.isoformat(),
            "modified_on": (self.now + dt.timedelta(minutes=59)).isoformat(),
        }
        self.assertIsNone(expiry_reason(checker, expiry - dt.timedelta(seconds=1)))
        self.assertEqual(expiry_reason(checker, expiry), "checker lifetime exceeded")

    def test_only_exact_release_checker_names_expire(self):
        created = (self.now - dt.timedelta(days=7)).isoformat()
        for name in (
            "kofra-mcp-docs", "kofra-mcp-docs-staging", "ts-kofra-api-pr14",
            "ts-kofra-mcp-pr14", "ts-kofra-mcp-benchmark-before",
            CHECKER[:-1], CHECKER + "0", CHECKER + "-copy",
            CHECKER[:-1] + "A", CHECKER[:-1] + "g", "other-" + CHECKER,
        ):
            with self.subTest(name=name):
                self.assertIsNone(expiry_reason({"id": name, "created_on": created}, self.now))


@patch.dict("os.environ", {
    "CLOUDFLARE_ACCOUNT_ID": "account", "CLOUDFLARE_API_TOKEN": "fixture",
}, clear=True)
class SweepTests(unittest.TestCase):
    def expired_worker(self):
        created = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(hours=2)).isoformat()
        return {"id": CHECKER, "created_on": created, "modified_on": created}

    @patch("test_site_sweep.request")
    @patch("test_site_sweep.inventory")
    def test_keeps_a_worker_updated_after_it_was_selected(self, inventory, request):
        expired = self.expired_worker()
        updated = {**expired, "modified_on": dt.datetime.now(dt.timezone.utc).isoformat()}
        inventory.side_effect = [[], [expired], [updated]]
        self.assertEqual(main(), 0)
        request.assert_not_called()

    @patch("test_site_sweep.request")
    @patch("test_site_sweep.inventory")
    def test_domain_attached_after_selection_stops_deletion(self, inventory, request):
        worker = self.expired_worker()
        inventory.side_effect = [[], [worker], [worker], [{"service": worker["id"]}]]
        with self.assertRaisesRegex(RuntimeError, "custom domain"):
            main()
        request.assert_not_called()

    @patch("test_site_sweep.request", return_value=(200, {"success": True}))
    @patch("test_site_sweep.inventory")
    def test_deletes_only_the_unchanged_expired_checker(self, inventory, request):
        worker = self.expired_worker()
        unrelated = {
            "id": "ts-kofra-mcp-other",
            "created_on": (dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=7)).isoformat(),
        }
        workers = [unrelated, worker]
        inventory.side_effect = [[], workers, workers, []]
        with patch("sys.stdout"):
            self.assertEqual(main(), 0)
        request.assert_called_once_with(
            "DELETE",
            f"https://api.cloudflare.com/client/v4/accounts/account/workers/scripts/{CHECKER}",
            "fixture",
        )

    @patch("test_site_sweep.request", return_value=(503, {}))
    @patch("test_site_sweep.inventory")
    def test_reports_failed_checker_deletion(self, inventory, request):
        worker = self.expired_worker()
        inventory.side_effect = [[], [worker], [worker], []]
        with patch("sys.stdout"):
            self.assertEqual(main(), 1)
        request.assert_called_once()
