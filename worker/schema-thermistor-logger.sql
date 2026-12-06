-- Table for the 16-channel thermistor data logger (ESP32-C6).
-- Run once in the D1 console (Storage & Databases -> D1 -> env_telemetry_db -> Console).
-- The existing `readings` table is not touched.

CREATE TABLE IF NOT EXISTS logger_readings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id TEXT NOT NULL,
  boot INTEGER NOT NULL,      -- random id the device picks at power-on
  seq INTEGER NOT NULL,       -- sample counter since that power-on
  ts INTEGER NOT NULL,        -- unix seconds (server clock minus sample age)
  t1 REAL, t2 REAL, t3 REAL, t4 REAL, t5 REAL, t6 REAL, t7 REAL, t8 REAL,
  t9 REAL, t10 REAL, t11 REAL, t12 REAL, t13 REAL, t14 REAL, t15 REAL, t16 REAL,
  sht_temp_c REAL,
  sht_rh REAL,
  batt_v REAL,                -- NULL when no battery is connected
  batt_pct INTEGER,
  rssi INTEGER,               -- Wi-Fi RSSI of the upload that carried this row
  UNIQUE (device_id, boot, seq)
);

CREATE INDEX IF NOT EXISTS idx_logger_readings_device_ts
  ON logger_readings (device_id, ts);
