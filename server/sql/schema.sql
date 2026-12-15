-- AI-BoD database schema for Cloud SQL (Postgres 16).
-- Fresh, consolidated version of supabase/migrations, adapted for Firebase sign-in:
--   * user ids are Firebase uids (TEXT), not Supabase auth.users UUIDs
--   * auth.uid() reads the uid the server sets per request (set_config('request.jwt.claim.sub', uid, true))
--   * row level security policies are kept, so the app role only ever sees its own rows
-- Safe to run on every start: everything is IF NOT EXISTS / OR REPLACE / DROP-then-CREATE.

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE SCHEMA IF NOT EXISTS auth;

CREATE OR REPLACE FUNCTION auth.uid() RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('request.jwt.claim.sub', true), '')
$$;

CREATE OR REPLACE FUNCTION auth.role() RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN auth.uid() IS NULL THEN 'anon' ELSE 'authenticated' END
$$;

CREATE OR REPLACE FUNCTION public.update_updated_at_column()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

-- users ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  full_name TEXT,
  avatar_url TEXT,
  subscription_tier TEXT DEFAULT 'founder' CHECK (subscription_tier IN ('founder', 'scale-up', 'enterprise')),
  trial_start_date TIMESTAMPTZ DEFAULT NOW(),
  trial_end_date TIMESTAMPTZ DEFAULT NOW() + INTERVAL '7 days',
  is_trial_active BOOLEAN DEFAULT true,
  email_verified BOOLEAN DEFAULT false,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS users_email_idx ON public.users(email);
CREATE INDEX IF NOT EXISTS users_trial_end_date_idx ON public.users(trial_end_date);
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users can read own data" ON public.users;
CREATE POLICY "Users can read own data" ON public.users FOR SELECT USING (auth.uid() = id);
DROP POLICY IF EXISTS "Users can update own data" ON public.users;
CREATE POLICY "Users can update own data" ON public.users FOR UPDATE USING (auth.uid() = id) WITH CHECK (auth.uid() = id);
DROP POLICY IF EXISTS "Users can insert own data" ON public.users;
CREATE POLICY "Users can insert own data" ON public.users FOR INSERT WITH CHECK (auth.uid() = id);

CREATE OR REPLACE FUNCTION public.check_trial_active()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.trial_end_date IS NOT NULL THEN
    NEW.is_trial_active = (NOW() < NEW.trial_end_date);
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS update_trial_active ON public.users;
CREATE TRIGGER update_trial_active BEFORE INSERT OR UPDATE ON public.users
  FOR EACH ROW EXECUTE FUNCTION public.check_trial_active();
DROP TRIGGER IF EXISTS update_users_updated_at ON public.users;
CREATE TRIGGER update_users_updated_at BEFORE UPDATE ON public.users
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- celebrity_advisors (public read; the roster itself lives in the app code) --
CREATE TABLE IF NOT EXISTS public.celebrity_advisors (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  title TEXT NOT NULL,
  company TEXT NOT NULL,
  expertise TEXT[] NOT NULL DEFAULT '{}',
  personality_traits TEXT[] NOT NULL DEFAULT '{}',
  communication_style TEXT NOT NULL,
  avatar_url TEXT,
  bio TEXT NOT NULL,
  investment_thesis TEXT,
  display_order INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE public.celebrity_advisors ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Celebrity advisors are viewable by everyone" ON public.celebrity_advisors;
CREATE POLICY "Celebrity advisors are viewable by everyone" ON public.celebrity_advisors FOR SELECT USING (true);

-- custom_advisors ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.custom_advisors (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  title TEXT NOT NULL,
  company TEXT,
  expertise TEXT[] DEFAULT '{}',
  personality_description TEXT NOT NULL,
  communication_style TEXT NOT NULL,
  background_context TEXT NOT NULL,
  avatar_emoji TEXT DEFAULT '👨‍💼',
  avatar_image TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS custom_advisors_user_id_idx ON public.custom_advisors(user_id);
CREATE INDEX IF NOT EXISTS custom_advisors_user_created_idx ON public.custom_advisors(user_id, created_at DESC);
ALTER TABLE public.custom_advisors ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users can read own advisors" ON public.custom_advisors;
CREATE POLICY "Users can read own advisors" ON public.custom_advisors FOR SELECT USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "Users can create own advisors" ON public.custom_advisors;
CREATE POLICY "Users can create own advisors" ON public.custom_advisors FOR INSERT WITH CHECK (auth.uid() = user_id);
DROP POLICY IF EXISTS "Users can update own advisors" ON public.custom_advisors;
CREATE POLICY "Users can update own advisors" ON public.custom_advisors FOR UPDATE USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
DROP POLICY IF EXISTS "Users can delete own advisors" ON public.custom_advisors;
CREATE POLICY "Users can delete own advisors" ON public.custom_advisors FOR DELETE USING (auth.uid() = user_id);
DROP TRIGGER IF EXISTS update_custom_advisors_updated_at ON public.custom_advisors;
CREATE TRIGGER update_custom_advisors_updated_at BEFORE UPDATE ON public.custom_advisors
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- conversations --------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.conversations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  advisor_id TEXT NOT NULL,
  advisor_type TEXT NOT NULL CHECK (advisor_type IN ('celebrity', 'custom')),
  mode TEXT NOT NULL CHECK (mode IN ('pitch_practice', 'strategic_planning', 'due_diligence', 'quick_consultation')),
  messages JSONB DEFAULT '[]',
  metadata JSONB DEFAULT '{}',
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS conversations_user_id_idx ON public.conversations(user_id);
CREATE INDEX IF NOT EXISTS conversations_updated_at_idx ON public.conversations(updated_at DESC);
CREATE INDEX IF NOT EXISTS conversations_user_mode_updated_idx ON public.conversations(user_id, mode, updated_at DESC);
ALTER TABLE public.conversations ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users can read own conversations" ON public.conversations;
CREATE POLICY "Users can read own conversations" ON public.conversations FOR SELECT USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "Users can create own conversations" ON public.conversations;
CREATE POLICY "Users can create own conversations" ON public.conversations FOR INSERT WITH CHECK (auth.uid() = user_id);
DROP POLICY IF EXISTS "Users can update own conversations" ON public.conversations;
CREATE POLICY "Users can update own conversations" ON public.conversations FOR UPDATE USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
DROP POLICY IF EXISTS "Users can delete own conversations" ON public.conversations;
CREATE POLICY "Users can delete own conversations" ON public.conversations FOR DELETE USING (auth.uid() = user_id);
DROP TRIGGER IF EXISTS update_conversations_updated_at ON public.conversations;
CREATE TRIGGER update_conversations_updated_at BEFORE UPDATE ON public.conversations
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- documents ------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.documents (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  file_type TEXT NOT NULL,
  file_size INTEGER NOT NULL,
  content_text TEXT,
  upload_date TIMESTAMPTZ DEFAULT NOW(),
  analysis_status TEXT DEFAULT 'pending' CHECK (analysis_status IN ('pending', 'processing', 'completed', 'error')),
  analysis_results JSONB,
  category TEXT CHECK (category IN (
    'pitch-deck', 'financial-projections', 'market-research', 'business-plan',
    'term-sheet', 'cap-table', 'legal', 'product-roadmap', 'competitive-analysis',
    'customer-data', 'team-info', 'other')),
  confidentiality_level TEXT DEFAULT 'internal' CHECK (confidentiality_level IN ('public', 'internal', 'confidential', 'restricted')),
  tags TEXT[] DEFAULT '{}',
  metadata JSONB DEFAULT '{}',
  extracted_metrics JSONB DEFAULT '{}',
  company_name TEXT,
  document_date DATE,
  version INTEGER DEFAULT 1,
  parent_document_id UUID REFERENCES public.documents(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  content_search tsvector
);
CREATE INDEX IF NOT EXISTS documents_user_id_idx ON public.documents(user_id);
CREATE INDEX IF NOT EXISTS documents_user_status_idx ON public.documents(user_id, analysis_status);
CREATE INDEX IF NOT EXISTS documents_content_search_idx ON public.documents USING gin(content_search);
ALTER TABLE public.documents ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users can read own documents" ON public.documents;
CREATE POLICY "Users can read own documents" ON public.documents FOR SELECT USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "Users can create own documents" ON public.documents;
CREATE POLICY "Users can create own documents" ON public.documents FOR INSERT WITH CHECK (auth.uid() = user_id);
DROP POLICY IF EXISTS "Users can update own documents" ON public.documents;
CREATE POLICY "Users can update own documents" ON public.documents FOR UPDATE USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
DROP POLICY IF EXISTS "Users can delete own documents" ON public.documents;
CREATE POLICY "Users can delete own documents" ON public.documents FOR DELETE USING (auth.uid() = user_id);
DROP TRIGGER IF EXISTS update_documents_updated_at ON public.documents;
CREATE TRIGGER update_documents_updated_at BEFORE UPDATE ON public.documents
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();
CREATE OR REPLACE FUNCTION public.update_document_search()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.content_search = to_tsvector('english', coalesce(NEW.content_text, ''));
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS documents_content_search_update ON public.documents;
CREATE TRIGGER documents_content_search_update BEFORE INSERT OR UPDATE OF content_text ON public.documents
  FOR EACH ROW EXECUTE FUNCTION public.update_document_search();

-- helper: does the signed-in user own this document?
CREATE OR REPLACE FUNCTION public.owns_document(doc_id uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM public.documents d WHERE d.id = doc_id AND d.user_id = auth.uid())
$$;

-- document_chunks (embeddings: gemini-embedding-001 at 1536 dimensions) ------
CREATE TABLE IF NOT EXISTS public.document_chunks (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  document_id UUID NOT NULL REFERENCES public.documents(id) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL,
  content TEXT NOT NULL,
  content_embedding vector(1536),
  chunk_type TEXT CHECK (chunk_type IN ('text', 'table', 'list', 'summary', 'financial')),
  metadata JSONB DEFAULT '{}',
  token_count INTEGER,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(document_id, chunk_index)
);
CREATE INDEX IF NOT EXISTS document_chunks_document_id_idx ON public.document_chunks(document_id);
CREATE INDEX IF NOT EXISTS document_chunks_embedding_idx ON public.document_chunks
  USING hnsw (content_embedding vector_cosine_ops);
ALTER TABLE public.document_chunks ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users can read own document chunks" ON public.document_chunks;
DROP POLICY IF EXISTS "Users can manage own document chunks" ON public.document_chunks;
CREATE POLICY "Users can manage own document chunks" ON public.document_chunks
  FOR ALL USING (public.owns_document(document_id)) WITH CHECK (public.owns_document(document_id));

-- document_relationships -----------------------------------------------------
CREATE TABLE IF NOT EXISTS public.document_relationships (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  source_document_id UUID NOT NULL REFERENCES public.documents(id) ON DELETE CASCADE,
  target_document_id UUID NOT NULL REFERENCES public.documents(id) ON DELETE CASCADE,
  relationship_type TEXT NOT NULL CHECK (relationship_type IN (
    'references', 'supplements', 'contradicts', 'updates', 'supports',
    'part-of-series', 'alternative-version', 'related-company', 'related-market')),
  confidence_score NUMERIC(3,2) DEFAULT 0.5,
  notes TEXT,
  created_by TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(source_document_id, target_document_id, relationship_type)
);
CREATE INDEX IF NOT EXISTS document_relationships_source_idx ON public.document_relationships(source_document_id);
CREATE INDEX IF NOT EXISTS document_relationships_target_idx ON public.document_relationships(target_document_id);
ALTER TABLE public.document_relationships ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users can manage document relationships" ON public.document_relationships;
CREATE POLICY "Users can manage document relationships" ON public.document_relationships
  FOR ALL USING (public.owns_document(source_document_id) AND public.owns_document(target_document_id))
  WITH CHECK (public.owns_document(source_document_id) AND public.owns_document(target_document_id));

-- financial_metrics ----------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.financial_metrics (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  document_id UUID NOT NULL REFERENCES public.documents(id) ON DELETE CASCADE,
  metric_type TEXT NOT NULL CHECK (metric_type IN (
    'revenue', 'expenses', 'gross-margin', 'net-margin', 'burn-rate',
    'runway', 'arr', 'mrr', 'cac', 'ltv', 'ltv-cac-ratio', 'growth-rate',
    'valuation', 'headcount', 'customers', 'conversion-rate', 'churn-rate',
    'market-size', 'market-share', 'other')),
  metric_name TEXT NOT NULL,
  value NUMERIC,
  value_string TEXT,
  unit TEXT,
  time_period TEXT,
  period_start DATE,
  period_end DATE,
  currency TEXT DEFAULT 'USD',
  confidence_score NUMERIC(3,2),
  extraction_method TEXT DEFAULT 'ai',
  context TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS financial_metrics_document_id_idx ON public.financial_metrics(document_id);
CREATE INDEX IF NOT EXISTS financial_metrics_type_idx ON public.financial_metrics(metric_type);
CREATE INDEX IF NOT EXISTS financial_metrics_period_idx ON public.financial_metrics(period_start, period_end);
ALTER TABLE public.financial_metrics ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users can read own financial metrics" ON public.financial_metrics;
DROP POLICY IF EXISTS "Users can manage own financial metrics" ON public.financial_metrics;
CREATE POLICY "Users can manage own financial metrics" ON public.financial_metrics
  FOR ALL USING (public.owns_document(document_id)) WITH CHECK (public.owns_document(document_id));

-- document_citations ---------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.document_citations (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  source_document_id UUID NOT NULL REFERENCES public.documents(id) ON DELETE CASCADE,
  cited_document_id UUID NOT NULL REFERENCES public.documents(id) ON DELETE CASCADE,
  citation_text TEXT,
  source_chunk_id UUID REFERENCES public.document_chunks(id) ON DELETE SET NULL,
  cited_chunk_id UUID REFERENCES public.document_chunks(id) ON DELETE SET NULL,
  citation_type TEXT CHECK (citation_type IN ('direct-quote', 'paraphrase', 'data-reference', 'concept')),
  page_number INTEGER,
  relevance_score NUMERIC(3,2),
  created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS document_citations_source_idx ON public.document_citations(source_document_id);
CREATE INDEX IF NOT EXISTS document_citations_cited_idx ON public.document_citations(cited_document_id);
ALTER TABLE public.document_citations ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users can manage citations" ON public.document_citations;
CREATE POLICY "Users can manage citations" ON public.document_citations
  FOR ALL USING (public.owns_document(source_document_id) AND public.owns_document(cited_document_id))
  WITH CHECK (public.owns_document(source_document_id) AND public.owns_document(cited_document_id));

-- document_collections / collection_documents ---------------------------------
CREATE TABLE IF NOT EXISTS public.document_collections (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT,
  collection_type TEXT CHECK (collection_type IN (
    'company', 'market-sector', 'investment-round', 'due-diligence', 'portfolio', 'custom')),
  metadata JSONB DEFAULT '{}',
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS document_collections_user_id_idx ON public.document_collections(user_id);
ALTER TABLE public.document_collections ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users can manage own collections" ON public.document_collections;
CREATE POLICY "Users can manage own collections" ON public.document_collections
  FOR ALL USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
DROP TRIGGER IF EXISTS update_document_collections_updated_at ON public.document_collections;
CREATE TRIGGER update_document_collections_updated_at BEFORE UPDATE ON public.document_collections
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE TABLE IF NOT EXISTS public.collection_documents (
  collection_id UUID NOT NULL REFERENCES public.document_collections(id) ON DELETE CASCADE,
  document_id UUID NOT NULL REFERENCES public.documents(id) ON DELETE CASCADE,
  display_order INTEGER DEFAULT 0,
  added_at TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (collection_id, document_id)
);
CREATE INDEX IF NOT EXISTS collection_documents_collection_idx ON public.collection_documents(collection_id);
CREATE INDEX IF NOT EXISTS collection_documents_document_idx ON public.collection_documents(document_id);
ALTER TABLE public.collection_documents ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users can manage collection documents" ON public.collection_documents;
CREATE POLICY "Users can manage collection documents" ON public.collection_documents
  FOR ALL USING (
    EXISTS (SELECT 1 FROM public.document_collections c WHERE c.id = collection_id AND c.user_id = auth.uid())
    AND public.owns_document(document_id))
  WITH CHECK (
    EXISTS (SELECT 1 FROM public.document_collections c WHERE c.id = collection_id AND c.user_id = auth.uid())
    AND public.owns_document(document_id));

-- analysis_queries -----------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.analysis_queries (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  query_text TEXT NOT NULL,
  query_type TEXT CHECK (query_type IN (
    'cross-document-comparison', 'trend-analysis', 'financial-analysis',
    'competitive-analysis', 'market-research', 'due-diligence', 'custom')),
  document_ids UUID[] NOT NULL,
  collection_id UUID REFERENCES public.document_collections(id) ON DELETE SET NULL,
  results JSONB,
  insights JSONB,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  expires_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS analysis_queries_user_id_idx ON public.analysis_queries(user_id);
CREATE INDEX IF NOT EXISTS analysis_queries_type_idx ON public.analysis_queries(query_type);
ALTER TABLE public.analysis_queries ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users can manage own queries" ON public.analysis_queries;
CREATE POLICY "Users can manage own queries" ON public.analysis_queries
  FOR ALL USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);

-- usage_stats ----------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.usage_stats (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id TEXT NOT NULL UNIQUE REFERENCES public.users(id) ON DELETE CASCADE,
  ai_advisor_hours_used NUMERIC DEFAULT 0,
  document_analyses_used INTEGER DEFAULT 0,
  pitch_practice_sessions_used INTEGER DEFAULT 0,
  custom_advisors_created INTEGER DEFAULT 0,
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
ALTER TABLE public.usage_stats ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users can read own stats" ON public.usage_stats;
CREATE POLICY "Users can read own stats" ON public.usage_stats FOR SELECT USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "Users can update own stats" ON public.usage_stats;
CREATE POLICY "Users can update own stats" ON public.usage_stats FOR UPDATE USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
DROP POLICY IF EXISTS "Users can insert own stats" ON public.usage_stats;
CREATE POLICY "Users can insert own stats" ON public.usage_stats FOR INSERT WITH CHECK (auth.uid() = user_id);
DROP TRIGGER IF EXISTS update_usage_stats_updated_at ON public.usage_stats;
CREATE TRIGGER update_usage_stats_updated_at BEFORE UPDATE ON public.usage_stats
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- user_events / analytics_summary ---------------------------------------------
CREATE TABLE IF NOT EXISTS public.user_events (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id TEXT REFERENCES public.users(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  event_category TEXT NOT NULL,
  event_name TEXT NOT NULL,
  event_data JSONB DEFAULT '{}'::jsonb,
  page_url TEXT,
  referrer TEXT,
  user_agent TEXT,
  ip_address INET,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS user_events_user_created_idx ON public.user_events(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS user_events_session_id_idx ON public.user_events(session_id);
CREATE INDEX IF NOT EXISTS user_events_category_type_created_idx ON public.user_events(event_category, event_type, created_at DESC);
ALTER TABLE public.user_events ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users can read own events" ON public.user_events;
CREATE POLICY "Users can read own events" ON public.user_events FOR SELECT USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "Allow event tracking" ON public.user_events;
CREATE POLICY "Allow event tracking" ON public.user_events FOR INSERT WITH CHECK (user_id IS NULL OR auth.uid() = user_id);

CREATE TABLE IF NOT EXISTS public.analytics_summary (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  date DATE NOT NULL,
  metric_type TEXT NOT NULL,
  metric_name TEXT NOT NULL,
  metric_value NUMERIC NOT NULL,
  metadata JSONB DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(date, metric_type, metric_name)
);
CREATE INDEX IF NOT EXISTS analytics_summary_date_idx ON public.analytics_summary(date DESC);
ALTER TABLE public.analytics_summary ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Authenticated users can read summary" ON public.analytics_summary;
CREATE POLICY "Authenticated users can read summary" ON public.analytics_summary FOR SELECT USING (auth.role() = 'authenticated');

-- functions the app calls by name ---------------------------------------------
CREATE OR REPLACE FUNCTION public.find_similar_chunks(
  query_embedding vector(1536),
  match_threshold float DEFAULT 0.7,
  match_count int DEFAULT 10,
  filter_document_ids uuid[] DEFAULT NULL
)
RETURNS TABLE (chunk_id uuid, document_id uuid, content text, similarity float, chunk_type text, metadata jsonb)
LANGUAGE sql STABLE AS $$
  SELECT dc.id, dc.document_id, dc.content,
         1 - (dc.content_embedding <=> query_embedding) AS similarity,
         dc.chunk_type, dc.metadata
  FROM public.document_chunks dc
  JOIN public.documents d ON d.id = dc.document_id
  WHERE (filter_document_ids IS NULL OR dc.document_id = ANY(filter_document_ids))
    AND d.user_id = auth.uid()
    AND 1 - (dc.content_embedding <=> query_embedding) > match_threshold
  ORDER BY dc.content_embedding <=> query_embedding
  LIMIT match_count
$$;

CREATE OR REPLACE FUNCTION public.get_document_network(root_document_id uuid, max_depth int DEFAULT 2)
RETURNS TABLE (document_id uuid, filename text, relationship_path text[], depth int)
LANGUAGE sql STABLE AS $$
  WITH RECURSIVE doc_tree AS (
    SELECT d.id AS doc_id, d.filename AS fname, ARRAY[d.filename]::text[] AS path, 0 AS lvl
    FROM public.documents d
    WHERE d.id = root_document_id AND d.user_id = auth.uid()
    UNION ALL
    SELECT d.id, d.filename, dt.path || d.filename, dt.lvl + 1
    FROM doc_tree dt
    JOIN public.document_relationships dr
      ON dr.source_document_id = dt.doc_id OR dr.target_document_id = dt.doc_id
    JOIN public.documents d
      ON d.id = CASE WHEN dr.source_document_id = dt.doc_id THEN dr.target_document_id ELSE dr.source_document_id END
    WHERE dt.lvl < max_depth AND d.user_id = auth.uid() AND d.id <> dt.doc_id
  )
  SELECT DISTINCT ON (doc_id) doc_id, fname, path, lvl
  FROM doc_tree
  ORDER BY doc_id, lvl
$$;

CREATE OR REPLACE FUNCTION public.compare_financial_metrics(document_ids_array uuid[], metric_types_filter text[] DEFAULT NULL)
RETURNS TABLE (metric_type text, metric_name text, document_id uuid, filename text, value numeric,
               unit text, time_period text, period_start date, period_end date)
LANGUAGE sql STABLE AS $$
  SELECT fm.metric_type, fm.metric_name, fm.document_id, d.filename, fm.value,
         fm.unit, fm.time_period, fm.period_start, fm.period_end
  FROM public.financial_metrics fm
  JOIN public.documents d ON d.id = fm.document_id
  WHERE fm.document_id = ANY(document_ids_array)
    AND d.user_id = auth.uid()
    AND (metric_types_filter IS NULL OR fm.metric_type = ANY(metric_types_filter))
  ORDER BY fm.metric_type, fm.period_start NULLS LAST, d.filename
$$;
