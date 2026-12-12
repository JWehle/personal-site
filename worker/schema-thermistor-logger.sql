CREATE TABLE IF NOT EXISTS logger_readings (id INTEGER PRIMARY KEY AUTOINCREMENT, device_id TEXT NOT NULL, boot INTEGER NOT NULL, seq INTEGER NOT NULL, ts INTEGER NOT NULL, t1 REAL, t2 REAL, t3 REAL, t4 REAL, t5 REAL, t6 REAL, t7 REAL, t8 REAL, t9 REAL, t10 REAL, t11 REAL, t12 REAL, t13 REAL, t14 REAL, t15 REAL, t16 REAL, sht_temp_c REAL, sht_rh REAL, batt_v REAL, batt_pct INTEGER, rssi INTEGER, UNIQUE (device_id, boot, seq));
CREATE INDEX IF NOT EXISTS idx_logger_readings_device_ts ON logger_readings (device_id, ts);
ALTER TABLE logger_readings ADD COLUMN diag TEXT;
