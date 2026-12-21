-- Normalize merchants.preparation_time to "<min>-<max>" / "<n>" (no extra spaces or "min" suffix)
UPDATE public.merchants
SET preparation_time = CASE
  WHEN preparation_time IS NULL OR btrim(preparation_time) = '' THEN '45-60'
  WHEN preparation_time ~ '\d+\s*(?:[-–—]|to)\s*\d+' THEN
    regexp_replace(preparation_time, '.*?(\d+)\s*(?:[-–—]|to)\s*(\d+).*', '\1-\2', 'i')
  WHEN preparation_time ~ '\d+' THEN
    regexp_replace(preparation_time, '.*?(\d+).*', '\1')
  ELSE '45-60'
END
WHERE preparation_time IS NULL
   OR preparation_time !~ '^\d+(?:-\d+)?$';
