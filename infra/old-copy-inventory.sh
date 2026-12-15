#!/usr/bin/env bash
# Read-only: list the old AI-BoD pieces in agent-platform-v1 before deleting them.
P=agent-platform-v1
R=us-central1
echo "== Cloud Run services in $P"
gcloud run services list --project $P --region $R --format="table(metadata.name,spec.template.spec.serviceAccountName,status.url)"
echo "== Domain mappings in $P"
gcloud beta run domain-mappings list --project $P --region $R 2>&1 | head -20
echo "== Cloud SQL instances in $P"
gcloud sql instances list --project $P --format="table(name,databaseVersion,settings.tier,state,settings.deletionProtectionEnabled)"
echo "== Databases in aibod-db"
gcloud sql databases list --instance aibod-db --project $P --format="value(name)"
echo "== Users in aibod-db"
gcloud sql users list --instance aibod-db --project $P --format="value(name)"
echo "== Secrets in $P named aibod"
gcloud secrets list --project $P --filter="name~aibod" --format="value(name)"
echo "== Service accounts in $P named aibod"
gcloud iam service-accounts list --project $P --filter="email~aibod" --format="value(email)"
echo "== Project roles held by aibod-runtime"
gcloud projects get-iam-policy $P --flatten="bindings[].members" --filter="bindings.members~aibod-runtime" --format="value(bindings.role)"
echo "== Artifact Registry repos in $P"
gcloud artifacts repositories list --project $P --location $R --format="value(name)"
echo "== ai-bod images"
gcloud artifacts docker images list $R-docker.pkg.dev/$P/app/ai-bod --format="value(version)" 2>&1 | head -5
echo "== Cloud Build triggers"
gcloud builds triggers list --project $P --format="value(name)" 2>&1 | head
echo INVENTORY-DONE
