import datetime as dt
import unittest
from unittest.mock import patch

from test_site_sweep import expiry_reason, inventory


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

    def worker(self, name, created, modified):
        return {
            "id": name,
            "created_on": (self.now - dt.timedelta(hours=created)).isoformat(),
            "modified_on": (self.now - dt.timedelta(hours=modified)).isoformat(),
        }

    def test_scopes_expiry_to_this_repos_test_workers(self):
        for name in ("kofra-mcp-docs", "kofra-mcp-docs-staging", "ts-kofra-api-pr14", "ts-kofra-mcp-"):
            self.assertIsNone(expiry_reason(self.worker(name, 100, 100), self.now, lambda _: True))

    def test_closed_pr_reaps_a_fresh_worker(self):
        worker = self.worker("ts-kofra-mcp-pr14-after", 1, 1)
        self.assertEqual(expiry_reason(worker, self.now, lambda n: n == "14"), "PR closed")
        self.assertIsNone(expiry_reason(worker, self.now, lambda _: False))

    def test_open_lanes_expire_by_idle_time_or_lifetime(self):
        name = "ts-kofra-mcp-benchmark-before"
        self.assertEqual(expiry_reason(self.worker(name, 30, 24), self.now, lambda _: False), "idle")
        self.assertEqual(
            expiry_reason(self.worker(name, 72, 1), self.now, lambda _: False), "lifetime exceeded"
        )
