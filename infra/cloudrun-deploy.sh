#!/usr/bin/env bash
# Build and deploy AI-BoD to Cloud Run in AI-BoD's own project (run in Cloud Shell
# as bearable@bearableai.com). Safe to re-run. Deploys to the Cloud Run test
# address only; it never touches bod.bearableai.com DNS.
#
# Needs infra/cloudsql-setup.sh to have run once (database + its passwords).
# Sign-in uses agent-platform-v1's Firebase Auth (same user pool as Rosie).
# AI runs on Gemini through Vertex AI with the service account, so no key is
# needed. Optional keys, added by hand in the Secret Manager console, switch
# the matching advisors to those providers:
#   aibod-claude-api-key, aibod-openai-api-key
set -euo pipefail
cd "$(dirname "$0")/.."

source infra/project.env
SERVICE=ai-bod
INSTANCE="${PROJECT}:${REGION}:aibod-db"
RUNTIME_SA="aibod-runtime@${PROJECT}.iam.gserviceaccount.com"
DEPLOYER_SA="deployer@${PROJECT}.iam.gserviceaccount.com"
declare -A SECRETS=(
  [DB_OWNER_PASSWORD]=aibod-db-owner-password
  [DB_APP_PASSWORD]=aibod-db-app-password
  [CLAUDE_API_KEY]=aibod-claude-api-key
  [OPENAI_API_KEY]=aibod-openai-api-key
)

gcloud config set project "$PROJECT" >/dev/null
gcloud services enable run.googleapis.com cloudbuild.googleapis.com \
  artifactregistry.googleapis.com secretmanager.googleapis.com \
  sqladmin.googleapis.com aiplatform.googleapis.com

has_value() { gcloud secrets versions list "$1" --filter=state=enabled --limit=1 --format='value(name)' 2>/dev/null | grep -q .; }

for s in "${SECRETS[@]}"; do
  gcloud secrets describe "$s" >/dev/null 2>&1 ||
    gcloud secrets create "$s" --replication-policy=automatic --quiet
  gcloud secrets add-iam-policy-binding "$s" --member="serviceAccount:${RUNTIME_SA}" \
    --role=roles/secretmanager.secretAccessor --quiet >/dev/null
done
for s in aibod-db-owner-password aibod-db-app-password; do
  has_value "$s" || { echo "STOPPED: run infra/cloudsql-setup.sh first ($s is empty)"; exit 1; }
done

# Public Firebase web config (the same values Rosie's page uses).
TOKEN="$(gcloud auth print-access-token)"
API="https://firebase.googleapis.com/v1beta1/projects/${AUTH_PROJECT}"
APP_ID="$(curl -fsS -H "Authorization: Bearer $TOKEN" -H "x-goog-user-project: $AUTH_PROJECT" "$API/webApps" |
  python3 -c 'import json,sys; a=json.load(sys.stdin).get("apps",[]); print(a[0]["appId"] if a else "")')"
[ -n "$APP_ID" ] || { echo "STOPPED: no Firebase web app found in $AUTH_PROJECT"; exit 1; }
WEB_CONFIG="$(curl -fsS -H "Authorization: Bearer $TOKEN" -H "x-goog-user-project: $AUTH_PROJECT" "$API/webApps/$APP_ID/config" |
  python3 -c 'import json,sys; c=json.load(sys.stdin); print(json.dumps({k:c[k] for k in ("apiKey","authDomain","projectId","appId","messagingSenderId","storageBucket") if c.get(k)}))')"

TAG="$(git rev-parse --short HEAD)-$(date +%s)"
IMAGE="${REGION}-docker.pkg.dev/${PROJECT}/app/${SERVICE}:${TAG}"
gcloud builds submit --region="$REGION" --config=infra/cloudbuild-image.yaml \
  --service-account="projects/${PROJECT}/serviceAccounts/${DEPLOYER_SA}" \
  --substitutions="_IMAGE=${IMAGE}" .

secret_flags=""
for envname in "${!SECRETS[@]}"; do
  s="${SECRETS[$envname]}"
  if has_value "$s"; then secret_flags="${secret_flags:+$secret_flags,}${envname}=${s}:latest"; fi
done

URL="$(gcloud run services describe "$SERVICE" --region="$REGION" --format='value(status.url)' 2>/dev/null || true)"
ENV_FILE="$(mktemp)"
python3 - "$ENV_FILE" "$WEB_CONFIG" "$URL" "$INSTANCE" "$AUTH_PROJECT" "$PROJECT" <<'PY'
import json, sys
path, web, url, instance, auth_project, project = sys.argv[1:]
env = {
  "DB_SOCKET": f"/cloudsql/{instance}",
  "DB_NAME": "aibod",
  "FIREBASE_PROJECT_ID": auth_project,
  "VERTEX_PROJECT": project,
  "FIREBASE_WEB_CONFIG": web,
  "ALLOWED_ORIGINS": url,
}
with open(path, "w") as f:
    for k, v in env.items():
        f.write(f"{k}: {json.dumps(v)}\n")
PY

gcloud run deploy "$SERVICE" --image="$IMAGE" --region="$REGION" \
  --service-account="$RUNTIME_SA" --cpu=1 --memory=1Gi --min-instances=0 \
  --max-instances=3 --timeout=300 --no-invoker-iam-check \
  --add-cloudsql-instances="$INSTANCE" \
  --env-vars-file="$ENV_FILE" --set-secrets="$secret_flags" --quiet
rm -f "$ENV_FILE"

echo
echo "AI-BoD test address: $(gcloud run services describe "$SERVICE" --region="$REGION" --format='value(status.url)')"
echo "Optional AI keys attached: $(echo "$secret_flags" | tr ',' '\n' | grep -E 'CLAUDE|OPENAI' | cut -d= -f1 | paste -sd, - || true)"
