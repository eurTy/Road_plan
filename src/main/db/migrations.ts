/**
 * @file src/main/db/migrations.ts
 * @description OGC GeoPackage (.gpkg) 数据库初始化 DDL 脚本。
 * 包含标准 OGC 空间元表（`gpkg_spatial_ref_sys`、`gpkg_contents`、`gpkg_geometry_columns`）
 * 以及 RoadPlan Studio 7 张核心审计台账表（`footprint_segments`、`journeys`、`sources`、
 * `records`、`visits`、`decisions`、`releases`）与 `privacy_zones` 隐私禁区表。
 */
export const GPKG_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS gpkg_spatial_ref_sys (
  srs_name TEXT NOT NULL,
  srs_id INTEGER NOT NULL PRIMARY KEY,
  organization TEXT NOT NULL,
  organization_coordsys_id INTEGER NOT NULL,
  definition TEXT NOT NULL,
  description TEXT
);

INSERT OR IGNORE INTO gpkg_spatial_ref_sys (srs_name, srs_id, organization, organization_coordsys_id, definition, description) VALUES
  ('Undefined Cartesian SRS', -1, 'NONE', -1, 'undefined', 'undefined cartesian coordinate reference system'),
  ('Undefined Geographic SRS', 0, 'NONE', 0, 'undefined', 'undefined geographic coordinate reference system'),
  ('WGS 84 geodetic', 4326, 'EPSG', 4326, 'GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563,AUTHORITY["EPSG","7030"]],AUTHORITY["EPSG","6326"]],PRIMEM["Greenwich",0,AUTHORITY["EPSG","8901"]],UNIT["degree",0.0174532925199433,AUTHORITY["EPSG","9122"]],AUTHORITY["EPSG","4326"]]', 'longitude/latitude coordinates in decimal degrees on the WGS 84 spheroid');

CREATE TABLE IF NOT EXISTS gpkg_contents (
  table_name TEXT NOT NULL PRIMARY KEY,
  data_type TEXT NOT NULL,
  identifier TEXT UNIQUE,
  description TEXT DEFAULT '',
  last_change DATETIME NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  min_x DOUBLE,
  min_y DOUBLE,
  max_x DOUBLE,
  max_y DOUBLE,
  srs_id INTEGER,
  CONSTRAINT fk_gc_r_srs_id FOREIGN KEY (srs_id) REFERENCES gpkg_spatial_ref_sys(srs_id)
);

CREATE TABLE IF NOT EXISTS gpkg_geometry_columns (
  table_name TEXT NOT NULL,
  column_name TEXT NOT NULL,
  geometry_type_name TEXT NOT NULL,
  srs_id INTEGER NOT NULL,
  z TINYINT NOT NULL,
  m TINYINT NOT NULL,
  CONSTRAINT pk_geom_cols PRIMARY KEY (table_name, column_name),
  CONSTRAINT fk_gc_tn FOREIGN KEY (table_name) REFERENCES gpkg_contents(table_name),
  CONSTRAINT fk_gc_srs FOREIGN KEY (srs_id) REFERENCES gpkg_spatial_ref_sys(srs_id)
);

CREATE TABLE IF NOT EXISTS footprint_segments (
  fid INTEGER PRIMARY KEY AUTOINCREMENT,
  segment_id TEXT UNIQUE NOT NULL,
  geom BLOB NOT NULL,
  kind TEXT NOT NULL,
  road_role TEXT NOT NULL DEFAULT 'unknown',
  direction TEXT NOT NULL DEFAULT 'forward',
  layer_level INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'draft',
  passes INTEGER NOT NULL DEFAULT 0,
  length_m REAL NOT NULL DEFAULT 0,
  osm_way_ids TEXT NOT NULL DEFAULT '[]',
  journey_id TEXT,
  record_id TEXT,
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT OR IGNORE INTO gpkg_contents (table_name, data_type, identifier, description, srs_id) VALUES
  ('footprint_segments', 'features', 'footprint_segments', 'RoadPlan Studio reconstructed footprint centerlines', 4326);

INSERT OR IGNORE INTO gpkg_geometry_columns (table_name, column_name, geometry_type_name, srs_id, z, m) VALUES
  ('footprint_segments', 'geom', 'LINESTRING', 4326, 0, 0);

CREATE TABLE IF NOT EXISTS journeys (
  journey_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  region TEXT NOT NULL DEFAULT '',
  started_at TEXT NOT NULL DEFAULT '',
  ended_at TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS sources (
  source_id TEXT PRIMARY KEY,
  source_type TEXT NOT NULL,
  local_ref TEXT NOT NULL,
  file_sha256 TEXT NOT NULL,
  captured_at TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS records (
  record_id TEXT PRIMARY KEY,
  journey_id TEXT,
  source_id TEXT NOT NULL,
  file_name TEXT NOT NULL,
  file_format TEXT NOT NULL,
  file_sha256 TEXT NOT NULL,
  sport TEXT NOT NULL DEFAULT 'cycling',
  started_at TEXT,
  ended_at TEXT,
  raw_distance_m REAL NOT NULL DEFAULT 0,
  has_timer_events INTEGER NOT NULL DEFAULT 0,
  review_status TEXT NOT NULL DEFAULT 'unstarted',
  window_range TEXT NOT NULL DEFAULT '',
  anomalies_json TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS visits (
  visit_id TEXT PRIMARY KEY,
  segment_id TEXT NOT NULL,
  journey_id TEXT,
  record_id TEXT,
  visited_at TEXT,
  direction TEXT NOT NULL DEFAULT 'forward'
);

CREATE TABLE IF NOT EXISTS decisions (
  decision_id TEXT PRIMARY KEY,
  segment_id TEXT NOT NULL,
  status TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  evidence_ref TEXT NOT NULL DEFAULT '',
  geom_hash TEXT NOT NULL,
  supersedes_id TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS releases (
  release_id TEXT PRIMARY KEY,
  file_path TEXT NOT NULL,
  file_sha256 TEXT NOT NULL,
  accepted_segments_count INTEGER NOT NULL DEFAULT 0,
  accepted_length_m REAL NOT NULL DEFAULT 0,
  total_visits_count INTEGER NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS privacy_zones (
  zone_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  shape_type TEXT NOT NULL,
  coordinates_json TEXT NOT NULL,
  radius_m REAL NOT NULL DEFAULT 500,
  exit_gates_json TEXT NOT NULL DEFAULT '[]',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
`;
