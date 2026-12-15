#!/usr/bin/env bash
# First deploy of AI-BoD to Cloud Run in agent-platform-v1 (run in Cloud Shell
# as bearable@bearableai.com). Safe to re-run. Puts the app at its Cloud Run
# test address only; it does not touch bod.bearableai.com DNS.
# AI keys are not set here: the AI features stay off until they are added in
# Secret Manager.
set -euo pipefail
cd "$(dirname "$0")/.."

PROJECT=agent-platform-v1
REGION=us-central1
SERVICE=ai-bod
SA_NAME=aibod-runtime
SA="${SA_NAME}@${PROJECT}.iam.gserviceaccount.com"

gcloud config set project "$PROJECT"
gcloud services enable run.googleapis.com cloudbuild.googleapis.com \
  artifactregistry.googleapis.com secretmanager.googleapis.com

gcloud artifacts repositories describe app --location="$REGION" >/dev/null 2>&1 ||
  gcloud artifacts repositories create app --repository-format=docker --location="$REGION"

gcloud iam service-accounts describe "$SA" >/dev/null 2>&1 ||
  gcloud iam service-accounts create "$SA_NAME" --display-name="AI-BoD Cloud Run runtime"

TAG="$(git rev-parse --short HEAD)"
IMAGE="${REGION}-docker.pkg.dev/${PROJECT}/app/${SERVICE}:${TAG}"

# Build as the project's deployer service account (the default compute account
# cannot read the build source bucket in this project).
gcloud builds submit --region="$REGION" --config=infra/cloudbuild-image.yaml \
  --service-account="projects/${PROJECT}/serviceAccounts/deployer@${PROJECT}.iam.gserviceaccount.com" \
  --substitutions="_IMAGE=${IMAGE},_SUPABASE_URL=${SUPABASE_URL:-},_SUPABASE_ANON_KEY=${SUPABASE_ANON_KEY:-}" .

gcloud run deploy "$SERVICE" --image="$IMAGE" --region="$REGION" \
  --service-account="$SA" --cpu=1 --memory=1Gi --min-instances=0 \
  --max-instances=3 --timeout=60 --no-invoker-iam-check \
  --set-env-vars=AWS_REGION=us-east-1 --quiet

URL="$(gcloud run services describe "$SERVICE" --region="$REGION" --format='value(status.url)')"
gcloud run services update "$SERVICE" --region="$REGION" \
  --update-env-vars="ALLOWED_ORIGINS=${URL}" --quiet

echo
echo "AI-BoD test address: ${URL}"
