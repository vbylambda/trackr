//! Storage safety commands that the SQL plugin lacks.
//!
//! * `db_transaction` runs a list of statements on ONE pooled connection
//!   inside BEGIN IMMEDIATE ... COMMIT. Any error rolls the whole list back.
//!   The plugin's own execute/select each take an arbitrary pooled
//!   connection, so they cannot express a transaction.
//! * `db_backup` writes a consistent snapshot with `VACUUM INTO`, which is
//!   safe while the app keeps using the database. Old backups are pruned.
//! * `db_restore` closes the pool, swaps the file in atomically and removes
//!   the WAL/SHM side files so the restored copy cannot be mixed with a
//!   stale write-ahead log. The frontend then calls `Database.load` again.

use serde::Serialize;
use serde_json::Value as JsonValue;
use sqlx::{sqlite::SqliteArguments, Arguments, Executor, Sqlite};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager, Runtime, State};
use tauri_plugin_sql::{DbInstances, DbPool};

const KEEP_BACKUPS: usize = 10;

#[derive(serde::Deserialize)]
pub struct Statement {
    sql: String,
    #[serde(default)]
    params: Vec<JsonValue>,
}

#[derive(Serialize, Debug)]
pub struct ExecResult {
    changes: u64,
    #[serde(rename = "lastInsertId")]
    last_insert_id: i64,
}

#[derive(Serialize)]
pub struct BackupInfo {
    path: String,
    bytes: u64,
    #[serde(rename = "modifiedMs")]
    modified_ms: u128,
}

fn bind(args: &mut SqliteArguments, v: JsonValue) -> Result<(), String> {
    let r = match v {
        JsonValue::Null => args.add(None::<String>),
        JsonValue::Bool(b) => args.add(b as i64),
        JsonValue::Number(n) => {
            // Keep integers as INTEGER (the SQL plugin binds every number as REAL).
            if let Some(i) = n.as_i64() {
                args.add(i)
            } else {
                args.add(n.as_f64().unwrap_or_default())
            }
        }
        JsonValue::String(s) => args.add(s),
        other => args.add(other.to_string()),
    };
    r.map_err(|e| e.to_string())
}

fn sqlite_pool<'a>(instances: &'a std::collections::HashMap<String, DbPool>, db: &str) -> Result<&'a sqlx::Pool<Sqlite>, String> {
    #[allow(unreachable_patterns)]
    match instances.get(db) {
        Some(DbPool::Sqlite(pool)) => Ok(pool),
        Some(_) => Err(format!("{db} is not a SQLite database")),
        None => Err(format!("database {db} is not loaded")),
    }
}

#[tauri::command]
pub async fn db_transaction(
    instances: State<'_, DbInstances>,
    db: String,
    statements: Vec<Statement>,
) -> Result<Vec<ExecResult>, String> {
    let guard = instances.0.read().await;
    let pool = sqlite_pool(&guard, &db)?;
    run_transaction(pool, statements).await
}

/// The transaction itself, separate from Tauri state so it can be tested.
pub async fn run_transaction(pool: &sqlx::Pool<Sqlite>, statements: Vec<Statement>) -> Result<Vec<ExecResult>, String> {
    let mut conn = pool.acquire().await.map_err(|e| e.to_string())?;
    // IMMEDIATE takes the write lock up front, so the transaction cannot fail
    // half way through with SQLITE_BUSY while upgrading a read lock.
    conn.execute("BEGIN IMMEDIATE").await.map_err(|e| e.to_string())?;
    let mut results = Vec::with_capacity(statements.len());
    let mut failure: Option<String> = None;
    for (i, st) in statements.into_iter().enumerate() {
        let mut args = SqliteArguments::default();
        if let Some(e) = st.params.into_iter().find_map(|p| bind(&mut args, p).err()) {
            failure = Some(format!("statement {}: {e}", i + 1));
            break;
        }
        match sqlx::query_with(sqlx::AssertSqlSafe(st.sql), args).execute(&mut *conn).await {
            Ok(r) => results.push(ExecResult { changes: r.rows_affected(), last_insert_id: r.last_insert_rowid() }),
            Err(e) => {
                failure = Some(format!("statement {} failed: {e}", i + 1));
                break;
            }
        }
    }
    if failure.is_none() {
        match conn.execute("COMMIT").await {
            Ok(_) => return Ok(results),
            Err(e) => failure = Some(format!("commit failed: {e}")),
        }
    }
    // If ROLLBACK itself fails the connection may still hold an open
    // transaction; detach it so it can never go back into the pool.
    if conn.execute("ROLLBACK").await.is_err() {
        let _ = conn.detach();
    }
    Err(format!("{}; transaction rolled back", failure.unwrap_or_default()))
}

fn db_file<R: Runtime>(app: &AppHandle<R>, db: &str) -> Result<PathBuf, String> {
    let name = db.split_once(':').ok_or("bad db url")?.1;
    if name.contains("..") || name.contains('/') || name.contains('\\') {
        return Err("db name must be a plain file name".into());
    }
    Ok(app.path().app_config_dir().map_err(|e| e.to_string())?.join(name))
}

fn backup_dir<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?.join("backups");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn list(dir: &Path) -> Vec<BackupInfo> {
    let mut out: Vec<BackupInfo> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.path().extension().map(|x| x == "db").unwrap_or(false))
        .filter_map(|e| {
            let m = e.metadata().ok()?;
            let modified_ms = m.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis();
            Some(BackupInfo { path: e.path().to_string_lossy().into_owned(), bytes: m.len(), modified_ms })
        })
        .collect();
    out.sort_by(|a, b| b.modified_ms.cmp(&a.modified_ms));
    out
}

/// Snapshot the live database. `label` becomes part of the file name.
#[tauri::command]
pub async fn db_backup<R: Runtime>(
    app: AppHandle<R>,
    instances: State<'_, DbInstances>,
    db: String,
    label: String,
) -> Result<BackupInfo, String> {
    let safe: String = label.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').take(40).collect();
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_err(|e| e.to_string())?.as_millis();
    let dir = backup_dir(&app)?;
    let target = dir.join(format!("stats-{stamp}-{safe}.db"));
    {
        let guard = instances.0.read().await;
        let pool = sqlite_pool(&guard, &db)?;
        let target_str = target.to_string_lossy().replace('\'', "''");
        pool.execute(sqlx::AssertSqlSafe(format!("VACUUM INTO '{target_str}'")))
            .await
            .map_err(|e| e.to_string())?;
    }
    // Prune, but never below KEEP_BACKUPS.
    for old in list(&dir).into_iter().skip(KEEP_BACKUPS) {
        let _ = std::fs::remove_file(&old.path);
    }
    let m = std::fs::metadata(&target).map_err(|e| e.to_string())?;
    Ok(BackupInfo { path: target.to_string_lossy().into_owned(), bytes: m.len(), modified_ms: stamp })
}

#[tauri::command]
pub async fn db_list_backups<R: Runtime>(app: AppHandle<R>) -> Result<Vec<BackupInfo>, String> {
    Ok(list(&backup_dir(&app)?))
}

/// Replace the database with a backup. The caller must reload the database
/// afterwards (Database.load) and should first take a backup of the current
/// state, which the frontend glue does.
#[tauri::command]
pub async fn db_restore<R: Runtime>(
    app: AppHandle<R>,
    instances: State<'_, DbInstances>,
    db: String,
    backup_path: String,
) -> Result<(), String> {
    let dir = backup_dir(&app)?;
    let src = PathBuf::from(&backup_path);
    if src.parent().map(|p| p != dir).unwrap_or(true) {
        return Err("can only restore from the app's backups folder".into());
    }
    // Validate the backup before touching anything.
    {
        let url = format!("sqlite:{}?mode=ro", src.to_string_lossy());
        let pool = sqlx::SqlitePool::connect(&url).await.map_err(|e| format!("backup unreadable: {e}"))?;
        let (res,): (String,) = sqlx::query_as("PRAGMA integrity_check").fetch_one(&pool).await.map_err(|e| e.to_string())?;
        pool.close().await;
        if res != "ok" {
            return Err(format!("backup failed integrity check: {res}"));
        }
    }
    let main = db_file(&app, &db)?;
    let mut guard = instances.0.write().await;
    #[allow(irrefutable_let_patterns)]
    if let Some(DbPool::Sqlite(pool)) = guard.remove(&db) {
        pool.close().await;
    }
    // Copy to a temp file in the same folder, flush it, then rename over the
    // main file: a crash leaves either the old or the new file, never half.
    let tmp = main.with_extension("db.restoring");
    std::fs::copy(&src, &tmp).map_err(|e| e.to_string())?;
    std::fs::File::open(&tmp).and_then(|f| f.sync_all()).map_err(|e| e.to_string())?;
    for side in ["db-wal", "db-shm"] {
        let p = main.with_extension(side);
        if p.exists() {
            std::fs::remove_file(&p).map_err(|e| format!("could not remove {}: {e}", p.display()))?;
        }
    }
    std::fs::rename(&tmp, &main).map_err(|e| e.to_string())?;
    drop(guard);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn st(sql: &str, params: Vec<JsonValue>) -> Statement {
        Statement { sql: sql.into(), params }
    }

    async fn pool(name: &str) -> sqlx::Pool<Sqlite> {
        // Several connections, like the plugin's pool, to prove the
        // transaction is pinned to one of them.
        let p = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(4)
            .connect(&format!("sqlite:file:{name}?mode=memory&cache=shared"))
            .await
            .unwrap();
        p.execute("CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY, v INTEGER NOT NULL UNIQUE)").await.unwrap();
        p.execute("DELETE FROM t").await.unwrap();
        p
    }

    async fn count(p: &sqlx::Pool<Sqlite>) -> i64 {
        sqlx::query_as::<_, (i64,)>("SELECT COUNT(*) FROM t").fetch_one(p).await.unwrap().0
    }

    #[tokio::test]
    async fn commits_all_or_nothing() {
        let p = pool("tx_all_or_nothing").await;
        let ok = run_transaction(&p, vec![st("INSERT INTO t(v) VALUES (?)", vec![json!(1)]), st("INSERT INTO t(v) VALUES (?)", vec![json!(2)])]).await;
        assert_eq!(ok.unwrap().len(), 2);
        assert_eq!(count(&p).await, 2);

        // Third statement violates UNIQUE: the first two must be rolled back.
        let err = run_transaction(
            &p,
            vec![
                st("INSERT INTO t(v) VALUES (?)", vec![json!(3)]),
                st("INSERT INTO t(v) VALUES (?)", vec![json!(4)]),
                st("INSERT INTO t(v) VALUES (?)", vec![json!(1)]),
            ],
        )
        .await;
        assert!(err.unwrap_err().contains("statement 3"));
        assert_eq!(count(&p).await, 2);

        // The pool is still healthy and not stuck inside a transaction.
        for _ in 0..8 {
            run_transaction(&p, vec![st("UPDATE t SET v = v WHERE 0", vec![])]).await.unwrap();
        }
    }

    #[tokio::test]
    async fn integers_stay_integers() {
        let p = pool("tx_integers").await;
        run_transaction(&p, vec![st("INSERT INTO t(v) VALUES (?)", vec![json!(1_733_255_000_123i64)])]).await.unwrap();
        let (ty,): (String,) = sqlx::query_as("SELECT typeof(v) FROM t").fetch_one(&p).await.unwrap();
        assert_eq!(ty, "integer");
    }
}
