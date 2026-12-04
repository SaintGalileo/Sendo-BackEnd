-- Normalize merchants.preparation_time to "<min>-<max> min" / "<n> min" (no extra spaces around '-')
UPDATE public.merchants
SET preparation_time = CASE
  WHEN preparation_time IS NULL OR btrim(preparation_time) = '' THEN '45-60 min'
  WHEN preparation_time ~ '\d+\s*[-–—to]+\s*\d+' THEN
    regexp_replace(
      regexp_replace(preparation_time, '.*?(\d+)\s*(?:[-–—]|to)\s*(\d+).*', '\1-\2 min', 'i'),
      '\s+', ' ', 'g'
    )
  WHEN preparation_time ~ '\d+' THEN
    regexp_replace(preparation_time, '.*?(\d+).*', '\1 min')
  ELSE '45-60 min'
END
WHERE preparation_time IS NULL
   OR preparation_time !~ '^\d+(?:-\d+)? min$';
