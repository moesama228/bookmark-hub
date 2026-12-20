//! Development-only host used for end-to-end tests without Tauri's WebView.
//! Requires a disposable database, a random capability and the test-host flag.
use axum::{
    Json,
    http::{HeaderMap, StatusCode},
    routing::post,
};
use hub::{Action, Hub};
use serde_json::json;
use std::env;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let key = env::var("BOOKMARK_TEST_KEY")?;
    let db = env::var("BOOKMARK_TEST_DB")?;
    let port: u16 = env::var("BOOKMARK_TEST_PORT")?.parse()?;
    anyhow::ensure!(key.len() >= 24 && db.ends_with(".test.sqlite") && port != hub::PORT);
    let hub = Hub::open(db)?;
    if let Ok(dir) = env::var("BOOKMARK_TEST_CONNECTOR")
        && !dir.is_empty()
    {
        hub.offer_connector(
            std::path::Path::new(&dir),
            &env::var("BOOKMARK_TEST_VERSION")?,
        )?;
    }
    let mut changes = hub.changes()?;
    tokio::spawn(async move {
        while changes.changed().await.is_ok() {
            println!("changed");
        }
    });
    let wake = hub.clone();
    let wake_key = key.clone();
    let shutdown = hub.clone();
    let shutdown_key = key.clone();
    let app = hub
        .router()
        .route(
            "/test/shutdown",
            post(move |headers: HeaderMap| async move {
                if headers.get("x-test-key").and_then(|v| v.to_str().ok())
                    != Some(shutdown_key.as_str())
                {
                    return StatusCode::FORBIDDEN;
                }
                shutdown.shutdown().await;
                StatusCode::NO_CONTENT
            }),
        )
        .route(
            "/test/wake",
            post(move |headers: HeaderMap| async move {
                if headers.get("x-test-key").and_then(|v| v.to_str().ok())
                    != Some(wake_key.as_str())
                {
                    return StatusCode::FORBIDDEN;
                }
                if wake.wake().is_ok() {
                    StatusCode::NO_CONTENT
                } else {
                    StatusCode::INTERNAL_SERVER_ERROR
                }
            }),
        )
        .route(
            "/test/admin",
            post(
                move |headers: HeaderMap, Json(action): Json<Action>| async move {
                    if headers.get("x-test-key").and_then(|v| v.to_str().ok()) != Some(key.as_str())
                    {
                        return (StatusCode::FORBIDDEN, Json(json!(null)));
                    }
                    match hub.action(action) {
                        Ok(v) => (StatusCode::OK, Json(v)),
                        Err(e) => (
                            StatusCode::BAD_REQUEST,
                            Json(json!({"error":e.to_string()})),
                        ),
                    }
                },
            ),
        );
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await?;
    println!("Test host ready on {port}");
    Hub::serve_router(listener, app).await?;
    Ok(())
}
