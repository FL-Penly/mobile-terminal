mod common;

use axum::http::StatusCode;
use common::{
    assert_status, body_json, send_get, send_post_bytes, send_post_json, test_app, EnvGuard,
};
use serde_json::json;
use serial_test::serial;

#[tokio::test]
async fn health_returns_ok_status() {
    let resp = send_get(test_app(), "/api/health").await;
    assert_status(&resp, StatusCode::OK);
    let body = body_json(resp).await;
    assert_eq!(body["status"], "ok");
}

#[tokio::test]
async fn client_tty_returns_null_when_no_session_active() {
    let resp = send_get(test_app(), "/api/client-tty").await;
    assert_status(&resp, StatusCode::OK);
    let body = body_json(resp).await;
    assert!(
        body["client_tty"].is_null() || body["client_tty"].is_string(),
        "client_tty should be null or string, got {:?}",
        body["client_tty"]
    );
}

#[tokio::test]
async fn cwd_returns_path_and_is_git_flag() {
    let resp = send_get(test_app(), "/api/cwd").await;
    assert_status(&resp, StatusCode::OK);
    let body = body_json(resp).await;
    assert!(body["cwd"].is_string());
    assert!(body["is_git"].is_boolean());
}

#[tokio::test]
async fn herdr_git_context_requires_a_known_pane_and_never_falls_back() {
    let missing = send_get(test_app(), "/api/diff?mux=herdr").await;
    assert_status(&missing, StatusCode::BAD_REQUEST);
    let missing_body = body_json(missing).await;
    assert_eq!(missing_body["error"], "missing_pane");

    let unknown = send_get(test_app(), "/api/diff?mux=herdr&pane=w9:p9").await;
    assert_status(&unknown, StatusCode::NOT_FOUND);
    let unknown_body = body_json(unknown).await;
    assert_eq!(unknown_body["error"], "herdr_pane_cwd_not_found");
}

#[tokio::test]
#[serial]
async fn user_config_post_then_get_round_trips() {
    let tmp = tempfile::TempDir::new().unwrap();
    let home = tmp.path().to_string_lossy().to_string();
    let _env = EnvGuard::set(&[("HOME", home.as_str())]);

    let resp = send_post_bytes(
        test_app(),
        "/api/user-config",
        "application/json",
        br#"{"theme":"dark","fontSize":14}"#.to_vec(),
    )
    .await;
    assert_status(&resp, StatusCode::OK);

    let resp2 = send_get(test_app(), "/api/user-config").await;
    assert_status(&resp2, StatusCode::OK);
    let body = body_json(resp2).await;
    assert_eq!(body["theme"], "dark");
    assert_eq!(body["fontSize"], 14);
}

#[tokio::test]
#[serial]
async fn user_config_get_returns_empty_when_file_does_not_exist() {
    let tmp = tempfile::TempDir::new().unwrap();
    let home = tmp.path().to_string_lossy().to_string();
    let _env = EnvGuard::set(&[("HOME", home.as_str())]);

    let resp = send_get(test_app(), "/api/user-config").await;
    assert_status(&resp, StatusCode::OK);
    let body = body_json(resp).await;
    assert!(body.is_object());
    assert_eq!(body.as_object().unwrap().len(), 0);
}

#[tokio::test]
async fn unknown_route_falls_back_to_static_404_when_no_dist() {
    let resp = send_get(test_app(), "/api/this-does-not-exist").await;
    assert!(
        resp.status() == StatusCode::NOT_FOUND || resp.status() == StatusCode::METHOD_NOT_ALLOWED,
        "expected 404 or 405 fallback, got {}",
        resp.status()
    );
}

#[tokio::test]
async fn options_request_includes_cors_headers() {
    use axum::body::Body;
    use axum::http::Request;
    use tower::ServiceExt;

    let app = test_app();
    let resp = app
        .oneshot(
            Request::builder()
                .method("OPTIONS")
                .uri("/api/health")
                .header("origin", "http://example.com")
                .header("access-control-request-method", "GET")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let allow_origin = resp.headers().get("access-control-allow-origin");
    assert!(
        allow_origin.is_some(),
        "expected CORS allow-origin header on OPTIONS preflight"
    );
}

#[tokio::test]
async fn json_error_envelope_for_invalid_branch_checkout() {
    let resp = send_get(test_app(), "/api/git/checkout").await;
    let status = resp.status();
    let body = body_json(resp).await;
    assert!(
        status == StatusCode::BAD_REQUEST,
        "expected 400 for missing branch, got {}",
        status
    );
    assert_eq!(body["error"], "missing_branch");
    assert!(body["message"].is_string());
}

#[tokio::test]
async fn json_error_envelope_for_invalid_tmux_switch() {
    let resp = send_get(test_app(), "/api/tmux/switch").await;
    assert_status(&resp, StatusCode::BAD_REQUEST);
    let body = body_json(resp).await;
    assert_eq!(body["error"], "missing_session");
}

#[tokio::test]
async fn json_error_envelope_for_invalid_tmux_create() {
    let resp = send_get(test_app(), "/api/tmux/create").await;
    assert_status(&resp, StatusCode::BAD_REQUEST);
    let body = body_json(resp).await;
    assert_eq!(body["error"], "missing_name");
}

#[tokio::test]
async fn json_error_envelope_for_nonlocal_seen() {
    let resp=common::send_post_json(test_app(),"/api/herdr/seen",serde_json::json!({"terminal":"devbox/t1","turn":1})).await;
    assert_status(&resp,StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn json_error_envelope_for_invalid_herdr_create() {
    let resp = send_get(test_app(), "/api/herdr/create").await;
    assert_status(&resp, StatusCode::BAD_REQUEST);
    let body = body_json(resp).await;
    assert_eq!(body["error"], "missing_name");
}

#[tokio::test]
async fn json_error_envelope_for_invalid_herdr_close() {
    let resp = send_get(test_app(), "/api/herdr/close").await;
    assert_status(&resp, StatusCode::BAD_REQUEST);
    let body = body_json(resp).await;
    assert_eq!(body["error"], "missing_target");
}

#[tokio::test]
async fn herdr_paste_requires_a_target_pane() {
    let resp = send_post_json(
        test_app(),
        "/api/herdr/paste",
        serde_json::json!({ "text": "first\nsecond" }),
    )
    .await;
    let status = resp.status();
    let body = body_json(resp).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["error"], "missing_pane");
}

#[tokio::test]
async fn herdr_paste_rejects_empty_text_before_contacting_herdr() {
    let resp = send_post_json(
        test_app(),
        "/api/herdr/paste?pane=t1",
        serde_json::json!({ "text": "" }),
    )
    .await;
    let status = resp.status();
    let body = body_json(resp).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["error"], "missing_text");
}

#[tokio::test]
async fn json_error_envelope_for_invalid_tmux_kill() {
    let resp = send_get(test_app(), "/api/tmux/kill").await;
    assert_status(&resp, StatusCode::BAD_REQUEST);
    let body = body_json(resp).await;
    assert_eq!(body["error"], "missing_name");
}

#[tokio::test]
async fn git_commit_with_empty_message_returns_400() {
    let resp = common::send_post_json(test_app(), "/api/git/commit", json!({"message": ""})).await;
    assert_status(&resp, StatusCode::BAD_REQUEST);
    let body = body_json(resp).await;
    assert_eq!(body["error"], "empty_message");
}

#[tokio::test]
async fn git_commit_with_whitespace_message_returns_400() {
    let resp = common::send_post_json(
        test_app(),
        "/api/git/commit",
        json!({"message": "   \n\t  "}),
    )
    .await;
    assert_status(&resp, StatusCode::BAD_REQUEST);
    let body = body_json(resp).await;
    assert_eq!(body["error"], "empty_message");
}

#[tokio::test]
async fn upload_with_empty_body_returns_400() {
    let resp = send_post_bytes(
        test_app(),
        "/api/upload",
        "application/octet-stream",
        vec![],
    )
    .await;
    assert_status(&resp, StatusCode::BAD_REQUEST);
    let body = body_json(resp).await;
    assert_eq!(body["error"], "empty_body");
}

#[tokio::test]
#[serial]
async fn dump_file_creates_promptgoal_and_preserves_body() {
    let tmp = tempfile::TempDir::new().unwrap();
    let home = tmp.path().to_string_lossy().to_string();
    let _env = EnvGuard::set(&[("HOME", home.as_str())]);
    let content = "  \u{4e2d}\u{6587}\n\nfinal line\n";

    let resp = send_post_bytes(
        test_app(),
        "/api/dump-file",
        "text/plain; charset=utf-8",
        content.as_bytes().to_vec(),
    )
    .await;
    assert_status(&resp, StatusCode::OK);
    let body = body_json(resp).await;
    let path = std::path::PathBuf::from(body["path"].as_str().unwrap());

    assert!(path.is_absolute());
    assert_eq!(path.parent().unwrap(), tmp.path().join("promptgoal"));
    assert_eq!(path.extension().unwrap(), "md");
    assert_eq!(std::fs::read(path).unwrap(), content.as_bytes());
}

#[tokio::test]
#[serial]
async fn dump_file_rejects_only_a_zero_length_body() {
    let tmp = tempfile::TempDir::new().unwrap();
    let home = tmp.path().to_string_lossy().to_string();
    let _env = EnvGuard::set(&[("HOME", home.as_str())]);

    let empty = send_post_bytes(
        test_app(),
        "/api/dump-file",
        "text/plain; charset=utf-8",
        vec![],
    )
    .await;
    assert_status(&empty, StatusCode::BAD_REQUEST);
    assert_eq!(body_json(empty).await["error"], "empty_body");

    let whitespace = send_post_bytes(
        test_app(),
        "/api/dump-file",
        "text/plain; charset=utf-8",
        b"  \n\t".to_vec(),
    )
    .await;
    assert_status(&whitespace, StatusCode::OK);
}

#[tokio::test]
async fn file_diff_with_empty_filename_returns_400() {
    let resp = send_get(test_app(), "/api/git/file-diff?file=").await;
    assert_status(&resp, StatusCode::BAD_REQUEST);
    let body = body_json(resp).await;
    assert_eq!(body["error"], "missing_file");
}

// ─── Static cache and compression ─────────────────────────────────────────

async fn static_request(
    app: axum::Router,
    path: &str,
    headers: &[(&str, &str)],
) -> axum::response::Response {
    use axum::{body::Body, http::Request};
    use tower::ServiceExt;

    let mut request = Request::get(path);
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    app.oneshot(request.body(Body::empty()).unwrap())
        .await
        .unwrap()
}

#[tokio::test]
async fn static_files_send_no_cache_and_etag() {
    let temp = tempfile::tempdir().unwrap();
    std::fs::write(temp.path().join("index.html"), "hello static".repeat(100)).unwrap();
    let response = send_get(common::test_app_with_static_dir(temp.path().into()), "/").await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()["cache-control"], "no-cache");
    assert_eq!(response.headers()["no-vary-search"], r#"params=("mux" "pane")"#);
    assert!(response.headers()["etag"]
        .to_str()
        .unwrap()
        .starts_with("W/\""));
}

#[tokio::test]
async fn static_files_return_304_for_matching_etag() {
    use http_body_util::BodyExt;

    let temp = tempfile::tempdir().unwrap();
    let index = temp.path().join("index.html");
    std::fs::write(&index, "cached html".repeat(100)).unwrap();
    let app = common::test_app_with_static_dir(temp.path().into());
    let first = send_get(app.clone(), "/").await;
    let etag = first.headers()["etag"].to_str().unwrap().to_owned();
    for path in ["/", "/some/route"] {
        for value in [etag.clone(), format!("W/\"other\", {etag}"), "*".into()] {
            let response = static_request(app.clone(), path, &[("if-none-match", &value)]).await;
            assert_eq!(response.status(), StatusCode::NOT_MODIFIED);
            assert_eq!(response.headers().contains_key("no-vary-search"), path == "/");
            assert_eq!(response.headers()["etag"], etag);
            assert_eq!(response.headers()["cache-control"], "no-cache");
            assert!(response
                .into_body()
                .collect()
                .await
                .unwrap()
                .to_bytes()
                .is_empty());
        }
    }
    std::fs::write(&index, "changed html, different length".repeat(100)).unwrap();
    let response = static_request(app, "/", &[("if-none-match", &etag)]).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_ne!(response.headers()["etag"], etag);
}

#[tokio::test]
async fn static_files_are_gzipped_when_accepted() {
    use http_body_util::BodyExt;
    use std::io::Read;

    let temp = tempfile::tempdir().unwrap();
    let content = "<html>terminal 中文</html>".repeat(100);
    std::fs::write(temp.path().join("index.html"), &content).unwrap();
    let response = static_request(
        common::test_app_with_static_dir(temp.path().into()),
        "/",
        &[("accept-encoding", "gzip")],
    )
    .await;
    assert_eq!(response.headers()["content-encoding"], "gzip");
    let compressed = response.into_body().collect().await.unwrap().to_bytes();
    let mut decoded = String::new();
    flate2::read::GzDecoder::new(compressed.as_ref())
        .read_to_string(&mut decoded)
        .unwrap();
    assert_eq!(decoded, content);
}

#[tokio::test]
async fn api_and_sse_responses_are_not_compressed() {
    for path in ["/api/health", "/api/events?mux=herdr"] {
        let response = static_request(test_app(), path, &[("accept-encoding", "gzip")]).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert!(!response.headers().contains_key("content-encoding"));
        assert!(!response.headers().contains_key("etag"));
        if path.contains("events") {
            assert_eq!(response.headers()["content-type"], "text/event-stream");
        }
    }
}

#[tokio::test]
async fn cached_static_variants_stay_fresh_and_respect_encoding() {
    use http_body_util::BodyExt;
    use std::io::Read;

    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("index.html");
    let app = common::test_app_with_static_dir(temp.path().into());
    let mut previous_etag = String::new();
    for text in ["first page 中文", "updated page with more content 中文"] {
        let content = text.repeat(100);
        std::fs::write(&path, &content).unwrap();
        let mut etag = String::new();
        for encoding in ["gzip", "identity", "gzip;q=0", "gzip"] {
            let response = static_request(app.clone(), "/", &[("accept-encoding", encoding)]).await;
            assert_eq!(response.status(), StatusCode::OK);
            assert!(response.headers()["vary"].to_str().unwrap().contains("accept-encoding"));
            etag = response.headers()["etag"].to_str().unwrap().to_owned();
            assert_ne!(etag, previous_etag);
            let compressed = response.headers().contains_key("content-encoding");
            assert_eq!(compressed, encoding == "gzip");
            let bytes = response.into_body().collect().await.unwrap().to_bytes();
            if compressed {
                let mut decoded = String::new();
                flate2::read::GzDecoder::new(bytes.as_ref()).read_to_string(&mut decoded).unwrap();
                assert_eq!(decoded, content);
            } else {
                assert_eq!(bytes, content);
            }
        }
        let cached = static_request(app.clone(), "/", &[("accept-encoding", "gzip"), ("if-none-match", &etag)]).await;
        assert_eq!(cached.status(), StatusCode::NOT_MODIFIED);
        assert!(cached.headers()["vary"].to_str().unwrap().contains("accept-encoding"));
        previous_etag = etag;
    }
    std::fs::remove_file(&path).unwrap();
    assert_eq!(send_get(app, "/").await.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn precompressed_entry_tracks_hot_updates_and_partial_installs() {
    use sha2::{Digest, Sha256};
    let dir = tempfile::tempdir().unwrap();
    let index = dir.path().join("index.html");
    let compressed = dir.path().join("index.html.br");
    let manifest = dir.path().join("index.html.br.sha256");
    let raw = b"abc".repeat(300);
    // Real Brotli representation generated by Node for this fixture.
    let br = [0x1b, 0x83, 0x03, 0xf8, 0x25, 0xc3, 0xc4, 0xc6, 0xa2, 0xb3, 0x20, 0x60, 0xa7, 0x06];
    std::fs::write(&index, &raw).unwrap();
    std::fs::write(&compressed, &br[..4]).unwrap();
    std::fs::write(&manifest, format!("{:x}", Sha256::new().chain_update(&raw).chain_update(br).finalize())).unwrap();
    let app = common::test_app_with_static_dir(dir.path().into());
    let enc = [("accept-encoding", "gzip, br")];
    let incomplete = static_request(app.clone(), "/", &enc).await;
    assert_eq!(incomplete.headers()["content-encoding"], "gzip");
    std::fs::write(&compressed, br).unwrap();
    let valid = static_request(app.clone(), "/", &enc).await;
    assert_eq!(valid.headers()["content-encoding"], "br");
    let old_tag = valid.headers()["etag"].to_str().unwrap().to_owned();
    std::fs::write(index, b"updated".repeat(200)).unwrap();
    let updated = static_request(app, "/", &[enc[0], ("if-none-match", &old_tag)]).await;
    assert_eq!(updated.status(), StatusCode::OK);
    assert_eq!(updated.headers()["content-encoding"], "gzip");
    assert_ne!(updated.headers()["etag"], old_tag);
}

#[tokio::test(start_paused = true)]
async fn prebuilt_gzip_serves_exact_bytes_and_rejects_an_obsolete_sidecar() {
    use flate2::{read::GzDecoder, write::GzEncoder, Compression};
    use http_body_util::BodyExt;
    use sha2::{Digest, Sha256};
    use std::io::{Read, Write};

    let dir = tempfile::tempdir().unwrap();
    let raw = "first board".repeat(200);
    let path = dir.path().join("goal-board.html");
    std::fs::write(&path, &raw).unwrap();
    let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
    encoder.write_all(raw.as_bytes()).unwrap();
    let prebuilt = encoder.finish().unwrap();
    let digest = Sha256::new().chain_update(&raw).chain_update(&prebuilt).finalize();
    let app = common::test_app_with_static_dir(dir.path().into());
    let encoding = [("accept-encoding", "gzip, deflate")];
    let provisional = static_request(app.clone(), "/goal-board.html", &encoding).await;
    assert_ne!(provisional.into_body().collect().await.unwrap().to_bytes(), prebuilt);
    std::fs::write(path.with_extension("html.gz"), &prebuilt).unwrap();
    std::fs::write(path.with_extension("html.gz.sha256"), format!("{digest:x}")).unwrap();
    tokio::time::advance(std::time::Duration::from_secs(6)).await;
    let first = static_request(app.clone(), "/goal-board.html", &encoding).await;
    assert_eq!(first.headers()["content-encoding"], "gzip");
    assert!(!first.headers().contains_key("no-vary-search"));
    assert_eq!(first.into_body().collect().await.unwrap().to_bytes(), prebuilt);

    let updated = "changed board".repeat(200);
    std::fs::write(path, &updated).unwrap();
    let next = static_request(app, "/goal-board.html", &encoding).await;
    let body = next.into_body().collect().await.unwrap().to_bytes();
    let mut text = String::new();
    GzDecoder::new(body.as_ref()).read_to_string(&mut text).unwrap();
    assert_eq!(text, updated);
}

#[tokio::test]
#[serial]
async fn config_validators_track_disk_and_view_and_keep_legacy_lists() {
    let home = tempfile::tempdir().unwrap();
    let _env = EnvGuard::set(&[("HOME", home.path().to_str().unwrap())]);
    let path = home.path().join(".vibeterm.json");
    let route = "/api/user-config?view=grouped";
    let app = test_app();
    let groups = json!([{"id":"group","presets":[{"label":"new","text":"正文"}]}]);
    std::fs::write(
        &path,
        json!({"presetGroups":groups,"presets":["legacy"],"custom":42}).to_string(),
    )
    .unwrap();
    let grouped = send_get(app.clone(), route).await;
    let tag = grouped.headers()["etag"].to_str().unwrap().to_owned();
    assert_eq!(grouped.headers()["cache-control"], "no-store");
    assert_eq!(
        body_json(grouped).await,
        json!({"presetGroups":groups,"custom":42})
    );
    let headers = [("If-None-Match", tag.as_str())];
    assert_eq!(
        static_request(app.clone(), route, &headers).await.status(),
        304
    );
    let full = static_request(app.clone(), "/api/user-config", &headers).await;
    assert_eq!(full.status(), 200);
    assert_eq!(body_json(full).await["presets"], json!(["legacy"]));
    for group_value in [json!([]), json!([null]), json!(null)] {
        let legacy = json!({"presetGroups":group_value,"presets":["retained"]});
        std::fs::write(&path, legacy.to_string()).unwrap();
        let changed = static_request(app.clone(), route, &headers).await;
        assert_eq!(changed.status(), 200);
        assert_eq!(body_json(changed).await, legacy);
    }
}

#[tokio::test]
#[serial]
async fn compressed_config_writes_validate_and_limit_the_decoded_body() {
    use axum::{body::Body, http::Request};
    use flate2::{write::GzEncoder, Compression};
    use std::io::Write;
    use tower::ServiceExt;

    let home = tempfile::tempdir().unwrap();
    let _env = EnvGuard::set(&[("HOME", home.path().to_str().unwrap())]);
    let path = home.path().join(".vibeterm.json");
    let app = test_app();
    let post = |bytes: Vec<u8>| {
        app.clone().oneshot(
            Request::post("/api/user-config")
                .header("content-type", "application/json")
                .header("content-encoding", "gzip")
                .body(Body::from(bytes))
                .unwrap(),
        )
    };
    let gzip = |data: &[u8]| {
        let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
        encoder.write_all(data).unwrap();
        encoder.finish().unwrap()
    };
    let json = serde_json::to_vec(&json!({"prompts":"模板\n".repeat(900)})).unwrap();
    assert_eq!(post(gzip(&json)).await.unwrap().status(), 200);
    assert_eq!(
        static_request(
            app.clone(),
            "/api/user-config",
            &[("accept-encoding", "gzip")]
        )
        .await
        .headers()["content-encoding"],
        "gzip"
    );
    for data in [
        gzip(b"[]"),
        b"invalid gzip".to_vec(),
        gzip(&vec![b' '; 2 * 1024 * 1024 + 1]),
    ] {
        assert!(!post(data).await.unwrap().status().is_success());
        assert_eq!(std::fs::read(&path).unwrap(), json);
    }
}

#[tokio::test]
#[serial]
async fn config_commands_patch_preserves_current_disk_fields_and_rejects_invalid_changes() {
    use axum::{body::Body, http::Request};
    use tower::ServiceExt;

    let home = tempfile::tempdir().unwrap();
    let _env = EnvGuard::set(&[("HOME", home.path().to_str().unwrap())]);
    let path = home.path().join(".vibeterm.json");
    let app = test_app();
    let response = send_get(app.clone(), "/api/user-config?view=grouped").await;
    let media = response.headers()["accept-patch"].to_str().unwrap();
    let patch = |media: &str, data: &'static str| {
        app.clone().oneshot(
            Request::patch("/api/user-config")
                .header("content-type", media)
                .body(Body::from(data))
                .unwrap(),
        )
    };
    let data = r#"{"commands":[{"cmd":"pwd"}]}"#;
    std::fs::write(
        &path,
        r#"{"presetGroups":[{"id":"external"}],"large":1234567890123456789012345}"#,
    )
    .unwrap();
    assert_eq!(patch(media, data).await.unwrap().status(), 200);
    let saved = std::fs::read_to_string(&path).unwrap();
    assert!(saved.contains("1234567890123456789012345"));
    let value: serde_json::Value = serde_json::from_str(&saved).unwrap();
    assert_eq!(value["commands"], json!([{"cmd":"pwd"}]));
    assert_eq!(value["presetGroups"], json!([{"id":"external"}]));
    assert_eq!(patch("application/json", data).await.unwrap().status(), 415);
    for invalid in [
        r#"{"commands":[],"presets":[]}"#,
        r#"{}"#,
        r#"{"commands":null}"#,
    ] {
        assert_eq!(patch(media, invalid).await.unwrap().status(), 400);
    }
    assert_eq!(std::fs::read_to_string(&path).unwrap(), saved);
    for invalid in ["null", "[]", "{"] {
        std::fs::write(&path, invalid).unwrap();
        assert_eq!(
            send_get(app.clone(), "/api/user-config").await.status(),
            500
        );
        assert_eq!(patch(media, data).await.unwrap().status(), 500);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), invalid);
    }
}

#[tokio::test]
#[serial]
async fn commands_patch_returns_the_new_grouped_etag_only_for_a_matching_base() {
    use axum::{body::Body, http::Request};
    use tower::ServiceExt;

    let home = tempfile::tempdir().unwrap();
    let _env = EnvGuard::set(&[("HOME", home.path().to_str().unwrap())]);
    let app = test_app();
    let grouped = "/api/user-config?view=grouped";
    let initial = send_get(app.clone(), grouped).await;
    let edit = || {
        app.clone().oneshot(
            Request::patch("/api/user-config")
                .header("content-type", &initial.headers()["accept-patch"])
                .header("vibeterm-config-base", &initial.headers()["etag"])
                .body(Body::from(r#"{"commands":[]}"#))
                .unwrap(),
        )
    };
    let saved = edit().await.unwrap();
    assert_eq!(saved.status(), 200);
    let fresh = send_get(app.clone(), grouped).await;
    assert_ne!(initial.headers()["etag"], fresh.headers()["etag"]);
    assert_eq!(
        saved.headers()["vibeterm-config-etag"],
        fresh.headers()["etag"]
    );

    let path = home.path().join(".vibeterm.json");
    std::fs::write(&path, r#"{"external":12345678901234567890123}"#).unwrap();
    let merged = edit().await.unwrap();
    assert_eq!(merged.status(), 200);
    assert!(!merged.headers().contains_key("vibeterm-config-etag"));
    assert_eq!(
        std::fs::read_to_string(path).unwrap(),
        r#"{"commands":[],"external":12345678901234567890123}"#,
    );
}

#[tokio::test]
#[serial]
async fn grouped_config_prefix_is_an_exact_utf8_byte_count_before_templates() {
    use flate2::read::GzDecoder;
    use http_body_util::BodyExt;
    use std::io::Read;

    let home = tempfile::tempdir().unwrap();
    let _env = EnvGuard::set(&[("HOME", home.path().to_str().unwrap())]);
    let path = home.path().join(".vibeterm.json");
    let app = test_app();
    let route = "/api/user-config?view=grouped";
    let header = "vibeterm-commands-prefix";
    let commands = json!([{"label":"命令 🧪", "cmd":"a\nb,]}", "autoEnter":false}]);
    let config =
        json!({"AAA":"x".repeat(70 * 1024),"commands":commands, "activePresetGroupId":"a"});
    std::fs::write(&path, serde_json::to_vec_pretty(&config).unwrap()).unwrap();
    for encoding in ["gzip", "identity"] {
        let res = static_request(app.clone(), route, &[("accept-encoding", encoding)]).await;
        let len: usize = res.headers()[header].to_str().unwrap().parse().unwrap();
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let raw = if encoding == "gzip" {
            let mut buf = Vec::new();
            GzDecoder::new(&body[..]).read_to_end(&mut buf).unwrap();
            buf
        } else {
            body.to_vec()
        };
        let mut first = raw[..len].to_vec();
        first.push(b'}');
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&first).unwrap(),
            json!({"commands": commands})
        );
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&raw).unwrap(),
            config
        );
    }
    assert!(send_get(app.clone(), "/api/user-config")
        .await
        .headers()
        .get(header)
        .is_none());
    for data in [
        json!({"commands":[]}),
        json!({"commands": ["w".repeat(70000)]}),
    ] {
        std::fs::write(&path, data.to_string()).unwrap();
        assert!(send_get(app.clone(), route)
            .await
            .headers()
            .get(header)
            .is_none());
    }
    std::fs::write(&path, json!({"presets":["x".repeat(25000)]}).to_string()).unwrap();
    assert_eq!(send_get(app, route).await.headers()[header], "0");
}

#[tokio::test]
#[serial]
async fn selection_changes_only_the_active_id_and_mirrors_the_current_disk_group() {
    use axum::{body::Body, http::Request};
    use tower::ServiceExt;
    let home = tempfile::tempdir().unwrap();
    let _env = EnvGuard::set(&[("HOME", home.path().to_str().unwrap())]);
    let path = home.path().join(".vibeterm.json");
    let app = test_app();
    let response = send_get(app.clone(), "/api/user-config?view=grouped").await;
    assert_eq!(
        response.headers()["accept-patch"],
        "application/vnd.vibeterm.commands+json"
    );
    let media = response.headers()["vibeterm-group-patch"].to_str().unwrap();
    let patch = |data| {
        app.clone().oneshot(
            Request::patch("/api/user-config")
                .header("content-type", media)
                .body(Body::from(serde_json::to_vec(&data).unwrap()))
                .unwrap(),
        )
    };
    let selection = json!({"activePresetGroupId":"b"});
    let disk = r#"{"commands":["external"],"large":12345678901234567890123456,"presetGroups":[{"id":"a","presets":[]},{"id":"b","presets":[{"text":"external","extra":12345678901234567890123456}]}],"activePresetGroupId":"a"}"#;
    std::fs::write(&path, disk).unwrap();
    for _ in 0..2 {
        assert_eq!(patch(selection.clone()).await.unwrap().status(), 200);
        let after = std::fs::read_to_string(&path).unwrap();
        assert_eq!(after.matches("12345678901234567890123456").count(), 3);
        let value: serde_json::Value = serde_json::from_str(&after).unwrap();
        assert_eq!(value["commands"], json!(["external"]));
        assert_eq!(value["activePresetGroupId"], "b");
        assert_eq!(value["presets"], value["presetGroups"][1]["presets"]);
    }
    for groups in [
        json!([{"id":"a","presets":[]}]),
        json!([{"id":"b","presets":[]},{"id":"b","presets":[]}]),
    ] {
        let content = json!({"presetGroups":groups}).to_string();
        std::fs::write(&path, &content).unwrap();
        assert_eq!(patch(selection.clone()).await.unwrap().status(), 409);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), content);
    }

    let groups = json!([null, {"presets":[{"text":"generated"}]}, {"id":"  spaced  ","presets":[1]},
        {"id":"dup","presets":[2]}, {"id":"dup","presets":[3]}]);
    std::fs::write(&path, json!({"presetGroups":groups}).to_string()).unwrap();
    let fetched = send_get(app.clone(), "/api/user-config?view=grouped").await;
    let rev = fetched.headers()["vibeterm-group-revision"]
        .to_str()
        .unwrap();
    for (id, index, presets) in [
        ("group-1", 0, json!([{"text":"generated"}])),
        ("group-2", 0, json!([{"text":"generated"}])),
        ("spaced", 1, json!([1])),
        ("dup", 2, json!([2])),
    ] {
        let request = json!({"activePresetGroupId":id,"groupIndex":index,"groupRevision":rev});
        assert_eq!(patch(request).await.unwrap().status(), 200);
        let value: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(value["activePresetGroupId"], id);
        assert_eq!(value["presets"], presets);
        assert_eq!(value["presetGroups"], groups);
    }
    std::fs::write(&path, disk).unwrap();
    assert_eq!(
        patch(json!({"activePresetGroupId":"spaced","groupIndex":1,"groupRevision":rev}))
            .await
            .unwrap()
            .status(),
        409
    );
    assert_eq!(
        patch(json!({"activePresetGroupId":"b","commands":[]}))
            .await
            .unwrap()
            .status(),
        400
    );
    assert_eq!(std::fs::read_to_string(&path).unwrap(), disk);
}
