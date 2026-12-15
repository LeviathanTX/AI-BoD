#!/usr/bin/env bash
# Quick checks of AI-BoD in its own project: server start-up log lines and a
# one-word Gemini reply through Vertex AI in that project.
set -uo pipefail
cd "$(dirname "$0")/.."
source infra/project.env
echo "== Server log"
gcloud run services logs read ai-bod --project "$PROJECT" --region "$REGION" --limit 40 2>&1 |
  grep -iE "listening|schema|error" | tail -8
echo "== Gemini in $PROJECT"
curl -sS -X POST -H "Authorization: Bearer $(gcloud auth print-access-token)" -H "Content-Type: application/json" \
  "https://aiplatform.googleapis.com/v1/projects/$PROJECT/locations/global/publishers/google/models/gemini-3-flash-preview:generateContent" \
  -d '{"contents":[{"role":"user","parts":[{"text":"Reply with the single word OK"}]}]}' |
  python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["candidates"][0]["content"]["parts"][0]["text"] if "candidates" in d else d)'
