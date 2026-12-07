"""Reap disposable Workers whose PR closed, or that exceeded their lifetime."""

import datetime as dt
import json
import os
import re
import sys
import urllib.error
import urllib.request

PREFIX = "ts-kofra-mcp-"
SITE = re.compile(r"ts-kofra-mcp-([a-z0-9]+)(?:-[a-z0-9]+)*")
RELEASE_CHECKER = re.compile(r"ts-kofra-mcp-releasecanary-checker-[0-9a-f]{24}")
API = "https://api.cloudflare.com/client/v4"
TRAFFIC_QUERY = """
query($account: String!, $worker: String!, $start: Time!, $end: Time!) {
  viewer { accounts(filter: {accountTag: $account}) {
    activity: workersInvocationsAdaptive(limit: 1, filter: {
      scriptName: $worker, datetime_geq: $start, datetime_lt: $end
    }) { sum { requests } }
  }}
}
"""


def request(method, url, token, payload=None):
    headers = {"Authorization": f"Bearer {token}"}
    data = None
    if payload is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(payload).encode()
    req = urllib.request.Request(
        url, headers=headers, data=data, method=method
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as response:
            return response.status, json.loads(response.read() or "{}")
    except urllib.error.HTTPError as error:
        return error.code, {}


def inventory(account_url, path, token):
    items = {}
    for page in range(1, 101):
        status, body = request("GET", f"{account_url}/{path}?per_page=100&page={page}", token)
        if status != 200 or body.get("success") is not True:
            raise RuntimeError(f"Cloudflare inventory {path} failed (HTTP {status})")
        batch = body["result"]
        added = {item["id"]: item for item in batch if item["id"] not in items}
        items.update(added)
        # The scripts endpoint returns the whole inventory without page metadata.
        info = body.get("result_info")
        if not info or len(items) >= info["total_count"]:
            return list(items.values())
        if not added:
            raise RuntimeError(f"Cloudflare inventory {path} repeated a page")
    raise RuntimeError(f"Cloudflare inventory {path} exceeded the page limit")


def has_requests(account, token, name, start, end):
    status, body = request("POST", f"{API}/graphql", token, {
        "query": TRAFFIC_QUERY,
        "variables": {
            "account": account, "worker": name,
            "start": start.isoformat(), "end": end.isoformat(),
        },
    })
    accounts = ((body.get("data") or {}).get("viewer") or {}).get("accounts") or []
    if status != 200 or body.get("errors") or len(accounts) != 1:
        raise RuntimeError(f"{name}: Worker analytics unavailable (HTTP {status})")
    return any(row["sum"]["requests"] > 0 for row in accounts[0]["activity"])


def expiry_reason(worker, now, pr_closed, active):
    match = SITE.fullmatch(worker["id"])
    if not match:
        return None
    created = dt.datetime.fromisoformat(worker["created_on"])
    if RELEASE_CHECKER.fullmatch(worker["id"]):
        return "checker lifetime exceeded" if now - created >= dt.timedelta(hours=1) else None
    if now - created >= dt.timedelta(hours=72):
        return "lifetime exceeded"
    pr = re.fullmatch(r"pr([1-9][0-9]*)", match[1])
    if pr and pr_closed(pr[1]):
        return "PR closed"
    modified = dt.datetime.fromisoformat(worker.get("modified_on") or worker["created_on"])
    cutoff = now - dt.timedelta(hours=24)
    if modified <= cutoff and not active(worker["id"], cutoff, now):
        return "idle"
    return None


def main():
    account = os.environ["CLOUDFLARE_ACCOUNT_ID"]
    account_url = f"{API}/accounts/{account}"
    token = os.environ["CLOUDFLARE_API_TOKEN"]
    repo = os.environ["GITHUB_REPOSITORY"]

    def pr_closed(number):
        status, data = request(
            "GET", f"https://api.github.com/repos/{repo}/pulls/{number}", os.environ["GITHUB_TOKEN"]
        )
        if status != 200 or data.get("state") not in ("open", "closed"):
            raise RuntimeError(f"PR {number}: lookup failed (HTTP {status})")
        return data["state"] == "closed"

    def active(name, start, end):
        return has_requests(account, token, name, start, end)

    def check_domains():
        domains = inventory(account_url, "workers/domains", token)
        if any((domain.get("service") or "").startswith(PREFIX) for domain in domains):
            raise RuntimeError("A test Worker has a custom domain. Sweep stopped.")

    check_domains()
    failed = False
    for worker in inventory(account_url, "workers/scripts", token):
        name = worker["id"]
        try:
            if not expiry_reason(worker, dt.datetime.now(dt.timezone.utc), pr_closed, active):
                continue
            latest = next((item for item in inventory(account_url, "workers/scripts", token)
                           if item["id"] == name), None)
            if latest != worker:
                continue
            reason = expiry_reason(latest, dt.datetime.now(dt.timezone.utc), pr_closed, active)
            if not reason:
                continue
        except RuntimeError as error:
            print(str(error), file=sys.stderr)
            failed = True
            continue
        check_domains()
        status, body = request("DELETE", f"{account_url}/workers/scripts/{name}", token)
        removed = status in (204, 404) or (status == 200 and body.get("success") is True)
        failed |= not removed
        print(f"{name}: {'deleted' if removed else 'delete failed'} ({reason}, HTTP {status})")
    return int(failed)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except RuntimeError as error:
        sys.exit(str(error))
