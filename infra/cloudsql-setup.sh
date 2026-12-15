#!/usr/bin/env bash
# One-time setup of AI-BoD's database on Cloud SQL in agent-platform-v1 (run in
# Cloud Shell as bearable@bearableai.com). Safe to re-run: it skips what exists.
# Passwords are generated here and go straight into Secret Manager; they are
# never printed.
set -euo pipefail
PROJECT=agent-platform-v1
REGION=us-central1
INSTANCE=aibod-db
DB=aibod
RUNTIME_SA="aibod-runtime@${PROJECT}.iam.gserviceaccount.com"

gcloud config set project "$PROJECT" >/dev/null
gcloud services enable sqladmin.googleapis.com

if ! gcloud sql instances describe "$INSTANCE" >/dev/null 2>&1; then
  echo "Creating Cloud SQL instance $INSTANCE (takes about 10 minutes)..."
  gcloud sql instances create "$INSTANCE" --database-version=POSTGRES_16 \
    --edition=enterprise --tier=db-f1-micro --region="$REGION" \
    --storage-type=SSD --storage-size=10 --storage-auto-increase \
    --backup-start-time=08:00 --database-flags=cloudsql.iam_authentication=off
fi

gcloud sql databases describe "$DB" --instance="$INSTANCE" >/dev/null 2>&1 ||
  gcloud sql databases create "$DB" --instance="$INSTANCE"

new_secret() { # name: create with a random value if it has none yet
  gcloud secrets describe "$1" >/dev/null 2>&1 ||
    gcloud secrets create "$1" --replication-policy=automatic --quiet
  if ! gcloud secrets versions list "$1" --filter=state=enabled --limit=1 --format='value(name)' | grep -q .; then
    openssl rand -base64 36 | tr -d '/+=\n' | gcloud secrets versions add "$1" --data-file=- >/dev/null
    echo "Generated a value for $1"
  fi
  gcloud secrets add-iam-policy-binding "$1" --member="serviceAccount:${RUNTIME_SA}" \
    --role=roles/secretmanager.secretAccessor --quiet >/dev/null
}
new_secret aibod-db-owner-password
new_secret aibod-db-app-password

if ! gcloud sql users list --instance="$INSTANCE" --format='value(name)' | grep -qx aibod_owner; then
  gcloud sql users create aibod_owner --instance="$INSTANCE" \
    --password="$(gcloud secrets versions access latest --secret=aibod-db-owner-password)"
fi

for role in roles/cloudsql.client roles/aiplatform.user; do
  gcloud projects add-iam-policy-binding "$PROJECT" --member="serviceAccount:${RUNTIME_SA}" \
    --role="$role" --condition=None --quiet >/dev/null
done
echo "Database ready: $(gcloud sql instances describe "$INSTANCE" --format='value(connectionName)')"
