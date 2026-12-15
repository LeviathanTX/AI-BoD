#!/usr/bin/env bash
# One-time: give AI-BoD its own Google Cloud project (run in Cloud Shell as
# bearable@bearableai.com). It sits beside agent-platform-v1, on the same
# Bearable billing account, and keeps using agent-platform-v1's Firebase
# sign-in (the shared Bearable login). Safe to re-run: it skips what exists.
set -uo pipefail
cd "$(dirname "$0")/.."
source infra/project.env
AUTH_SRC=agent-platform-v1

echo "== Project $PROJECT"
if ! gcloud projects describe "$PROJECT" >/dev/null 2>&1; then
  PARENT_TYPE="$(gcloud projects describe "$AUTH_SRC" --format='value(parent.type)')"
  PARENT_ID="$(gcloud projects describe "$AUTH_SRC" --format='value(parent.id)')"
  case "$PARENT_TYPE" in
    organization) PARENT_FLAG="--organization=$PARENT_ID" ;;
    folder) PARENT_FLAG="--folder=$PARENT_ID" ;;
    *) PARENT_FLAG="" ;;
  esac
  gcloud projects create "$PROJECT" --name="AI-BoD" $PARENT_FLAG || { echo "STOPPED: could not create $PROJECT"; exit 1; }
fi

echo "== Billing (same account as $AUTH_SRC)"
BILLING="$(gcloud billing projects describe "$AUTH_SRC" --format='value(billingAccountName)' | sed 's#billingAccounts/##')"
[ -n "$BILLING" ] || { echo "STOPPED: could not read the billing account of $AUTH_SRC"; exit 1; }
CUR="$(gcloud billing projects describe "$PROJECT" --format='value(billingAccountName)' | sed 's#billingAccounts/##')"
[ "$CUR" = "$BILLING" ] || gcloud billing projects link "$PROJECT" --billing-account="$BILLING" >/dev/null ||
  { echo "STOPPED: could not link billing"; exit 1; }
echo "Billing linked"

gcloud config set project "$PROJECT" >/dev/null
echo "== Turning on services (a minute or two)"
gcloud services enable run.googleapis.com cloudbuild.googleapis.com \
  artifactregistry.googleapis.com secretmanager.googleapis.com \
  sqladmin.googleapis.com aiplatform.googleapis.com iam.googleapis.com \
  storage.googleapis.com || { echo "STOPPED: could not turn on services"; exit 1; }

echo "== Image registry"
gcloud artifacts repositories describe app --location="$REGION" >/dev/null 2>&1 ||
  gcloud artifacts repositories create app --repository-format=docker --location="$REGION" --quiet

echo "== Service accounts"
for sa in aibod-runtime deployer; do
  gcloud iam service-accounts describe "${sa}@${PROJECT}.iam.gserviceaccount.com" >/dev/null 2>&1 ||
    gcloud iam service-accounts create "$sa" --display-name="AI-BoD $sa" --quiet
done
sleep 10
bind() { gcloud projects add-iam-policy-binding "$PROJECT" --member="serviceAccount:$1@${PROJECT}.iam.gserviceaccount.com" \
  --role="$2" --condition=None --quiet >/dev/null && echo "  $1: $2"; }
bind aibod-runtime roles/cloudsql.client
bind aibod-runtime roles/aiplatform.user
bind deployer roles/artifactregistry.writer
bind deployer roles/logging.logWriter
bind deployer roles/storage.objectViewer

echo "== Database"
bash infra/cloudsql-setup.sh
