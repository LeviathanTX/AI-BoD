#!/usr/bin/env bash
# Deletes the old AI-BoD copy in agent-platform-v1 (Jeff approved Dec 15).
# Leaves Rosie's web service, its repo and every other resource alone.
set -u
P=agent-platform-v1
R=us-central1
SA=aibod-runtime@$P.iam.gserviceaccount.com
echo "== Cloud Run ai-bod"
gcloud run services delete ai-bod --project $P --region $R --quiet
echo "== Cloud SQL aibod-db"
gcloud sql instances patch aibod-db --project $P --no-deletion-protection --quiet >/dev/null 2>&1
gcloud sql instances delete aibod-db --project $P --quiet
echo "== Secrets"
for s in $(gcloud secrets list --project $P --filter="name~^projects/.*/secrets/aibod-" --format="value(name)"); do
  gcloud secrets delete "$s" --project $P --quiet
done
echo "== Project roles for $SA"
for role in roles/aiplatform.user roles/cloudsql.client; do
  gcloud projects remove-iam-policy-binding $P --member="serviceAccount:$SA" --role=$role --quiet >/dev/null && echo "removed $role"
done
echo "== Service account"
gcloud iam service-accounts delete $SA --project $P --quiet
echo "== ai-bod images (repo app stays for Rosie)"
gcloud artifacts docker images delete $R-docker.pkg.dev/$P/app/ai-bod --delete-tags --quiet
echo "== What's left"
gcloud run services list --project $P --format="value(metadata.name)"
gcloud sql instances list --project $P --format="value(name)"
gcloud secrets list --project $P --filter="name~aibod" --format="value(name)"
echo DELETE-DONE
