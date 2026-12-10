use axum::{
    extract::{
        ws::{close_code, CloseFrame, Message, WebSocket, WebSocketUpgrade},
        Query, Request,
    },
    http::{header, Method, StatusCode},
    response::{
        sse::{Event, KeepAlive, Sse},
        IntoResponse, Response,
    },
    routing::{any, get, post},
    serve::ListenerExt,
    Json, Router,
};

use bytes::{BufMut, BytesMut};
use chrono::Local;
use clap::Parser;
use futures_util::{SinkExt, Stream, StreamExt};
use portable_pty::{native_pty_system, PtySize};
use serde::{Deserialize, Serialize};

use std::{
    collections::{hash_map::DefaultHasher, HashMap, HashSet},
    convert::Infallible,
    fs::OpenOptions,
    hash::{Hash, Hasher},
    io::Write,
    net::SocketAddr,
    path::{Path, PathBuf},
    process::{Command as StdCommand, Stdio},
    sync::{Arc, Condvar, Mutex, OnceLock},
    time::Duration,
};

use tokio::sync::{broadcast, mpsc};

use tower_http::{
    compression::{predicate::SizeAbove, CompressionLayer, CompressionLevel},
    cors::CorsLayer,
};

mod attach_cache;
mod config_gzip;
mod goal_dictionary;
mod herdr;
#[cfg(any(target_os = "linux", target_os = "macos"))]
mod pty_cwd;
mod pty_io;
mod pty_startup;
mod static_cache;
mod tmux_discovery;
mod upload;
pub mod transcript;
mod ws_link;

use tmux_discovery::{DiscoverySnapshot, GitRootCache};
use ws_link::{
    heartbeat_frame, hello_frame, negotiate, parse_ping, pong_frame,
    LinkMode, OutputEncoder, CLIENT_IDLE_TIMEOUT, CLOSE_DRAIN_TIMEOUT, CONTROL_PREFIX,
    HEARTBEAT_INTERVAL, INIT_MESSAGE_TIMEOUT, PING_INTERVAL,
};

// ─── CLI ───────────────────────────────────────────────────────────────────

#[derive(Parser, Debug)]
#[command(name = "rust-terminal", version, about = "Mobile web terminal server")]
struct Cli {
    /// Listen port
    #[arg(short, long, default_value = "7681", env = "PORT")]
    port: u16,

    /// Shell to spawn
    #[arg(short, long, default_value = "zsh", env = "SHELL_CMD")]
    shell: String,

    /// Frontend static files directory
    #[arg(long, default_value = "../frontend/dist", env = "STATIC_DIR")]
    static_dir: PathBuf,
}

// ─── Shared State ──────────────────────────────────────────────────────────

#[derive(Clone)]
pub struct AppState {
    shell: String,
    pty_startup: pty_startup::Startup,
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    pty_processes: pty_cwd::Processes,
    static_dir: PathBuf,
    client_tty: Arc<Mutex<Option<String>>>,
    git_contexts: Arc<Mutex<HashMap<String, String>>>,
    review_slots: Arc<tokio::sync::Semaphore>,
    tmux_snapshot: Arc<Mutex<TmuxSnapshot>>,
    tmux_polls: Arc<Mutex<TmuxPolls>>,
    tmux_scan_trigger: Arc<tokio::sync::Notify>,
    core: herdr::Core,
    herdr_controllers: Arc<Mutex<HashMap<String, Vec<mpsc::Sender<HerdrInput>>>>>,
    herdr_snapshot: Arc<Mutex<Arc<HerdrSnapshot>>>,
    herdr_resumes: Arc<attach_cache::ResumeStore>,
    herdr_event_tx: broadcast::Sender<Arc<HerdrSnapshot>>,
}

impl AppState {
    pub fn new(shell: impl Into<String>, static_dir: PathBuf) -> Self {
        let (herdr_event_tx, _) = broadcast::channel(256);
        Self {
            shell: shell.into(),
            pty_startup: pty_startup::Startup::default(),
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            pty_processes: pty_cwd::Processes::default(),
            static_dir,
            client_tty: Arc::new(Mutex::new(None)),
            git_contexts: Arc::new(Mutex::new(HashMap::new())),
            review_slots: Arc::new(tokio::sync::Semaphore::new(REVIEW_CONCURRENCY)),
            tmux_snapshot: Arc::default(),
            tmux_polls: Arc::default(),
            tmux_scan_trigger: Arc::new(tokio::sync::Notify::new()),
            core: herdr::Core::configured(),
            herdr_resumes: Arc::default(),
            herdr_controllers: Arc::new(Mutex::new(HashMap::new())),
            herdr_snapshot: Arc::new(Mutex::new(Arc::new(HerdrSnapshot::new(serde_json::json!({
                "mux": "herdr",

                "panes": [],
                "workspaces": [],
                "agents": [],
            }))))),
            herdr_event_tx,
        }
    }
}

type ApiError = (StatusCode, String, String);

fn cwd_file_path() -> String {
    std::env::var("RUST_TERMINAL_CWD_FILE").unwrap_or_else(|_| "/tmp/ttyd_cwd".to_string())
}

fn tty_file_path() -> String {
    std::env::var("RUST_TERMINAL_TTY_FILE").unwrap_or_else(|_| "/tmp/ttyd_client_tty".to_string())
}

// ─── Entry point ───────────────────────────────────────────────────────────

pub async fn run() {
    tracing_subscriber::fmt::init();

    let cli = Cli::parse();

    // Strip TMUX env vars (like Python version)
    std::env::remove_var("TMUX");
    std::env::remove_var("TMUX_PANE");

    let state = AppState::new(cli.shell.clone(), cli.static_dir.clone());

    start_tmux_discovery(state.clone());
    start_herdr_events(state.clone());

    // Build router
    let static_cache = static_cache::StaticCache::default();
    // Warm the same cache that serves a cold request while the listener starts.
    let entry = state.static_dir.join("index.html");
    let warm_cache = static_cache.clone();
    tokio::spawn(async move {
        if let Ok(metadata) = tokio::fs::metadata(&entry).await {
            if let Err(error) = warm_cache
                .read(&entry, &static_cache::file_etag(&metadata), metadata.len(), true)
                .await
            {
                tracing::warn!("Could not warm frontend cache: {}", error);
            }
        }
    });
    let app = build_router_with_cache(state, static_cache);

    let addr = SocketAddr::from(([0, 0, 0, 0], cli.port));
    tracing::info!("Listening on http://0.0.0.0:{}", cli.port);

    // Print access URLs
    tokio::task::spawn_blocking(move || print_access_urls(cli.port));

    let listener = tokio::net::TcpListener::bind(addr).await.unwrap();
    axum::serve(
        listener.tap_io(|stream| {
            if let Err(e) = stream.set_nodelay(true) {
                tracing::warn!("Failed to set TCP_NODELAY: {}", e);
            }
        }),
        app,
    )
    .await
    .unwrap();
}

fn print_access_urls(port: u16) {
    eprintln!();
    eprintln!("==========================================");
    eprintln!("  Rust Terminal Started!");
    eprintln!("==========================================");
    eprintln!();

    // Try to get local IPs (works on both macOS and Linux)
    if let Ok(output) = StdCommand::new("ifconfig").output() {
        let text = String::from_utf8_lossy(&output.stdout);
        for line in text.lines() {
            let line = line.trim();
            if let Some(rest) = line.strip_prefix("inet ") {
                if let Some(ip) = rest.split_whitespace().next() {
                    if ip != "127.0.0.1" {
                        eprintln!("  http://{}:{}", ip, port);
                    }
                }
            }
        }
    }
    eprintln!();
    eprintln!("  Stop: kill this process (Ctrl+C)");
    eprintln!("==========================================");
    eprintln!();
}

pub fn build_router(state: AppState) -> Router {
    build_router_with_cache(state, static_cache::StaticCache::default())
}

fn build_router_with_cache(state: AppState, static_cache: static_cache::StaticCache) -> Router {
    let static_dir = state.static_dir.clone();

    let cors = CorsLayer::new()
        .allow_origin(tower_http::cors::Any)
        .allow_methods([Method::GET, Method::POST, Method::PATCH, Method::OPTIONS])
        .allow_headers([header::CONTENT_TYPE, header::AUTHORIZATION]);

    Router::new()
        // These finite JSON responses can contain complete diffs, histories or pane lists.
        .route("/api/diff", get(api_diff))
        .route("/api/git/branches", get(api_git_branches))
        .route("/api/git/status", get(api_git_status))
        .route("/api/git/log", get(api_git_log))
        .route("/api/git/commit-diff", get(api_git_commit_diff))
        .route("/api/git/file-diff", get(api_git_file_diff))
        .route(
            "/api/git/batch-file-diff",
            post(api_git_batch_file_diff).layer(tower_http::decompression::RequestDecompressionLayer::new()),
        )
        .route("/api/tmux/list", get(api_tmux_list))
        .route("/api/tmux/page-up", get(api_tmux_page_up))
        .route("/api/tmux/capture-pane", get(api_tmux_capture_pane))
        .route("/api/herdr/list", get(api_herdr_list))
        .route("/api/herdr/page-up", get(api_herdr_page_up))
        .route("/api/herdr/capture-pane", get(api_herdr_capture_pane))
        .route("/api/herdr/transcript", get(api_herdr_transcript))
        .route(
            "/api/user-config",
            get(api_get_user_config).merge(
                post(api_set_user_config)
                    .patch(api_patch_user_config)
                    .layer(tower_http::decompression::RequestDecompressionLayer::new()),
            ),
        )
        .route_layer(
            CompressionLayer::new()
                .quality(CompressionLevel::Fastest)
                .compress_when(SizeAbove::new(1024)),
        )
        // WebSocket terminal
        .route("/ws", any(ws_handler))
        // API endpoints
        .route("/api/health", get(api_health))
        .route("/api/client-tty", get(api_client_tty))
        .route("/api/cwd", get(api_cwd))
        .route("/api/git/checkout", get(api_git_checkout))
        .route("/api/git/stage", post(api_git_stage))
        .route("/api/git/unstage", post(api_git_unstage))
        .route("/api/git/discard", post(api_git_discard))
        .route("/api/git/commit", post(api_git_commit))
        .route(
            "/api/git/stage-hunk",
            post(api_git_stage_hunk).layer(tower_http::decompression::RequestDecompressionLayer::new()),
        )
        .route(
            "/api/git/discard-hunk",
            post(api_git_discard_hunk).layer(tower_http::decompression::RequestDecompressionLayer::new()),
        )
        .route("/api/tmux/switch", get(api_tmux_switch))
        .route("/api/tmux/create", get(api_tmux_create))
        .route("/api/tmux/kill", get(api_tmux_kill))
        .route("/api/tmux/detach", get(api_tmux_detach))
        .route("/api/tmux/quick-shell", get(api_tmux_quick_shell))
        .route("/api/tmux/pane-mode", get(api_tmux_pane_mode))
        .route("/api/herdr/long-run", get(api_herdr_long_run))
        .route("/api/herdr/seen", post(api_herdr_seen))
        .route("/api/herdr/create", get(api_herdr_create))
        .route("/api/herdr/close", get(api_herdr_close))
        .route("/api/herdr/rename", post(api_herdr_rename))
        .route("/api/herdr/move", get(api_herdr_move))
        .route("/api/herdr/quick-shell", get(api_herdr_split))
        .route("/api/herdr/split", post(api_herdr_split))
        .route("/api/herdr/paste", post(api_herdr_paste))
        .route("/api/events", get(api_events))
        .route("/api/dump-file", post(api_dump_file))
        .route(
            "/api/dump-file/gzip",
            post(api_dump_file).layer(tower_http::decompression::RequestDecompressionLayer::new()),
        )
        .route(
            "/api/goal-workspace",
            get(api_get_goal_workspace)
                .merge(
                    post(api_set_goal_workspace)
                        .patch(api_set_goal_workspace)
                        .layer(tower_http::decompression::RequestDecompressionLayer::new()),
                )
                .layer(CompressionLayer::new()),
        )
        .route("/api/goal-dump", post(api_goal_dump))
        .route("/api/upload", post(api_upload_file))
        .route(
            "/api/upload/gzip",
            post(api_upload_file).layer(tower_http::decompression::RequestDecompressionLayer::new()),
        )
        .route("/api/upload-image", post(api_upload_file))
        // Static file serving — catch-all for frontend
        .fallback_service(
            any(move |req: Request| serve_static(req, static_dir.clone(), static_cache.clone()))
                .layer(CompressionLayer::new()),
        )
        .layer(cors)
        .with_state(state)
}

fn start_tmux_discovery(state: AppState) {
    start_tmux_discovery_with(state, Arc::new(tmux_discovery::scan));
}

type TmuxScanner = dyn Fn(&mut GitRootCache) -> Result<DiscoverySnapshot, String> + Send + Sync;

fn start_tmux_discovery_with(state: AppState, scanner: Arc<TmuxScanner>) {
    tokio::spawn(async move {
        let mut cache = GitRootCache::default();
        loop {
            let scan_result = tokio::task::spawn_blocking({
                let mut cache = std::mem::take(&mut cache);
                let scanner = scanner.clone();
                move || {
                    let result = scanner(&mut cache);
                    (cache, result)
                }
            })
            .await;

            match scan_result {
                Ok((returned_cache, Ok(snapshot))) => {
                    cache = returned_cache;
                    update_tmux_snapshot(&state, snapshot);
                }
                Ok((returned_cache, Err(error))) => {
                    cache = returned_cache;
                    tracing::warn!("tmux discovery scan failed: {}", error);
                    update_tmux_snapshot(&state, DiscoverySnapshot::default());
                }
                Err(error) => {
                    tracing::warn!("tmux discovery task failed: {}", error);
                    update_tmux_snapshot(&state, DiscoverySnapshot::default());
                }
            }

            tokio::select! {
                _ = tokio::time::sleep(Duration::from_secs(5)) => {}
                _ = state.tmux_scan_trigger.notified() => {}
            }
        }
    });
}

#[derive(Clone, Default)]
struct TmuxSnapshot {
    packed_rows: Arc<OnceLock<Option<String>>>,
    data: Arc<DiscoverySnapshot>,
    scanned_at: u64,
}

impl TmuxSnapshot {
    fn compressed_rows(&self) -> Option<&str> {
        self.packed_rows
            .get_or_init(|| {
                use base64::{engine::general_purpose::STANDARD, Engine};
                use std::io::Write;
                let json = serde_json::to_vec(self.data.as_ref()).ok()?;
                let mut encoder =
                    flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
                encoder.write_all(&json).ok()?;
                let gzip = encoder.finish().ok()?;
                (gzip.len().div_ceil(3) * 4 + 16 < json.len()).then(|| STANDARD.encode(gzip))
            })
            .as_deref()
    }
}

fn update_tmux_snapshot(state: &AppState, mut next: DiscoverySnapshot) -> bool {
    let Ok(mut current) = state.tmux_snapshot.lock() else {
        return false;
    };
    current.scanned_at = std::mem::take(&mut next.scanned_at);
    if *current.data == next {
        return false;
    }
    current.data = Arc::new(next);
    current.packed_rows = Default::default();
    true
}

fn get_tmux_snapshot(state: &AppState) -> TmuxSnapshot {
    state
        .tmux_snapshot
        .lock()
        .map(|value| value.clone())
        .unwrap_or_default()
}

fn trigger_tmux_scan(state: &AppState) {
    state.tmux_scan_trigger.notify_one();
}

fn start_herdr_events(state: AppState) {
    tokio::spawn(async move {
        loop {
            let result = run_herdr_event_session(&state).await;
            if let Err(e) = result {
                tracing::warn!("core subscription: {e}");
            }
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
    });
}

async fn run_herdr_event_session(state: &AppState) -> Result<(), String> {
    let mut events = herdr::EventSubscription::connect().await?;
    let (dirty, mut revisions) = tokio::sync::watch::channel(());
    // A refresh reads the complete current state. Keep one pending refresh
    // when more notifications arrive during the two RPCs of an active read.
    let observe = async move {
        loop {
            match events.changed(&state.core).await {
                Ok(()) => {
                    dirty.send_replace(());
                }
                Err(error) => return Ok::<_, String>(error),
            }
        }
    };
    let refresh = async {
        loop {
            publish_herdr_snapshot(state, state.core.list().await?);
            if revisions.changed().await.is_err() {
                return Ok(());
            }
        }
    };
    // EOF drops the sender. Drain the final pending revision before reconnect.
    // A failed list cancels the observer and releases its subscription.
    let (error, ()) = tokio::try_join!(observe, refresh)?;
    Err(error)
}

#[derive(Default)]
struct HerdrSnapshot {
    data: serde_json::Value,
    event: OnceLock<Event>,
}

impl HerdrSnapshot {
    fn new(data: serde_json::Value) -> Self {
        Self { data, event: OnceLock::new() }
    }

    fn event(&self) -> Event {
        self.event.get_or_init(|| {
            Event::default().data(format!(r#"{{"event":null,"herdr":{}}}"#, self.data))
        }).clone()
    }
}

fn publish_herdr_snapshot(state: &AppState, data: serde_json::Value) {
    let Ok(mut current) = state.herdr_snapshot.lock() else { return };
    if current.data == data {
        return;
    }
    *current = Arc::new(HerdrSnapshot::new(data));
    // Only the pointer travels through the broadcast queue. Serialization
    // happens outside the lock when the first viewer needs this revision.
    let _ = state.herdr_event_tx.send(current.clone());
}

fn get_herdr_snapshot(state: &AppState) -> Arc<HerdrSnapshot> {
    state.herdr_snapshot.lock().map(|snapshot| snapshot.clone()).unwrap_or_default()
}

// ═══════════════════════════════════════════════════════════════════════════
// STATIC FILE SERVING
// ═══════════════════════════════════════════════════════════════════════════

async fn serve_static(req: Request, static_dir: PathBuf, cache: static_cache::StaticCache) -> Response {
    let path = req.uri().path().trim_start_matches('/');

    let file_path = static_dir.join(if path.is_empty() { "index.html" } else { path });

    let metadata = tokio::fs::metadata(&file_path)
        .await
        .ok()
        .filter(|m| m.is_file());
    if let Some(metadata) = metadata {
        let mut response = serve_file(&file_path, &metadata, req.headers(), &cache).await;
        // Pane selection happens in the browser. The entry document is identical
        // across these two query parameters, even when it is revalidated.
        if path.is_empty() || path == "index.html" {
            response.headers_mut().insert(
                "no-vary-search",
                axum::http::HeaderValue::from_static(r#"params=("mux" "pane")"#),
            );
        }
        response
    } else {
        let index = static_dir.join("index.html");
        match tokio::fs::metadata(&index).await {
            Ok(metadata) if metadata.is_file() => {
                serve_file(&index, &metadata, req.headers(), &cache).await
            }
            _ => (
                StatusCode::NOT_FOUND,
                "Frontend not built. Run: cd frontend && npm run build",
            )
                .into_response(),
        }
    }
}

fn matches_etag(headers: &axum::http::HeaderMap, etag: &str) -> bool {
    headers
        .get_all(header::IF_NONE_MATCH)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .any(|value| {
            let tag = value.trim();
            tag == "*" || tag.trim_start_matches("W/") == etag.trim_start_matches("W/")
        })
}

async fn serve_file(
    path: &Path,
    metadata: &std::fs::Metadata,
    headers: &axum::http::HeaderMap,
    cache: &static_cache::StaticCache,
) -> Response {
    let etag = static_cache::file_etag(metadata);
    let cache_headers = [
        (header::CACHE_CONTROL, "no-cache"),
        (header::ETAG, etag.as_str()),
        (header::VARY, "accept-encoding"),
    ];
    if matches_etag(headers, &etag) {
        return (StatusCode::NOT_MODIFIED, cache_headers).into_response();
    }
    let compressible = matches!(
        path.extension().and_then(|e| e.to_str()),
        Some("html" | "js" | "css" | "json" | "svg")
    );
    if path.extension().is_some_and(|extension| extension == "html")
        && static_cache::prefers_encoding(headers, "br")
    {
        if let Some(contents) = cache.brotli(path, &etag, metadata.len()).await {
            let headers = [(header::CONTENT_TYPE, "text/html; charset=utf-8"), (header::CONTENT_ENCODING, "br")];
            return (headers, cache_headers, contents).into_response();
        }
    }
    let gzip = compressible && metadata.len() >= 256 && static_cache::prefers_encoding(headers, "gzip");
    match cache.read(path, &etag, metadata.len(), gzip).await {
        Ok((contents, compressed)) => {
            let mime = match path.extension().and_then(|e| e.to_str()) {
                Some("html") => "text/html; charset=utf-8",
                Some("js") => "application/javascript; charset=utf-8",
                Some("css") => "text/css; charset=utf-8",
                Some("json") => "application/json",
                Some("png") => "image/png",
                Some("jpg" | "jpeg") => "image/jpeg",
                Some("svg") => "image/svg+xml",
                Some("woff2") => "font/woff2",
                Some("woff") => "font/woff",
                Some("ico") => "image/x-icon",
                _ => "application/octet-stream",
            };
            let mut response =
                ([(header::CONTENT_TYPE, mime)], cache_headers, contents).into_response();
            if compressed {
                response.headers_mut().insert(
                    header::CONTENT_ENCODING,
                    axum::http::HeaderValue::from_static("gzip"),
                );
            }
            response
        }
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}

// ═══════════════════════════════════════════════════════════════════════════
// WEBSOCKET TERMINAL (ttyd protocol compatible)
// ═══════════════════════════════════════════════════════════════════════════

#[derive(Deserialize)]
struct WebSocketQuery {
    size: Option<String>,
    mux: Option<String>,
    pane: Option<String>,
    restore_session: Option<String>,
}

async fn ws_handler(
    axum::extract::State(state): axum::extract::State<AppState>,
    Query(query): Query<WebSocketQuery>,
    headers: axum::http::HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    match query.mux.as_deref() {
        Some("herdr") => {
            let pane_id = match query.pane.filter(|pane| state.core.serves_terminal(pane)) {
                Some(pane_id) => pane_id,
                None => {
                    return json_error(
                        "missing_pane",
                        "pane is required when mux=herdr",
                        StatusCode::BAD_REQUEST,
                    )
                }
            };
            let herdr_state = state.clone();
            let resume = headers.get(header::SEC_WEBSOCKET_PROTOCOL)
                .and_then(|h| h.to_str().ok())
                .and_then(|h| h.split(',').map(str::trim).find(|p| p.starts_with("tty.herdr.resume.")));
            let (ws, initial) = negotiate_upgrade(ws, query.size.as_deref(), LinkMode::Herdr,
                resume.map(|protocol| (protocol, &*state.herdr_resumes, pane_id.as_str())));
            ws.on_upgrade(move |socket| handle_herdr_terminal(socket, herdr_state, pane_id, initial))
        }
        Some(other) => json_error(
            "invalid_mux",
            &format!("Unsupported terminal multiplexer: {}", other),
            StatusCode::BAD_REQUEST,
        ),
        None => {
            let (ws, initial) = negotiate_upgrade(ws, query.size.as_deref(), LinkMode::Pty, None);
            ws.on_upgrade(move |socket| {
                handle_terminal(socket, state, initial, query.restore_session)
            })
        }
    }
}

// The protocol fixes the feature set. Legacy peers choose "tty" and still
// exchange the original init message before creating a controller or PTY.
fn negotiate_upgrade(
    ws: WebSocketUpgrade,
    size: Option<&str>,
    mode: LinkMode,
    resume: Option<(&str, &attach_cache::ResumeStore, &str)>,
) -> (WebSocketUpgrade, Option<TerminalInit>) {
    let dimensions = size.and_then(|size| {
        let (cols, rows) = size.split_once('x')?;
        Some((
            cols.parse::<std::num::NonZeroU16>().ok()?.get(),
            rows.parse::<std::num::NonZeroU16>().ok()?.get(),
        ))
    });
    let Some((cols, rows)) = dimensions else {
        return (ws.protocols(["tty"]), None);
    };
    let (protocol, features): (_, &[&str]) = match mode {
        LinkMode::Pty => ("tty.pty.v1", &["deflate", "rtt"]),
        LinkMode::Herdr => ("tty.herdr.v1", &["deflate", "rtt", "heartbeat", "attach-cache"]),
    };
    let mut blocks = Vec::new();
    let (ws, record) = if let Some((offered, store, pane)) = resume {
        let Some(previous) = store.lookup(offered, pane, (cols, rows)) else {
            return (ws.protocols(["tty"]), None);
        };
        blocks = previous;
        (ws.protocols([offered.to_owned(), "tty".to_owned()]), true)
    } else if mode == LinkMode::Herdr {
        let ws = ws.protocols(["tty.herdr.v2", protocol, "tty"]);
        let record = ws.selected_protocol().is_some_and(|p| p == "tty.herdr.v2");
        (ws, record)
    } else {
        (ws.protocols([protocol, "tty"]), false)
    };
    let init = ws.selected_protocol().is_some_and(|p| p != "tty").then(|| TerminalInit {
        cols,
        rows,
        features: features.iter().copied().chain(record.then_some("attach-resume")).map(str::to_owned).collect(),
        blocks,
    });
    (ws, init)
}

enum HerdrInput {
    Data(bytes::Bytes),
    Resize { cols: u16, rows: u16 },

    Release,
}

async fn handle_herdr_terminal(socket: WebSocket, state: AppState, pane_id: String, initial: Option<TerminalInit>) {
    let (mut ws_sender, mut ws_receiver) = socket.split();

    let init = match initial {
        Some(init) => init,
        None => {
            let Some(init) = read_init_message(&mut ws_receiver, INIT_MESSAGE_TIMEOUT).await else {
                tracing::warn!("No init message received for herdr pane {}", pane_id);
                return;
            };
            init
        }
    };
    let (init_cols, init_rows) = (init.cols, init.rows);
    let features = negotiate(&init.features, LinkMode::Herdr);
    tracing::debug!(?features, "Herdr link negotiated");
    let record = (features.attach_cache && init.features.iter().any(|f| f == "attach-resume"))
        .then(|| state.herdr_resumes.begin(&pane_id, (init_cols, init_rows))).flatten();
    if let Some(hello) = hello_frame(&features, record.as_ref().map(|r| r.token.as_str())) {
        if ws_sender.send(Message::Binary(hello)).await.is_err() {
            return;
        }
    }
    tracing::info!(
        "Herdr terminal session {}: {}x{}",
        pane_id,
        init_cols,
        init_rows
    );

    let controller = match herdr::TerminalController::spawn(&state.core, &pane_id, init_cols, init_rows).await {
        Ok(controller) => controller,
        Err(error) => {
            tracing::error!("{}", error);
            let rpc_error = serde_json::from_str::<serde_json::Value>(&error).ok();
            let gone = matches!(
                rpc_error.as_ref().and_then(|e| e["data"]["kind"].as_str()),
                Some("finished" | "not_found")
            );
            // A WebSocket close frame has only 123 bytes for its UTF-8 reason.
            let (code, reason) = if gone {
                (4404, "Herdr terminal is no longer available")
            } else {
                let mut frame = BytesMut::with_capacity(error.len() + 32);
                frame.put_u8(0x30);
                frame.extend_from_slice(format!("\r\n[Herdr] {}\r\n", error).as_bytes());
                let _ = ws_sender.send(Message::Binary(frame.freeze())).await;
                (close_code::ERROR, "Herdr terminal attach failed")
            };
            if gone && features != Default::default() {
                let _ = ws_sender
                    .send(Message::Binary(ws_link::terminal_gone_frame(reason)))
                    .await;
            }
            let _ = ws_sender
                .send(Message::Close(Some(CloseFrame {
                    code,
                    reason: reason.into(),
                })))
                .await;
            let _ = tokio::time::timeout(CLOSE_DRAIN_TIMEOUT, async {
                while let Some(Ok(message)) = ws_receiver.next().await {
                    if matches!(message, Message::Close(_)) {
                        break;
                    }
                }
            })
            .await;
            return;
        }
    };
    let (_process, mut terminal_reader, terminal_writer) = controller.split();

    let (output_tx, mut output_rx) = mpsc::channel::<herdr::TerminalEvent>(256);
    let reader_output_tx = output_tx.clone();
    let reader_task = tokio::spawn(async move {
        loop {
            match terminal_reader.next_event().await {
                Ok(event @ herdr::TerminalEvent::Frame { .. }) => {
                    if reader_output_tx.send(event).await.is_err() {
                        break;
                    }
                }
                Ok(event @ herdr::TerminalEvent::Closed(_)) => {
                    let _ = reader_output_tx.send(event).await;
                    break;
                }
                Err(error) => {
                    let _ = reader_output_tx
                        .send(herdr::TerminalEvent::Closed(error))
                        .await;
                    break;
                }
            }
        }
    });

    let (input_tx, mut input_rx) = mpsc::channel::<HerdrInput>(256);
    let writer_output_tx = output_tx.clone();
    let resize_record = record.clone();
    let writer_task = tokio::spawn(async move {
        while let Some(command) = input_rx.recv().await {
            let result = match command {
                HerdrInput::Data(data) => terminal_writer.send_input(&data).await,
                HerdrInput::Resize { cols, rows } => {
                    let result = terminal_writer.resize(cols, rows).await;
                    if let Some(record) = &resize_record {
                        if result.is_ok() { record.resized(cols, rows) }
                    }
                    result
                }
                HerdrInput::Release => {
                    let result = terminal_writer.release().await;
                    if result.is_ok() {
                        break;
                    }
                    result
                }
            };
            if let Err(error) = result {
                let _ = writer_output_tx
                    .send(herdr::TerminalEvent::Closed(error))
                    .await;
                break;
            }
        }
    });
    drop(output_tx);

    if let Ok(mut controllers) = state.herdr_controllers.lock() {
        controllers
            .entry(pane_id.clone())
            .or_default()
            .push(input_tx.clone());
    }

    // Pongs bypass output gating but still queue behind earlier output, so they
    // measure the latency the user actually feels on this link.
    let (control_tx, mut control_rx) = mpsc::channel::<bytes::Bytes>(16);
    let mut attach_cache = features.attach_cache.then(|| attach_cache::AttachCache::new(init.blocks));
    if let Some(cache) = &mut attach_cache { cache.record_for_resume(record) }
    let mut sender_task = tokio::spawn(async move {
        let mut encoder = OutputEncoder::new(features.deflate);
        let mut heartbeat = delayed_interval(HEARTBEAT_INTERVAL);
        let mut ping = delayed_interval(PING_INTERVAL);
        loop {
            let event = tokio::select! {
                event = output_rx.recv() => match event {
                    Some(event) => event,
                    None => break,
                },
                _ = heartbeat.tick(), if features.heartbeat => {
                    if ws_sender.send(Message::Binary(heartbeat_frame())).await.is_err() { break; }
                    continue;
                },
                Some(frame) = control_rx.recv() => {
                    if ws_sender.send(Message::Binary(frame)).await.is_err() { break; }
                    continue;
                },
                _ = ping.tick() => {
                    if ws_sender.send(Message::Ping(bytes::Bytes::new())).await.is_err() { break; }
                    continue;
                },
            };
            let closed = match event {
                herdr::TerminalEvent::Frame { bytes } => {
                    // Combine only chunks already queued. Limit the work per turn so
                    // ordinary keystrokes and control frames never wait for a timer.
                    let mut closed = None;
                    let bytes = if bytes.len() < 16 * 1024 && !output_rx.is_empty() {
                        let mut combined = BytesMut::from(bytes.as_ref());
                        while combined.len() < 16 * 1024 {
                            match output_rx.try_recv() {
                                Ok(herdr::TerminalEvent::Frame { bytes }) => combined.extend_from_slice(&bytes),
                                Ok(herdr::TerminalEvent::Closed(reason)) => {
                                    closed = Some(reason);
                                    break;
                                }
                                Err(_) => break,
                            }
                        }
                        combined.freeze()
                    } else {
                        bytes
                    };
                    if let Some(packet) = attach_cache.as_mut().and_then(|cache| cache.pack(&bytes)) {
                        encoder.yield_before_compression(packet.len()).await;
                        let Ok(frame) = encoder.encode_frame(&packet, b'7', b'6') else { break };
                        if ws_sender.send(Message::Binary(frame)).await.is_err() { break; }
                    } else if emit(&mut ws_sender, &mut encoder, &bytes).await.is_err() {
                        break;
                    }
                    closed
                }
                herdr::TerminalEvent::Closed(reason) => Some(reason),
            };
            if let Some(reason) = closed {
                let mut frame = BytesMut::with_capacity(reason.len() + 32);
                frame.put_u8(0x30);
                frame.extend_from_slice(
                    format!("\r\n[Herdr] Connection closed: {}\r\n", reason).as_bytes(),
                );

                if ws_sender
                    .send(Message::Binary(frame.freeze()))
                    .await
                    .is_err()
                {
                    break;
                }
                let _ = ws_sender
                    .send(Message::Close(Some(CloseFrame {
                        code: close_code::NORMAL,
                        reason: reason.chars().take(120).collect::<String>().into(),
                    })))
                    .await;
                break;
            }
        }
    });

    let receiver_input_tx = input_tx.clone();
    let mut recv_task = tokio::spawn(async move {
        loop {
            let message = match tokio::time::timeout(CLIENT_IDLE_TIMEOUT, ws_receiver.next()).await
            {
                Ok(Some(Ok(message))) => message,
                Err(_) => {
                    tracing::warn!("Herdr client idle timeout");
                    break;
                }
                _ => break,
            };
            match message {
                Message::Binary(data) => {
                    if data.is_empty() {
                        continue;
                    }
                    let command = match data[0] {
                        0x30 => Some(HerdrInput::Data(bytes::Bytes::copy_from_slice(&data[1..]))),
                        0x31 => std::str::from_utf8(&data[1..])
                            .ok()
                            .and_then(|text| serde_json::from_str::<ResizeMessage>(text).ok())
                            .map(|resize| HerdrInput::Resize {
                                cols: resize.columns,
                                rows: resize.rows,
                            }),
                        CONTROL_PREFIX => {
                            if features.rtt {
                                if let Some(id) = parse_ping(&data[1..]) {
                                    let _ = control_tx.try_send(pong_frame(id));
                                }
                            }
                            None
                        }
                        _ => None,
                    };
                    if let Some(command) = command {
                        if receiver_input_tx.send(command).await.is_err() {
                            break;
                        }
                    }
                }
                Message::Text(text) => {
                    let Ok(resize) = serde_json::from_str::<ResizeMessage>(text.as_str()) else {
                        continue;
                    };
                    if receiver_input_tx
                        .send(HerdrInput::Resize {
                            cols: resize.columns,
                            rows: resize.rows,
                        })
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
                Message::Close(_) => break,
                _ => {}
            }
        }
        let _ = receiver_input_tx.send(HerdrInput::Release).await;
    });

    tokio::select! {
        _ = &mut sender_task => {
            if tokio::time::timeout(CLOSE_DRAIN_TIMEOUT, &mut recv_task).await.is_err() {
                recv_task.abort();
                let _ = recv_task.await;
            }
        }
        _ = &mut recv_task => {
            let _ = input_tx.send(HerdrInput::Release).await;
            sender_task.abort();
            let _ = sender_task.await;
        }
    }

    reader_task.abort();
    let _ = reader_task.await;
    if let Ok(mut controllers) = state.herdr_controllers.lock() {
        if let Some(viewers) = controllers.get_mut(&pane_id) {
            viewers.retain(|s| !s.same_channel(&input_tx));
            if viewers.is_empty() {
                controllers.remove(&pane_id);
            }
        }
    }
    drop(input_tx);
    let _ = writer_task.await;
    tracing::info!("Herdr terminal session {} ended", pane_id);
}

async fn handle_terminal(
    socket: WebSocket,
    state: AppState,
    initial: Option<TerminalInit>,
    restore_session: Option<String>,
) {
    let (mut ws_sender, mut ws_receiver) = socket.split();

    let init = match initial {
        Some(init) => init,
        None => {
            let Some(init) = read_init_message(&mut ws_receiver, INIT_MESSAGE_TIMEOUT).await else {
                tracing::warn!("No init message received");
                return;
            };
            init
        }
    };
    let (init_cols, init_rows) = (init.cols, init.rows);
    let features = negotiate(&init.features, LinkMode::Pty);
    tracing::debug!(?features, "PTY link negotiated");
    if let Some(hello) = hello_frame(&features, None) {
        if ws_sender.send(Message::Binary(hello)).await.is_err() {
            return;
        }
    }

    tracing::info!("Terminal session: {}x{}", init_cols, init_rows);

    let shell = state.shell.clone();
    let startup = state.pty_startup.clone();
    let tmux_snapshot = state.tmux_snapshot.clone();
    struct PtyHandles {
        reader: std::fs::File,
        writer: std::fs::File,
        child: Box<dyn portable_pty::Child + Send + Sync>,
        cancel: pty_io::Cancel,
        waiter: pty_io::Waiter,
        master: Box<dyn portable_pty::MasterPty + Send>,
        wrapper_pid: Option<u32>,
        restore_exists: Option<bool>,
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        process: Option<pty_cwd::Registration>,
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    let processes = state.pty_processes.clone();
    let pty_result = tokio::task::spawn_blocking(move || -> Result<PtyHandles, String> {
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: init_rows,
                cols: init_cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("Failed to open PTY: {}", e))?;

        let (reader, writer) = pty_io::files(pair.master.as_ref())
            .map_err(|error| format!("Failed to duplicate PTY descriptors: {}", error))?;
        let (cancel, waiter) = pty_io::cancellation()
            .map_err(|error| format!("Failed to create PTY cancellation: {}", error))?;

        let restore = restore_session.as_deref().filter(|name| !name.is_empty())
            .map(TmuxRestore::lookup).unwrap_or(TmuxRestore::Probe);
        let batch_settings = tmux_snapshot.lock().is_ok_and(|snapshot| snapshot.data.batch_settings);
        let tty = pty_startup::slave_name(&reader);
        let mut cmd = startup
            .command(&shell, &tty, &tty_file_path(), &cwd_file_path(), &restore, batch_settings)
            .map_err(|e| format!("Could not prepare shell: {e}"))?;
        cmd.env("TERM", "xterm-256color");
        cmd.env_remove("TMUX");
        cmd.env_remove("TMUX_PANE");

        #[cfg(target_os = "macos")]
        let hint = startup.prepare_cwd_hint(&mut cmd);
        let child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| format!("Failed to spawn shell: {}", e))?;
        let wrapper_pid = child.process_id();
        drop(pair.slave);

        Ok(PtyHandles {
            reader,
            writer,
            child,
            cancel,
            waiter,
            master: pair.master,
            wrapper_pid,
            restore_exists: restore.exists(),
            #[cfg(target_os = "linux")]
            process: wrapper_pid.and_then(|pid| processes.register(pid)),
            #[cfg(target_os = "macos")]
            process: wrapper_pid.and_then(|pid| processes.register(pid, tty, hint)),
        })
    })
    .await;

    let pty = match pty_result {
        Ok(Ok(h)) => h,
        Ok(Err(msg)) => {
            tracing::error!("{}", msg);
            let _ = ws_sender
                .send(Message::Binary(format!("\x30Error: {}\r\n", msg).into()))
                .await;
            return;
        }
        Err(e) => {
            tracing::error!("PTY setup task failed: {}", e);
            return;
        }
    };

    let pty_reader = pty.reader;
    let mut child = pty.child;
    let io_cancel = pty.cancel;
    let reader_waiter = pty.waiter.clone();
    let writer_waiter = pty.waiter;
    let pty_writer = pty.writer;
    let master = Arc::new(Mutex::new(pty.master));
    let wrapper_pid = pty.wrapper_pid;
    let restore_exists = pty.restore_exists;

    let paused = Arc::new((Mutex::new(false), Condvar::new()));
    let paused_reader = paused.clone();

    let (output_tx, mut output_rx) = mpsc::channel::<bytes::Bytes>(256);
    let (control_tx, mut control_rx) = mpsc::channel::<bytes::Bytes>(16);

    let reader_handle = std::thread::spawn(move || {
        pty_io::read_loop(pty_reader, output_tx, paused_reader, reader_waiter);
    });

    // Bound queued input while preserving every byte under PTY backpressure.
    let (pty_input_tx, pty_input_rx) = mpsc::channel::<bytes::Bytes>(64);
    let writer_handle = std::thread::spawn(move || {
        pty_io::write_loop(pty_writer, pty_input_rx, writer_waiter);
    });

    // Client TTY tracking
    let client_tty_shared = state.client_tty.clone();

    // Per-connection tty tracking (for safe cleanup independent of global state)
    // Prevents race condition where a new connection's tty gets detached by old cleanup.
    let connection_tty: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let connection_tty_sender = connection_tty.clone();

    // ── ADAPTIVE BATCHING: WebSocket sender task ──
    // Batch a burst for up to 2 ms. A short reply after an idle period can go immediately.
    let mut sender_task = tokio::spawn(async move {
        if let Some(exists) = restore_exists {
            let frame: &'static [u8] = if exists {
                br#"4{"type":"tmux-restore","exists":true}"#
            } else {
                br#"4{"type":"tmux-restore","exists":false}"#
            };
            if ws_sender.send(Message::Binary(bytes::Bytes::from_static(frame))).await.is_err() {
                return;
            }
        }
        let mut buffer = BytesMut::with_capacity(32768);
        let mut encoder = OutputEncoder::new(features.deflate);
        let mut tty_detected = false;
        let mut ping = delayed_interval(PING_INTERVAL);
        let mut last_output = None::<tokio::time::Instant>;

        loop {
            let data = tokio::select! {
                data = output_rx.recv() => data,
                _ = ping.tick() => {
                    if ws_sender.send(Message::Ping(bytes::Bytes::new())).await.is_err() { break; }
                    continue;
                },
                Some(frame) = control_rx.recv() => {
                    if ws_sender.send(Message::Binary(frame)).await.is_err() { break; }
                    continue;
                },
            };
            match data {
                Some(bytes) => {
                    if bytes.len() <= 4 && output_rx.is_empty()
                        && last_output.is_none_or(|sent| sent.elapsed() >= Duration::from_millis(8))
                    {
                        if emit(&mut ws_sender, &mut encoder, &bytes).await.is_err() {
                            break;
                        }
                        last_output = Some(tokio::time::Instant::now());
                        continue;
                    }
                    if !tty_detected {
                        if let Ok(text) = std::str::from_utf8(&bytes) {
                            if let Some(pos) = text.find("]7337;") {
                                let after = &text[pos + 6..];
                                if let Some(end) = after.find('\\') {
                                    let tty = after[..end].trim_end_matches('\x1b');
                                    // Accept both Linux (/dev/pts/N) and macOS (/dev/ttysN) PTY paths
                                    if tty.starts_with("/dev/") {
                                        if let Ok(mut lock) = client_tty_shared.lock() {
                                            *lock = Some(tty.to_string());
                                        }
                                        if let Ok(mut lock) = connection_tty_sender.lock() {
                                            *lock = Some(tty.to_string());
                                        }
                                        tty_detected = true;
                                    }
                                }
                            }
                        }
                    }
                    buffer.extend_from_slice(&bytes);

                    let deadline = tokio::time::Instant::now() + Duration::from_millis(2);
                    loop {
                        tokio::select! {
                            biased;
                            more = output_rx.recv() => {
                                match more {
                                    Some(more_bytes) => {
                                        if !tty_detected {
                                            if let Ok(text) = std::str::from_utf8(&more_bytes) {
                                                if let Some(pos) = text.find("]7337;") {
                                                    let after = &text[pos + 6..];
                                                    if let Some(end) = after.find('\\') {
                                        let tty = after[..end].trim_end_matches('\x1b');
                                        if tty.starts_with("/dev/") {
                                if let Ok(mut lock) = client_tty_shared.lock() {
                                    *lock = Some(tty.to_string());
                                }
                                if let Ok(mut lock) = connection_tty_sender.lock() {
                                    *lock = Some(tty.to_string());
                                }
                                tty_detected = true;
                                        }
                                                    }
                                                }
                                            }
                                        }
                                        buffer.extend_from_slice(&more_bytes);
                                        if buffer.len() > 65536 {
                                            break;
                                        }
                                    }
                                    None => {
                                        if !buffer.is_empty() {
                                            let _ = emit(&mut ws_sender, &mut encoder, &buffer).await;
                                        }
                                        return;
                                    }
                                }
                            }
                            _ = tokio::time::sleep_until(deadline) => {
                                break;
                            }
                        }
                    }

                    if !buffer.is_empty() {
                        if emit(&mut ws_sender, &mut encoder, &buffer).await.is_err() {
                            break;
                        }
                        buffer.clear();
                        last_output = Some(tokio::time::Instant::now());
                    }
                }
                None => {
                    if !buffer.is_empty() {
                        let _ = emit(&mut ws_sender, &mut encoder, &buffer).await;
                    }
                    break;
                }
            }
        }
    });

    let master_recv = master.clone();
    let paused_recv = paused.clone();

    let mut recv_task = tokio::spawn(async move {
        while let Some(Ok(msg)) = ws_receiver.next().await {
            match msg {
                Message::Binary(data) => {
                    if data.is_empty() {
                        continue;
                    }
                    let cmd = data[0];
                    let payload = &data[1..];

                    match cmd {
                        0x30 => {
                            for chunk in payload.chunks(8192) {
                                if pty_input_tx.send(bytes::Bytes::copy_from_slice(chunk)).await.is_err() {
                                    return;
                                }
                            }
                        }
                        0x31 => {
                            if let Ok(text) = std::str::from_utf8(payload) {
                                if let Ok(resize) = serde_json::from_str::<ResizeMessage>(text) {
                                    if let Ok(m) = master_recv.lock() {
                                        let _ = m.resize(PtySize {
                                            rows: resize.rows,
                                            cols: resize.columns,
                                            pixel_width: 0,
                                            pixel_height: 0,
                                        });
                                    }
                                }
                            }
                        }
                        0x32 => {
                            let (lock, _cvar) = &*paused_recv;
                            if let Ok(mut is_paused) = lock.lock() {
                                *is_paused = true;
                            }
                        }
                        0x33 => {
                            let (lock, cvar) = &*paused_recv;
                            if let Ok(mut is_paused) = lock.lock() {
                                *is_paused = false;
                                cvar.notify_one();
                            }
                        }
                        CONTROL_PREFIX if features.rtt => {
                            if let Some(id) = parse_ping(payload) {
                                let _ = control_tx.try_send(pong_frame(id));
                            }
                        }
                        _ => {}
                    }
                }
                Message::Text(text) => {
                    if let Ok(resize) = serde_json::from_str::<ResizeMessage>(text.as_str()) {
                        if let Ok(m) = master_recv.lock() {
                            let _ = m.resize(PtySize {
                                rows: resize.rows,
                                cols: resize.columns,
                                pixel_width: 0,
                                pixel_height: 0,
                            });
                        }
                    }
                }
                Message::Close(_) => break,
                _ => {}
            }
        }
    });

    tokio::select! {
        _ = &mut sender_task => {
            recv_task.abort();
            let _ = recv_task.await;
        },
        _ = &mut recv_task => {
            sender_task.abort();
            let _ = sender_task.await;
        },
    }

    {
        let (lock, cvar) = &*paused;
        if let Ok(mut is_paused) = lock.lock() {
            *is_paused = false;
            cvar.notify_one();
        }
    }

    if let Some(pid) = wrapper_pid {
        let detached = tokio::task::spawn_blocking(move || {
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            drop(pty.process);
            let owned = find_owned_tmux_clients(pid);
            for tty in &owned {
                if let Err(e) = run_cmd("tmux", &["detach-client", "-t", tty]) {
                    tracing::warn!("tmux detach-client {} failed: {}", tty, e);
                }
            }
            !owned.is_empty()
        })
        .await
        .unwrap_or(false);
        if detached {
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
    }

    // Clear ownership while these descriptors still reserve the tty name;
    // a fast reconnect must not have its newly reused tty cleared by old cleanup.
    let cleanup_tty = connection_tty.lock().ok().and_then(|lock| lock.clone());
    if let Ok(mut lock) = state.client_tty.lock() {
        if *lock == cleanup_tty {
            *lock = None;
        }
    }

    io_cancel.cancel();
    drop(master);
    // Never block a Tokio worker while waiting for OS threads or the child.
    let _ = tokio::task::spawn_blocking(move || {
        let _ = reader_handle.join();
        let _ = writer_handle.join();
        if !matches!(child.try_wait(), Ok(Some(_))) {
            if let Err(error) = child.kill() {
                tracing::warn!("Failed to stop disconnected PTY shell: {}", error);
                return;
            }
            let _ = child.wait();
        }
    }).await;

    tracing::info!("Terminal session ended");
}

async fn emit(
    sender: &mut futures_util::stream::SplitSink<WebSocket, Message>,
    encoder: &mut OutputEncoder,
    payload: &[u8],
) -> Result<usize, String> {
    encoder.yield_before_compression(payload.len()).await;
    let frame = match encoder.encode(payload) {
        Ok(frame) => frame,
        Err(error) => {
            tracing::warn!("Terminal output encoding failed: {}", error);
            return Err(error.to_string());
        }
    };
    let len = frame.len();
    sender
        .send(Message::Binary(frame))
        .await
        .map(|()| len)
        .map_err(|error| error.to_string())
}

fn delayed_interval(period: Duration) -> tokio::time::Interval {
    let mut interval = tokio::time::interval_at(tokio::time::Instant::now() + period, period);
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    interval
}

struct TerminalInit {
    cols: u16,
    rows: u16,
    features: Vec<String>,
    blocks: Vec<String>,
}

async fn read_init_message<S>(stream: &mut S, timeout: Duration) -> Option<TerminalInit>
where
    S: Stream<Item = Result<Message, axum::Error>> + Unpin,
{
    match tokio::time::timeout(timeout, stream.next()).await {
        Ok(Some(Ok(message))) => Some(parse_init_message(message)),
        _ => None,
    }
}

fn parse_init_message(msg: Message) -> TerminalInit {
    let data = match msg {
        Message::Text(text) => Some(text.as_bytes().to_vec()),
        Message::Binary(data) => Some(data.to_vec()),
        _ => None,
    };
    if let Some(init) = data.and_then(|data| serde_json::from_slice::<InitMessage>(&data).ok()) {
        return TerminalInit {
            cols: init.columns.max(1) as u16,
            rows: init.rows.max(1) as u16,
            features: init.features,
            blocks: init.blocks,
        };
    }
    TerminalInit {
        cols: 80,
        rows: 24,
        features: Vec::new(),
        blocks: Vec::new(),
    }
}

#[derive(Deserialize)]
struct InitMessage {
    #[serde(default)]
    #[serde(alias = "AuthToken")]
    #[allow(dead_code)]
    auth_token: Option<String>,
    columns: u32,
    rows: u32,
    #[serde(default)]
    features: Vec<String>,
    #[serde(default)]
    blocks: Vec<String>,
}

#[derive(Deserialize)]
struct ResizeMessage {
    #[serde(alias = "AuthToken")]
    #[serde(default)]
    #[allow(dead_code)]
    auth_token: Option<String>,
    columns: u16,
    rows: u16,
}

// ═══════════════════════════════════════════════════════════════════════════
// HTTP API HANDLERS
// ═══════════════════════════════════════════════════════════════════════════

// ─── JSON helpers ──────────────────────────────────────────────────────────

fn json_response<T: Serialize>(data: &T) -> Response {
    Json(data).into_response()
}

fn json_error(error: &str, message: &str, status: StatusCode) -> Response {
    (
        status,
        Json(serde_json::json!({ "error": error, "message": message })),
    )
        .into_response()
}

// ─── GET /api/health ───────────────────────────────────────────────────────

async fn api_health() -> Json<serde_json::Value> {
    Json(serde_json::json!({ "status": "ok" }))
}

// ─── GET /api/client-tty ───────────────────────────────────────────────────

async fn api_client_tty(
    axum::extract::State(state): axum::extract::State<AppState>,
) -> Json<serde_json::Value> {
    let tty = tokio::task::spawn_blocking(move || get_client_tty_from_state(&state))
        .await
        .unwrap_or(None);
    Json(serde_json::json!({ "client_tty": tty }))
}

fn get_client_tty_from_state(state: &AppState) -> Option<String> {
    // First try from our stored state
    if let Ok(lock) = state.client_tty.lock() {
        if let Some(ref tty) = *lock {
            return Some(tty.clone());
        }
    }
    // Fallback: read from file
    get_client_tty_from_file()
}

fn get_client_tty_from_file() -> Option<String> {
    let tty_from_file = std::fs::read_to_string(tty_file_path())
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    // Verify against current tmux clients
    if let Ok(output) = run_cmd("tmux", &["list-clients", "-F", "#{client_tty}"]) {
        let clients: Vec<&str> = output
            .lines()
            .map(|l| l.trim())
            .filter(|l| !l.is_empty())
            .collect();

        if let Some(ref tty) = tty_from_file {
            if clients.contains(&tty.as_str()) {
                return Some(tty.clone());
            }
        }
        if clients.len() == 1 {
            return Some(clients[0].to_string());
        }
    }

    tty_from_file
}

// ─── GET /api/cwd ──────────────────────────────────────────────────────────

async fn api_cwd(
    axum::extract::State(state): axum::extract::State<AppState>,
    Query(query): Query<TmuxQuery>,
) -> Json<serde_json::Value> {
    let (cwd, is_git) = tokio::task::spawn_blocking(move || {
        let explicit_tty = query.client_tty.is_some();
        let tty = get_effective_client_tty(&state, query.client_tty);
        let cwd = get_cwd(&state, tty.as_deref(), explicit_tty);
        let is_git = is_git_repo(&cwd);
        (cwd, is_git)
    })
    .await
    .unwrap_or_else(|_| (String::new(), false));
    Json(serde_json::json!({ "cwd": cwd, "is_git": is_git }))
}

fn get_effective_client_tty(state: &AppState, explicit: Option<String>) -> Option<String> {
    explicit.or_else(|| get_client_tty_from_state(state))
}

#[derive(Clone, Default, Deserialize)]
struct TerminalTargetQuery {
    mux: Option<String>,
    pane: Option<String>,
    client_tty: Option<String>,
}

fn resolve_terminal_cwd(
    state: &AppState,
    target: &TerminalTargetQuery,
) -> Result<String, ApiError> {
    match target.mux.as_deref() {
        Some("herdr") => {
            let pane_id = target
                .pane
                .as_deref()
                .filter(|pane| !pane.trim().is_empty())
                .ok_or_else(|| {
                    (
                        StatusCode::BAD_REQUEST,
                        "missing_pane".into(),
                        "pane is required when mux=herdr".into(),
                    )
                })?;
            let snapshot = get_herdr_snapshot(state);
            snapshot.data
                .get("panes")
                .and_then(serde_json::Value::as_array)
                .and_then(|panes| {
                    panes.iter().find(|pane| {
                        pane.get("pane_id").and_then(serde_json::Value::as_str) == Some(pane_id)
                    })
                })
                .and_then(|pane| {
                    ["foreground_cwd", "cwd"].iter().find_map(|field| {
                        pane.get(field)
                            .and_then(serde_json::Value::as_str)
                            .filter(|path| !path.trim().is_empty())
                            .map(str::to_string)
                    })
                })
                .ok_or_else(|| {
                    (
                        StatusCode::NOT_FOUND,
                        "herdr_pane_cwd_not_found".into(),
                        format!("No working directory available for Herdr pane {}", pane_id),
                    )
                })
        }
        Some("tmux") | None => {
            let tty = get_effective_client_tty(state, target.client_tty.clone());
            Ok(get_cwd(state, tty.as_deref(), target.client_tty.is_some()))
        }
        Some(other) => Err((
            StatusCode::BAD_REQUEST,
            "invalid_mux".into(),
            format!("Unsupported terminal multiplexer: {}", other),
        )),
    }
}

fn resolve_git_worktree(
    state: &AppState,
    target: &TerminalTargetQuery,
) -> Result<(String, String), ApiError> {
    let cwd = resolve_terminal_cwd(state, target)?;
    let git_root = match run_cmd_in("git", &["rev-parse", "--show-toplevel"], &cwd) {
        Ok(root) => root.strip_suffix('\n').unwrap_or(&root).to_owned(),
        // Bare repositories and .git directories have no working-tree root.
        Err(_) if is_git_repo(&cwd) => cwd.clone(),
        Err(_) => return Err(not_git_repo(&cwd)),
    };
    Ok((cwd, git_root))
}

fn not_git_repo(cwd: &str) -> ApiError {
    (
        StatusCode::BAD_REQUEST,
        "not_git_repo".into(),
        format!("'{}' is not a git repository", cwd),
    )
}

#[derive(Serialize)]
struct GitMetadata {
    cwd: String,
    git_root: String,
    branch: String,
}

fn resolve_git_metadata(
    state: &AppState,
    target: &TerminalTargetQuery,
) -> Result<GitMetadata, ApiError> {
    let cwd = resolve_terminal_cwd(state, target)?;
    let (git_root, branch) = git_root_and_branch(&cwd).ok_or_else(|| not_git_repo(&cwd))?;
    Ok(GitMetadata {
        cwd,
        git_root,
        branch,
    })
}

fn register_git_context(state: &AppState, git_root: &str) -> String {
    let mut hasher = DefaultHasher::new();
    git_root.hash(&mut hasher);
    let context = format!("{:016x}", hasher.finish());
    if let Ok(mut contexts) = state.git_contexts.lock() {
        contexts.insert(context.clone(), git_root.to_string());
    }
    context
}

fn get_git_context(state: &AppState, context: &str) -> Option<String> {
    state
        .git_contexts
        .lock()
        .ok()
        .and_then(|contexts| contexts.get(context).cloned())
}

// ─── CWD Detection (priority chain, like Python) ──────────────────────────

fn get_cwd(state: &AppState, client_tty: Option<&str>, explicit_tty: bool) -> String {
    client_tty.and_then(tmux_client_pane).and_then(|pane| pane.cwd)
        .unwrap_or_else(|| shell_cwd(state, client_tty, explicit_tty))
}

fn shell_cwd(_state: &AppState, _client_tty: Option<&str>, _explicit_tty: bool) -> String {
    #[cfg(target_os = "macos")]
    if _explicit_tty {
        if let Some(cwd) = _state.pty_processes.cwd(_client_tty, true) {
            return cwd;
        }
    }
    let saved = std::fs::read_to_string(cwd_file_path()).ok();
    let saved = saved.as_deref().map(|raw| raw.strip_suffix('\n').unwrap_or(raw))
        .filter(|path| !path.trim().is_empty());

    // Two shells can update the same prompt-hook file. For a known TTY use
    // the hook's logical $PWD only if it points to that shell's live directory.
    #[cfg(target_os = "linux")]
    if _explicit_tty {
        if let Some(cwd) = _state.pty_processes.cwd(_client_tty, true) {
            if let Some(logical) = saved {
                if logical != cwd && Path::new(logical).is_absolute()
                    && std::fs::canonicalize(logical).ok().as_deref() == Some(Path::new(&cwd))
                {
                    return logical.to_owned();
                }
            }
            return cwd;
        }
    }
    if let Some(path) = saved {
        return path.to_owned();
    }

    #[cfg(target_os = "linux")]
    if !_explicit_tty {
        if let Some(cwd) = _state.pty_processes.cwd(_client_tty, false) {
            return cwd;
        }
    }

    std::env::var("HOME").unwrap_or_else(|_| "/tmp".to_string())
}

struct TmuxClientPane {
    session: String,
    cwd: Option<String>,
    alternate: bool,
}

fn tmux_client_pane(tty: &str) -> Option<TmuxClientPane> {
    let output = tmux_client_fields(tty, "#{client_tty} #{alternate_on} #{q:client_session}|=#{q:pane_current_path}|%")?;
    parse_tmux_client_pane(tty, &output)
}

fn tmux_client_fields(tty: &str, fields: &str) -> Option<String> {
    // The PTY device is the only value interpolated into a tmux format.
    // list-clients binds the fields to one client even if a session is named like its tty.
    if !tty.starts_with("/dev/") || !tty.bytes().all(|c| c.is_ascii_alphanumeric() || b"/._-+".contains(&c)) {
        return None;
    }
    let query = format!("#{{?#{{==:#{{client_tty}},{tty}}},{fields},}}");
    run_cmd("tmux", &["list-clients", "-F", &query]).ok()
}

fn parse_tmux_client_pane(tty: &str, output: &str) -> Option<TmuxClientPane> {
    // Unmatched clients emit blank lines. The sentinel preserves trailing newlines in a path.
    let row = output.trim_matches('\n').strip_suffix(tmux_discovery::ROW_SUFFIX)?;
    let (client, rest) = row.split_once(' ')?;
    let (alternate, rest) = rest.split_once(' ')?;
    let (session, cwd) = rest.split_once(tmux_discovery::FIELD_SEPARATOR)?;
    if client != tty || session.is_empty() {
        return None;
    }
    Some(TmuxClientPane {
        session: tmux_discovery::unquote(session)?.into_owned(),
        cwd: if cwd.is_empty() { None } else { Some(tmux_discovery::unquote(cwd)?.into_owned()) },
        alternate: alternate == "1",
    })
}

// ─── Git Operations (subprocess, matching Python exactly) ──────────────────

fn is_git_repo(path: &str) -> bool {
    run_cmd_in("git", &["rev-parse", "--git-dir"], path).is_ok()
}

fn get_git_root(path: &str) -> String {
    run_cmd_in("git", &["rev-parse", "--show-toplevel"], path)
        .map(|root| root.strip_suffix('\n').unwrap_or(&root).to_owned())
        .unwrap_or_else(|_| path.to_string())
}

fn git_root_and_branch(cwd: &str) -> Option<(String, String)> {
    // The first flag prints a marker only inside a repository. Keep the
    // existing fallbacks for bare repositories, unborn HEAD and .git itself.
    let output = StdCommand::new("git")
        .current_dir(cwd)
        .env_remove("TMUX")
        .env_remove("TMUX_PANE")
        .args([
            "rev-parse",
            "--is-inside-work-tree",
            "--show-toplevel",
            "--abbrev-ref",
            "HEAD",
        ])
        .output()
        .ok()?;
    if output.stdout.is_empty() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    if output.status.success()
        && std::env::var_os("GIT_DIR").is_none()
        && std::env::var_os("GIT_WORK_TREE").is_none()
    {
        if let Some((root, branch)) = text
            .strip_prefix("true\n")
            .and_then(|body| body.trim_end_matches('\n').rsplit_once('\n'))
        {
            return Some((root.to_owned(), branch.trim().to_owned()));
        }
    }
    let root = get_git_root(cwd);
    let branch = get_branch(&root);
    Some((root, branch))
}

fn get_branch(path: &str) -> String {
    run_cmd_in("git", &["rev-parse", "--abbrev-ref", "HEAD"], path)
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|_| "unknown".to_string())
}

fn get_all_branches(path: &str, current: String) -> BranchesResponse {
    let mut branches = BranchesResponse {
        local: Vec::new(),
        remote: Vec::new(),
        current,
    };
    // Classify by full ref, but display Git's short name. The latter can be
    // ambiguous and detached HEAD has no refs/heads/ prefix.
    let format = "--format=%(refname)%09%(refname:short)";
    match run_cmd_in("git", &["branch", "-a", format], path) {
        Ok(output) => {
            for (reference, name) in output.lines().filter_map(|s| s.split_once('\t')) {
                if reference.starts_with("refs/remotes/") {
                    if !name.ends_with("/HEAD") {
                        branches.remote.push(name.to_owned());
                    }
                } else {
                    branches.local.push(name.to_owned());
                }
            }
        }
        Err(_) => {
            // A failure enumerating one namespace must not hide the other.
            let format = "--format=%(refname:short)";
            if let Ok(output) = run_cmd_in("git", &["branch", format], path) {
                branches
                    .local
                    .extend(output.lines().filter(|s| !s.is_empty()).map(str::to_owned));
            }
            if let Ok(output) = run_cmd_in("git", &["branch", "-r", format], path) {
                branches.remote.extend(
                    output
                        .lines()
                        .filter(|s| !s.is_empty() && !s.ends_with("/HEAD"))
                        .map(str::to_owned),
                );
            }
        }
    }
    branches
}

fn get_changed_files(git_root: &str) -> Vec<ChangedFile> {
    let output = match run_cmd_in("git", &["diff", "--name-status"], git_root) {
        Ok(o) => o,
        Err(_) => return vec![],
    };

    output
        .lines()
        .filter_map(|line| {
            let parts: Vec<&str> = line.splitn(2, '\t').collect();
            if parts.len() == 2 {
                Some(ChangedFile {
                    status: parts[0].to_string(),
                    filename: parts[1].to_string(),
                })
            } else {
                None
            }
        })
        .collect()
}

fn parse_unified_diff(raw: &str, changed_files: &[ChangedFile], compact: bool) -> DiffResult {
    let mut files: Vec<DiffFile> = Vec::new();
    let mut total_additions: i64 = 0;
    let mut total_deletions: i64 = 0;

    let mut current_filename = String::new();
    let mut current_hunks: Vec<DiffHunk> = Vec::new();
    let mut current_lines = DiffLines::new(compact);
    let mut current_header = String::new();
    let mut file_adds: i64 = 0;
    let mut file_dels: i64 = 0;
    let mut old_line: i64 = 0;
    let mut new_line: i64 = 0;
    let mut is_binary = false;

    // Single-file reads already know the status. For a whole commit, index
    // names once; duplicate names use the first status, as in git's output.
    let mut statuses = HashMap::new();
    if changed_files.len() > 1 {
        for file in changed_files {
            statuses
                .entry(file.filename.as_str())
                .or_insert(file.status.as_str());
        }
    }

    let flush_file = |filename: &str,
                      hunks: &mut Vec<DiffHunk>,
                      lines: &mut DiffLines,
                      header: &str,
                      adds: i64,
                      dels: i64,
                      binary: bool,
                      files: &mut Vec<DiffFile>| {
        lines.finish(header, hunks);
        if !filename.is_empty() {
            let status = match changed_files {
                [file] if file.filename == filename => file.status.as_str(),
                _ => statuses.get(filename).copied().unwrap_or("M"),
            };
            files.push(DiffFile {
                filename: filename.to_string(),
                status: status.to_string(),
                binary,
                additions: adds,
                deletions: dels,
                hunks: std::mem::take(hunks),
            });
        }
    };

    for line in raw.lines() {
        if let Some(name) = line.strip_prefix("+++ b/") {
            current_filename = name.to_string();
        } else if let Some(rest) = line.strip_prefix("--- a/") {
            flush_file(
                &current_filename,
                &mut current_hunks,
                &mut current_lines,
                &current_header,
                file_adds,
                file_dels,
                is_binary,
                &mut files,
            );
            total_additions += file_adds;
            total_deletions += file_dels;
            current_filename = rest.to_string();
            current_hunks = Vec::new();
            current_header = String::new();
            file_adds = 0;
            file_dels = 0;
            is_binary = false;
        } else if line.starts_with("--- /dev/null") {
            flush_file(
                &current_filename,
                &mut current_hunks,
                &mut current_lines,
                &current_header,
                file_adds,
                file_dels,
                is_binary,
                &mut files,
            );
            total_additions += file_adds;
            total_deletions += file_dels;
            current_filename = String::new();
            current_hunks = Vec::new();
            current_header = String::new();
            file_adds = 0;
            file_dels = 0;
            is_binary = false;
        } else if line.starts_with("diff --git")
            || line.starts_with("index ")
            || line.starts_with("new file")
            || line.starts_with("deleted file")
        {
            continue;
        } else if line.starts_with("Binary files") {
            is_binary = true;
        } else if line.starts_with("@@ ") {
            current_lines.finish(&current_header, &mut current_hunks);
            current_header = line.to_string();
            // Parse @@ -old_start,old_count +new_start,new_count @@
            let mut parts = line.split_whitespace().skip(1);
            if let (Some(old), Some(new)) = (parts.next(), parts.next()) {
                old_line = old
                    .trim_start_matches('-')
                    .split(',')
                    .next()
                    .and_then(|s| s.parse().ok())
                    .unwrap_or(1);
                new_line = new
                    .trim_start_matches('+')
                    .split(',')
                    .next()
                    .and_then(|s| s.parse().ok())
                    .unwrap_or(1);
            }
        } else {
            let (kind, content) = match line.as_bytes().first() {
                Some(b'+') => ("add", &line[1..]),
                Some(b'-') => ("del", &line[1..]),
                _ => ("ctx", line.strip_prefix(' ').unwrap_or(line)),
            };
            current_lines.push(kind, old_line, new_line, content);
            file_adds += i64::from(kind == "add");
            file_dels += i64::from(kind == "del");
            old_line += i64::from(kind != "add");
            new_line += i64::from(kind != "del");
        }
    }

    flush_file(
        &current_filename,
        &mut current_hunks,
        &mut current_lines,
        &current_header,
        file_adds,
        file_dels,
        is_binary,
        &mut files,
    );
    total_additions += file_adds;
    total_deletions += file_dels;

    DiffResult {
        summary: DiffSummary {
            total_files: files.len() as i64,
            total_additions,
            total_deletions,
        },
        files,
    }
}

/// Generate a synthetic unified diff for an untracked file (avoids `git add -N` side effects).
fn synthetic_diff_for_new_file(file: &str, git_root: &str) -> String {
    let path = std::path::Path::new(git_root).join(file);
    let content = match std::fs::read_to_string(&path) {
        Ok(c) => c,
        Err(_) => return String::new(),
    };
    let count = content.lines().count();
    let mut diff = format!(
        "diff --git a/{file} b/{file}\nnew file mode 100644\n--- /dev/null\n+++ b/{file}\n@@ -0,0 +1,{count} @@\n"
    );
    diff.reserve(content.len().saturating_add(count));
    for line in content.lines() {
        diff.push('+');
        diff.push_str(line);
        diff.push('\n');
    }
    diff
}

fn get_untracked_files(git_root: &str) -> Vec<String> {
    run_cmd_in(
        "git",
        &["ls-files", "--others", "--exclude-standard"],
        git_root,
    )
    .unwrap_or_default()
    .lines()
    .filter(|l| !l.is_empty())
    .map(|l| l.to_string())
    .collect()
}

fn get_files_diff(git_root: &str) -> DiffResult {
    let tracked_diff = run_cmd_in("git", &["diff", "-U3"], git_root).unwrap_or_default();

    let untracked = get_untracked_files(git_root);
    let mut combined = tracked_diff;
    let mut untracked_changed: Vec<ChangedFile> = Vec::new();
    for file in &untracked {
        combined.push_str(&synthetic_diff_for_new_file(file, git_root));
        untracked_changed.push(ChangedFile {
            status: "A".to_string(),
            filename: file.clone(),
        });
    }

    let mut changed_files = get_changed_files(git_root);
    changed_files.extend(untracked_changed);
    parse_unified_diff(&combined, &changed_files, false)
}

// ─── GET /api/diff ─────────────────────────────────────────────────────────

#[derive(Deserialize)]
struct DiffQuery {
    #[serde(flatten)]
    target: TerminalTargetQuery,
    #[serde(default)]
    metadata_only: bool,
}

async fn api_diff(
    axum::extract::State(state): axum::extract::State<AppState>,
    Query(query): Query<DiffQuery>,
) -> Response {
    #[derive(Serialize)]
    struct WorktreeDiff {
        #[serde(flatten)]
        metadata: GitMetadata,
        #[serde(flatten)]
        diff: DiffResult,
    }

    let outcome = tokio::task::spawn_blocking(move || -> Result<Response, ApiError> {
        let metadata = resolve_git_metadata(&state, &query.target)?;
        if query.metadata_only {
            return Ok(Json(metadata).into_response());
        }
        let diff = get_files_diff(&metadata.git_root);
        Ok(Json(WorktreeDiff { metadata, diff }).into_response())
    })
    .await;
    match outcome {
        Ok(Ok(response)) => response,
        Ok(Err((status, code, msg))) => json_error(&code, &msg, status),
        Err(_) => json_error(
            "internal_error",
            "Task failed",
            StatusCode::INTERNAL_SERVER_ERROR,
        ),
    }
}

// ─── GET /api/git/branches ─────────────────────────────────────────────────

async fn api_git_branches(
    axum::extract::State(state): axum::extract::State<AppState>,
    Query(target): Query<TerminalTargetQuery>,
    headers: axum::http::HeaderMap,
) -> Response {
    let outcome = tokio::task::spawn_blocking(move || -> Result<Response, ApiError> {
        let metadata = resolve_git_metadata(&state, &target)?;
        conditional_json("git", &get_all_branches(&metadata.git_root, metadata.branch), &headers)
    })
    .await;

    git_read_response(outcome)
}

// ─── GET /api/git/checkout ─────────────────────────────────────────────────

#[derive(Deserialize)]
struct CheckoutQuery {
    branch: Option<String>,
    #[serde(flatten)]
    target: TerminalTargetQuery,
}

async fn api_git_checkout(
    axum::extract::State(state): axum::extract::State<AppState>,
    Query(query): Query<CheckoutQuery>,
) -> Response {
    let branch = match query.branch {
        Some(b) if !b.is_empty() => b,
        _ => {
            return json_error(
                "missing_branch",
                "Branch name required",
                StatusCode::BAD_REQUEST,
            )
        }
    };
    let target = query.target;

    let outcome = tokio::task::spawn_blocking({
        let branch = branch.clone();
        move || -> Result<(), ApiError> {
            let (_, git_root) = resolve_git_worktree(&state, &target)?;
            run_cmd_in("git", &["checkout", &branch], &git_root)
                .map(|_| ())
                .map_err(|msg| {
                    (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "checkout_failed".into(),
                        msg,
                    )
                })
        }
    })
    .await;

    match outcome {
        Ok(Ok(())) => {
            Json(serde_json::json!({ "success": true, "branch": branch })).into_response()
        }
        Ok(Err((status, code, msg))) => json_error(&code, &msg, status),
        Err(_) => json_error(
            "internal_error",
            "Task failed",
            StatusCode::INTERNAL_SERVER_ERROR,
        ),
    }
}

// ─── GET /api/git/status ───────────────────────────────────────────────────

#[derive(Serialize)]
struct StatusFile<'a> {
    file: &'a str,
    status: &'static str,
}

#[derive(Serialize)]
struct GitStatusResponse<'a> {
    #[serde(rename = "hunkEncoding")]
    hunk_encoding: &'static str,
    #[serde(rename = "reviewEncoding")]
    review_encoding: &'static str,
    staged: Vec<StatusFile<'a>>,
    unstaged: Vec<StatusFile<'a>>,
    branch: String,
}

fn parse_porcelain_status(output: &str) -> (Vec<StatusFile<'_>>, Vec<StatusFile<'_>>) {
    let mut staged = Vec::new();
    let mut unstaged = Vec::new();

    for line in output.lines() {
        if line.len() < 4 {
            continue;
        }
        let x = line.as_bytes()[0] as char;
        let y = line.as_bytes()[1] as char;
        let file = &line[3..];

        if x != ' ' && x != '?' && x != '!' {
            let status = match x {
                'M' => "M",
                'A' => "A",
                'D' => "D",
                'R' => "R",
                'C' => "C",
                _ => "M",
            };
            staged.push(StatusFile { file, status });
        }

        if y != ' ' && y != '!' {
            let status = match y {
                'M' => "M",
                'D' => "D",
                '?' => "U",
                _ => "M",
            };
            unstaged.push(StatusFile { file, status });
        }
    }

    (staged, unstaged)
}

// Hash the complete view so a validator also tracks per-client fields and relative dates.
fn conditional_json(kind: &str, value: &impl Serialize, headers: &axum::http::HeaderMap) -> Result<Response, ApiError> {
    let bytes = serde_json::to_vec(value).map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "serialization_error".into(),
            e.to_string(),
        )
    })?;
    let json = [(header::CONTENT_TYPE, "application/json")];
    // For tiny lists the validator and conditional request headers cost more
    // than transferring the JSON again.
    if bytes.len() < 256 && !headers.contains_key(header::IF_NONE_MATCH) {
        return Ok((json, bytes).into_response());
    }
    let tag = content_etag(kind, &bytes);
    let validators = [
        (header::ETAG, tag.as_str()),
        (header::VARY, "Accept-Encoding"),
    ];
    Ok(if matches_etag(headers, &tag) {
        (StatusCode::NOT_MODIFIED, validators).into_response()
    } else if bytes.len() < 256 {
        (json, bytes).into_response()
    } else {
        (validators, json, bytes).into_response()
    })
}

fn git_read_response(
    result: Result<Result<Response, ApiError>, tokio::task::JoinError>,
) -> Response {
    let response = match result {
        Ok(Ok(response)) => response,
        Ok(Err((status, code, msg))) => json_error(&code, &msg, status),
        Err(_) => json_error(
            "internal_error",
            "Task failed",
            StatusCode::INTERNAL_SERVER_ERROR,
        ),
    };
    ([(header::CACHE_CONTROL, "no-store")], response).into_response()
}

async fn api_git_status(
    axum::extract::State(state): axum::extract::State<AppState>,
    Query(target): Query<TerminalTargetQuery>,
    headers: axum::http::HeaderMap,
) -> Response {
    let outcome = tokio::task::spawn_blocking(move || -> Result<Response, ApiError> {
        let metadata = resolve_git_metadata(&state, &target)?;
        let output = run_cmd_in("git", &["status", "--porcelain=v1"], &metadata.git_root)
            .unwrap_or_default();
        let (staged, unstaged) = parse_porcelain_status(&output);
        conditional_json(
            "git",
            &GitStatusResponse {
                hunk_encoding: "gzip",
                review_encoding: "gzip",
                staged,
                unstaged,
                branch: metadata.branch,
            },
            &headers,
        )
    })
    .await;

    git_read_response(outcome)
}

// ─── POST /api/git/stage ──────────────────────────────────────────────────

#[derive(Deserialize)]
struct GitFilesRequest {
    files: Option<Vec<String>>,
    all: Option<bool>,
}

async fn api_git_stage(
    axum::extract::State(state): axum::extract::State<AppState>,
    Query(target): Query<TerminalTargetQuery>,
    Json(body): Json<GitFilesRequest>,
) -> Response {
    let outcome = tokio::task::spawn_blocking(move || -> Result<(), ApiError> {
        let (_, git_root) = resolve_git_worktree(&state, &target)?;
        let res = if body.all.unwrap_or(false) {
            run_cmd_in("git", &["add", "-A"], &git_root)
        } else if let Some(files) = &body.files {
            if files.is_empty() {
                return Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "stage_failed".into(),
                    "No files specified".into(),
                ));
            }
            let args: Vec<&str> = std::iter::once("add")
                .chain(files.iter().map(|s| s.as_str()))
                .collect();
            run_cmd_in("git", &args, &git_root)
        } else {
            return Err((
                StatusCode::INTERNAL_SERVER_ERROR,
                "stage_failed".into(),
                "No files specified".into(),
            ));
        };
        res.map(|_| ()).map_err(|msg| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "stage_failed".into(),
                msg,
            )
        })
    })
    .await;

    match outcome {
        Ok(Ok(())) => Json(serde_json::json!({ "success": true })).into_response(),
        Ok(Err((status, code, msg))) => json_error(&code, &msg, status),
        Err(_) => json_error(
            "internal_error",
            "Task failed",
            StatusCode::INTERNAL_SERVER_ERROR,
        ),
    }
}

// ─── POST /api/git/unstage ────────────────────────────────────────────────

async fn api_git_unstage(
    axum::extract::State(state): axum::extract::State<AppState>,
    Query(target): Query<TerminalTargetQuery>,
    Json(body): Json<GitFilesRequest>,
) -> Response {
    let outcome = tokio::task::spawn_blocking(move || -> Result<(), ApiError> {
        let (_, git_root) = resolve_git_worktree(&state, &target)?;
        let res = if body.all.unwrap_or(false) {
            run_cmd_in("git", &["reset", "HEAD"], &git_root)
        } else if let Some(files) = &body.files {
            if files.is_empty() {
                return Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "unstage_failed".into(),
                    "No files specified".into(),
                ));
            }
            let args: Vec<&str> = std::iter::once("reset")
                .chain(std::iter::once("HEAD"))
                .chain(files.iter().map(|s| s.as_str()))
                .collect();
            run_cmd_in("git", &args, &git_root)
        } else {
            return Err((
                StatusCode::INTERNAL_SERVER_ERROR,
                "unstage_failed".into(),
                "No files specified".into(),
            ));
        };
        res.map(|_| ()).map_err(|msg| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "unstage_failed".into(),
                msg,
            )
        })
    })
    .await;

    match outcome {
        Ok(Ok(())) => Json(serde_json::json!({ "success": true })).into_response(),
        Ok(Err((status, code, msg))) => json_error(&code, &msg, status),
        Err(_) => json_error(
            "internal_error",
            "Task failed",
            StatusCode::INTERNAL_SERVER_ERROR,
        ),
    }
}

// ─── POST /api/git/discard ────────────────────────────────────────────────

async fn api_git_discard(
    axum::extract::State(state): axum::extract::State<AppState>,
    Query(target): Query<TerminalTargetQuery>,
    Json(body): Json<GitFilesRequest>,
) -> Response {
    let outcome = tokio::task::spawn_blocking(move || -> Result<(), ApiError> {
        let (_, git_root) = resolve_git_worktree(&state, &target)?;
        let files = match &body.files {
            Some(f) if !f.is_empty() => f,
            _ => {
                return Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "discard_failed".into(),
                    "No files specified".into(),
                ))
            }
        };
        for file in files {
            let is_tracked =
                run_cmd_in("git", &["ls-files", "--error-unmatch", file], &git_root).is_ok();
            if is_tracked {
                let _ = run_cmd_in("git", &["checkout", "--", file], &git_root);
            } else {
                let path = std::path::Path::new(&git_root).join(file);
                if path.exists() {
                    let _ = std::fs::remove_file(&path);
                }
            }
        }
        Ok(())
    })
    .await;

    match outcome {
        Ok(Ok(())) => Json(serde_json::json!({ "success": true })).into_response(),
        Ok(Err((status, code, msg))) => json_error(&code, &msg, status),
        Err(_) => json_error(
            "internal_error",
            "Task failed",
            StatusCode::INTERNAL_SERVER_ERROR,
        ),
    }
}

// ─── POST /api/git/commit ─────────────────────────────────────────────────

#[derive(Deserialize)]
struct GitCommitRequest {
    message: String,
}

async fn api_git_commit(
    axum::extract::State(state): axum::extract::State<AppState>,
    Query(target): Query<TerminalTargetQuery>,
    Json(body): Json<GitCommitRequest>,
) -> Response {
    if body.message.trim().is_empty() {
        return json_error(
            "empty_message",
            "Commit message required",
            StatusCode::BAD_REQUEST,
        );
    }

    let outcome = tokio::task::spawn_blocking(move || -> Result<String, ApiError> {
        let (_, git_root) = resolve_git_worktree(&state, &target)?;
        run_cmd_in("git", &["commit", "-m", &body.message], &git_root).map_err(|msg| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "commit_failed".into(),
                msg,
            )
        })
    })
    .await;

    match outcome {
        Ok(Ok(output)) => Json(serde_json::json!({
            "success": true,
            "output": output.trim(),
        }))
        .into_response(),
        Ok(Err((status, code, msg))) => json_error(&code, &msg, status),
        Err(_) => json_error(
            "internal_error",
            "Task failed",
            StatusCode::INTERNAL_SERVER_ERROR,
        ),
    }
}

// ─── GET /api/git/log ─────────────────────────────────────────────────────

#[derive(Serialize)]
struct GitLogEntry {
    hash: String,
    message: String,
    author: String,
    date: String,
    context: String,
}

#[derive(Deserialize)]
struct GitLogQuery {
    count: Option<usize>,
    #[serde(flatten)]
    target: TerminalTargetQuery,
}

async fn api_git_log(
    axum::extract::State(state): axum::extract::State<AppState>,
    Query(query): Query<GitLogQuery>,
    headers: axum::http::HeaderMap,
) -> Response {
    let count = query.count.unwrap_or(50).min(200);
    let target = query.target;
    let outcome = tokio::task::spawn_blocking(move || -> Result<Response, ApiError> {
        let (_, git_root) = resolve_git_worktree(&state, &target)?;
        let context = register_git_context(&state, &git_root);
        let format = "%H\x1f%s\x1f%an\x1f%cr";
        let output = run_cmd_in(
            "git",
            &[
                "log",
                &format!("--max-count={}", count),
                &format!("--format={}", format),
            ],
            &git_root,
        )
        .map_err(|msg| (StatusCode::INTERNAL_SERVER_ERROR, "log_failed".into(), msg))?;
        let entries: Vec<_> = output
            .lines()
            .filter_map(|line| {
                let parts: Vec<&str> = line.splitn(4, '\x1f').collect();
                if parts.len() == 4 {
                    Some(GitLogEntry {
                        hash: parts[0][..7.min(parts[0].len())].to_string(),
                        message: parts[1].to_string(),
                        author: parts[2].to_string(),
                        date: parts[3].to_string(),
                        context: context.clone(),
                    })
                } else {
                    None
                }
            })
            .collect();
        conditional_json("git", &entries, &headers)
    })
    .await;

    git_read_response(outcome)
}

// ─── GET /api/git/commit-diff ──────────────────────────────────────────────

#[derive(Deserialize)]
struct CommitDiffQuery {
    view: Option<String>,
    hash: String,
    context: Option<String>,
    #[serde(flatten)]
    target: TerminalTargetQuery,
}

async fn api_git_commit_diff(
    axum::extract::State(state): axum::extract::State<AppState>,
    Query(query): Query<CommitDiffQuery>,
) -> Response {
    if query.hash.trim().is_empty() {
        return json_error(
            "missing_hash",
            "Commit hash required",
            StatusCode::BAD_REQUEST,
        );
    }

    let outcome = tokio::task::spawn_blocking(move || -> Result<Response, ApiError> {
        let git_root = if let Some(context) = query.context.as_deref() {
            get_git_context(&state, context).ok_or_else(|| {
                (
                    StatusCode::NOT_FOUND,
                    "git_context_not_found".into(),
                    "Git context expired; refresh the commit list".into(),
                )
            })?
        } else {
            resolve_git_worktree(&state, &query.target)?.1
        };
        if !is_git_repo(&git_root) {
            return Err((
                StatusCode::NOT_FOUND,
                "git_context_not_found".into(),
                "Git context expired; refresh the commit list".into(),
            ));
        }
        let revision = format!("{}^{{commit}}", query.hash.trim());
        let commit =
            run_cmd_in("git", &["rev-parse", "--verify", &revision], &git_root).map_err(|_| {
                (
                    StatusCode::NOT_FOUND,
                    "commit_not_found".into(),
                    "Commit not found".into(),
                )
            })?;
        let commit = commit.trim();

        let name_status = run_cmd_in(
            "git",
            &[
                "diff-tree",
                "--root",
                "--no-commit-id",
                "--name-status",
                "-r",
                "-M",
                commit,
            ],
            &git_root,
        )
        .map_err(|msg| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "commit_diff_failed".into(),
                msg,
            )
        })?;
        let changed_files = name_status
            .lines()
            .filter_map(|line| {
                let parts: Vec<&str> = line.split('\t').collect();
                let status = parts.first()?.chars().next()?.to_string();
                let filename = parts.last()?.to_string();
                Some(ChangedFile { status, filename })
            })
            .collect::<Vec<_>>();

        let raw = run_cmd_in(
            "git",
            &[
                "show",
                "--format=",
                "--no-ext-diff",
                "--no-color",
                "--find-renames",
                "-U3",
                commit,
                "--",
            ],
            &git_root,
        )
        .map_err(|msg| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "commit_diff_failed".into(),
                msg,
            )
        })?;

        Ok(json_response(&parse_unified_diff(
            &raw,
            &changed_files,
            query.view.as_deref() == Some("patch"),
        )))
    })
    .await;

    match outcome {
        Ok(Ok(response)) => response,
        Ok(Err((status, code, msg))) => json_error(&code, &msg, status),
        Err(_) => json_error(
            "internal_error",
            "Task failed",
            StatusCode::INTERNAL_SERVER_ERROR,
        ),
    }
}

// ─── GET /api/git/file-diff ────────────────────────────────────────────────

#[derive(Deserialize)]
struct FileDiffQuery {
    view: Option<String>,
    file: String,
    staged: Option<bool>,
    #[serde(flatten)]
    target: TerminalTargetQuery,
}

async fn api_git_file_diff(
    axum::extract::State(state): axum::extract::State<AppState>,
    Query(query): Query<FileDiffQuery>,
) -> Response {
    if query.file.is_empty() {
        return json_error(
            "missing_file",
            "File path required",
            StatusCode::BAD_REQUEST,
        );
    }

    let outcome = tokio::task::spawn_blocking(move || -> Result<Response, ApiError> {
        let (_, root) = resolve_git_worktree(&state, &query.target)?;
        Ok(Json(read_file_diff(
            &root,
            query.file,
            query.staged.unwrap_or(false),
            None,
            query.view.as_deref() == Some("patch"),
        ))
        .into_response())
    })
    .await;

    match outcome {
        Ok(Ok(response)) => response,
        Ok(Err((status, code, msg))) => json_error(&code, &msg, status),
        Err(_) => json_error(
            "internal_error",
            "Task failed",
            StatusCode::INTERNAL_SERVER_ERROR,
        ),
    }
}

// ─── POST /api/git/batch-file-diff ─────────────────────────────────────────

#[derive(Deserialize)]
struct BatchFileDiffRequest {
    view: Option<String>,
    files: Vec<BatchFileDiffEntry>,
}

#[derive(Deserialize)]
struct BatchFileDiffEntry {
    file: String,
    staged: bool,
}

async fn api_git_batch_file_diff(
    axum::extract::State(state): axum::extract::State<AppState>,
    Query(target): Query<TerminalTargetQuery>,
    Json(body): Json<BatchFileDiffRequest>,
) -> Response {
    let compact = body.view.as_deref() == Some("patch");
    let slots = state.review_slots.clone();
    let Ok(permit) = slots.clone().acquire_owned().await else {
        return json_error("internal_error", "Review queue closed", StatusCode::INTERNAL_SERVER_ERROR);
    };
    let preparation = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let (_, root) = resolve_git_worktree(&state, &target)?;
        let tracked = batch_tracking_status(&root, &body.files);
        Ok::<_, ApiError>((Arc::new(root), body.files, tracked))
    })
    .await;
    let (root, files, tracked) = match preparation {
        Ok(Ok(prepared)) => prepared,
        Ok(Err((status, code, msg))) => return json_error(&code, &msg, status),
        Err(_) => {
            return json_error(
                "internal_error",
                "Task failed",
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        }
    };
    let mut reads = futures_util::stream::iter(files.into_iter().enumerate())
        .map(|(index, entry)| {
            let tracked = tracked.get(&entry.file).copied();
            let root = root.clone();
            let slots = slots.clone();
            async move {
                let permit = slots.acquire_owned().await.map_err(|_| ())?;
                tokio::task::spawn_blocking(move || {
                    // Cancellation of the HTTP request must not release an active worker's slot.
                    let _permit = permit;
                    let file = entry.file;
                    let diff = read_file_diff(&root, file.clone(), entry.staged, tracked, compact);
                    (file, IndexedFileDiff { index, diff })
                })
                .await
                .map_err(|_| ())
            }
        })
        .buffer_unordered(REVIEW_CONCURRENCY);
    let mut results = std::collections::BTreeMap::<String, IndexedFileDiff>::new();
    while let Some(result) = reads.next().await {
        let Ok((file, diff)) = result else {
            return json_error(
                "internal_error",
                "Task failed",
                StatusCode::INTERNAL_SERVER_ERROR,
            );
        };
        // A slow earlier read must neither idle other workers nor replace a later duplicate.
        if results.get(&file).is_none_or(|previous| previous.index < diff.index) {
            results.insert(file, diff);
        }
    }
    match tokio::task::spawn_blocking(move || Json(results).into_response()).await {
        Ok(response) => response,
        Err(_) => json_error(
            "internal_error",
            "Task failed",
            StatusCode::INTERNAL_SERVER_ERROR,
        ),
    }
}

const REVIEW_CONCURRENCY: usize = 4;

#[derive(Serialize)]
#[serde(transparent)]
struct IndexedFileDiff {
    #[serde(skip)]
    index: usize,
    diff: FileDiffBody,
}

#[derive(Serialize)]
#[serde(untagged)]
enum FileDiffBody {
    File(DiffFile),
    Empty {
        hunks: [DiffHunk; 0],
        additions: u64,
        deletions: u64,
    },
}

// An empty Git result proves every requested path in that group is untracked.
// Recheck unresolved names together when tracked and untracked files are mixed.
fn batch_tracking_status(root: &str, files: &[BatchFileDiffEntry]) -> HashMap<String, bool> {
    let names: Vec<_> = files
        .iter()
        .filter(|entry| !entry.staged)
        .map(|entry| entry.file.as_str())
        .filter(|name| {
            !name.is_empty()
                && !name.starts_with('-')
                && name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-/ ".contains(&b))
        })
        .collect();
    if names.len() < REVIEW_CONCURRENCY {
        return HashMap::new();
    }
    let scan = |paths: &[&str]| {
        let mut args = vec!["ls-files", "-z", "--"];
        args.extend_from_slice(paths);
        run_cmd_in("git", &args, root)
    };
    let Ok(output) = scan(&names) else {
        return HashMap::new();
    };
    if output.is_empty() {
        return names.into_iter().map(|name| (name.to_owned(), false)).collect();
    }
    let matches: HashSet<_> = output.split_terminator('\0').collect();
    let mut tracked = HashMap::new();
    let mut unresolved = Vec::new();
    for name in names {
        if matches.contains(name) {
            tracked.insert(name.to_owned(), true);
        } else {
            unresolved.push(name);
        }
    }
    // Directory and case-folded matches still need Git's individual pathspec resolution.
    if !tracked.is_empty() && unresolved.len() >= REVIEW_CONCURRENCY
        && scan(&unresolved).is_ok_and(|output| output.is_empty())
    {
        tracked.extend(unresolved.into_iter().map(|name| (name.to_owned(), false)));
    }
    tracked
}

fn read_file_diff(
    root: &str,
    file: String,
    staged: bool,
    tracked: Option<bool>,
    compact: bool,
) -> FileDiffBody {
    let (raw, status) = if staged {
        (
            run_cmd_in("git", &["diff", "--cached", "-U3", "--", &file], root).unwrap_or_default(),
            "M",
        )
    } else if !tracked
        .unwrap_or_else(|| run_cmd_in("git", &["ls-files", "--error-unmatch", &file], root).is_ok())
    {
        (synthetic_diff_for_new_file(&file, root), "A")
    } else {
        (
            run_cmd_in("git", &["diff", "-U3", "--", &file], root).unwrap_or_default(),
            "M",
        )
    };
    let changed = ChangedFile {
        status: status.into(),
        filename: file,
    };
    match parse_unified_diff(&raw, &[changed], compact)
        .files
        .into_iter()
        .next()
    {
        Some(file) => FileDiffBody::File(file),
        None => FileDiffBody::Empty {
            hunks: [],
            additions: 0,
            deletions: 0,
        },
    }
}

// ─── POST /api/git/stage-hunk ──────────────────────────────────────────────

#[derive(Deserialize)]
struct HunkPatchRequest {
    patch: String,
}

async fn api_git_stage_hunk(
    axum::extract::State(state): axum::extract::State<AppState>,
    Query(target): Query<TerminalTargetQuery>,
    Json(body): Json<HunkPatchRequest>,
) -> Response {
    let outcome = tokio::task::spawn_blocking(move || -> Result<(), ApiError> {
        let (_, git_root) = resolve_git_worktree(&state, &target)?;
        apply_patch(&git_root, &body.patch, &["apply", "--cached"])
            .map(|_| ())
            .map_err(|msg| {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "stage_hunk_failed".into(),
                    msg,
                )
            })
    })
    .await;

    match outcome {
        Ok(Ok(())) => Json(serde_json::json!({ "success": true })).into_response(),
        Ok(Err((status, code, msg))) => json_error(&code, &msg, status),
        Err(_) => json_error(
            "internal_error",
            "Task failed",
            StatusCode::INTERNAL_SERVER_ERROR,
        ),
    }
}

// ─── POST /api/git/discard-hunk ────────────────────────────────────────────

async fn api_git_discard_hunk(
    axum::extract::State(state): axum::extract::State<AppState>,
    Query(target): Query<TerminalTargetQuery>,
    Json(body): Json<HunkPatchRequest>,
) -> Response {
    let outcome = tokio::task::spawn_blocking(move || -> Result<(), ApiError> {
        let (_, git_root) = resolve_git_worktree(&state, &target)?;
        apply_patch(&git_root, &body.patch, &["apply", "--reverse"])
            .map(|_| ())
            .map_err(|msg| {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "discard_hunk_failed".into(),
                    msg,
                )
            })
    })
    .await;

    match outcome {
        Ok(Ok(())) => Json(serde_json::json!({ "success": true })).into_response(),
        Ok(Err((status, code, msg))) => json_error(&code, &msg, status),
        Err(_) => json_error(
            "internal_error",
            "Task failed",
            StatusCode::INTERNAL_SERVER_ERROR,
        ),
    }
}

fn apply_patch(git_root: &str, patch: &str, args: &[&str]) -> Result<String, String> {
    use std::io::Write;

    let mut child = StdCommand::new("git")
        .args(args)
        .current_dir(git_root)
        .env_remove("TMUX")
        .env_remove("TMUX_PANE")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;

    child
        .stdin
        .take()
        .unwrap()
        .write_all(patch.as_bytes())
        .map_err(|e| e.to_string())?;

    command_text(child.wait_with_output().map_err(|e| e.to_string())?)
}

// ─── Tmux Operations ──────────────────────────────────────────────────────

// ─── GET /api/herdr/list ──────────────────────────────────────────────────

#[derive(Deserialize)]
struct HerdrListQuery {
    view: Option<String>,
}

async fn api_herdr_list(
    axum::extract::State(state): axum::extract::State<AppState>,
    Query(query): Query<HerdrListQuery>,
    headers: axum::http::HeaderMap,
) -> Response {
    match state.core.list().await {
        Ok(payload) => {
            let response = if query.view.as_deref() == Some("sidebar") {
                let result = conditional_json("herdr-sidebar", &payload, &headers)
                    .unwrap_or_else(|(status, code, msg)| json_error(&code, &msg, status));
                ([(header::CACHE_CONTROL, "no-store")], result).into_response()
            } else {
                Json(&payload).into_response()
            };
            publish_herdr_snapshot(&state, payload);
            response
        }
        Err(error) => {
            tracing::warn!("Failed to list herdr panes: {}", error);
            json_error("herdr_unavailable", &error, StatusCode::SERVICE_UNAVAILABLE)
        }
    }
}

#[derive(Deserialize)]
struct HerdrPaneQuery {
    pane: Option<String>,
}

#[derive(Deserialize)]
struct HerdrCreateQuery {
    name: Option<String>,
    cwd: Option<String>,
    workspace: Option<String>,
}

#[derive(Deserialize)]
struct HerdrCloseQuery {
    pane: Option<String>,
    workspace: Option<String>,
}

#[derive(Deserialize)]
struct HerdrSplitQuery {
    direction: Option<String>,
    pane: Option<String>,
    cwd: Option<String>,
}

#[derive(Deserialize)]
struct HerdrCaptureQuery {
    pane: Option<String>,
    lines: Option<u32>,
}

#[derive(Deserialize)]
struct HerdrPageQuery {
    pane: Option<String>,
    before: Option<u64>,
}

#[derive(Deserialize)]
struct HerdrPasteRequest {
    text: String,
    #[serde(default)]
    submit: bool,
}

#[derive(Deserialize)]
struct HerdrTranscriptQuery {
    pane: Option<String>,
    before: Option<u64>,
    limit: Option<usize>,
    session: Option<String>,
}

#[derive(Deserialize)]
struct SeenRequest {
    terminal: String,
    turn: u64,
}
async fn api_herdr_seen(
    axum::extract::State(state): axum::extract::State<AppState>,
    Json(body): Json<SeenRequest>,
) -> Response {
    if !state.core.serves_terminal(&body.terminal) {
        return missing_herdr_pane_response();
    }
    let result=async{
        let record=state.core.request("terminal.get",serde_json::json!({"terminal":body.terminal})).await?;
        if !record["status"].is_null() && record["turn"]==body.turn && record["labels"]["herdr.seen"].as_str().and_then(|s|s.parse::<u64>().ok()).is_none_or(|t|t<body.turn){
            state.core.request("terminal.label",serde_json::json!({"terminal":body.terminal,"labels":{"herdr.seen":body.turn.to_string()}})).await?;
        }
        Ok::<_,String>(())
    }.await;
    match result {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(e) => herdr_operation_error("seen_failed", e),
    }
}

async fn api_herdr_paste(
    axum::extract::State(state): axum::extract::State<AppState>,
    Query(query): Query<HerdrPaneQuery>,
    Json(body): Json<HerdrPasteRequest>,
) -> Response {
    let pane_id = match required_herdr_pane(&state.core, query.pane) {
        Ok(pane_id) => pane_id,
        Err(()) => return missing_herdr_pane_response(),
    };
    if body.text.is_empty() {
        return json_error(
            "missing_text",
            "paste text is required",
            StatusCode::BAD_REQUEST,
        );
    }

    let byte_length = body.text.len();
    let Some(sender) = active_herdr_controller(&state, &pane_id) else {
        return json_error(
            "detached",
            "Attach this terminal to paste",
            StatusCode::CONFLICT,
        );
    };
    let mut paste = bracketed_paste_text(&body.text);
    if body.submit {
        paste.push('\r')
    }
    if sender.send(HerdrInput::Data(paste.into())).await.is_err() {
        return herdr_operation_error("paste_failed", "terminal disconnected".into());
    }
    Json(serde_json::json!({
        "success": true,
        "paneId": pane_id,
        "byteLength": byte_length,
        "submitted": body.submit,
    }))
    .into_response()
}

fn bracketed_paste_text(text: &str) -> String {
    let normalized = text.replace("\r\n", "\r").replace('\n', "\r");
    format!("\x1b[200~{}\x1b[201~", normalized)
}

async fn api_herdr_create(
    axum::extract::State(state): axum::extract::State<AppState>,
    Query(query): Query<HerdrCreateQuery>,
) -> Response {
    let name = query.name.filter(|name| !name.trim().is_empty());
    let workspace_id = query
        .workspace
        .filter(|workspace_id| !workspace_id.trim().is_empty());
    // A new tab may go unnamed: Herdr then labels it by its position (1, 2, 3…).
    if name.is_none() && workspace_id.is_none() {
        return json_error(
            "missing_name",
            "Workspace name required",
            StatusCode::BAD_REQUEST,
        );
    }
    match herdr::layout::create(
        &state.core,
        workspace_id.as_deref(),
        name.as_deref().unwrap_or(""),
        query.cwd.as_deref(),
    )
    .await
    {
        Ok(address) => Json(serde_json::json!({"success":true,"paneId":address})).into_response(),
        Err(e) => herdr_operation_error("create_failed", e),
    }
}
async fn api_herdr_close(
    axum::extract::State(state): axum::extract::State<AppState>,
    Query(q): Query<HerdrCloseQuery>,
) -> Response {
    if q.pane.is_some() == q.workspace.is_some() {
        return json_error(
            "missing_target",
            "Select one local target",
            StatusCode::BAD_REQUEST,
        );
    }
    match herdr::layout::close(&state.core, q.pane, q.workspace).await {
        Ok(()) => Json(serde_json::json!({"success":true})).into_response(),
        Err(e) => herdr_operation_error("close_failed", e),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum HerdrRenameKind {
    Workspace,
    Tab,
}

#[derive(Deserialize)]
struct HerdrRenameRequest {
    kind: HerdrRenameKind,
    id: String,
    label: String,
}

async fn api_herdr_rename(
    axum::extract::State(state): axum::extract::State<AppState>,
    Json(q): Json<HerdrRenameRequest>,
) -> Response {
    let kind = match q.kind {
        HerdrRenameKind::Workspace => "workspace",
        HerdrRenameKind::Tab => "tab",
    };
    layout_response(
        herdr::layout::change(&state.core, kind, &q.id, Some(q.label.trim()), None).await,
    )
}
fn layout_response(r: Result<(), String>) -> Response {
    match r {
        Ok(()) => Json(serde_json::json!({"success":true})).into_response(),
        Err(e) => herdr_operation_error("layout_failed", e),
    }
}

#[derive(Deserialize)]
struct HerdrMoveQuery {
    tab: Option<String>,
    workspace: Option<String>,
    index: Option<u64>,
}

async fn api_herdr_move(
    axum::extract::State(state): axum::extract::State<AppState>,
    Query(q): Query<HerdrMoveQuery>,
) -> Response {
    let (kind, id, index) = match (q.workspace, q.tab, q.index) {
        (Some(s), None, Some(i)) => ("workspace", s, i),
        (None, Some(t), Some(i)) => ("tab", t, i),
        _ => {
            return json_error(
                "invalid_target",
                "expected one target and an index",
                StatusCode::BAD_REQUEST,
            )
        }
    };
    layout_response(herdr::layout::change(&state.core, kind, &id, None, Some(index as usize)).await)
}

const LONG_RUN_ENV: &str = "CLAUDE_CODE_AUTO_COMPACT_WINDOW";

/// The window a value names, in tokens: digits, or a `k` / `m` shorthand as Claude Code reads it.
fn compact_window(value: &str) -> Option<u64> {
    let value = value.trim().to_ascii_lowercase();
    let (number, scale) = match value.strip_suffix('m') {
        Some(number) => (number, 1_000_000.0),
        None => match value.strip_suffix('k') {
            Some(number) => (number, 1_000.0),
            None => (value.as_str(), 1.0),
        },
    };
    if number.is_empty() || !number.chars().all(|c| c.is_ascii_digit() || c == '.') {
        return None;
    }
    let size = (number.parse::<f64>().ok()? * scale).round();
    (size.is_finite() && size >= 1.0).then_some(size as u64)
}

fn long_run_window(environ: &[u8]) -> Option<u64> {
    let prefix = format!("{}=", LONG_RUN_ENV);
    environ
        .split(|byte| *byte == 0)
        .filter_map(|entry| std::str::from_utf8(entry).ok())
        .find_map(|entry| entry.strip_prefix(prefix.as_str()))
        .and_then(compact_window)
}

async fn api_herdr_long_run(
    axum::extract::State(state): axum::extract::State<AppState>,
) -> Response {
    let records = match state
        .core
        .request("terminal.list", serde_json::json!({}))
        .await
    {
        Ok(v) => v,
        Err(e) => return herdr_operation_error("long_run_failed", e),
    };
    let mut panes = serde_json::Map::new();
    for r in records["terminals"].as_array().into_iter().flatten() {
        let Some(addr) = r["address"].as_str().filter(|a| state.core.serves_terminal(a)) else {
            continue;
        };
        if r["status"]["app"] != "claude-code" {
            continue;
        }
        if let Some(pid) = r["foreground"]["pid"].as_u64() {
            if let Ok(data) = tokio::fs::read(format!("/proc/{pid}/environ")).await {
                if let Some(size) = long_run_window(&data) {
                    panes.insert(addr.into(), size.into());
                }
            }
        }
    }
    Json(serde_json::json!({"panes":panes})).into_response()
}
async fn api_herdr_split(
    axum::extract::State(state): axum::extract::State<AppState>,
    Query(q): Query<HerdrSplitQuery>,
) -> Response {
    let Ok(a) = required_herdr_pane(&state.core, q.pane) else {
        return missing_herdr_pane_response();
    };
    let axis = match q.direction.as_deref().unwrap_or("right") {
        "right" => "row",
        "down" => "column",
        _ => {
            return json_error(
                "invalid_direction",
                "expected right or down",
                StatusCode::BAD_REQUEST,
            )
        }
    };
    match herdr::layout::split(&state.core, &a, axis, q.cwd.as_deref()).await {
        Ok(address) => Json(serde_json::json!({"success":true,"mode":"split","paneId":address}))
            .into_response(),
        Err(e) => herdr_operation_error("split_failed", e),
    }
}
async fn api_herdr_capture_pane(
    axum::extract::State(state): axum::extract::State<AppState>,
    Query(q): Query<HerdrCaptureQuery>,
) -> Response {
    let Ok(a) = required_herdr_pane(&state.core, q.pane) else {
        return missing_herdr_pane_response();
    };
    match state
        .core
        .request(
            "terminal.read",
            serde_json::json!({"terminal":a,"lines":q.lines.unwrap_or(1000).min(10000)}),
        )
        .await
    {
        Ok(v) => {
            Json(serde_json::json!({"success":true,"text":v["text"],"paneId":a})).into_response()
        }
        Err(e) => herdr_operation_error("read_failed", e),
    }
}
const HISTORY_PAGE_ROWS: u64 = 200;
async fn api_herdr_page_up(
    axum::extract::State(state): axum::extract::State<AppState>,
    Query(q): Query<HerdrPageQuery>,
) -> Response {
    let Ok(a) = required_herdr_pane(&state.core, q.pane) else {
        return missing_herdr_pane_response();
    };
    let before = q.before.unwrap_or(0).min(10000) as usize;
    let count = if before == 0 { 1000 } else { 200 };
    match state
        .core
        .request(
            "terminal.read",
            serde_json::json!({"terminal":a,"lines":(before+count+1).min(10000)}),
        )
        .await
    {
        Ok(v) => {
            let rows: Vec<_> = v["text"].as_str().unwrap_or("").lines().collect();
            let end = rows.len().saturating_sub(before);
            let start = end.saturating_sub(count);
            Json(serde_json::json!({"success":true,"paneId":a,"lines":rows[start..end],"cursor":before+end-start,"hasMore":start>0 && before+count<10000})).into_response()
        }
        Err(e) => herdr_operation_error("read_failed", e),
    }
}

// ─── GET /api/herdr/transcript ─────────────────────────────────────────────

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TranscriptResponse<'a> {
    pane_id: String,
    agent: transcript::AgentKind,
    agent_status: String,
    session: std::borrow::Cow<'a, str>,
    #[serde(flatten)]
    page: transcript::TranscriptPage,
    has_more: bool,
}

async fn api_herdr_transcript(
    axum::extract::State(state): axum::extract::State<AppState>,
    Query(query): Query<HerdrTranscriptQuery>,
) -> Response {
    let pane_id = match required_herdr_pane(&state.core, query.pane) {
        Ok(pane_id) => pane_id,
        Err(()) => return missing_herdr_pane_response(),
    };
    let record = match state
        .core
        .request("terminal.get", serde_json::json!({"terminal":pane_id}))
        .await
    {
        Ok(v) => v,
        Err(e) => return herdr_operation_error("terminal_unavailable", e),
    };
    let mut pane = herdr::layout::pane_record(&record);
    if let Some(id) = transcript::foreground_session_id(&record).await {
        pane["agent_session"] = serde_json::json!({"kind":"id","value":id});
    }
    let agent_status = pane
        .get("agent_status")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("unknown")
        .to_string();
    let pane_agent = transcript::pane_agent_from_herdr(&pane);
    let Some(roots) = transcript::Roots::from_env() else {
        return json_error(
            "transcript_io_failed",
            "HOME is not set",
            StatusCode::INTERNAL_SERVER_ERROR,
        );
    };
    let before = query.before;
    let expected_session = query.session;
    let limit = query.limit.unwrap_or(transcript::DEFAULT_PAGE_BLOCKS);
    let response_pane = pane_id.clone();
    let outcome = tokio::task::spawn_blocking(move || {
        let loaded = transcript::load(
            &pane_agent,
            &roots,
            before,
            limit,
            expected_session.as_deref(),
        )?;
        // Command output can be several MiB. Encode it on the same blocking
        // worker that read the page so socket I/O stays responsive.
        Ok(Json(TranscriptResponse {
            pane_id: response_pane,
            agent: loaded.agent,
            agent_status,
            session: loaded.path.to_string_lossy(),
            has_more: loaded.page.cursor.is_some(),
            page: loaded.page,
        })
        .into_response())
    })
    .await;

    match outcome {
        Ok(Ok(response)) => response,
        Ok(Err(error)) => {
            let status = match error {
                transcript::TranscriptError::NoAgent | transcript::TranscriptError::NotFound(_) => {
                    StatusCode::NOT_FOUND
                }
                transcript::TranscriptError::UnsupportedAgent(_) => {
                    StatusCode::UNPROCESSABLE_ENTITY
                }
                transcript::TranscriptError::SessionChanged => StatusCode::CONFLICT,
                transcript::TranscriptError::Io(_) | transcript::TranscriptError::Parse(_) => {
                    tracing::warn!("Transcript for {} failed: {}", pane_id, error.message());
                    StatusCode::INTERNAL_SERVER_ERROR
                }
            };
            json_error(error.code(), &error.message(), status)
        }
        Err(error) => json_error(
            "task_failed",
            &error.to_string(),
            StatusCode::INTERNAL_SERVER_ERROR,
        ),
    }
}

fn required_herdr_pane(core: &herdr::Core, pane: Option<String>) -> Result<String, ()> {
    pane.filter(|pane| core.serves_terminal(pane)).ok_or(())
}

fn missing_herdr_pane_response() -> Response {
    json_error("missing_pane", "pane is required", StatusCode::BAD_REQUEST)
}

fn active_herdr_controller(state: &AppState, pane_id: &str) -> Option<mpsc::Sender<HerdrInput>> {
    state.herdr_controllers.lock().ok().and_then(|controllers| {
        controllers
            .get(pane_id)?
            .iter()
            .rev()
            .find(|s| !s.is_closed())
            .cloned()
    })
}

fn herdr_operation_error(code: &str, error: String) -> Response {
    tracing::warn!("herdr operation failed: {}", error);
    json_error(code, &error, StatusCode::BAD_GATEWAY)
}

fn get_current_tmux_session(client_tty: Option<&str>) -> Option<String> {
    let tty = client_tty?;

    let output = run_cmd("tmux", &["list-clients", "-F", "#{client_tty} #{q:client_session}|%"]).ok()?;
    output.split_terminator(tmux_discovery::ROW_SEPARATOR)
        .filter_map(|row| row.split_once(' '))
        .find(|(client, _)| *client == tty)
        .and_then(|(_, session)| tmux_discovery::unquote(session))
        .map(|name| name.into_owned())
}

// tmux target syntax also accepts prefixes, patterns and numeric IDs. UI
// choices are literal names, including names that happen to look like IDs.
const SESSION_ID_NAME_FORMAT: &str = "#{session_id} #{q:session_name}|%";

fn tmux_session_record(line: &str) -> Option<(&str, std::borrow::Cow<'_, str>)> {
    let (id, name) = line.split_once(' ')?;
    let digits = id.strip_prefix('$')?;
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) { return None; }
    Some((id, tmux_discovery::unquote(name)?))
}

fn tmux_session_id<'a>(listing: &'a str, name: &str) -> Option<&'a str> {
    listing.strip_suffix(tmux_discovery::ROW_SEPARATOR)?
        .split(tmux_discovery::ROW_SEPARATOR).filter_map(tmux_session_record)
        .find_map(|(id, actual)| (actual == name).then_some(id))
}

enum TmuxRestore {
    Probe,
    NoServer,
    Default,
    Session(String),
}

impl TmuxRestore {
    fn lookup(name: &str) -> Self {
        Self::from_listing(name, run_cmd("tmux", &["list-sessions", "-F", SESSION_ID_NAME_FORMAT]))
    }

    fn from_listing(name: &str, result: Result<String, String>) -> Self {
        match result {
            Ok(list) => match tmux_session_id(&list, name) {
                Some(id) => Self::Session(id.to_owned()),
                None if list.is_empty() => Self::NoServer,
                None if list.ends_with(tmux_discovery::ROW_SEPARATOR)
                    && list.split_terminator(tmux_discovery::ROW_SEPARATOR)
                        .all(|row| tmux_session_record(row).is_some()) => Self::Default,
                None => Self::Probe,
            },
            Err(error) if error.starts_with("no server running on ")
                || (error.starts_with("error connecting to ") && error.ends_with(" (No such file or directory)")) => Self::NoServer,
            Err(_) => Self::Probe,
        }
    }

    fn wrapper_arg(&self) -> &str {
        match self {
            Self::Probe => "",
            Self::NoServer => "no-server",
            Self::Default => "default",
            Self::Session(id) => id,
        }
    }

    fn exists(&self) -> Option<bool> {
        match self {
            Self::Probe => None,
            Self::NoServer | Self::Default => Some(false),
            Self::Session(_) => Some(true),
        }
    }
}

// ─── GET /api/tmux/list ────────────────────────────────────────────────────

#[derive(Deserialize)]
struct TmuxQuery {
    client_tty: Option<String>,
}

#[derive(Deserialize)]
struct TmuxListQuery {
    client_tty: Option<String>,
    restore_session: Option<String>,
    view: Option<String>,
}

async fn api_tmux_list(
    axum::extract::State(state): axum::extract::State<AppState>,
    Query(query): Query<TmuxListQuery>,
    headers: axum::http::HeaderMap,
) -> Response {
    let restoring = query.restore_session.is_some();
    tokio::task::spawn_blocking(move || {
        let client_tty = get_effective_client_tty(&state, query.client_tty);
        let current = get_current_tmux_session(client_tty.as_deref());
        if let Some(name) = query.restore_session {
            // Discovery is sampled; a saved name can be created or deleted between scans.
            let exists = if current.as_deref() == Some(name.as_str()) {
                true
            } else if let Some(exists) = TmuxRestore::lookup(&name).exists() {
                exists
            } else {
                return json_error("tmux_unavailable", "Could not check tmux sessions", StatusCode::SERVICE_UNAVAILABLE);
            };
            let result = serde_json::json!({ "sessionExists": exists, "currentSession": current });
            return ([(header::CACHE_CONTROL, "no-store")], Json(result)).into_response();
        }
        let snapshot = get_tmux_snapshot(&state);
        if query.view.as_deref() == Some("sidebar") {
            #[derive(Serialize)]
            #[serde(rename_all = "camelCase")]
            struct Sidebar<'a> {
                current_session: Option<String>,
                project_groups: &'a [tmux_discovery::ProjectGroup],
                other_sessions: &'a [tmux_discovery::DiscoveredSession],
            }
            let view = Sidebar {
                current_session: current,
                project_groups: &snapshot.data.project_groups,
                other_sessions: &snapshot.data.other_sessions,
            };
            let response = conditional_json("tmux-sidebar", &view, &headers)
                .unwrap_or_else(|(status, code, msg)| json_error(&code, &msg, status));
            return ([(header::CACHE_CONTROL, "no-store")], response).into_response();
        }
        Json(serde_json::json!({
            "sessions": snapshot.data.sessions,
            "currentSession": current,
            "scannedAt": snapshot.scanned_at,
            "projectGroups": snapshot.data.project_groups,
            "otherSessions": snapshot.data.other_sessions,
        })).into_response()
    })
    .await
    .unwrap_or_else(|_| {
        if restoring {
            json_error("tmux_unavailable", "Could not check tmux sessions", StatusCode::SERVICE_UNAVAILABLE)
        } else {
            Json(serde_json::json!({ "sessions": [], "currentSession": null })).into_response()
        }
    })
}

// ─── GET /api/tmux/switch ──────────────────────────────────────────────────

#[derive(Deserialize)]
struct TmuxSwitchQuery {
    session: Option<String>,
    client_tty: Option<String>,
}

async fn api_tmux_switch(
    axum::extract::State(state): axum::extract::State<AppState>,
    Query(query): Query<TmuxSwitchQuery>,
) -> Response {
    let session = match query.session {
        Some(s) if !s.is_empty() => s,
        _ => {
            return json_error(
                "missing_session",
                "Session name required",
                StatusCode::BAD_REQUEST,
            )
        }
    };

    let operation_state = state.clone();
    let outcome: Result<Result<(), ApiError>, _> = tokio::task::spawn_blocking(move || {
        let client_tty = match get_effective_client_tty(&operation_state, query.client_tty) {
            Some(t) => t,
            None => {
                return Err((
                    StatusCode::BAD_REQUEST,
                    "missing_client_tty".into(),
                    "client_tty required".into(),
                ));
            }
        };
        let failed = |msg: String| (StatusCode::INTERNAL_SERVER_ERROR, "switch_failed".into(), msg);
        let gone = || (StatusCode::GONE, "session_gone".into(), format!("Session {session} no longer exists"));
        // Resolve both client and session in one tmux call. Switching by ID
        // ensures a deletion cannot redirect a stale UI choice to a prefix match.
        let listing = run_cmd("tmux", &[
            "list-clients", "-F", "client #{client_tty}|%", ";",
            "list-sessions", "-F", SESSION_ID_NAME_FORMAT,
        ]).map_err(failed)?;
        if !listing.split_terminator(tmux_discovery::ROW_SEPARATOR).any(|line| line.strip_prefix("client ") == Some(&client_tty)) {
            return Err(failed(format!("Client {client_tty} not attached to tmux")));
        }
        let id = tmux_session_id(&listing, &session).ok_or_else(gone)?;
        if let Err(error) = run_cmd("tmux", &["switch-client", "-c", &client_tty, "-t", id]) {
            let after = run_cmd("tmux", &["list-sessions", "-F", SESSION_ID_NAME_FORMAT]);
            if after.is_ok_and(|list| tmux_session_id(&list, &session) != Some(id)) {
                return Err(gone());
            }
            return Err(failed(error));
        }
        Ok(())
    })
    .await;

    match outcome {
        Ok(Ok(())) => {
            trigger_tmux_scan(&state);
            Json(serde_json::json!({ "success": true })).into_response()
        }
        Ok(Err((status, code, msg))) => json_error(&code, &msg, status),
        Err(_) => json_error(
            "internal_error",
            "Task failed",
            StatusCode::INTERNAL_SERVER_ERROR,
        ),
    }
}

// ─── GET /api/tmux/create ──────────────────────────────────────────────────

#[derive(Deserialize)]
struct TmuxCreateQuery {
    name: Option<String>,
    client_tty: Option<String>,
    cwd: Option<String>,
}

async fn api_tmux_create(
    axum::extract::State(state): axum::extract::State<AppState>,
    Query(query): Query<TmuxCreateQuery>,
) -> Response {
    let name = match query.name {
        Some(n) if !n.is_empty() => n,
        _ => {
            return json_error(
                "missing_name",
                "Session name required",
                StatusCode::BAD_REQUEST,
            )
        }
    };

    let operation_state = state.clone();
    let outcome = tokio::task::spawn_blocking(move || -> Result<String, ApiError> {
        let client_tty = match get_effective_client_tty(&operation_state, query.client_tty) {
            Some(t) => t,
            None => {
                return Err((
                    StatusCode::BAD_REQUEST,
                    "missing_client_tty".into(),
                    "client_tty required".into(),
                ));
            }
        };
        let create_result = if let Some(cwd) = query.cwd.as_deref().filter(|cwd| !cwd.is_empty()) {
            run_cmd("tmux", &["new-session", "-d", "-s", &name, "-c", cwd])
        } else {
            run_cmd("tmux", &["new-session", "-d", "-s", &name])
        };
        create_result.map_err(|msg| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "create_failed".into(),
                msg,
            )
        })?;
        run_cmd("tmux", &["switch-client", "-c", &client_tty, "-t", &name])
            .map(|_| name)
            .map_err(|msg| {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "create_failed".into(),
                    msg,
                )
            })
    })
    .await;

    match outcome {
        Ok(Ok(name)) => {
            trigger_tmux_scan(&state);
            Json(serde_json::json!({
                "success": true,
                "message": format!("Session '{}' created", name),
            }))
            .into_response()
        }
        Ok(Err((status, code, msg))) => json_error(&code, &msg, status),
        Err(_) => json_error(
            "internal_error",
            "Task failed",
            StatusCode::INTERNAL_SERVER_ERROR,
        ),
    }
}

// ─── GET /api/tmux/kill ────────────────────────────────────────────────────

#[derive(Deserialize)]
struct TmuxKillQuery {
    name: Option<String>,
}

async fn api_tmux_kill(
    axum::extract::State(state): axum::extract::State<AppState>,
    Query(query): Query<TmuxKillQuery>,
) -> Response {
    let name = match query.name {
        Some(n) if !n.is_empty() => n,
        _ => {
            return json_error(
                "missing_name",
                "Session name required",
                StatusCode::BAD_REQUEST,
            )
        }
    };

    let result = tokio::task::spawn_blocking({
        let name = name.clone();
        move || run_cmd("tmux", &["kill-session", "-t", &name])
    })
    .await;

    match result {
        Ok(Ok(_)) => {
            trigger_tmux_scan(&state);
            Json(serde_json::json!({
                "success": true,
                "message": format!("Session '{}' killed", name),
            }))
            .into_response()
        }
        Ok(Err(_)) => json_error(
            "kill_failed",
            &format!("Failed to kill session '{}'", name),
            StatusCode::INTERNAL_SERVER_ERROR,
        ),
        Err(_) => json_error(
            "internal_error",
            "Task failed",
            StatusCode::INTERNAL_SERVER_ERROR,
        ),
    }
}

// ─── GET /api/tmux/detach ──────────────────────────────────────────────────

#[derive(Deserialize)]
struct TmuxDetachQuery {
    client_tty: Option<String>,
}

async fn api_tmux_detach(
    axum::extract::State(state): axum::extract::State<AppState>,
    Query(query): Query<TmuxDetachQuery>,
) -> Response {
    let operation_state = state.clone();
    let outcome = tokio::task::spawn_blocking(move || -> Result<(), ApiError> {
        let client_tty = match get_effective_client_tty(&operation_state, query.client_tty) {
            Some(t) => t,
            None => {
                return Err((
                    StatusCode::BAD_REQUEST,
                    "missing_client_tty".into(),
                    "client_tty required".into(),
                ));
            }
        };
        if let Ok(clients) = run_cmd("tmux", &["list-clients", "-F", "#{client_tty}"]) {
            if !clients.contains(&client_tty) {
                return Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "detach_failed".into(),
                    format!("Client {} not attached to tmux", client_tty),
                ));
            }
        }
        run_cmd("tmux", &["detach-client", "-t", &client_tty])
            .map(|_| ())
            .map_err(|msg| {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "detach_failed".into(),
                    msg,
                )
            })
    })
    .await;

    match outcome {
        Ok(Ok(())) => {
            trigger_tmux_scan(&state);
            Json(serde_json::json!({ "success": true })).into_response()
        }
        Ok(Err((status, code, msg))) => json_error(&code, &msg, status),
        Err(_) => json_error(
            "internal_error",
            "Task failed",
            StatusCode::INTERNAL_SERVER_ERROR,
        ),
    }
}

// ─── GET /api/tmux/quick-shell ─────────────────────────────────────────────

async fn api_tmux_quick_shell(
    axum::extract::State(state): axum::extract::State<AppState>,
    Query(query): Query<TmuxDetachQuery>,
) -> Response {
    let client_tty = match query.client_tty {
        Some(tty) if !tty.is_empty() => tty,
        _ => {
            return json_error(
                "missing_client_tty",
                "client_tty required",
                StatusCode::BAD_REQUEST,
            )
        }
    };

    let operation_state = state.clone();
    let outcome = tokio::task::spawn_blocking(move || -> Result<(String, String), ApiError> {
        if let Ok(clients) = run_cmd("tmux", &["list-clients", "-F", "#{client_tty}"]) {
            if !clients.contains(&client_tty) {
                return Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "quick_shell_failed".into(),
                    format!("Client {} not attached to tmux", client_tty),
                ));
            }
        }

        let cwd = get_cwd(&operation_state, Some(&client_tty), true);

        let shell_command = format!("exec {}", operation_state.shell);

        if tmux_supports_display_popup() {
            let popup_args = [
                "display-popup",
                "-E",
                "-w",
                "90%",
                "-h",
                "80%",
                "-c",
                client_tty.as_str(),
                "-d",
                cwd.as_str(),
                "-T",
                " Quick Shell — exit to return ",
                shell_command.as_str(),
            ];

            match spawn_detached_cmd("tmux", &popup_args) {
                Ok(_) => return Ok(("popup".to_string(), cwd)),
                Err(msg) => {
                    tracing::warn!("Quick Shell popup failed, falling back to window: {}", msg);
                }
            }
        }

        let session = match get_current_tmux_session(Some(&client_tty)) {
            Some(session) => session,
            None => {
                return Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "quick_shell_failed".into(),
                    "No active tmux session found for this client".into(),
                ));
            }
        };

        run_cmd(
            "tmux",
            &[
                "new-window",
                "-t",
                &session,
                "-c",
                &cwd,
                "-n",
                "Quick Shell",
                &shell_command,
            ],
        )
        .map(|_| ("window".to_string(), cwd))
        .map_err(|msg| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "quick_shell_failed".into(),
                msg,
            )
        })
    })
    .await;

    match outcome {
        Ok(Ok((mode, cwd))) => {
            trigger_tmux_scan(&state);
            Json(serde_json::json!({
                "success": true,
                "mode": mode,
                "cwd": cwd,
            }))
            .into_response()
        }
        Ok(Err((status, code, msg))) => json_error(&code, &msg, status),
        Err(_) => json_error(
            "internal_error",
            "Task failed",
            StatusCode::INTERNAL_SERVER_ERROR,
        ),
    }
}

// ─── GET /api/tmux/pane-mode ───────────────────────────────────────────────

async fn api_tmux_pane_mode(
    axum::extract::State(state): axum::extract::State<AppState>,
    Query(query): Query<TmuxQuery>,
) -> Json<serde_json::Value> {
    let tui_active = tokio::task::spawn_blocking(move || {
        let client_tty = get_effective_client_tty(&state, query.client_tty);
        match client_tty {
            Some(tty) => tmux_client_pane(&tty).is_some_and(|pane| pane.alternate),
            None => run_cmd("tmux", &["display-message", "-p", "#{alternate_on}"])
                .map(|s| s.trim() == "1")
                .unwrap_or(false),
        }
    })
    .await
    .unwrap_or(false);

    Json(serde_json::json!({ "tuiActive": tui_active }))
}

// ─── GET /api/tmux/capture-pane ────────────────────────────────────────────

struct TmuxHistoryTarget {
    pane: String,
    height: u64,
    history: u64,
}

fn parse_tmux_history_target(tty: &str, output: &str) -> Option<TmuxHistoryTarget> {
    let mut fields = output.trim_matches('\n').split(' ');
    let client = fields.next()?;
    let pane = fields.next()?;
    let id = pane.strip_prefix('%')?;
    let height: u32 = fields.next()?.parse().ok()?;
    let history: u32 = fields.next()?.parse().ok()?;
    if client != tty || id.is_empty() || !id.bytes().all(|c| c.is_ascii_digit())
        || height == 0 || fields.next().is_some()
    {
        return None;
    }
    Some(TmuxHistoryTarget { pane: pane.to_owned(), height: height.into(), history: history.into() })
}

fn tmux_history_target(state: &AppState, requested: Option<String>) -> Result<TmuxHistoryTarget, ApiError> {
    let tty = get_effective_client_tty(state, requested).ok_or_else(|| (
        StatusCode::BAD_REQUEST, "no_tty".into(), "No client TTY available".into(),
    ))?;
    tmux_client_fields(&tty, "#{client_tty} #{pane_id} #{pane_height} #{history_size}")
        .and_then(|output| parse_tmux_history_target(&tty, &output))
        .ok_or_else(|| (StatusCode::BAD_REQUEST, "no_session".into(), "No tmux session found".into()))
}

fn tmux_capture_failed(message: String) -> ApiError {
    (StatusCode::INTERNAL_SERVER_ERROR, "capture_failed".into(), message)
}

fn tmux_history_response(content: &str, page: Option<(u64, u64)>) -> Response {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct History<'a> {
        #[serde(skip_serializing_if = "Option::is_none")]
        cursor: Option<u64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        has_more: Option<bool>,
        lines: Vec<&'a str>,
    }
    // Serialize directly from the captured buffer on the existing blocking worker.
    Json(History {
        lines: content.lines().map(str::trim_end).collect(),
        cursor: page.map(|(cursor, _)| cursor),
        has_more: page.map(|(cursor, total)| cursor < total),
    }).into_response()
}

async fn api_tmux_capture_pane(
    axum::extract::State(state): axum::extract::State<AppState>,
    Query(query): Query<TmuxQuery>,
) -> Response {
    let outcome = tokio::task::spawn_blocking(move || -> Result<Response, ApiError> {
        let target = tmux_history_target(&state, query.client_tty)?;
        let content = run_cmd("tmux", &["capture-pane", "-t", &target.pane, "-pJS", "-"])
            .map_err(tmux_capture_failed)?;
        Ok(tmux_history_response(&content, None))
    }).await;
    match outcome {
        Ok(Ok(response)) => response,
        Ok(Err((status, code, msg))) => json_error(&code, &msg, status),
        Err(e) => json_error("task_failed", &e.to_string(), StatusCode::INTERNAL_SERVER_ERROR),
    }
}

// ─── GET /api/tmux/page-up ─────────────────────────────────────────────────

#[derive(Deserialize)]
struct PageUpQuery {
    client_tty: Option<String>,
    before: Option<u64>,
}

const TMUX_RECENT_ROWS: u64 = 1000;

/// Same cursor contract as herdr: `before` rows from the bottom are already loaded.
/// `-J` joins rows tmux wrapped, so long lines come back whole.
async fn api_tmux_page_up(
    axum::extract::State(state): axum::extract::State<AppState>,
    Query(query): Query<PageUpQuery>,
) -> Response {
    let before = query.before.unwrap_or(0);
    let outcome = tokio::task::spawn_blocking(move || -> Result<Response, ApiError> {
        // One sample binds the geometry and target to the same pane even if focus later moves.
        let target = tmux_history_target(&state, query.client_tty)?;
        let total = target.history + target.height;
        let Some((start, end)) = tmux_page_range(target.history, target.height, before) else {
            return Ok(tmux_history_response("", Some((total, total))));
        };
        let content = run_cmd("tmux", &[
            "capture-pane", "-t", &target.pane, "-pJ", "-S", &start.to_string(), "-E", &end.to_string(),
        ]).map_err(tmux_capture_failed)?;
        let loaded = if before == 0 {
            total.min(TMUX_RECENT_ROWS)
        } else {
            (before + HISTORY_PAGE_ROWS).min(total)
        };
        Ok(tmux_history_response(&content, Some((loaded, total))))
    }).await;
    match outcome {
        Ok(Ok(response)) => response,
        Ok(Err((status, code, msg))) => json_error(&code, &msg, status),
        Err(e) => json_error("task_failed", &e.to_string(), StatusCode::INTERNAL_SERVER_ERROR),
    }
}

/// tmux line numbers (`-S`/`-E`) for the next page: 0 is the top visible row and
/// negative numbers reach into history.
fn tmux_page_range(history: u64, height: u64, before: u64) -> Option<(i64, i64)> {
    let total = history + height;
    if before >= total {
        return None;
    }
    let (history, height, before) = (history as i64, height as i64, before as i64);
    if before == 0 {
        let rows = (total as i64).min(TMUX_RECENT_ROWS as i64);
        return Some((height - rows, height - 1));
    }
    let end = height - before - 1;
    let start = (end - HISTORY_PAGE_ROWS as i64 + 1).max(-history);
    Some((start, end))
}

// ─── GET /api/events (SSE) ─────────────────────────────────────────────────

#[derive(Deserialize)]
struct EventsQuery {
    list_encoding: Option<String>,
    client_tty: Option<String>,
    mux: Option<String>,
    #[allow(dead_code)]
    pane: Option<String>,
}

const MIN_COMPRESSED_SESSIONS: usize = 8;

type TmuxPoll = tokio::sync::Mutex<Option<Arc<TmuxSample>>>;
type TmuxPolls = HashMap<Option<String>, std::sync::Weak<TmuxPoll>>;

struct TmuxStatus {
    branch: String,
    path: String,
    tui_active: bool,
    current_session: Option<String>,
    snapshot: TmuxSnapshot,
}

impl TmuxStatus {
    fn matches(&self, other: &Self) -> bool {
        self.branch == other.branch
            && self.path == other.path
            && self.tui_active == other.tui_active
            && self.current_session == other.current_session
            && (Arc::ptr_eq(&self.snapshot.data, &other.snapshot.data)
                || self.snapshot.data == other.snapshot.data)
    }
}

struct TmuxSample {
    at: tokio::time::Instant,
    status: TmuxStatus,
    event: OnceLock<Event>,
}

impl TmuxSample {
    fn rows_event(&self, value: serde_json::Value) -> Event {
        Event::default().data(
            serde_json::json!({
                "branch": self.status.branch,
                "path": self.status.path,
                "tuiActive": self.status.tui_active,
                "tmux": {
                    "rows": value,
                    "currentSession": self.status.current_session,
                    "scannedAt": self.status.snapshot.scanned_at,
                }
            })
            .to_string(),
        )
    }

    fn compressed_event(&self) -> Event {
        match self.status.snapshot.compressed_rows() {
            Some(encoded) => self.rows_event(serde_json::Value::String(encoded.to_owned())),
            None => self.event(),
        }
    }

    fn event(&self) -> Event {
        self.event
            .get_or_init(|| {
                let status = &self.status;
                let snapshot = &status.snapshot;
                Event::default().data(
                    serde_json::json!({
                        "branch": status.branch,
                        "path": status.path,
                        "tuiActive": status.tui_active,
                        "tmux": {
                            "sessions": snapshot.data.sessions,
                            "currentSession": status.current_session,
                            "projectGroups": snapshot.data.project_groups,
                            "otherSessions": snapshot.data.other_sessions,
                            "scannedAt": snapshot.scanned_at,
                        }
                    })
                    .to_string(),
                )
            })
            .clone()
    }
}

fn tmux_status(state: &AppState, tty: Option<String>) -> TmuxStatus {
    let explicit_tty = tty.is_some();
    let tty = get_effective_client_tty(state, tty);
    let pane = tty.as_deref().and_then(tmux_client_pane);
    let (current_session, active_cwd, tui_active) = match pane {
        Some(pane) => (Some(pane.session), pane.cwd, pane.alternate),
        None => (None, None, false),
    };
    let cwd = active_cwd.unwrap_or_else(|| shell_cwd(state, tty.as_deref(), explicit_tty));
    let (path, branch) = git_root_and_branch(&cwd).unwrap_or((cwd, String::new()));
    TmuxStatus {
        branch,
        path,
        tui_active,
        current_session,
        snapshot: get_tmux_snapshot(state),
    }
}

async fn api_events(
    axum::extract::State(state): axum::extract::State<AppState>,
    Query(query): Query<EventsQuery>,
) -> Response {
    if query.mux.as_deref() == Some("herdr") {
        // Capture the starting snapshot and register for the following updates
        // under the same lock that publishes them. A late first body poll must
        // never send the newest state followed by an older queued snapshot.
        let (initial, receiver) = {
            let current = state.herdr_snapshot.lock().unwrap_or_else(|e| e.into_inner());
            (current.clone(), state.herdr_event_tx.subscribe())
        };
        let updates = futures_util::stream::unfold(receiver, |mut receiver| async move {
            loop {
                match receiver.recv().await {
                    Ok(payload) => return Some((Ok::<_, Infallible>(payload.event()), receiver)),
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => return None,
                }
            }
        });
        let stream = futures_util::stream::once(async move { Ok(initial.event()) }).chain(updates);
        return Sse::new(stream)
            .keep_alive(
                KeepAlive::new()
                    .interval(Duration::from_secs(15))
                    .text("keep-alive"),
            )
            .into_response();
    }

    let compact = query.list_encoding.as_deref() == Some("gzip");
    let tty = query.client_tty;
    let poll = {
        let mut polls = state.tmux_polls.lock().unwrap_or_else(|e| e.into_inner());
        // Only connected streams own polling state. Dropping the last client
        // releases its snapshot and ends its polls without a background task.
        polls.retain(|_, poll| poll.strong_count() > 0);
        let slot = polls.entry(tty.clone()).or_default();
        match slot.upgrade() {
            Some(poll) => poll,
            None => {
                let poll = Arc::default();
                *slot = Arc::downgrade(&poll);
                poll
            }
        }
    };
    let stream = futures_util::stream::unfold(None::<Arc<TmuxSample>>, move |previous| {
        let state = state.clone();
        let tty = tty.clone();
        let poll = poll.clone();
        async move {
            let started = tokio::time::Instant::now();
            if let Some(previous) = &previous {
                tokio::time::sleep_until(previous.at + Duration::from_secs(2)).await;
            }
            let mut latest = poll.lock_owned().await;
            let reuse = latest.as_ref().filter(|last| {
                // A new connection requests a fresh read (overlapping reads
                // coalesce). Existing viewers can use a newer reader's sample,
                // and all schedule their next check from its collection time.
                previous.as_ref().map_or(last.at >= started, |old| {
                    last.at > old.at && last.at.elapsed() < Duration::from_secs(2)
                })
            });
            let sample = if let Some(last) = reuse {
                last.clone()
            } else {
                // The worker owns the per-target lock until collection finishes,
                // even when the browser that requested it disconnects mid-read.
                let Ok(sample) = tokio::task::spawn_blocking(move || {
                    let status = tmux_status(&state, tty);
                    let sample = Arc::new(TmuxSample {
                        at: tokio::time::Instant::now(),
                        status,
                        event: OnceLock::new(),
                    });
                    *latest = Some(sample.clone());
                    sample
                }).await else { return None };
                sample
            };
            let changed = previous
                .as_ref()
                .is_none_or(|last| !last.status.matches(&sample.status));
            let event = if !changed {
                None
            } else if !compact
                || sample.status.snapshot.data.sessions.len() < MIN_COMPRESSED_SESSIONS
            {
                Some(Ok::<Event, Infallible>(sample.event()))
            } else if previous.as_ref().is_some_and(|last| {
                Arc::ptr_eq(&last.status.snapshot.data, &sample.status.snapshot.data)
            }) {
                Some(Ok(sample.rows_event(serde_json::Value::Bool(false))))
            } else {
                let shared = sample.clone();
                let event = tokio::task::spawn_blocking(move || shared.compressed_event())
                    .await
                    .ok()?;
                Some(Ok(event))
            };
            Some((event, Some(sample)))
        }
    })
    .filter_map(std::future::ready);

    Sse::new(stream)
        .keep_alive(
            KeepAlive::new()
                .interval(Duration::from_secs(15))
                .text("keep-alive"),
        )
        .into_response()
}

// ─── GET/POST/PATCH /api/user-config ─────────────────────────────────────────────

fn user_config_path() -> PathBuf {
    let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".to_string());
    PathBuf::from(home).join(".vibeterm.json")
}

#[derive(Deserialize)]
struct ConfigQuery {
    view: Option<String>,
}

async fn api_get_user_config(
    Query(query): Query<ConfigQuery>,
    headers: axum::http::HeaderMap,
) -> Response {
    let grouped = query.view.as_deref() == Some("grouped");
    tokio::task::spawn_blocking(move || read_user_config(user_config_path(), grouped, &headers))
        .await
        .unwrap_or_else(|error| {
            json_error(
                "read_failed",
                &error.to_string(),
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        })
}

type ConfigObject<'a> = std::collections::BTreeMap<String, &'a serde_json::value::RawValue>;
const COMMANDS_PATCH: &str = "application/vnd.vibeterm.commands+json";
const GROUP_PATCH: &str = "application/vnd.vibeterm.active-group+json";
static CONFIG_WRITE: Mutex<()> = Mutex::new(());

fn config_contents(path: &Path) -> Result<String, ApiError> {
    match std::fs::read_to_string(path) {
        Ok(content) => Ok(content),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok("{}".into()),
        Err(error) => Err((
            StatusCode::INTERNAL_SERVER_ERROR,
            "read_failed".into(),
            error.to_string(),
        )),
    }
}

fn parse_config_object(content: &str) -> Result<ConfigObject<'_>, ApiError> {
    serde_json::from_str(content).map_err(|_| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "invalid_config".into(),
            "User configuration is not a JSON object".into(),
        )
    })
}

fn content_etag(view: &str, content: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    format!("W/\"{view}-{:x}\"", Sha256::digest(content))
}

fn read_user_config(path: PathBuf, grouped: bool, headers: &axum::http::HeaderMap) -> Response {
    let content = match config_contents(&path) {
        Ok(content) => content,
        Err((status, code, msg)) => return json_error(&code, &msg, status),
    };
    let view = if grouped { "grouped" } else { "full" };
    let etag = content_etag(view, content.as_bytes());
    let response_headers = [
        (header::CACHE_CONTROL, "no-store"),
        (header::ETAG, etag.as_str()),
        (header::ACCEPT_ENCODING, "gzip, identity"),
        (
            header::HeaderName::from_static("accept-patch"),
            COMMANDS_PATCH,
        ),
        (
            header::HeaderName::from_static("vibeterm-group-patch"),
            GROUP_PATCH,
        ),
        (header::VARY, "accept-encoding"),
    ];
    if matches_etag(headers, &etag) {
        return (StatusCode::NOT_MODIFIED, response_headers).into_response();
    }
    let mut object = match parse_config_object(&content) {
        Ok(object) => object,
        Err((status, code, msg)) => return json_error(&code, &msg, status),
    };
    let revision = group_revision(&object);
    if grouped && object.contains_key("presets") {
        // Both grouped clients use the legacy list only when no group is an object.
        if object
            .get("presetGroups")
            .and_then(|v| serde_json::from_str::<Vec<&serde_json::value::RawValue>>(v.get()).ok())
            .is_some_and(|groups| groups.iter().any(|group| group.get().starts_with('{')))
        {
            object.remove("presets");
        }
    }
    if !grouped {
        return (
            response_headers,
            [("vibeterm-group-revision", revision)],
            Json(object),
        )
            .into_response();
    }

    // The first JSON member can be consumed while the rest is still on the
    // wire. The header contains only a length; command text stays in the body.
    #[derive(Serialize)]
    struct GroupedConfig<'a> {
        #[serde(skip_serializing_if = "Option::is_none")]
        commands: Option<&'a serde_json::value::RawValue>,
        #[serde(flatten)]
        other: ConfigObject<'a>,
    }
    let commands = object.remove("commands");
    let prefix_bytes = commands.map_or(0, |value| br#"{"commands":"#.len() + value.get().len());
    let body = match serde_json::to_vec(&GroupedConfig {
        commands,
        other: object,
    }) {
        Ok(body) => body,
        Err(error) => {
            return json_error(
                "invalid_config",
                &error.to_string(),
                StatusCode::INTERNAL_SERVER_ERROR,
            )
        }
    };
    let json_headers = [(header::CONTENT_TYPE, "application/json")];
    let mut response = if let Some(gzip) = config_gzip::encode(&etag, &body, headers) {
        (
            response_headers,
            json_headers,
            [(header::CONTENT_ENCODING, "gzip")],
            gzip,
        )
            .into_response()
    } else {
        (response_headers, json_headers, body).into_response()
    };
    if let Ok(value) = revision.parse() {
        response
            .headers_mut()
            .insert("vibeterm-group-revision", value);
    }
    if content.len() >= 16 * 1024 && prefix_bytes <= 64 * 1024 {
        response
            .headers_mut()
            .insert("vibeterm-commands-prefix", prefix_bytes.into());
    }
    response
}

async fn api_set_user_config(body: axum::body::Bytes) -> Response {
    write_user_config(user_config_path(), body, None).await
}

async fn api_patch_user_config(
    headers: axum::http::HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|value| value.split(';').next())
        .unwrap_or("");
    let media = content_type.trim();
    let patch = if media.eq_ignore_ascii_case(COMMANDS_PATCH) {
        ConfigPatch::Commands(headers.get("vibeterm-config-base").cloned())
    } else if media.eq_ignore_ascii_case(GROUP_PATCH) {
        ConfigPatch::Group
    } else {
        return json_error(
            "unsupported_patch",
            "Unsupported configuration patch",
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
        );
    };
    write_user_config(user_config_path(), body, Some(patch)).await
}

enum ConfigPatch {
    Commands(Option<axum::http::HeaderValue>),
    Group,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct GroupSelection {
    active_preset_group_id: String,
    // Old files can have generated, trimmed, or duplicate IDs. A row index
    // is safe only when its source array still has exactly the same contents.
    group_index: Option<usize>,
    group_revision: Option<String>,
}

fn group_revision(config: &ConfigObject<'_>) -> String {
    use sha2::{Digest, Sha256};
    let groups = config.get("presetGroups").map_or("null", |v| v.get());
    format!("{:x}", Sha256::digest(groups.as_bytes()))
}

fn selected_presets<'a>(
    config: &ConfigObject<'a>,
    edit: &GroupSelection,
) -> Result<Option<&'a serde_json::value::RawValue>, ApiError> {
    let id = &edit.active_preset_group_id;
    let conflict = || {
        (
            StatusCode::CONFLICT,
            "group_changed".into(),
            "Reload the template groups before selecting this group".into(),
        )
    };
    if id.is_empty() || edit.group_revision.is_some() != edit.group_index.is_some() {
        return Err(conflict());
    }
    if edit
        .group_revision
        .as_ref()
        .is_some_and(|v| v != &group_revision(config))
    {
        return Err(conflict());
    }
    let groups: Vec<&serde_json::value::RawValue> = config
        .get("presetGroups")
        .and_then(|value| serde_json::from_str(value.get()).ok())
        .unwrap_or_default();
    let mut selected = None;
    let mut ordinal = 0;
    for (index, raw) in groups
        .iter()
        .enumerate()
        .filter(|(_, v)| v.get().starts_with('{'))
    {
        let fields = parse_config_object(raw.get())?;
        let stored: Option<String> = fields
            .get("id")
            .and_then(|v| serde_json::from_str(v.get()).ok());
        // ECMAScript trim also removes the Unicode byte-order mark.
        let trimmed = stored
            .as_deref()
            .unwrap_or("")
            .trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}');
        let matches = if trimmed.is_empty() {
            // The standalone board indexes raw entries. The terminal indexes
            // the surviving objects. Both identify their selected object here.
            id == &format!("group-{}", index + 1) || id == &format!("group-{}", ordinal + 1)
        } else {
            trimmed == id
        };
        if matches && edit.group_index.is_none_or(|position| position == ordinal) {
            if selected.is_some() || (edit.group_index.is_none() && stored.as_ref() != Some(id)) {
                return Err(conflict());
            }
            selected = Some(
                fields
                    .get("presets")
                    .copied()
                    .filter(|v| v.get().starts_with('[')),
            );
        }
        ordinal += 1;
    }
    if ordinal == 0 && id == "default" && edit.group_index == Some(0) {
        return Ok(config
            .get("presets")
            .copied()
            .filter(|v| v.get().starts_with('[')));
    }
    selected.ok_or_else(conflict)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CommandsPatch {
    commands: Vec<serde_json::Value>,
}

async fn write_user_config(
    path: PathBuf,
    body: axum::body::Bytes,
    patch: Option<ConfigPatch>,
) -> Response {
    match tokio::task::spawn_blocking(move || {
        let _writer = CONFIG_WRITE.lock().map_err(|_| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "write_failed".into(),
                "Configuration lock unavailable".into(),
            )
        })?;
        if let Some(patch) = patch {
            let content = config_contents(&path)?;
            // Copy unrelated JSON values verbatim, including opaque extensions
            // with numbers that cannot be represented exactly as f64.
            let mut config = parse_config_object(&content)?;
            // The cached templates can advance only when this exact input was
            // the base of the successful command edit, including external fields.
            let same_base = matches!(&patch, ConfigPatch::Commands(Some(tag))
                if tag.as_bytes() == content_etag("grouped", content.as_bytes()).as_bytes());
            let (key, value) = match patch {
                ConfigPatch::Commands(_) => {
                    let edit: CommandsPatch = serde_json::from_slice(&body).map_err(|error| {
                        (
                            StatusCode::BAD_REQUEST,
                            "invalid_commands".into(),
                            error.to_string(),
                        )
                    })?;
                    ("commands", serde_json::value::to_raw_value(&edit.commands))
                }
                ConfigPatch::Group => {
                    let edit: GroupSelection = serde_json::from_slice(&body).map_err(|error| {
                        (
                            StatusCode::BAD_REQUEST,
                            "invalid_selection".into(),
                            error.to_string(),
                        )
                    })?;
                    let empty =
                        serde_json::from_str("[]").map_err(|error: serde_json::Error| {
                            (
                                StatusCode::INTERNAL_SERVER_ERROR,
                                "write_failed".into(),
                                error.to_string(),
                            )
                        })?;
                    let presets = selected_presets(&config, &edit)?.unwrap_or(empty);
                    config.insert("presets".into(), presets);
                    (
                        "activePresetGroupId",
                        serde_json::value::to_raw_value(&edit.active_preset_group_id),
                    )
                }
            };
            let value = value.map_err(|error| {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "write_failed".into(),
                    error.to_string(),
                )
            })?;
            config.insert(key.into(), &value);
            let data = serde_json::to_vec(&config).map_err(|error| {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "write_failed".into(),
                    error.to_string(),
                )
            })?;
            atomic_write(&path, &data)?;
            return Ok(same_base.then(|| ("vibeterm-config-etag", content_etag("grouped", &data))));
        }
        let object: ConfigObject = serde_json::from_slice(&body).map_err(|_| {
            (
                StatusCode::BAD_REQUEST,
                "invalid_config".into(),
                "User configuration must be a JSON object".into(),
            )
        })?;
        atomic_write(&path, &body)
            .map(|_| Some(("vibeterm-group-revision", group_revision(&object))))
    })
    .await
    {
        Ok(Ok(revision)) => {
            let mut response = Json(serde_json::json!({ "success": true })).into_response();
            if let Some((name, revision)) = revision {
                if let Ok(value) = revision.parse() {
                    response.headers_mut().insert(name, value);
                }
            }
            response
        }
        Ok(Err((status, code, message))) => json_error(&code, &message, status),
        Err(error) => json_error(
            "write_failed",
            &error.to_string(),
            StatusCode::INTERNAL_SERVER_ERROR,
        ),
    }
}

// ─── GET/POST /api/goal-workspace ─────────────────────────────────────────

const GOAL_WORKSPACE_VERSION: u8 = 1;
const GOAL_EDITS: &str = "application/vnd.vibeterm.goal-edits+json";
const MAX_GOAL_EDIT_BYTES: usize = 32 * 1024;
const MAX_GOAL_BODY_BYTES: usize = 50 * 1024 * 1024;
static GOAL_WORKSPACE_LOCK: Mutex<()> = Mutex::new(());

fn goal_workspace_lock() -> Result<std::sync::MutexGuard<'static, ()>, ApiError> {
    GOAL_WORKSPACE_LOCK.lock().map_err(|_| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "workspace_lock_failed".to_string(),
            "Goal workspace is temporarily unavailable".to_string(),
        )
    })
}

fn goal_workspace_json(workspace: &GoalWorkspace) -> Result<Vec<u8>, ApiError> {
    serde_json::to_vec(workspace).map_err(|error| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "serialize_failed".into(),
            error.to_string(),
        )
    })
}

fn goal_workspace_etag(body: &[u8]) -> String {
    let mut hasher = DefaultHasher::new();
    body.hash(&mut hasher);
    format!("\"{:016x}\"", hasher.finish())
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct GoalVariableDefinition {
    name: String,
    default_value: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct GoalVariableValue {
    name: String,
    value: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct GoalTemplate {
    id: String,
    title: String,
    variables: Vec<GoalVariableDefinition>,
    body: String,
    created_at: String,
    updated_at: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct GoalWorkingCopy {
    id: String,
    source_template_id: Option<String>,
    source_template_title: String,
    title: String,
    variables: Vec<GoalVariableValue>,
    body: String,
    created_at: String,
    updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    content_revision: Option<u64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    files: Vec<GoalFile>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct GoalFile {
    id: String,
    path: String,
    kind: GoalFileKind,
    label: String,
    created_at: String,
    revision: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum GoalFileKind {
    Goal,
    Attachment,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum GoalActiveItem {
    Template { id: String },
    Copy { id: String },
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct GoalWorkspace {
    version: u8,
    templates: Vec<GoalTemplate>,
    working_copies: Vec<GoalWorkingCopy>,
    active_item: Option<GoalActiveItem>,
}

// A field may be absent, but an explicitly supplied value must have its
// declared type. In particular a null title must not silently become a no-op.
fn present_goal_field<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(deserializer).map(Some)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct GoalVariableEdit {
    index: usize,
    name: String,
    value: String,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum GoalVariableEdits<V> {
    Replace(Vec<V>),
    Single(GoalVariableEdit),
}

#[derive(Deserialize)]
#[serde(
    rename_all = "camelCase",
    deny_unknown_fields,
    bound(deserialize = "V: Deserialize<'de>")
)]
struct GoalFields<V> {
    #[serde(default, deserialize_with = "present_goal_field")]
    title: Option<String>,
    #[serde(default, deserialize_with = "present_goal_field")]
    body: Option<String>,
    #[serde(default, deserialize_with = "present_goal_field")]
    variables: Option<GoalVariableEdits<V>>,
    #[serde(default, deserialize_with = "present_goal_field")]
    updated_at: Option<String>,
    #[serde(default, deserialize_with = "present_goal_field")]
    content_revision: Option<u64>,
}

impl<V> GoalFields<V> {
    fn apply(
        self,
        title: &mut String,
        body: &mut String,
        variables: &mut Vec<V>,
        updated: &mut String,
        revision: Option<&mut Option<u64>>,
        variable_value: fn(&mut V) -> (&str, &mut String),
    ) -> Result<(), String> {
        if let Some(value) = self.content_revision {
            *revision.ok_or("Only working copies have a content revision")? = Some(value);
        }
        if let Some(value) = self.title {
            *title = value;
        }
        if let Some(value) = self.body {
            *body = value;
        }
        match self.variables {
            Some(GoalVariableEdits::Replace(all)) => *variables = all,
            Some(GoalVariableEdits::Single(edit)) => {
                let variable = variables
                    .get_mut(edit.index)
                    .ok_or("Unknown variable index")?;
                let (name, value) = variable_value(variable);
                if name != edit.name {
                    return Err("Variable name does not match its index".into());
                }
                *value = edit.value;
            }
            None => {}
        }
        if let Some(value) = self.updated_at {
            *updated = value;
        }
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
enum GoalEdit {
    Select {
        #[serde(deserialize_with = "Option::deserialize")]
        item: Option<GoalActiveItem>,
    },
    Template {
        id: String,
        fields: GoalFields<GoalVariableDefinition>,
    },
    Copy {
        id: String,
        fields: GoalFields<GoalVariableValue>,
    },
}

fn apply_goal_edits(workspace: &mut GoalWorkspace, edits: Vec<GoalEdit>) -> Result<(), String> {
    let mut selected = false;
    let mut edited = false;
    for edit in edits {
        match edit {
            GoalEdit::Select { item } if !selected => {
                workspace.active_item = item;
                selected = true;
            }
            GoalEdit::Template { id, fields } if !edited => {
                let item = workspace
                    .templates
                    .iter_mut()
                    .find(|t| t.id == id)
                    .ok_or("Unknown template ID")?;
                fields.apply(
                    &mut item.title,
                    &mut item.body,
                    &mut item.variables,
                    &mut item.updated_at,
                    None,
                    |v| (&v.name, &mut v.default_value),
                )?;
                edited = true;
            }
            GoalEdit::Copy { id, fields } if !edited => {
                let item = workspace
                    .working_copies
                    .iter_mut()
                    .find(|t| t.id == id)
                    .ok_or("Unknown copy ID")?;
                fields.apply(
                    &mut item.title,
                    &mut item.body,
                    &mut item.variables,
                    &mut item.updated_at,
                    Some(&mut item.content_revision),
                    |v| (&v.name, &mut v.value),
                )?;
                edited = true;
            }
            _ => return Err("A patch can edit one item and select one active item".into()),
        }
    }
    validate_goal_workspace(workspace)
}

impl GoalWorkspace {
    fn empty() -> Self {
        Self {
            version: GOAL_WORKSPACE_VERSION,
            templates: Vec::new(),
            working_copies: Vec::new(),
            active_item: None,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoalDumpRequest {
    working_copy_id: String,
    text: String,
}

fn goal_workspace_path() -> Result<PathBuf, ApiError> {
    Ok(promptgoal_dir()?.join("workspace.json"))
}

fn valid_goal_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn validate_variable_names<'a>(names: impl IntoIterator<Item = &'a str>) -> Result<(), String> {
    let mut seen = HashSet::new();
    for name in names {
        if name.trim().is_empty()
            || name
                .chars()
                .any(|character| matches!(character, '\r' | '\n' | '='))
        {
            return Err(format!("Invalid variable name: {name:?}"));
        }
        if !seen.insert(name.to_lowercase()) {
            return Err(format!("Duplicate variable name: {name}"));
        }
    }
    Ok(())
}

fn validate_goal_workspace(workspace: &GoalWorkspace) -> Result<(), String> {
    if workspace.version != GOAL_WORKSPACE_VERSION {
        return Err(format!(
            "Unsupported workspace version: {}",
            workspace.version
        ));
    }

    let mut template_ids = HashSet::new();
    for template in &workspace.templates {
        if !valid_goal_id(&template.id) || !template_ids.insert(template.id.as_str()) {
            return Err(format!("Invalid or duplicate template ID: {}", template.id));
        }
        validate_variable_names(
            template
                .variables
                .iter()
                .map(|variable| variable.name.as_str()),
        )?;
    }

    let mut copy_ids = HashSet::new();
    for copy in &workspace.working_copies {
        if !valid_goal_id(&copy.id) || !copy_ids.insert(copy.id.as_str()) {
            return Err(format!("Invalid or duplicate working copy ID: {}", copy.id));
        }
        if copy
            .source_template_id
            .as_deref()
            .is_some_and(|id| !valid_goal_id(id))
        {
            return Err(format!(
                "Invalid source template ID: {:?}",
                copy.source_template_id
            ));
        }
        validate_variable_names(copy.variables.iter().map(|variable| variable.name.as_str()))?;
    }

    match &workspace.active_item {
        Some(GoalActiveItem::Template { id }) if !template_ids.contains(id.as_str()) => {
            return Err(format!("Active template does not exist: {id}"));
        }
        Some(GoalActiveItem::Copy { id }) if !copy_ids.contains(id.as_str()) => {
            return Err(format!("Active working copy does not exist: {id}"));
        }
        _ => {}
    }
    Ok(())
}

fn atomic_write(path: &Path, body: &[u8]) -> Result<(), ApiError> {
    let parent = path.parent().ok_or_else(|| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "directory_create_failed".to_string(),
            "Workspace path has no parent directory".to_string(),
        )
    })?;
    std::fs::create_dir_all(parent).map_err(|error| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "directory_create_failed".to_string(),
            format!("Failed to create workspace directory: {error}"),
        )
    })?;

    let timestamp = Local::now().format("%Y%m%d%H%M%S%3f");
    let mut collision = 0_u64;
    let (temp_path, mut file) = loop {
        let temp_path = parent.join(format!(
            ".workspace.json.{}.{}.{collision}.tmp",
            std::process::id(),
            timestamp
        ));
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp_path)
        {
            Ok(file) => break (temp_path, file),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => collision += 1,
            Err(error) => {
                return Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "file_create_failed".to_string(),
                    format!("Failed to create workspace temp file: {error}"),
                ));
            }
        }
    };

    if let Err(error) = file.write_all(body).and_then(|_| file.sync_all()) {
        drop(file);
        let _ = std::fs::remove_file(&temp_path);
        return Err((
            StatusCode::INTERNAL_SERVER_ERROR,
            "write_failed".to_string(),
            format!("Failed to write workspace temp file: {error}"),
        ));
    }
    drop(file);

    if let Err(error) = std::fs::rename(&temp_path, path) {
        let _ = std::fs::remove_file(&temp_path);
        return Err((
            StatusCode::INTERNAL_SERVER_ERROR,
            "rename_failed".to_string(),
            format!("Failed to atomically replace workspace: {error}"),
        ));
    }
    Ok(())
}

fn legacy_variable_assignment(line: &str) -> Option<(String, String)> {
    let trimmed = line.trim_start();
    let (raw_name, raw_value) = trimmed.split_once('=')?;
    let name = raw_name.trim();
    if name.is_empty()
        || !name.bytes().enumerate().all(|(index, byte)| {
            byte == b'_' || byte.is_ascii_uppercase() || (index > 0 && byte.is_ascii_digit())
        })
    {
        return None;
    }
    Some((name.to_string(), raw_value.trim().to_string()))
}

fn migrate_legacy_prompt(text: &str) -> (Vec<GoalVariableDefinition>, String) {
    const VARIABLE_START: &str = "【变量区】";
    const VARIABLE_END: &str = "【执行区】";
    let Some(start_marker) = text.find(VARIABLE_START) else {
        return (Vec::new(), text.to_string());
    };
    let section_start = start_marker + VARIABLE_START.len();
    let (section_end, suffix_start) = match text[section_start..].find(VARIABLE_END) {
        Some(relative_end) => {
            let section_end = section_start + relative_end;
            (section_end, section_end + VARIABLE_END.len())
        }
        None => (text.len(), text.len()),
    };

    let mut variables = Vec::new();
    let mut seen = HashSet::new();
    let mut remaining_lines = Vec::new();
    for line in text[section_start..section_end].lines() {
        if let Some((name, default_value)) = legacy_variable_assignment(line) {
            if seen.insert(name.to_lowercase()) {
                variables.push(GoalVariableDefinition {
                    name,
                    default_value,
                });
            }
        } else {
            remaining_lines.push(line);
        }
    }

    let remaining_section = remaining_lines.join("\n");
    let body = [
        text[..start_marker].trim(),
        remaining_section.trim(),
        text[suffix_start..].trim(),
    ]
    .into_iter()
    .filter(|part| !part.is_empty())
    .collect::<Vec<_>>()
    .join("\n\n");
    (variables, body)
}

fn normalize_goal_body(text: &str) -> String {
    let mut normalized = String::with_capacity(text.len());
    let mut previous_blank = false;
    for line in text.trim().lines() {
        let blank = line.trim().is_empty();
        if blank && previous_blank {
            continue;
        }
        if !normalized.is_empty() {
            normalized.push('\n');
        }
        normalized.push_str(line.trim_end_matches('\r'));
        previous_blank = blank;
    }
    normalized
}

fn extract_goal_test_hints(text: &str) -> Option<(String, String)> {
    const HEADING: &str = "P3 测试补充信息";
    const ASSIGNMENT: &str = "TEST_HINTS";
    let lines: Vec<_> = text.lines().collect();
    let heading_index = lines
        .iter()
        .position(|line| line.trim_end_matches('\r').trim() == HEADING)?;
    let assignment_index = heading_index + 1;
    let assignment = lines.get(assignment_index)?.trim_end_matches('\r');
    let (name, first_value) = assignment.split_once('=')?;
    if name.trim() != ASSIGNMENT {
        return None;
    }

    let section_end = lines[assignment_index + 1..]
        .iter()
        .position(|line| {
            let line = line.trim_end_matches('\r').trim();
            line.starts_with("P3 测试（") || line.starts_with("测试（")
        })
        .map(|relative| assignment_index + 1 + relative)
        .unwrap_or(lines.len());
    let mut value_lines = vec![first_value.trim_start().to_string()];
    value_lines.extend(
        lines[assignment_index + 1..section_end]
            .iter()
            .map(|line| line.trim_end_matches('\r').to_string()),
    );
    while value_lines.last().is_some_and(|line| line.is_empty()) {
        value_lines.pop();
    }

    let before = lines[..heading_index].join("\n");
    let after = lines[section_end..].join("\n");
    let body = [before.trim_end(), after.trim_start()]
        .into_iter()
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");
    Some((value_lines.join("\n"), body))
}

fn migrate_workspace_test_hints(workspace: &mut GoalWorkspace) -> bool {
    let mut changed = false;
    for template in &mut workspace.templates {
        let Some((value, body)) = extract_goal_test_hints(&template.body) else {
            continue;
        };
        if !template
            .variables
            .iter()
            .any(|variable| variable.name.eq_ignore_ascii_case("TEST_HINTS"))
        {
            template.variables.push(GoalVariableDefinition {
                name: "TEST_HINTS".to_string(),
                default_value: value,
            });
        }
        template.body = body;
        changed = true;
    }
    for copy in &mut workspace.working_copies {
        let Some((value, body)) = extract_goal_test_hints(&copy.body) else {
            continue;
        };
        if !copy
            .variables
            .iter()
            .any(|variable| variable.name.eq_ignore_ascii_case("TEST_HINTS"))
        {
            copy.variables.push(GoalVariableValue {
                name: "TEST_HINTS".to_string(),
                value,
            });
        }
        copy.body = body;
        changed = true;
    }
    changed
}

fn is_goal_group(id: &str, title: &str) -> bool {
    id.to_ascii_lowercase().contains("goal") || title.to_ascii_lowercase().contains("goal")
}

#[derive(Clone)]
struct LegacyGoalBlock {
    label: String,
    text: String,
}

#[derive(Clone, Copy)]
enum GoalScenario {
    BoeLark,
    BoeNexus,
    NonIm,
    Ppe,
}

impl GoalScenario {
    const ALL: [Self; 4] = [Self::BoeLark, Self::BoeNexus, Self::NonIm, Self::Ppe];

    fn title(self) -> &'static str {
        match self {
            Self::BoeLark => "BOE 飞书",
            Self::BoeNexus => "BOE Nexus",
            Self::NonIm => "非 IM",
            Self::Ppe => "PPE",
        }
    }

    fn bit(self) -> u8 {
        match self {
            Self::BoeLark => 1,
            Self::BoeNexus => 2,
            Self::NonIm => 4,
            Self::Ppe => 8,
        }
    }
}

const ALL_GOAL_SCENARIOS: u8 = 1 | 2 | 4 | 8;

fn is_numbered_goal_block(label: &str) -> bool {
    let Some((prefix, _)) = label.split_once('｜') else {
        return false;
    };
    let prefix = prefix.trim().trim_end_matches(|character: char| {
        matches!(character.to_ascii_uppercase(), 'A' | 'B' | 'C' | 'D')
    });
    !prefix.is_empty() && prefix.bytes().all(|byte| byte.is_ascii_digit())
}

fn goal_block_scenarios(label: &str) -> u8 {
    let normalized = label.to_ascii_lowercase().replace(' ', "");
    if normalized.contains("ppe") {
        return GoalScenario::Ppe.bit();
    }
    if normalized.contains("nexus") {
        return GoalScenario::BoeNexus.bit();
    }
    if normalized.contains("非im") {
        return GoalScenario::NonIm.bit();
    }
    if normalized.contains("boe") {
        if normalized.contains("飞书") {
            return GoalScenario::BoeLark.bit();
        }
        return GoalScenario::BoeLark.bit()
            | GoalScenario::BoeNexus.bit()
            | GoalScenario::NonIm.bit();
    }
    ALL_GOAL_SCENARIOS
}

fn legacy_goal_groups(value: &serde_json::Value) -> Vec<(String, String, Vec<LegacyGoalBlock>)> {
    let Some(groups) = value
        .get("presetGroups")
        .and_then(|groups| groups.as_array())
    else {
        return Vec::new();
    };

    groups
        .iter()
        .enumerate()
        .filter_map(|(group_index, group)| {
            let id = group
                .get("id")
                .and_then(|id| id.as_str())
                .unwrap_or_default();
            let title = group
                .get("label")
                .and_then(|label| label.as_str())
                .filter(|label| !label.trim().is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| format!("Goal 分组 {}", group_index + 1));
            if !is_goal_group(id, &title) {
                return None;
            }
            let blocks: Vec<_> = group
                .get("presets")
                .and_then(|presets| presets.as_array())
                .map(|presets| {
                    presets
                        .iter()
                        .map(|preset| {
                            let label = preset
                                .get("label")
                                .and_then(|label| label.as_str())
                                .unwrap_or_default()
                                .to_string();
                            let text = preset
                                .get("text")
                                .and_then(|text| text.as_str())
                                .unwrap_or_default()
                                .to_string();
                            LegacyGoalBlock { label, text }
                        })
                        .collect()
                })
                .unwrap_or_default();
            if !blocks
                .iter()
                .any(|block| is_numbered_goal_block(&block.label))
            {
                return None;
            }
            Some((id.to_string(), title, blocks))
        })
        .collect()
}

fn goal_group_template_id(group_id: &str, title: &str) -> String {
    let mut hash = 0xcbf29ce484222325_u64;
    for byte in group_id.bytes().chain([0]).chain(title.bytes()) {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("template-goal-{hash:016x}")
}

fn merge_legacy_goal_blocks<'a>(
    blocks: impl IntoIterator<Item = &'a LegacyGoalBlock>,
) -> (Vec<GoalVariableDefinition>, String) {
    let mut variables = Vec::new();
    let mut variable_names = HashSet::new();
    let mut bodies = Vec::new();
    for block in blocks {
        let (mut block_variables, mut body) = migrate_legacy_prompt(&block.text);
        if let Some((value, remaining_body)) = extract_goal_test_hints(&body) {
            block_variables.push(GoalVariableDefinition {
                name: "TEST_HINTS".to_string(),
                default_value: value,
            });
            body = remaining_body;
        }
        for variable in block_variables {
            if variable_names.insert(variable.name.to_lowercase()) {
                variables.push(variable);
            }
        }
        let body = body.trim();
        if !body.is_empty() {
            bodies.push(body.to_string());
        }
    }
    if let Some(index) = variables
        .iter()
        .position(|variable| variable.name.eq_ignore_ascii_case("TEST_HINTS"))
    {
        let test_hints = variables.remove(index);
        variables.push(test_hints);
    }
    (variables, normalize_goal_body(&bodies.join("\n\n")))
}

fn expand_legacy_goal_group(
    group_id: &str,
    group_title: &str,
    blocks: &[LegacyGoalBlock],
    now: &str,
) -> Vec<GoalTemplate> {
    // Structured Goal groups may also contain scratch or reference presets. Only
    // the explicitly numbered blocks belong to the ordered, runnable template.
    let ordered_blocks: Vec<_> = blocks
        .iter()
        .filter(|block| is_numbered_goal_block(&block.label))
        .cloned()
        .collect();
    let has_scenario_blocks = ordered_blocks
        .iter()
        .any(|block| goal_block_scenarios(&block.label) != ALL_GOAL_SCENARIOS);
    if !has_scenario_blocks {
        let (variables, body) = merge_legacy_goal_blocks(&ordered_blocks);
        return vec![GoalTemplate {
            id: goal_group_template_id(group_id, group_title),
            title: group_title.to_string(),
            variables,
            body,
            created_at: now.to_string(),
            updated_at: now.to_string(),
        }];
    }

    GoalScenario::ALL
        .into_iter()
        .map(|scenario| {
            let selected = blocks
                .iter()
                .filter(|block| is_numbered_goal_block(&block.label))
                .filter(|block| goal_block_scenarios(&block.label) & scenario.bit() != 0);
            let (variables, body) = merge_legacy_goal_blocks(selected);
            let title = format!("{group_title}｜{}", scenario.title());
            GoalTemplate {
                id: goal_group_template_id(group_id, &title),
                title,
                variables,
                body,
                created_at: now.to_string(),
                updated_at: now.to_string(),
            }
        })
        .collect()
}

fn migrate_legacy_workspace(path: &Path) -> Result<GoalWorkspace, ApiError> {
    let content = match std::fs::read_to_string(path) {
        Ok(content) => content,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(GoalWorkspace::empty());
        }
        Err(error) => {
            return Err((
                StatusCode::INTERNAL_SERVER_ERROR,
                "legacy_read_failed".to_string(),
                format!("Failed to read legacy config: {error}"),
            ));
        }
    };
    let legacy: serde_json::Value = serde_json::from_str(&content).map_err(|error| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "invalid_legacy_config".to_string(),
            format!("Failed to parse legacy config: {error}"),
        )
    })?;
    let now = Local::now().to_rfc3339();
    let templates: Vec<_> = legacy_goal_groups(&legacy)
        .into_iter()
        .flat_map(|(group_id, group_title, blocks)| {
            expand_legacy_goal_group(&group_id, &group_title, &blocks, &now)
        })
        .collect();
    let active_item = templates.first().map(|template| GoalActiveItem::Template {
        id: template.id.clone(),
    });
    Ok(GoalWorkspace {
        version: GOAL_WORKSPACE_VERSION,
        templates,
        working_copies: Vec::new(),
        active_item,
    })
}

fn goal_workspace_needs_legacy_repair(workspace: &GoalWorkspace) -> bool {
    if !workspace.working_copies.is_empty()
        || workspace
            .templates
            .iter()
            .any(|template| template.created_at != template.updated_at)
    {
        return false;
    }

    workspace.templates.iter().any(|template| {
        template.id.starts_with("template-migrated-")
            || template.body.contains("\n\n\n")
            || (template.title.starts_with("CC Goal｜移动无Review｜")
                && template
                    .body
                    .contains("【怎么用｜先读这段】这是一份\"测试技法库\""))
    })
}

fn load_or_create_goal_workspace(
    workspace_path: &Path,
    legacy_path: &Path,
) -> Result<GoalWorkspace, ApiError> {
    match std::fs::read(workspace_path) {
        Ok(content) => {
            let mut workspace: GoalWorkspace =
                serde_json::from_slice(&content).map_err(|error| {
                    (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "invalid_workspace".to_string(),
                        format!("Failed to parse goal workspace: {error}"),
                    )
                })?;
            validate_goal_workspace(&workspace).map_err(|message| {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "invalid_workspace".to_string(),
                    message,
                )
            })?;
            let moved_test_hints = migrate_workspace_test_hints(&mut workspace);
            // Earlier Goal Workbench builds migrated every prompt block separately,
            // preserved large holes left by extracted variables, or included an
            // unnumbered scratch preset. Repair only those known, untouched
            // workspaces. A clean workspace is independent from the legacy prompt
            // library and must never be overwritten during an ordinary GET.
            if legacy_path.is_file() && goal_workspace_needs_legacy_repair(&workspace) {
                let mut synced = workspace.clone();
                let mut source_templates = migrate_legacy_workspace(legacy_path)?.templates;
                for template in &mut source_templates {
                    if let Some(existing) = workspace
                        .templates
                        .iter()
                        .find(|existing| existing.id == template.id)
                    {
                        template.created_at = existing.created_at.clone();
                        if existing.title == template.title
                            && existing.variables == template.variables
                            && existing.body == template.body
                        {
                            template.updated_at = existing.updated_at.clone();
                        }
                    }
                }
                synced.templates = source_templates;
                if matches!(
                    &synced.active_item,
                    Some(GoalActiveItem::Template { id })
                        if !synced.templates.iter().any(|template| template.id == *id)
                ) {
                    synced.active_item = synced
                        .templates
                        .first()
                        .map(|template| GoalActiveItem::Template {
                            id: template.id.clone(),
                        })
                        .or_else(|| {
                            synced
                                .working_copies
                                .first()
                                .map(|copy| GoalActiveItem::Copy {
                                    id: copy.id.clone(),
                                })
                        });
                }
                if synced != workspace {
                    let serialized = serde_json::to_vec_pretty(&synced).map_err(|error| {
                        (
                            StatusCode::INTERNAL_SERVER_ERROR,
                            "serialize_failed".to_string(),
                            format!("Failed to serialize synced goal workspace: {error}"),
                        )
                    })?;
                    atomic_write(workspace_path, &serialized)?;
                    return Ok(synced);
                }
            }
            if moved_test_hints {
                let serialized = serde_json::to_vec_pretty(&workspace).map_err(|error| {
                    (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "serialize_failed".to_string(),
                        format!("Failed to serialize migrated goal workspace: {error}"),
                    )
                })?;
                atomic_write(workspace_path, &serialized)?;
            }
            Ok(workspace)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let workspace = migrate_legacy_workspace(legacy_path)?;
            let serialized = serde_json::to_vec_pretty(&workspace).map_err(|error| {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "serialize_failed".to_string(),
                    format!("Failed to serialize goal workspace: {error}"),
                )
            })?;
            atomic_write(workspace_path, &serialized)?;
            Ok(workspace)
        }
        Err(error) => Err((
            StatusCode::INTERNAL_SERVER_ERROR,
            "workspace_read_failed".to_string(),
            format!("Failed to read goal workspace: {error}"),
        )),
    }
}

async fn api_get_goal_workspace(headers: axum::http::HeaderMap) -> Response {
    // Only opt in to the explicit media type. Wildcards and zero-quality
    // preferences continue to get the regular workspace JSON.
    let dictionary = headers
        .get_all(header::ACCEPT)
        .iter()
        .filter_map(|h| h.to_str().ok())
        .flat_map(|h| h.split(','))
        .any(|range| range.trim().eq_ignore_ascii_case(goal_dictionary::MEDIA));
    let workspace_path = match goal_workspace_path() {
        Ok(path) => path,
        Err((status, code, message)) => return json_error(&code, &message, status),
    };
    let legacy_path = user_config_path();
    match tokio::task::spawn_blocking(move || {
        let workspace = {
            let _guard = goal_workspace_lock()?;
            load_or_create_goal_workspace(&workspace_path, &legacy_path)?
        };
        let body = goal_workspace_json(&workspace)?;
        let etag = goal_workspace_etag(&body);
        if matches_etag(&headers, &etag) {
            return Ok((etag, StatusCode::NOT_MODIFIED.into_response()));
        }
        let packed = dictionary
            .then(|| goal_dictionary::encode(&workspace, body.len()))
            .flatten();
        let (body, media) = match packed {
            Some(bytes) => (bytes, goal_dictionary::MEDIA),
            None => (body, "application/json"),
        };
        Ok::<_, ApiError>((etag, ([(header::CONTENT_TYPE, media)], body).into_response()))
    })
    .await
    {
        Ok(Ok((etag, response))) => (
            [
                (header::ETAG, etag),
                (header::CACHE_CONTROL, "no-store".into()),
                (header::VARY, "Accept, Accept-Encoding".into()),
                (header::ACCEPT_ENCODING, "gzip, identity".into()),
                (
                    header::HeaderName::from_static("accept-patch"),
                    GOAL_EDITS.into(),
                ),
            ],
            response,
        )
            .into_response(),
        Ok(Err((status, code, message))) => json_error(&code, &message, status),
        Err(error) => json_error(
            "read_task_failed",
            &format!("Workspace read task failed: {error}"),
            StatusCode::INTERNAL_SERVER_ERROR,
        ),
    }
}

enum GoalSave {
    Replace { pretty: Vec<u8>, etag: String },
    Patch(Vec<GoalEdit>),
}

fn prepare_goal_save(body: axum::body::Bytes, patch: bool) -> Result<GoalSave, ApiError> {
    let invalid_json = |error: serde_json::Error| {
        (
            StatusCode::BAD_REQUEST,
            "invalid_json".into(),
            error.to_string(),
        )
    };
    if patch {
        return serde_json::from_slice(&body)
            .map(GoalSave::Patch)
            .map_err(invalid_json);
    }
    let workspace: GoalWorkspace = serde_json::from_slice(&body).map_err(invalid_json)?;
    drop(body);
    validate_goal_workspace(&workspace)
        .map_err(|m| (StatusCode::BAD_REQUEST, "invalid_workspace".into(), m))?;
    Ok(GoalSave::Replace {
        etag: goal_workspace_etag(&goal_workspace_json(&workspace)?),
        pretty: goal_workspace_pretty(&workspace)?,
    })
}

fn goal_workspace_pretty(workspace: &GoalWorkspace) -> Result<Vec<u8>, ApiError> {
    serde_json::to_vec_pretty(workspace).map_err(|error| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "serialize_failed".into(),
            error.to_string(),
        )
    })
}

async fn api_set_goal_workspace(req: Request) -> Response {
    let patch = req.method() == Method::PATCH;
    if patch
        && !req
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.split(';').next())
            .is_some_and(|s| s.trim().eq_ignore_ascii_case(GOAL_EDITS))
    {
        return json_error(
            "unsupported_patch",
            "Expected a goal workspace edit",
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
        );
    }
    let expected_revision = req
        .headers()
        .get(header::IF_MATCH)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let limit = if patch {
        MAX_GOAL_EDIT_BYTES
    } else {
        MAX_GOAL_BODY_BYTES
    };
    let body = match axum::body::to_bytes(req.into_body(), limit).await {
        Ok(body) => body,
        Err(_) => {
            return json_error(
                "body_too_large",
                if patch {
                    "Edit exceeds the 32 KiB limit"
                } else {
                    "Workspace exceeds the 50 MB limit"
                },
                StatusCode::PAYLOAD_TOO_LARGE,
            )
        }
    };
    match tokio::task::spawn_blocking(move || {
        let save = prepare_goal_save(body, patch)?;
        let expected_revision = expected_revision.ok_or_else(|| {
            (
                StatusCode::PRECONDITION_REQUIRED,
                "workspace_revision_required".into(),
                "工作台页面版本已过期，请保留本页内容，重新加载后再保存".into(),
            )
        })?;
        let path = goal_workspace_path()?;
        let legacy_path = user_config_path();
        let _guard = goal_workspace_lock()?;
        let mut current = load_or_create_goal_workspace(&path, &legacy_path)?;
        if goal_workspace_etag(&goal_workspace_json(&current)?) != expected_revision {
            return Err((
                StatusCode::CONFLICT,
                "workspace_conflict".to_string(),
                "其他页面或 Agent 已更新工作台，本页修改尚未覆盖服务器，请合并后保存".to_string(),
            ));
        }
        let (pretty, etag) = match save {
            GoalSave::Replace { pretty, etag } => (pretty, etag),
            GoalSave::Patch(edits) => {
                if edits.is_empty() {
                    return Ok(expected_revision);
                }
                apply_goal_edits(&mut current, edits)
                    .map_err(|m| (StatusCode::BAD_REQUEST, "invalid_workspace".into(), m))?;
                let json = goal_workspace_json(&current)?;
                if json.len() > MAX_GOAL_BODY_BYTES {
                    return Err((
                        StatusCode::PAYLOAD_TOO_LARGE,
                        "body_too_large".into(),
                        "Workspace exceeds the 50 MB limit".into(),
                    ));
                }
                let etag = goal_workspace_etag(&json);
                if etag == expected_revision {
                    return Ok(etag);
                }
                (goal_workspace_pretty(&current)?, etag)
            }
        };
        atomic_write(&path, &pretty)?;
        Ok::<_, ApiError>(etag)
    })
    .await
    {
        Ok(Ok(etag)) => (
            [
                (header::ETAG, etag),
                (header::CACHE_CONTROL, "no-store".to_string()),
            ],
            Json(serde_json::json!({ "success": true })),
        )
            .into_response(),
        Ok(Err((status, code, message))) => json_error(&code, &message, status),
        Err(error) => json_error(
            "write_task_failed",
            &format!("Workspace write task failed: {error}"),
            StatusCode::INTERNAL_SERVER_ERROR,
        ),
    }
}

// ─── POST /api/goal-dump ──────────────────────────────────────────────────

async fn api_goal_dump(req: Request) -> Response {
    let body = match axum::body::to_bytes(req.into_body(), MAX_GOAL_BODY_BYTES + 64 * 1024).await {
        Ok(body) => body,
        Err(_) => {
            return json_error(
                "body_too_large",
                "Selected text exceeds the 50 MB limit",
                StatusCode::PAYLOAD_TOO_LARGE,
            );
        }
    };
    let request: GoalDumpRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(error) => {
            return json_error(
                "invalid_json",
                &format!("Invalid goal dump JSON: {error}"),
                StatusCode::BAD_REQUEST,
            );
        }
    };
    if !valid_goal_id(&request.working_copy_id) {
        return json_error(
            "invalid_working_copy_id",
            "Working copy ID is invalid",
            StatusCode::BAD_REQUEST,
        );
    }
    if request.text.is_empty() {
        return json_error(
            "empty_text",
            "No selected text provided",
            StatusCode::BAD_REQUEST,
        );
    }
    if request.text.len() > MAX_GOAL_BODY_BYTES {
        return json_error(
            "body_too_large",
            "Selected text exceeds the 50 MB limit",
            StatusCode::PAYLOAD_TOO_LARGE,
        );
    }

    let workspace_path = match goal_workspace_path() {
        Ok(path) => path,
        Err((status, code, message)) => return json_error(&code, &message, status),
    };
    let legacy_path = user_config_path();
    let copy_id = request.working_copy_id;
    let text = request.text.into_bytes();
    let timestamp = Local::now().format("%Y%m%d-%H%M%S-%3f").to_string();
    match tokio::task::spawn_blocking(move || {
        let _guard = goal_workspace_lock()?;
        let workspace = load_or_create_goal_workspace(&workspace_path, &legacy_path)?;
        if !workspace
            .working_copies
            .iter()
            .any(|copy| copy.id == copy_id)
        {
            return Err((
                StatusCode::NOT_FOUND,
                "working_copy_not_found".to_string(),
                "Working copy does not exist".to_string(),
            ));
        }
        let dir = workspace_path
            .parent()
            .expect("workspace path has a parent")
            .join("attachments")
            .join(&copy_id);
        create_dump_file(&dir, &text, &timestamp)
    })
    .await
    {
        Ok(Ok(path)) => Json(serde_json::json!({ "path": path.to_string_lossy() })).into_response(),
        Ok(Err((status, code, message))) => json_error(&code, &message, status),
        Err(error) => json_error(
            "write_task_failed",
            &format!("Goal dump task failed: {error}"),
            StatusCode::INTERNAL_SERVER_ERROR,
        ),
    }
}

// ─── POST /api/dump-file ───────────────────────────────────────────────────

fn promptgoal_dir() -> Result<PathBuf, ApiError> {
    let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".to_string());
    let home = PathBuf::from(home);
    if home.is_absolute() {
        Ok(home.join("promptgoal"))
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(home).join("promptgoal"))
            .map_err(|error| {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "directory_create_failed".to_string(),
                    format!("Failed to resolve promptgoal directory: {error}"),
                )
            })
    }
}

fn create_dump_file(dir: &Path, body: &[u8], timestamp: &str) -> Result<PathBuf, ApiError> {
    std::fs::create_dir_all(dir).map_err(|error| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "directory_create_failed".to_string(),
            format!("Failed to create promptgoal directory: {error}"),
        )
    })?;

    let mut collision = 0_u64;
    loop {
        let filename = if collision == 0 {
            format!("{timestamp}.md")
        } else {
            format!("{timestamp}-{collision}.md")
        };
        let path = dir.join(filename);
        let mut file = match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                collision += 1;
                continue;
            }
            Err(error) => {
                return Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "file_create_failed".to_string(),
                    format!("Failed to create dump file: {error}"),
                ));
            }
        };

        if let Err(error) = file.write_all(body) {
            drop(file);
            let _ = std::fs::remove_file(&path);
            return Err((
                StatusCode::INTERNAL_SERVER_ERROR,
                "write_failed".to_string(),
                format!("Failed to write dump file: {error}"),
            ));
        }
        return Ok(path);
    }
}

async fn api_dump_file(req: Request) -> Response {
    let dir = match promptgoal_dir() {
        Ok(dir) => dir,
        Err((status, code, message)) => return json_error(&code, &message, status),
    };
    match upload::Upload::Draft.store(req.into_body(), dir).await {
        Ok(path) => Json(serde_json::json!({ "path": path })).into_response(),
        Err((status, code, message)) => json_error(&code, &message, status),
    }
}

// ─── POST /api/upload ──────────────────────────────────────────────────────

async fn api_upload_file(req: Request) -> Response {
    let content_type = req
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/octet-stream")
        .to_string();

    // Extract original filename from X-Filename header (if provided)
    let original_name = req
        .headers()
        .get("X-Filename")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());

    // Determine extension: prefer original filename ext, fallback to content-type
    let ext = original_name
        .as_deref()
        .and_then(|n| n.rsplit('/').next())
        .and_then(|n| n.rsplit('.').next())
        .filter(|e| !e.is_empty() && e.len() <= 10)
        .unwrap_or(match content_type.as_str() {
            "image/jpeg" | "image/jpg" => "jpg",
            "image/png" => "png",
            "image/gif" => "gif",
            "image/webp" => "webp",
            "image/svg+xml" => "svg",
            "text/plain" => "txt",
            "text/csv" => "csv",
            "application/json" => "json",
            "application/pdf" => "pdf",
            "application/zip" => "zip",
            "application/gzip" => "gz",
            "application/x-tar" => "tar",
            "text/javascript" | "application/javascript" => "js",
            "text/html" => "html",
            "text/css" => "css",
            "text/xml" | "application/xml" => "xml",
            "application/x-yaml" | "text/yaml" => "yaml",
            "text/markdown" => "md",
            _ => "bin",
        });

    let stem = if let Some(ref name) = original_name {
        let stem = name.rsplit('/').next().unwrap_or(name);
        let stem = stem.split('.').next().unwrap_or(stem);
        stem
            .chars()
            .map(|c| {
                if c.is_alphanumeric() || c == '-' || c == '_' {
                    c
                } else {
                    '_'
                }
            })
            .collect()
    } else {
        "upload".to_string()
    };
    let upload = upload::Upload::Attachment { stem, extension: ext.into() };
    match upload.store(req.into_body(), PathBuf::from("/tmp/ttyd_uploads")).await {
        Ok(path) => Json(serde_json::json!({
            "path": path,
            "filename": path.file_name().and_then(|s| s.to_str()),
        })).into_response(),
        Err((status, code, message)) => json_error(&code, &message, status),
    }
}

// ═══════════════════════════════════════════════════════════════════════════
// DATA TYPES
// ═══════════════════════════════════════════════════════════════════════════

#[derive(Serialize)]
struct BranchesResponse {
    local: Vec<String>,
    remote: Vec<String>,
    current: String,
}

struct ChangedFile {
    status: String,
    filename: String,
}

#[derive(Serialize)]
struct DiffLine {
    #[serde(rename = "type")]
    line_type: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    old_num: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    new_num: Option<i64>,
    content: String,
}

// The browser expands line numbers only for visible hunks. Other API clients
// retain the per-line representation unless they explicitly request the patch.
#[derive(Serialize)]
#[serde(untagged)]
enum DiffLines {
    Rows(Vec<DiffLine>),
    Patch { old: i64, new: i64, text: String },
}

impl DiffLines {
    fn new(compact: bool) -> Self {
        if compact {
            Self::Patch {
                old: 0,
                new: 0,
                text: String::new(),
            }
        } else {
            Self::Rows(Vec::new())
        }
    }

    fn push(&mut self, kind: &'static str, old_num: i64, new_num: i64, content: &str) {
        match self {
            Self::Rows(lines) => lines.push(DiffLine {
                line_type: kind,
                old_num: (kind != "add").then_some(old_num),
                new_num: (kind != "del").then_some(new_num),
                content: content.into(),
            }),
            Self::Patch { old, new, text } => {
                if text.is_empty() {
                    *old = old_num;
                    *new = new_num;
                } else {
                    text.push('\n');
                }
                text.push(match kind {
                    "add" => '+',
                    "del" => '-',
                    _ => ' ',
                });
                text.push_str(content);
            }
        }
    }

    fn finish(&mut self, header: &str, hunks: &mut Vec<DiffHunk>) {
        match self {
            Self::Rows(lines) if lines.is_empty() => return,
            Self::Patch { text, .. } if text.is_empty() => return,
            _ => {}
        }
        let next = Self::new(matches!(self, Self::Patch { .. }));
        hunks.push(DiffHunk {
            header: header.into(),
            lines: std::mem::replace(self, next),
        });
    }
}

#[derive(Serialize)]
struct DiffHunk {
    header: String,
    lines: DiffLines,
}

#[derive(Serialize)]
struct DiffFile {
    filename: String,
    status: String,
    binary: bool,
    additions: i64,
    deletions: i64,
    hunks: Vec<DiffHunk>,
}

#[derive(Serialize)]
struct DiffSummary {
    #[serde(rename = "totalFiles")]
    total_files: i64,
    #[serde(rename = "totalAdditions")]
    total_additions: i64,
    #[serde(rename = "totalDeletions")]
    total_deletions: i64,
}

#[derive(Serialize)]
struct DiffResult {
    files: Vec<DiffFile>,
    summary: DiffSummary,
}

// ═══════════════════════════════════════════════════════════════════════════
// SUBPROCESS HELPERS
// ═══════════════════════════════════════════════════════════════════════════

fn command_text(output: std::process::Output) -> Result<String, String> {
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_owned());
    }
    // A full capture or Git diff can span megabytes. Keep its stdout allocation
    // when already valid UTF-8, preserving lossy decoding for other byte streams.
    Ok(String::from_utf8(output.stdout)
        .unwrap_or_else(|error| String::from_utf8_lossy(error.as_bytes()).into_owned()))
}

fn run_cmd(cmd: &str, args: &[&str]) -> Result<String, String> {
    let mut command = StdCommand::new(cmd);
    if cmd == "tmux" {
        if let Ok(socket) = std::env::var("RUST_TERMINAL_TMUX_SOCKET") {
            if !socket.is_empty() {
                command.args(["-L", &socket]);
            }
        }
    }
    command
        .args(args)
        .env_remove("TMUX")
        .env_remove("TMUX_PANE")
        .output().map_err(|error| error.to_string()).and_then(command_text)
}

fn find_owned_tmux_clients(wrapper_pid: u32) -> Vec<String> {
    let output = match run_cmd(
        "tmux",
        &["list-clients", "-F", "#{client_tty} #{client_pid}"],
    ) {
        Ok(out) => out,
        Err(_) => return Vec::new(),
    };

    let mut owned = Vec::new();
    for line in output.lines() {
        let mut parts = line.split_whitespace();
        let tty = match parts.next() {
            Some(t) if !t.is_empty() => t,
            _ => continue,
        };
        let pid: u32 = match parts.next().and_then(|s| s.parse().ok()) {
            Some(p) => p,
            None => continue,
        };
        if process_descends_from(pid, wrapper_pid) {
            owned.push(tty.to_string());
        }
    }
    owned
}

fn process_descends_from(pid: u32, ancestor: u32) -> bool {
    if pid == ancestor {
        return true;
    }
    let mut current = pid;
    for _ in 0..10 {
        let ppid = match run_cmd("ps", &["-o", "ppid=", "-p", &current.to_string()])
            .ok()
            .and_then(|s| s.trim().parse::<u32>().ok())
        {
            Some(p) => p,
            None => return false,
        };
        if ppid == ancestor {
            return true;
        }
        if ppid <= 1 {
            return false;
        }
        current = ppid;
    }
    false
}

fn spawn_detached_cmd(cmd: &str, args: &[&str]) -> Result<(), String> {
    let mut command = StdCommand::new(cmd);
    if cmd == "tmux" {
        if let Ok(socket) = std::env::var("RUST_TERMINAL_TMUX_SOCKET") {
            if !socket.is_empty() {
                command.args(["-L", &socket]);
            }
        }
    }
    let mut child = command
        .args(args)
        .env_remove("TMUX")
        .env_remove("TMUX_PANE")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| e.to_string())?;

    std::thread::spawn(move || {
        let _ = child.wait();
    });

    Ok(())
}

fn tmux_supports_display_popup() -> bool {
    run_cmd("tmux", &["list-commands", "display-popup"])
        .map(|output| {
            output
                .lines()
                .any(|line| line.starts_with("display-popup "))
        })
        .unwrap_or(false)
}

fn run_cmd_in(cmd: &str, args: &[&str], cwd: &str) -> Result<String, String> {
    StdCommand::new(cmd)
        .args(args)
        .current_dir(cwd)
        .env_remove("TMUX")
        .env_remove("TMUX_PANE")
        .output().map_err(|error| error.to_string()).and_then(command_text)
}

// ═══════════════════════════════════════════════════════════════════════════
// TESTS
// ═══════════════════════════════════════════════════════════════════════════

#[cfg(test)]
mod tests {
    use super::*;
    use axum::extract::ws::Message;
    use axum::{body::Body, http::Request};
    use http_body_util::BodyExt;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tmux_discovery::TmuxSession;
    use tower::ServiceExt;

    #[test]
    fn dump_file_creates_directory_and_preserves_bytes() {
        let temp = tempfile::TempDir::new().unwrap();
        let dir = temp.path().join("missing").join("promptgoal");
        let body = b"  first line\n\xe4\xb8\xad\xe6\x96\x87\n\n";

        let path = create_dump_file(&dir, body, "20260719-013245-123").unwrap();

        assert!(path.is_absolute());
        assert_eq!(path.file_name().unwrap(), "20260719-013245-123.md");
        assert_eq!(std::fs::read(path).unwrap(), body);
    }

    #[test]
    fn dump_file_never_overwrites_and_is_unique_under_concurrency() {
        let temp = tempfile::TempDir::new().unwrap();
        let dir = temp.path().join("promptgoal");
        std::fs::create_dir_all(&dir).unwrap();
        let original = dir.join("20260719-013245-123.md");
        std::fs::write(&original, b"original").unwrap();

        let dir = Arc::new(dir);
        let handles: Vec<_> = (0..12)
            .map(|index| {
                let dir = dir.clone();
                std::thread::spawn(move || {
                    let body = format!("concurrent-{index}");
                    let path =
                        create_dump_file(&dir, body.as_bytes(), "20260719-013245-123").unwrap();
                    (path, body)
                })
            })
            .collect();
        let results: Vec<_> = handles
            .into_iter()
            .map(|handle| handle.join().unwrap())
            .collect();
        let paths: std::collections::HashSet<_> =
            results.iter().map(|(path, _)| path.clone()).collect();

        assert_eq!(paths.len(), results.len());
        assert_eq!(std::fs::read(&original).unwrap(), b"original");
        for (path, body) in results {
            assert_eq!(std::fs::read(path).unwrap(), body.as_bytes());
        }
    }

    #[tokio::test(start_paused = true)]
    async fn read_init_message_times_out_without_input() {
        let mut stream = futures_util::stream::pending();
        assert!(read_init_message(&mut stream, INIT_MESSAGE_TIMEOUT)
            .await
            .is_none());
    }

    #[tokio::test(start_paused = true)]
    async fn read_init_message_accepts_features_and_defaults() {
        let mut stream = futures_util::stream::iter([Ok(Message::Text(
            r#"{"columns":90,"rows":30,"features":["heartbeat"]}"#.into(),
        ))]);
        let init = read_init_message(&mut stream, INIT_MESSAGE_TIMEOUT)
            .await
            .unwrap();
        assert_eq!((init.cols, init.rows), (90, 30));
        assert_eq!(init.features, ["heartbeat"]);
        assert!(
            parse_init_message(Message::Text(r#"{"columns":80,"rows":24}"#.into()))
                .features
                .is_empty()
        );
    }

    #[test]
    fn test_parse_init_message_binary_valid() {
        let json = r#"{"AuthToken":"","columns":120,"rows":40}"#;
        let msg = Message::Binary(json.as_bytes().to_vec().into());
        let TerminalInit { cols, rows, .. } = parse_init_message(msg);
        assert_eq!(cols, 120);
        assert_eq!(rows, 40);
    }

    #[test]
    fn test_parse_init_message_text_valid() {
        let json = r#"{"AuthToken":"","columns":80,"rows":24}"#;
        let msg = Message::Text(json.to_string().into());
        let TerminalInit { cols, rows, .. } = parse_init_message(msg);
        assert_eq!(cols, 80);
        assert_eq!(rows, 24);
    }

    #[test]
    fn test_parse_init_message_invalid_returns_defaults() {
        let msg = Message::Binary(b"not json".to_vec().into());
        let TerminalInit { cols, rows, .. } = parse_init_message(msg);
        assert_eq!(cols, 80);
        assert_eq!(rows, 24);
    }

    #[test]
    fn test_parse_init_message_ping_returns_defaults() {
        let msg = Message::Ping(vec![1, 2, 3].into());
        let TerminalInit { cols, rows, .. } = parse_init_message(msg);
        assert_eq!(cols, 80);
        assert_eq!(rows, 24);
    }

    #[test]
    fn test_output_frame_starts_with_0x30() {
        let payload = b"hello world";
        let mut frame = Vec::with_capacity(payload.len() + 1);
        frame.push(0x30u8);
        frame.extend_from_slice(payload);
        assert_eq!(frame[0], 0x30);
        assert_eq!(&frame[1..], payload);
    }

    #[test]
    fn test_resize_message_deserialization() {
        let json = r#"{"AuthToken":"","columns":100,"rows":30}"#;
        let msg: ResizeMessage = serde_json::from_str(json).unwrap();
        assert_eq!(msg.columns, 100);
        assert_eq!(msg.rows, 30);
    }

    #[test]
    fn test_resize_message_without_auth_token() {
        let json = r#"{"columns":200,"rows":50}"#;
        let msg: ResizeMessage = serde_json::from_str(json).unwrap();
        assert_eq!(msg.columns, 200);
        assert_eq!(msg.rows, 50);
        assert!(msg.auth_token.is_none());
    }

    #[test]
    fn test_init_message_deserialization() {
        let json = r#"{"columns":120,"rows":40}"#;
        let msg: InitMessage = serde_json::from_str(json).unwrap();
        assert_eq!(msg.columns, 120);
        assert_eq!(msg.rows, 40);
    }

    #[test]
    fn test_bounded_channel_capacity() {
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel::<Vec<u8>>();
        for i in 0..100u8 {
            tx.send(vec![i]).unwrap();
        }
    }

    // ─── parse_init_message extra edge cases ──────────────────────────────

    #[test]
    fn test_parse_init_message_zero_columns_clamped_to_one() {
        let json = r#"{"columns":0,"rows":24}"#;
        let msg = Message::Text(json.to_string().into());
        let TerminalInit { cols, rows, .. } = parse_init_message(msg);
        assert_eq!(cols, 1);
        assert_eq!(rows, 24);
    }

    #[test]
    fn test_parse_init_message_zero_rows_clamped_to_one() {
        let json = r#"{"columns":80,"rows":0}"#;
        let msg = Message::Text(json.to_string().into());
        let TerminalInit { cols, rows, .. } = parse_init_message(msg);
        assert_eq!(cols, 80);
        assert_eq!(rows, 1);
    }

    #[test]
    fn test_parse_init_message_close_returns_defaults() {
        let msg = Message::Close(None);
        let TerminalInit { cols, rows, .. } = parse_init_message(msg);
        assert_eq!(cols, 80);
        assert_eq!(rows, 24);
    }

    // ─── parse_porcelain_status ───────────────────────────────────────────

    #[test]
    fn test_parse_porcelain_status_empty() {
        let (staged, unstaged) = parse_porcelain_status("");
        assert!(staged.is_empty());
        assert!(unstaged.is_empty());
    }

    #[test]
    fn test_parse_porcelain_status_staged_modified() {
        let output = "M  src/main.rs\n";
        let (staged, unstaged) = parse_porcelain_status(output);
        assert_eq!(staged.len(), 1);
        assert_eq!(staged[0].file, "src/main.rs");
        assert_eq!(staged[0].status, "M");
        assert!(unstaged.is_empty());
    }

    #[test]
    fn test_parse_porcelain_status_unstaged_modified() {
        let output = " M src/main.rs\n";
        let (staged, unstaged) = parse_porcelain_status(output);
        assert!(staged.is_empty());
        assert_eq!(unstaged.len(), 1);
        assert_eq!(unstaged[0].file, "src/main.rs");
        assert_eq!(unstaged[0].status, "M");
    }

    #[test]
    fn test_parse_porcelain_status_both_staged_and_unstaged() {
        let output = "MM src/main.rs\n";
        let (staged, unstaged) = parse_porcelain_status(output);
        assert_eq!(staged.len(), 1);
        assert_eq!(unstaged.len(), 1);
        assert_eq!(staged[0].file, "src/main.rs");
        assert_eq!(unstaged[0].file, "src/main.rs");
    }

    #[test]
    fn test_parse_porcelain_status_untracked() {
        let output = "?? new_file.txt\n";
        let (staged, unstaged) = parse_porcelain_status(output);
        assert!(staged.is_empty());
        assert_eq!(unstaged.len(), 1);
        assert_eq!(unstaged[0].status, "U");
        assert_eq!(unstaged[0].file, "new_file.txt");
    }

    #[test]
    fn test_parse_porcelain_status_added_and_deleted() {
        let output = "A  added.txt\nD  removed.txt\n";
        let (staged, unstaged) = parse_porcelain_status(output);
        assert_eq!(staged.len(), 2);
        assert_eq!(staged[0].status, "A");
        assert_eq!(staged[0].file, "added.txt");
        assert_eq!(staged[1].status, "D");
        assert_eq!(staged[1].file, "removed.txt");
        assert!(unstaged.is_empty());
    }

    #[test]
    fn test_parse_porcelain_status_renamed() {
        let output = "R  src/old.rs -> src/new.rs\n";
        let (staged, _) = parse_porcelain_status(output);
        assert_eq!(staged.len(), 1);
        assert_eq!(staged[0].status, "R");
    }

    #[test]
    fn test_parse_porcelain_status_short_lines_skipped() {
        let output = "X\n??\n";
        let (staged, unstaged) = parse_porcelain_status(output);
        assert!(staged.is_empty());
        assert!(unstaged.is_empty());
    }

    #[test]
    fn test_parse_porcelain_status_ignored_files_excluded() {
        let output = "!! ignored.txt\n";
        let (staged, unstaged) = parse_porcelain_status(output);
        assert!(staged.is_empty());
        assert!(unstaged.is_empty());
    }

    #[test]
    fn test_parse_porcelain_status_multiple_mixed() {
        let output = "M  staged.rs\n M unstaged.rs\n?? untracked.txt\nA  added.rs\n";
        let (staged, unstaged) = parse_porcelain_status(output);
        assert_eq!(staged.len(), 2);
        assert_eq!(unstaged.len(), 2);
    }

    // ─── parse_unified_diff ───────────────────────────────────────────────

    #[test]
    fn compact_hunks_preserve_legacy_rows_and_file_metadata() {
        let raw = concat!(
            "--- a/a.txt\n+++ b/a.txt\n@@ -10,3 +20,3 @@ section\n",
            " context\n-old\n+中文🙂 \"test\"\n \n",
            "@@ -40,0 +50,2 @@\n+\n++literal plus\n",
            "\\ No newline at end of file\n",
            "--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1 @@\n+new\n",
            "--- a/deleted.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-old\n",
            "--- a/binary\n+++ b/binary\nBinary files a/binary and b/binary differ\n",
        );
        let changed = [ChangedFile {
            filename: "new.txt".into(),
            status: "A".into(),
        }];
        let legacy = serde_json::to_value(parse_unified_diff(raw, &changed, false)).unwrap();
        let mut compact = serde_json::to_value(parse_unified_diff(raw, &changed, true)).unwrap();
        for file in compact["files"].as_array_mut().unwrap() {
            for hunk in file["hunks"].as_array_mut().unwrap() {
                let patch = &hunk["lines"];
                let mut old = patch["old"].as_i64().unwrap();
                let mut new = patch["new"].as_i64().unwrap();
                let rows: Vec<_> = patch["text"].as_str().unwrap().split('\n').map(|row| {
                    let (prefix, content) = row.split_at(1);
                    let value = match prefix {
                        "+" => serde_json::json!({"type": "add", "new_num": new, "content": content}),
                        "-" => serde_json::json!({"type": "del", "old_num": old, "content": content}),
                        " " => serde_json::json!({"type": "ctx", "old_num": old, "new_num": new, "content": content}),
                        _ => panic!("unexpected diff prefix"),
                    };
                    old += i64::from(prefix != "+");
                    new += i64::from(prefix != "-");
                    value
                }).collect();
                hunk["lines"] = rows.into();
            }
        }
        assert_eq!(legacy["files"].as_array().unwrap().len(), 4);
        assert_eq!(compact, legacy);
    }

    #[test]
    fn test_parse_unified_diff_empty() {
        let result = parse_unified_diff("", &[], false);
        assert!(result.files.is_empty());
        assert_eq!(result.summary.total_files, 0);
        assert_eq!(result.summary.total_additions, 0);
        assert_eq!(result.summary.total_deletions, 0);
    }

    #[test]
    fn test_parse_unified_diff_simple_modification() {
        let raw = "diff --git a/foo.txt b/foo.txt\n\
                   index 1234..5678 100644\n\
                   --- a/foo.txt\n\
                   +++ b/foo.txt\n\
                   @@ -1,3 +1,3 @@\n\
                    line1\n\
                   -old_line2\n\
                   +new_line2\n\
                    line3\n";
        let changed = vec![ChangedFile {
            status: "M".to_string(),
            filename: "foo.txt".to_string(),
        }];
        let result = parse_unified_diff(raw, &changed, false);
        assert_eq!(result.files.len(), 1);
        assert_eq!(result.files[0].filename, "foo.txt");
        assert_eq!(result.files[0].status, "M");
        assert_eq!(result.files[0].additions, 1);
        assert_eq!(result.files[0].deletions, 1);
        assert_eq!(result.summary.total_additions, 1);
        assert_eq!(result.summary.total_deletions, 1);
        assert_eq!(result.files[0].hunks.len(), 1);
    }

    #[test]
    fn test_parse_unified_diff_new_file() {
        let raw = "diff --git a/new.txt b/new.txt\n\
                   new file mode 100644\n\
                   --- /dev/null\n\
                   +++ b/new.txt\n\
                   @@ -0,0 +1,2 @@\n\
                   +hello\n\
                   +world\n";
        let changed = vec![ChangedFile {
            status: "A".to_string(),
            filename: "new.txt".to_string(),
        }];
        let result = parse_unified_diff(raw, &changed, false);
        assert_eq!(result.files.len(), 1);
        assert_eq!(result.files[0].filename, "new.txt");
        assert_eq!(result.files[0].additions, 2);
        assert_eq!(result.files[0].deletions, 0);
    }

    #[test]
    fn test_parse_unified_diff_multiple_files() {
        let raw = "diff --git a/a.txt b/a.txt\n\
                   --- a/a.txt\n\
                   +++ b/a.txt\n\
                   @@ -1 +1 @@\n\
                   -old_a\n\
                   +new_a\n\
                   diff --git a/b.txt b/b.txt\n\
                   --- a/b.txt\n\
                   +++ b/b.txt\n\
                   @@ -1,2 +1,3 @@\n\
                    keep\n\
                   +inserted\n\
                    end\n";
        let changed = vec![
            ChangedFile {
                status: "M".to_string(),
                filename: "a.txt".to_string(),
            },
            ChangedFile {
                status: "M".to_string(),
                filename: "b.txt".to_string(),
            },
        ];
        let result = parse_unified_diff(raw, &changed, false);
        assert_eq!(result.files.len(), 2);
        assert_eq!(result.summary.total_additions, 2);
        assert_eq!(result.summary.total_deletions, 1);
    }

    #[test]
    fn test_parse_unified_diff_binary_file() {
        let raw = "diff --git a/img.png b/img.png\n\
                   index 1234..5678 100644\n\
                   Binary files a/img.png and b/img.png differ\n";
        let changed = vec![ChangedFile {
            status: "M".to_string(),
            filename: "img.png".to_string(),
        }];
        let result = parse_unified_diff(raw, &changed, false);
        assert_eq!(
            result.files.len(),
            0,
            "binary-only diff has no --- a/ marker, parser yields no file entry"
        );
        let raw_with_marker = "diff --git a/img.png b/img.png\n\
                               --- a/img.png\n\
                               +++ b/img.png\n\
                               Binary files a/img.png and b/img.png differ\n";
        let result2 = parse_unified_diff(raw_with_marker, &changed, false);
        assert_eq!(result2.files.len(), 1);
        assert!(result2.files[0].binary);
    }

    #[test]
    fn test_parse_unified_diff_status_falls_back_to_modified() {
        let raw = "diff --git a/foo.txt b/foo.txt\n\
                   --- a/foo.txt\n\
                   +++ b/foo.txt\n\
                   @@ -1 +1 @@\n\
                   -a\n\
                   +b\n";
        let changed: Vec<ChangedFile> = vec![];
        let result = parse_unified_diff(raw, &changed, false);
        assert_eq!(result.files[0].status, "M");
    }

    #[test]
    fn test_parse_unified_diff_uses_provided_status() {
        let raw = "diff --git a/foo.txt b/foo.txt\n\
                   --- a/foo.txt\n\
                   +++ b/foo.txt\n\
                   @@ -1 +1 @@\n\
                   -a\n\
                   +b\n";
        let changed = vec![ChangedFile {
            status: "D".to_string(),
            filename: "foo.txt".to_string(),
        }];
        let result = parse_unified_diff(raw, &changed, false);
        assert_eq!(result.files[0].status, "D");
    }

    #[test]
    fn test_parse_unified_diff_line_numbers_tracked() {
        let raw = "diff --git a/foo.txt b/foo.txt\n\
                   --- a/foo.txt\n\
                   +++ b/foo.txt\n\
                   @@ -10,3 +10,3 @@\n\
                    ctx_a\n\
                   -old\n\
                   +new\n\
                    ctx_b\n";
        let changed = vec![ChangedFile {
            status: "M".to_string(),
            filename: "foo.txt".to_string(),
        }];
        let result = parse_unified_diff(raw, &changed, false);
        let DiffLines::Rows(lines) = &result.files[0].hunks[0].lines else {
            panic!("expected expanded lines")
        };
        assert_eq!(lines[0].line_type, "ctx");
        assert_eq!(lines[0].old_num, Some(10));
        assert_eq!(lines[0].new_num, Some(10));
        assert_eq!(lines[1].line_type, "del");
        assert_eq!(lines[1].old_num, Some(11));
        assert_eq!(lines[1].new_num, None);
        assert_eq!(lines[2].line_type, "add");
        assert_eq!(lines[2].old_num, None);
        assert_eq!(lines[2].new_num, Some(11));
        assert_eq!(lines[3].line_type, "ctx");
        assert_eq!(lines[3].old_num, Some(12));
        assert_eq!(lines[3].new_num, Some(12));
    }

    #[test]
    fn test_parse_unified_diff_multiple_hunks_in_file() {
        let raw = "diff --git a/foo.txt b/foo.txt\n\
                   --- a/foo.txt\n\
                   +++ b/foo.txt\n\
                   @@ -1 +1 @@\n\
                   -a\n\
                   +b\n\
                   @@ -10 +10 @@\n\
                   -c\n\
                   +d\n";
        let changed = vec![ChangedFile {
            status: "M".to_string(),
            filename: "foo.txt".to_string(),
        }];
        let result = parse_unified_diff(raw, &changed, false);
        assert_eq!(result.files.len(), 1);
        assert_eq!(result.files[0].hunks.len(), 2);
        assert_eq!(result.files[0].additions, 2);
        assert_eq!(result.files[0].deletions, 2);
    }

    #[test]
    fn tmux_snapshot_only_reports_semantic_changes() {
        let state = AppState::new("zsh", PathBuf::from("."));
        let first = DiscoverySnapshot {
            sessions: vec![TmuxSession {
                name: "one".to_string(),
                windows: 1,
                attached: false,
                last_activity: 1,
            }],
            scanned_at: 100,
            ..DiscoverySnapshot::default()
        };
        assert!(update_tmux_snapshot(&state, first.clone()));
        let mut same = first.clone();
        same.scanned_at = 200;
        assert!(!update_tmux_snapshot(&state, same));
        assert_eq!(get_tmux_snapshot(&state).scanned_at, 200);

        let mut command_changed = first;
        command_changed.sessions[0].last_activity = 2;
        command_changed.scanned_at = 300;
        assert!(update_tmux_snapshot(&state, command_changed));
    }

    #[tokio::test]
    async fn tmux_sse_negotiates_rows_and_only_repeats_them_after_discovery_changes() {
        use base64::{engine::general_purpose::STANDARD, Engine};

        async fn stream(state: &AppState, encoding: &str) -> Body {
            let response = build_router(state.clone())
                .oneshot(
                    Request::builder()
                        .uri(format!(
                            "/api/events?client_tty=test-stream&list_encoding={encoding}"
                        ))
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert!(!response.headers().contains_key("content-encoding"));
            response.into_body()
        }
        async fn next(body: &mut Body) -> serde_json::Value {
            let frame = tokio::time::timeout(Duration::from_secs(6), body.frame())
                .await
                .unwrap()
                .unwrap()
                .unwrap()
                .into_data()
                .unwrap();
            let payload = std::str::from_utf8(&frame)
                .unwrap()
                .trim()
                .strip_prefix("data: ")
                .unwrap();
            serde_json::from_str(payload).unwrap()
        }
        fn decode(event: &serde_json::Value) -> serde_json::Value {
            let bytes = STANDARD
                .decode(event["tmux"]["rows"].as_str().unwrap())
                .unwrap();
            serde_json::from_reader(flate2::read::GzDecoder::new(bytes.as_slice())).unwrap()
        }
        let state = AppState::new("bash", PathBuf::from("."));
        let mut snapshot = DiscoverySnapshot {
            sessions: (0..MIN_COMPRESSED_SESSIONS)
                .map(|index| TmuxSession {
                    name: format!("项目-{index}"),
                    windows: 1,
                    attached: false,
                    last_activity: 100,
                })
                .collect(),
            scanned_at: 1,
            ..DiscoverySnapshot::default()
        };
        update_tmux_snapshot(&state, snapshot.clone());
        let plain = next(&mut stream(&state, "unsupported").await).await;
        let mut compact = stream(&state, "gzip").await;
        let initial = next(&mut compact).await;
        assert_eq!(initial["tmux"]["scannedAt"], 1);
        assert_eq!(decode(&initial)["sessions"], plain["tmux"]["sessions"]);
        assert!(plain["tmux"].get("rows").is_none());

        // Supply a new per-TTY status to the same poll, retaining the discovery
        // snapshot. This also avoids modifying the developer's Git or tmux state.
        let poll = state.tmux_polls.lock().unwrap()[&Some("test-stream".to_owned())]
            .upgrade()
            .unwrap();
        {
            let mut latest = poll.lock().await;
            let first = latest.as_ref().unwrap();
            *latest = Some(Arc::new(TmuxSample {
                at: first.at + Duration::from_secs(1),
                status: TmuxStatus {
                    branch: "updated-branch".to_owned(),
                    path: first.status.path.clone(),
                    tui_active: true,
                    current_session: Some("项目-1".to_owned()),
                    snapshot: first.status.snapshot.clone(),
                },
                event: OnceLock::new(),
            }));
        }
        let meta = next(&mut compact).await;
        assert_eq!(meta["branch"], "updated-branch");
        assert_eq!(meta["tmux"]["currentSession"], "项目-1");
        assert_eq!(meta["tmux"]["rows"], false);

        snapshot.sessions[0].name = "新的项目".to_owned();
        snapshot.scanned_at = 2;
        update_tmux_snapshot(&state, snapshot.clone());
        let changed = next(&mut compact).await;
        assert_eq!(changed["tmux"]["scannedAt"], 2);
        assert_eq!(
            decode(&changed)["sessions"],
            serde_json::to_value(&snapshot.sessions).unwrap()
        );
        snapshot.sessions.truncate(1);
        update_tmux_snapshot(&state, snapshot);
        let small = next(&mut stream(&state, "gzip").await).await;
        assert_eq!(small["tmux"]["sessions"][0]["name"], "新的项目");
        assert!(small["tmux"].get("rows").is_none());
    }

    #[tokio::test]
    async fn herdr_sse_sends_the_initial_snapshot_before_updates_that_arrive_during_connect() {
        let state = AppState::new("bash", PathBuf::from("."));
        publish_herdr_snapshot(&state, serde_json::json!({"seq":1}));
        let mut body = build_router(state.clone()).oneshot(
            Request::builder().uri("/api/events?mux=herdr").body(Body::empty()).unwrap()
        ).await.unwrap().into_body();
        publish_herdr_snapshot(&state, serde_json::json!({"seq":2}));
        publish_herdr_snapshot(&state, serde_json::json!({"seq":3}));
        for seq in [1, 2, 3] {
            let frame = body.frame().await.unwrap().unwrap().into_data().unwrap();
            let data = std::str::from_utf8(&frame).unwrap().trim().strip_prefix("data: ").unwrap();
            let event: serde_json::Value = serde_json::from_str(data).unwrap();
            assert_eq!(event["herdr"]["seq"], seq);
        }
    }

    #[test]
    fn tmux_git_status_matches_the_individual_queries() {
        let temp = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(temp.path()).unwrap();
        let repo = root.join(" repo\nwith a newline 仓库 ");
        let nested = repo.join("subdir");
        let bare = root.join("bare");
        std::fs::create_dir_all(&nested).unwrap();
        let git = |args: &[&str]| {
            let output = StdCommand::new("git")
                .current_dir(&repo)
                .args(args)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
        };
        let check = |path: &Path| {
            let cwd = path.to_str().unwrap().to_owned();
            let (expected_path, expected_branch) = if is_git_repo(&cwd) {
                let root = get_git_root(&cwd);
                let branch = get_branch(&root);
                (root, branch)
            } else {
                (cwd.clone(), String::new())
            };
            assert_eq!(
                git_root_and_branch(&cwd).unwrap_or((cwd, String::new())),
                (expected_path, expected_branch)
            );
        };
        git(&["init", "-q", "-b", "initial"]);
        assert_eq!(get_git_root(nested.to_str().unwrap()), repo.to_str().unwrap());
        git(&["init", "-q", "--bare", bare.to_str().unwrap()]);
        check(&root);
        check(&root.join("gone"));
        check(&bare);
        check(&repo);
        check(&nested);
        git(&[
            "-c",
            "user.name=lab",
            "-c",
            "user.email=lab@example.org",
            "commit",
            "--allow-empty",
            "-m",
            "initial",
        ]);
        check(&nested);
        check(&repo.join(".git"));
        git(&["checkout", "-q", "--detach"]);
        check(&nested);
        let worktree = root.join("linked");
        git(&[
            "worktree",
            "add",
            "-q",
            "-b",
            "side",
            worktree.to_str().unwrap(),
        ]);
        check(&worktree);
    }

    #[tokio::test(start_paused = true)]
    async fn tmux_scanner_runs_immediately_then_every_five_seconds() {
        let state = AppState::new("zsh", PathBuf::from("."));
        let calls = Arc::new(AtomicUsize::new(0));
        let scanner_calls = calls.clone();
        start_tmux_discovery_with(
            state.clone(),
            Arc::new(move |_| {
                let call = scanner_calls.fetch_add(1, Ordering::SeqCst) + 1;
                Ok(DiscoverySnapshot {
                    sessions: vec![TmuxSession {
                        name: format!("scan-{call}"),
                        windows: 1,
                        attached: false,
                        last_activity: call as u64,
                    }],
                    scanned_at: call as u64,
                    ..DiscoverySnapshot::default()
                })
            }),
        );

        while get_tmux_snapshot(&state).data.sessions.is_empty() {
            tokio::task::yield_now().await;
        }
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        tokio::time::advance(Duration::from_millis(4999)).await;
        tokio::task::yield_now().await;
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        tokio::time::advance(Duration::from_millis(1)).await;
        while calls.load(Ordering::SeqCst) == 1 {
            tokio::task::yield_now().await;
        }
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn tmux_list_api_keeps_flat_sessions_and_adds_group_fields() {
        let state = AppState::new("zsh", PathBuf::from("."));
        update_tmux_snapshot(
            &state,
            DiscoverySnapshot {
                sessions: vec![TmuxSession {
                    name: "arbitrary name".to_string(),
                    windows: 2,
                    attached: true,
                    last_activity: 42,
                }],
                scanned_at: 1234,
                ..DiscoverySnapshot::default()
            },
        );
        let app = build_router(state);
        let response = app
            .oneshot(
                Request::builder()
                    .uri("/api/tmux/list")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = response.into_body().collect().await.unwrap().to_bytes();
        let value: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(value["sessions"][0]["name"], "arbitrary name");
        assert_eq!(value["scannedAt"], 1234);
        assert!(value["projectGroups"].is_array());
        assert!(value["otherSessions"].is_array());
        assert!(value.get("currentSession").is_some());
    }

    #[test]
    fn tmux_client_sample_binds_session_mode_and_exact_directory_to_one_tty() {
        let tty = "/dev/pts/12";
        let sample = "\n/dev/pts/12 1  session $0 |=/tmp/项目: one \n|%\n\n";
        let pane = parse_tmux_client_pane(tty, sample).unwrap();
        assert_eq!(pane.session, " session $0 ");
        assert_eq!(pane.cwd.as_deref(), Some("/tmp/项目: one \n"));
        assert!(pane.alternate);
        assert!(parse_tmux_client_pane("/dev/pts/1", sample).is_none());
        assert!(parse_tmux_client_pane(tty, "  :\n").is_none());
        let controls = parse_tmux_client_pane(tty, "/dev/pts/12 0 line\nbreak|=/a\\r\\\\r\\|\\%\n|%\n").unwrap();
        assert_eq!(controls.session, "line\nbreak");
        assert_eq!(controls.cwd.as_deref(), Some("/a\r\\r|%\n"));
        let unavailable = parse_tmux_client_pane(tty, "/dev/pts/12 0 active|=|%\n").unwrap();
        assert_eq!(unavailable.cwd, None);
        assert!(!unavailable.alternate);
    }

    #[test]
    fn command_text_preserves_lossy_stdout_and_trimmed_command_errors() {
        use std::os::unix::process::ExitStatusExt;
        let output = |status, stdout: &[u8], stderr: &[u8]| std::process::Output {
            status: std::process::ExitStatus::from_raw(status),
            stdout: stdout.to_vec(),
            stderr: stderr.to_vec(),
        };
        let bytes = b" \xf0\x9f\xa6\x80\0\n";
        let valid = output(0, bytes, b"ignored");
        let allocation = valid.stdout.as_ptr();
        let text = command_text(valid).unwrap();
        assert_eq!(text.as_bytes(), bytes);
        assert_eq!(text.as_ptr(), allocation);
        assert_eq!(command_text(output(0, b"\xffA\x80 ", b"")).unwrap(), "�A� ");
        assert_eq!(command_text(output(256, b"ignored", b" \xff failure\n")), Err("� failure".into()));
    }

    #[test]
    fn resolve_tmux_selection_by_literal_full_name() {
        let listing = "client /dev/pts/1|%\n$0 default|%\n$1 $0|%\n$2 similar-name|%\n$3  unicode 测试 |%\n$4 line\nbreak|%\n";
        assert_eq!(tmux_session_id(listing, "line\nbreak"), Some("$4"));
        assert_eq!(tmux_session_id(listing, "$0"), Some("$1"));
        assert_eq!(tmux_session_id(listing, " unicode 测试 "), Some("$3"));
        for gone in ["similar", "similar*", "default:0", "/dev/pts/1"] {
            assert_eq!(tmux_session_id(listing, gone), None);
        }
    }

    #[test]
    fn restore_reports_only_authoritative_live_results() {
        let listing = "$0 default|%\n$1 $0|%\n";
        let found = TmuxRestore::from_listing("$0", Ok(listing.into()));
        assert_eq!((found.exists(), found.wrapper_arg()), (Some(true), "$1"));
        for name in ["def", "def*", "default:0.1"] {
            let missing = TmuxRestore::from_listing(name, Ok(listing.into()));
            assert_eq!((missing.exists(), missing.wrapper_arg()), (Some(false), "default"));
        }
        for result in [
            Ok(String::new()),
            Err("no server running on /tmp/tmux-100/test".into()),
            Err("error connecting to /tmp/tmux-100/test (No such file or directory)".into()),
        ] {
            let missing = TmuxRestore::from_listing("saved", result);
            assert_eq!((missing.exists(), missing.wrapper_arg()), (Some(false), "no-server"));
        }
        for result in [
            Ok("unrecognized-output\n".into()),
            Ok("$0 saved".into()),
            Err("error connecting to /tmp/tmux-100/test (Permission denied)".into()),
            Err("Resource temporarily unavailable (os error 35)".into()),
            Err("No such file or directory (os error 2)".into()),
        ] {
            let unknown = TmuxRestore::from_listing("saved", result);
            assert_eq!((unknown.exists(), unknown.wrapper_arg()), (None, ""));
        }
    }

    #[tokio::test]
    async fn tmux_sidebar_revalidates_rows_independently_of_scan_time() {
        let state = AppState::new("bash", PathBuf::from("."));
        let mut snapshot = DiscoverySnapshot {
            scanned_at: 1,
            other_sessions: vec![tmux_discovery::DiscoveredSession {
                name: "test-session".into(), path: "/".repeat(300), relative_path: ".".into(),
                command: "bash".into(), attached: false, windows: 1, last_activity: 4,
            }],
            ..DiscoverySnapshot::default()
        };
        let app = build_router(state.clone());
        let read = |tag: Option<&str>| {
            let mut request = Request::get("/api/tmux/list?view=sidebar");
            if let Some(tag) = tag { request = request.header(header::IF_NONE_MATCH, tag); }
            app.clone().oneshot(request.body(Body::empty()).unwrap())
        };
        update_tmux_snapshot(&state, snapshot.clone());
        let response = read(None).await.unwrap();
        let tag = response.headers()[header::ETAG].to_str().unwrap().to_owned();
        let body = response.into_body().collect().await.unwrap().to_bytes();
        let value: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert!(value.get("scannedAt").is_none());
        assert!(value.get("sessions").is_none());
        assert_eq!(value["otherSessions"][0]["lastActivity"], 4);
        snapshot.scanned_at += 5;
        update_tmux_snapshot(&state, snapshot.clone());
        let same = read(Some(&tag)).await.unwrap();
        assert_eq!(same.status(), StatusCode::NOT_MODIFIED);
        assert!(same.into_body().collect().await.unwrap().to_bytes().is_empty());
        snapshot.other_sessions[0].last_activity += 1;
        update_tmux_snapshot(&state, snapshot);
        let changed = read(Some(&tag)).await.unwrap();
        assert_eq!(changed.status(), StatusCode::OK);
        assert_ne!(changed.headers()[header::ETAG].to_str().unwrap(), tag);
    }

    #[test]
    fn history_geometry_belongs_to_one_exact_tty_and_pane() {
        let tty = "/dev/pts/12";
        let target = parse_tmux_history_target(tty, "\n/dev/pts/12 %2 31 8000\n\n").unwrap();
        assert_eq!((target.pane.as_str(), target.height, target.history), ("%2", 31, 8000));
        for row in ["/dev/pts/1 %2 31 8000", "/dev/pts/12 $2 31 8000",
                    "/dev/pts/12 %x 31 8000", "/dev/pts/12 %2 0 8000",
                    "/dev/pts/12 %2 31 ", "/dev/pts/12 %2 31 8000 extra"] {
            assert!(parse_tmux_history_target(tty, row).is_none(), "{row}");
        }
    }

    #[test]
    fn tmux_page_range_walks_history_from_the_bottom() {
        // 40 visible rows and 2000 rows of history.
        assert_eq!(tmux_page_range(2000, 40, 0), Some((-960, 39)));
        assert_eq!(tmux_page_range(2000, 40, 1000), Some((-1160, -961)));
        assert_eq!(tmux_page_range(2000, 40, 1900), Some((-2000, -1861)));
        assert_eq!(tmux_page_range(2000, 40, 2040), None);
        // Short history fits in the first window.
        assert_eq!(tmux_page_range(5, 40, 0), Some((-5, 39)));
    }

    #[test]
    fn herdr_bracketed_paste_preserves_text_without_pressing_enter() {
        let text = "第一行\n\n```rust\nlet value = \"保持原样\";\n```\n😀";
        assert_eq!(
            bracketed_paste_text(text),
            "\x1b[200~第一行\r\r```rust\rlet value = \"保持原样\";\r```\r😀\x1b[201~"
        );
    }

    #[test]
    fn herdr_git_context_uses_the_requested_pane_foreground_cwd() {
        let state = AppState::new("zsh", PathBuf::new());
        publish_herdr_snapshot(&state, serde_json::json!({
            "panes": [
                {
                    "pane_id": "w1:p1",
                    "cwd": "/repo/one",
                    "foreground_cwd": "/repo/one/subdir"
                },
                { "pane_id": "w2:p1", "cwd": "/repo/two" }
            ]
        }));

        let first = resolve_terminal_cwd(
            &state,
            &TerminalTargetQuery {
                mux: Some("herdr".to_string()),
                pane: Some("w1:p1".to_string()),
                client_tty: None,
            },
        )
        .unwrap();
        let second = resolve_terminal_cwd(
            &state,
            &TerminalTargetQuery {
                mux: Some("herdr".to_string()),
                pane: Some("w2:p1".to_string()),
                client_tty: None,
            },
        )
        .unwrap();

        assert_eq!(first, "/repo/one/subdir");
        assert_eq!(second, "/repo/two");
    }


}

#[cfg(test)]
mod user_config_tests {
    use super::*;

    #[tokio::test]
    async fn config_errors_do_not_masquerade_as_empty_defaults_or_destroy_saved_data() {
        let dir = std::env::temp_dir().join(format!("vibeterm-config-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("config.json");
        let _ = std::fs::remove_file(&path);
        assert_eq!(
            read_user_config(path.clone(), false, &Default::default()).status(),
            StatusCode::OK
        );
        let saved = br#"{"presetGroups":[{"id":"a","label":"test","presets":[]}]}"#;
        assert_eq!(
            write_user_config(path.clone(), saved.as_slice().into(), None)
                .await
                .status(),
            StatusCode::OK
        );
        for invalid in [b"{".as_slice(), b"[]", b"null"] {
            assert_eq!(
                write_user_config(path.clone(), invalid.to_vec().into(), None)
                    .await
                    .status(),
                StatusCode::BAD_REQUEST
            );
            assert_eq!(std::fs::read(&path).unwrap(), saved);
        }
        let response = read_user_config(path.clone(), false, &Default::default());
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        std::fs::write(&path, b"{").unwrap();
        assert_eq!(
            read_user_config(path, false, &Default::default()).status(),
            StatusCode::INTERNAL_SERVER_ERROR
        );
        assert_eq!(
            read_user_config(dir.clone(), false, &Default::default()).status(),
            StatusCode::INTERNAL_SERVER_ERROR
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn atomic_config_replacement_never_exposes_partial_json() {
        let dir =
            std::env::temp_dir().join(format!("vibeterm-config-atomic-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("config.json");
        atomic_write(&path, b"{}").unwrap();
        let reader_path = path.clone();
        let reader = std::thread::spawn(move || {
            for _ in 0..1000 {
                let content = std::fs::read(&reader_path).unwrap();
                assert!(serde_json::from_slice::<serde_json::Value>(&content)
                    .unwrap()
                    .is_object());
            }
        });
        for index in 0..30 {
            let body =
                serde_json::to_vec(&serde_json::json!({"index": index, "text": "x".repeat(65536)}))
                    .unwrap();
            atomic_write(&path, &body).unwrap();
        }
        reader.join().unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }
}
