-- One shared counter. Rotate the UTC date in the same statement that reserves a call.
CREATE TABLE IF NOT EXISTS provider_budget (
  provider TEXT PRIMARY KEY,
  day TEXT NOT NULL,
  calls INTEGER NOT NULL
);
