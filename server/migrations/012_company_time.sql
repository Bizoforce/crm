-- "Today" and "which day was that" follow the company's time zone, not the server's.
CREATE FUNCTION company_zone() RETURNS text LANGUAGE sql STABLE AS
  $$ SELECT COALESCE((SELECT value FROM settings WHERE key = 'timezone'), 'UTC') $$;

CREATE FUNCTION company_today() RETURNS date LANGUAGE sql STABLE AS
  $$ SELECT (now() AT TIME ZONE company_zone())::date $$;

CREATE FUNCTION company_date(moment timestamptz) RETURNS date LANGUAGE sql STABLE AS
  $$ SELECT (moment AT TIME ZONE company_zone())::date $$;
