#!/bin/zsh
# From-zero Invoice Ninja environment: wipe all server data, start the official stack, and make it
# usable by a person on the Flutter UI (no feature data is created). Needs a docker runtime (colima).
set -e
cd ${0:A:h}/../../../ninja/dockerfiles/debian
B=http://localhost:8012
docker compose down -v --remove-orphans >/dev/null 2>&1 || true
# First boot migrates + seeds (~3-5 min); nginx only starts once the app is healthy, so retry.
until docker compose up -d >/dev/null 2>&1; do sleep 5; done
until curl -s -o /dev/null -w '%{http_code}' $B/ | grep -q 200; do sleep 3; done
# The image defaults to the React UI (static index.html + account flag); serve the Flutter app instead.
docker compose exec -T app rm -f public/index.html
docker compose exec -T mysql mysql -uninja -pninja ninja -e 'update accounts set set_react_as_default_ap=0' 2>/dev/null
# First-run gate: the Flutter app forces /setup until the company has a name.
E=$(grep '^IN_USER_EMAIL=' .env | cut -d= -f2); P=$(grep '^IN_PASSWORD=' .env | cut -d= -f2)
# The settings object must be sent whole (a partial one is accepted with 200 and ignored).
curl -s -X POST $B/api/v1/login -H 'Content-Type: application/json' -H 'X-Requested-With: XMLHttpRequest' -d "{\"email\":\"$E\",\"password\":\"$P\"}" | python3 -c '
import json, sys, urllib.request
d = json.load(sys.stdin)["data"][0]; c = d["company"]; s = c["settings"]; s["name"] = "OmniQA Test Co"
req = urllib.request.Request(sys.argv[1] + "/api/v1/companies/" + c["id"], data=json.dumps({"settings": s}).encode(), method="PUT",
  headers={"X-API-TOKEN": d["token"]["token"], "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest"})
print("company named:", json.load(urllib.request.urlopen(req))["data"]["settings"]["name"])' $B
