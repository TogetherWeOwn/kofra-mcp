import datetime as dt
import unittest
from unittest.mock import patch

from test_site_sweep import expiry_reason, has_requests, inventory, main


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
            self.assertIsNone(expiry_reason(self.worker(name, 100, 100), self.now,
                                            lambda _: True, lambda *_: False))

    def test_closed_pr_reaps_a_fresh_worker(self):
        worker = self.worker("ts-kofra-mcp-pr14-after", 1, 1)
        self.assertEqual(expiry_reason(worker, self.now, lambda n: n == "14",
                                      lambda *_: False), "PR closed")
        self.assertIsNone(expiry_reason(worker, self.now, lambda _: False, lambda *_: False))

    def test_release_checker_expires_after_one_hour_without_analytics(self):
        name = "ts-kofra-mcp-releasecanary-checker-" + "0" * 24

        def unexpected_lookup(*_):
            self.fail("Release checker expiry should only use its creation time")

        fresh = self.worker(name, 0.99, 0)
        expired = self.worker(name, 1, 0)
        self.assertIsNone(expiry_reason(fresh, self.now, unexpected_lookup, unexpected_lookup))
        self.assertEqual(expiry_reason(expired, self.now, unexpected_lookup, unexpected_lookup),
                         "checker lifetime exceeded")

    def test_idle_uses_observed_requests_and_has_a_hard_limit(self):
        name = "ts-kofra-mcp-benchmark-before"
        worker = self.worker(name, 30, 24)
        self.assertIsNone(expiry_reason(worker, self.now, lambda _: False, lambda *_: True))
        self.assertEqual(expiry_reason(worker, self.now, lambda _: False, lambda *_: False), "idle")
        self.assertEqual(
            expiry_reason(self.worker(name, 72, 1), self.now, lambda _: False, lambda *_: True),
            "lifetime exceeded",
        )

    @patch("test_site_sweep.request", return_value=(200, {"data": {"viewer": {"accounts": []}}}))
    def test_missing_analytics_does_not_count_as_idle(self, request):
        with self.assertRaisesRegex(RuntimeError, "Worker analytics unavailable"):
            has_requests("account", "token", "ts-kofra-mcp-benchmark-before", self.now, self.now)


@patch.dict("os.environ", {
    "CLOUDFLARE_ACCOUNT_ID": "account", "CLOUDFLARE_API_TOKEN": "fixture",
    "GITHUB_REPOSITORY": "example/example", "GITHUB_TOKEN": "fixture",
})
class SweepTests(unittest.TestCase):
    def expired_worker(self):
        created = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(hours=80)).isoformat()
        return {"id": "ts-kofra-mcp-benchmark-before", "created_on": created, "modified_on": created}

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
    def test_deletes_a_still_expired_worker_without_a_domain(self, inventory, request):
        worker = self.expired_worker()
        inventory.side_effect = [[], [worker], [worker], []]
        with patch("sys.stdout"):
            self.assertEqual(main(), 0)
        request.assert_called_once_with(
            "DELETE", "https://api.cloudflare.com/client/v4/accounts/account/workers/scripts/"
            "ts-kofra-mcp-benchmark-before", "fixture",
        )

    @patch("test_site_sweep.request", return_value=(503, {}))
    @patch("test_site_sweep.inventory")
    def test_pr_lookup_failure_is_reported_without_deleting_the_worker(self, inventory, request):
        now = dt.datetime.now(dt.timezone.utc).isoformat()
        inventory.side_effect = [[], [{
            "id": "ts-kofra-mcp-pr14-after", "created_on": now, "modified_on": now,
        }]]
        with patch("sys.stderr"):
            self.assertEqual(main(), 1)
        request.assert_called_once_with("GET", "https://api.github.com/repos/example/example/pulls/14",
                                        "fixture")
