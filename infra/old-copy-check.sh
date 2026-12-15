#!/usr/bin/env bash
# Read-only: details needed before deleting the old AI-BoD copy.
P=agent-platform-v1
echo "== SQL instances"
gcloud sql instances list --project $P --format="value(name,settings.tier,state,settings.deletionProtectionEnabled)"
echo "== Secret versions (state only, never values)"
for s in $(gcloud secrets list --project $P --filter="name~aibod" --format="value(name)"); do
  echo "$s: $(gcloud secrets versions list $s --project $P --format='value(state)' | tr '\n' ' ')"
done
echo "== Who uses aibod-runtime"
gcloud run services list --project $P --format="value(metadata.name,spec.template.spec.serviceAccountName)" | grep aibod
echo CHECK-DONE
