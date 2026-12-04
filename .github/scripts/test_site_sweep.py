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


def request(method, url, token):
    req = urllib.request.Request(
        url, headers={"Authorization": f"Bearer {token}"}, method=method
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


def expiry_reason(worker, now, pr_closed):
    match = SITE.fullmatch(worker["id"])
    if not match:
        return None
    pr = re.fullmatch(r"pr([1-9][0-9]*)", match[1])
    if pr and pr_closed(pr[1]):
        return "PR closed"
    created = dt.datetime.fromisoformat(worker["created_on"])
    modified = dt.datetime.fromisoformat(worker.get("modified_on") or worker["created_on"])
    if now - created >= dt.timedelta(hours=72):
        return "lifetime exceeded"
    if now - modified >= dt.timedelta(hours=24):
        return "idle"
    return None


def main():
    account_url = "https://api.cloudflare.com/client/v4/accounts/" + os.environ["CLOUDFLARE_ACCOUNT_ID"]
    token = os.environ["CLOUDFLARE_API_TOKEN"]
    repo = os.environ["GITHUB_REPOSITORY"]

    def pr_closed(number):
        status, data = request(
            "GET", f"https://api.github.com/repos/{repo}/pulls/{number}", os.environ["GITHUB_TOKEN"]
        )
        return status == 200 and data.get("state") == "closed"

    domains = inventory(account_url, "workers/domains", token)
    if any((domain.get("service") or "").startswith(PREFIX) for domain in domains):
        raise RuntimeError("A test Worker has a custom domain. Sweep stopped.")

    now = dt.datetime.now(dt.timezone.utc)
    failed = False
    for worker in inventory(account_url, "workers/scripts", token):
        reason = expiry_reason(worker, now, pr_closed)
        if not reason:
            continue
        name = worker["id"]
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
