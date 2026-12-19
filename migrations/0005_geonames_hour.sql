-- Keep the existing daily counter, including reservations from the running Worker.
INSERT OR IGNORE INTO provider_budget (provider, day, calls)
VALUES ('geonames', date('now'), 0);

CREATE TABLE IF NOT EXISTS geonames_hour (
  id INTEGER PRIMARY KEY,
  expires_at REAL NOT NULL
);

-- Old counts have no timestamps. Assume the latest possible reservation time
-- for up to one hour after migration, without charging the daily counter again.
WITH RECURSIVE legacy(remaining, expiry) AS (
  SELECT calls, min(unixepoch('now', 'subsec'), unixepoch(day, '+1 day')) + 3600
  FROM provider_budget
  WHERE provider = 'geonames' AND calls > 0
    AND unixepoch(day, '+1 day', '+1 hour') > unixepoch('now', 'subsec')
    AND NOT EXISTS (SELECT 1 FROM geonames_hour)
  UNION ALL
  SELECT remaining - 1, expiry FROM legacy WHERE remaining > 1
)
INSERT INTO geonames_hour (expires_at) SELECT expiry FROM legacy;

-- Each successful daily reservation appends exactly once, even during rollout.
-- Evict only the oldest expired entry per insert. This bounds storage at peak
-- hourly usage and keeps IDs contiguous for the Nth-newest lookup.
CREATE TRIGGER IF NOT EXISTS geonames_reservation
AFTER UPDATE OF calls ON provider_budget WHEN NEW.provider = 'geonames'
BEGIN
  DELETE FROM geonames_hour
  WHERE id = (SELECT min(id) FROM geonames_hour)
    AND expires_at <= unixepoch('now', 'subsec');
  INSERT INTO geonames_hour (expires_at) VALUES (unixepoch('now', 'subsec') + 3600);
END;
