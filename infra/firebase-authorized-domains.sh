#!/usr/bin/env bash
# Adds AI-BoD's addresses to Firebase Auth's authorized domains in
# agent-platform-v1 (keeps every domain already on the list), so password
# reset and email verification links may return to AI-BoD.
set -euo pipefail
PROJECT=agent-platform-v1
URL="https://identitytoolkit.googleapis.com/admin/v2/projects/${PROJECT}/config"
TOKEN=$(gcloud auth print-access-token)
H=(-H "Authorization: Bearer ${TOKEN}" -H "x-goog-user-project: ${PROJECT}" -H "Content-Type: application/json")
CUR=$(curl -s "${H[@]}" "$URL")
echo "$CUR" | python3 -c 'import json,sys; print("Before:", json.load(sys.stdin).get("authorizedDomains"))'
BODY=$(echo "$CUR" | python3 -c '
import json,sys
d=json.load(sys.stdin).get("authorizedDomains",[])
for x in ["ai-bod-820446524820.us-central1.run.app","ai-bod-exzrnfv5ha-uc.a.run.app","ai-bod-845962049214.us-central1.run.app","ai-bod-kx453fj3ja-uc.a.run.app","bod.bearableai.com"]:
    if x not in d: d.append(x)
print(json.dumps({"authorizedDomains":d}))')
curl -s -X PATCH "${H[@]}" "${URL}?updateMask=authorizedDomains" -d "$BODY" \
  | python3 -c 'import json,sys; r=json.load(sys.stdin); print("After:", r.get("authorizedDomains"), r.get("error") or "")'
