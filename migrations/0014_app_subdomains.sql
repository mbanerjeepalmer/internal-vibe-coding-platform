ALTER TABLE apps ADD COLUMN subdomain TEXT;
CREATE UNIQUE INDEX apps_subdomain_unique ON apps(subdomain) WHERE subdomain IS NOT NULL;

-- The Romanian Reader deployment already exists under its App-ID hostname.
-- Adopt the requested stable hostname when this schema reaches production.
UPDATE apps
SET subdomain = 'romanian-reader'
WHERE id = '60ef99d8-c07d-4d6c-8c86-2460f12141a0';
