import datetime as dt
import json
import os
import re
import sys
import urllib.error
import urllib.request

RELEASE_CHECKER = re.compile(r"ts-kofra-mcp-releasecanary-checker-[0-9a-f]{24}")
API = "https://api.cloudflare.com/client/v4"


def request(method, url, token):
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {token}"}, method=method)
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


def expiry_reason(worker, now):
    if not RELEASE_CHECKER.fullmatch(worker["id"]):
        return None
    created = dt.datetime.fromisoformat(worker["created_on"])
    return "checker lifetime exceeded" if now - created >= dt.timedelta(hours=1) else None


def main():
    account = os.environ["CLOUDFLARE_ACCOUNT_ID"]
    account_url = f"{API}/accounts/{account}"
    token = os.environ["CLOUDFLARE_API_TOKEN"]

    def check_domains():
        domains = inventory(account_url, "workers/domains", token)
        if any(RELEASE_CHECKER.fullmatch(domain.get("service") or "") for domain in domains):
            raise RuntimeError("A release checker has a custom domain. Sweep stopped.")

    check_domains()
    failed = False
    for worker in inventory(account_url, "workers/scripts", token):
        name = worker["id"]
        try:
            if not expiry_reason(worker, dt.datetime.now(dt.timezone.utc)):
                continue
            latest = next((item for item in inventory(account_url, "workers/scripts", token)
                           if item["id"] == name), None)
            if latest != worker:
                continue
            reason = expiry_reason(latest, dt.datetime.now(dt.timezone.utc))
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
