-- One cookout mention per personal-hub ticket after the first failed doorbell ring.
-- References only: ticket ref and time. No titles, tokens, or destinations.
CREATE TABLE IF NOT EXISTS ee_hub_doorbell_cookout_notified (
  record_ref TEXT PRIMARY KEY,
  notified_at INTEGER NOT NULL
);
