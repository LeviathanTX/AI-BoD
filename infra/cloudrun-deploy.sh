#!/usr/bin/env bash
# Build and deploy AI-BoD to Cloud Run in agent-platform-v1 (run in Cloud Shell
# as bearable@bearableai.com). Safe to re-run. Deploys to the Cloud Run test
# address only; it never touches bod.bearableai.com DNS.
#
# Settings live in Secret Manager. This script creates any that are missing,
# empty. Their values are added by hand in the Secret Manager console:
#   aibod-supabase-url, aibod-supabase-anon-key   (needed for the page to load)
#   aibod-aws-access-key-id, aibod-aws-secret-access-key,
#   aibod-claude-api-key, aibod-openai-api-key     (needed for the AI features)
set -euo pipefail
cd "$(dirname "$0")/.."

PROJECT=agent-platform-v1
REGION=us-central1
SERVICE=ai-bod
RUNTIME_SA="aibod-runtime@${PROJECT}.iam.gserviceaccount.com"
DEPLOYER_SA="deployer@${PROJECT}.iam.gserviceaccount.com"
BUILD_SECRETS="aibod-supabase-url aibod-supabase-anon-key"
declare -A RUNTIME_SECRETS=(
  [AWS_ACCESS_KEY_ID]=aibod-aws-access-key-id
  [AWS_SECRET_ACCESS_KEY]=aibod-aws-secret-access-key
  [CLAUDE_API_KEY]=aibod-claude-api-key
  [OPENAI_API_KEY]=aibod-openai-api-key
)

gcloud config set project "$PROJECT" >/dev/null
gcloud services enable run.googleapis.com cloudbuild.googleapis.com \
  artifactregistry.googleapis.com secretmanager.googleapis.com

gcloud iam service-accounts describe "$RUNTIME_SA" >/dev/null 2>&1 ||
  gcloud iam service-accounts create aibod-runtime --display-name="AI-BoD Cloud Run runtime"

has_value() { gcloud secrets versions list "$1" --filter=state=enabled --limit=1 --format='value(name)' 2>/dev/null | grep -q .; }

for s in $BUILD_SECRETS "${RUNTIME_SECRETS[@]}"; do
  gcloud secrets describe "$s" >/dev/null 2>&1 ||
    gcloud secrets create "$s" --replication-policy=automatic --quiet
done
for s in $BUILD_SECRETS; do
  gcloud secrets add-iam-policy-binding "$s" --member="serviceAccount:${DEPLOYER_SA}" \
    --role=roles/secretmanager.secretAccessor --quiet >/dev/null
done
for s in "${RUNTIME_SECRETS[@]}"; do
  gcloud secrets add-iam-policy-binding "$s" --member="serviceAccount:${RUNTIME_SA}" \
    --role=roles/secretmanager.secretAccessor --quiet >/dev/null
done

missing=""
for s in $BUILD_SECRETS; do has_value "$s" || missing="$missing $s"; done
if [ -n "$missing" ]; then
  echo
  echo "STOPPED: these settings have no value yet in Secret Manager:$missing"
  echo "Add them at https://console.cloud.google.com/security/secret-manager?project=${PROJECT}"
  exit 1
fi

TAG="$(git rev-parse --short HEAD)-$(date +%s)"
IMAGE="${REGION}-docker.pkg.dev/${PROJECT}/app/${SERVICE}:${TAG}"
gcloud builds submit --region="$REGION" --config=infra/cloudbuild-image.yaml \
  --service-account="projects/${PROJECT}/serviceAccounts/${DEPLOYER_SA}" \
  --substitutions="_IMAGE=${IMAGE}" .

secret_flags=""
for envname in "${!RUNTIME_SECRETS[@]}"; do
  s="${RUNTIME_SECRETS[$envname]}"
  if has_value "$s"; then secret_flags="${secret_flags:+$secret_flags,}${envname}=${s}:latest"; fi
done

URL="$(gcloud run services describe "$SERVICE" --region="$REGION" --format='value(status.url)' 2>/dev/null || true)"
gcloud run deploy "$SERVICE" --image="$IMAGE" --region="$REGION" \
  --service-account="$RUNTIME_SA" --cpu=1 --memory=1Gi --min-instances=0 \
  --max-instances=3 --timeout=60 --no-invoker-iam-check \
  --update-env-vars="AWS_REGION=us-east-1,ALLOWED_ORIGINS=${URL}" \
  ${secret_flags:+--update-secrets="$secret_flags"} --quiet

echo
echo "AI-BoD test address: $(gcloud run services describe "$SERVICE" --region="$REGION" --format='value(status.url)')"
echo "AI keys attached: ${secret_flags:-none yet}" | sed 's/=[^,]*:latest//g'
