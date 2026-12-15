#!/usr/bin/env bash
# Connects bod.bearableai.com to the ai-bod Cloud Run service and prints the
# DNS record Cloudflare needs.
set -uo pipefail
REGION=us-central1
DOMAIN=bod.bearableai.com
echo "== Existing domain mappings"
gcloud beta run domain-mappings list --region "$REGION" 2>&1 | head -20
echo "== Domains verified for this account"
gcloud domains list-user-verified 2>&1 | head -20
echo "== Creating mapping for $DOMAIN"
gcloud beta run domain-mappings create --service ai-bod --domain "$DOMAIN" --region "$REGION" 2>&1 | tail -15
echo "== DNS records for $DOMAIN"
gcloud beta run domain-mappings describe --domain "$DOMAIN" --region "$REGION" \
  --format='table(status.resourceRecords[].type, status.resourceRecords[].name, status.resourceRecords[].rrdata)' 2>&1 | tail -6
