mod common;

use axum::{
    body::Body,
    http::{Request, StatusCode},
    response::Response,
};
use common::{
    assert_status, body_json, send_get, send_post_bytes, send_post_json, test_app, EnvGuard,
};
use serde_json::{json, Value};
use serial_test::serial;
use tower::ServiceExt;

fn workspace() -> Value {
    json!({
        "version": 1,
        "templates": [{
            "id": "template-1",
            "title": "Release goal",
            "variables": [{"name": "TEST_HINT", "defaultValue": "smoke"}],
            "body": "Run the release checks.",
            "createdAt": "2026-07-21T10:00:00+08:00",
            "updatedAt": "2026-07-21T10:00:00+08:00"
        }],
        "workingCopies": [{
            "id": "copy-1",
            "sourceTemplateId": "template-1",
            "sourceTemplateTitle": "Release goal",
            "title": "Release goal · 2026/7/21 10:00",
            "variables": [{"name": "TEST_HINT", "value": "full"}],
            "body": "Run the release checks.\nInclude the mobile flow.",
            "createdAt": "2026-07-21T10:01:00+08:00",
            "updatedAt": "2026-07-21T10:02:00+08:00"
        }],
        "activeItem": {"kind": "copy", "id": "copy-1"}
    })
}

async fn post_workspace(body: Value, etag: &str) -> Response {
    test_app()
        .oneshot(
            Request::post("/api/goal-workspace")
                .header("content-type", "application/json")
                .header("if-match", etag)
                .body(Body::from(serde_json::to_vec(&body).unwrap()))
                .unwrap(),
        )
        .await
        .unwrap()
}

async fn save_workspace(body: Value) -> Response {
    let response = send_get(test_app(), "/api/goal-workspace").await;
    let etag = response.headers()["etag"].to_str().unwrap().to_string();
    post_workspace(body, &etag).await
}

#[tokio::test]
#[serial]
async fn goal_workspace_round_trips_and_uses_atomic_file() {
    let temp = tempfile::TempDir::new().unwrap();
    let home = temp.path().to_string_lossy().to_string();
    let _env = EnvGuard::set(&[("HOME", home.as_str())]);

    let response = save_workspace(workspace()).await;
    assert_status(&response, StatusCode::OK);

    let response = send_get(test_app(), "/api/goal-workspace").await;
    assert_status(&response, StatusCode::OK);
    assert_eq!(body_json(response).await, workspace());

    let dir = temp.path().join("promptgoal");
    assert!(dir.join("workspace.json").is_file());
    assert!(std::fs::read_dir(dir).unwrap().all(|entry| !entry
        .unwrap()
        .file_name()
        .to_string_lossy()
        .ends_with(".tmp")));
}

#[tokio::test]
#[serial]
async fn goal_refresh_checks_the_disk_revision_before_returning_an_empty_response() {
    use http_body_util::BodyExt;
    let home = tempfile::tempdir().unwrap();
    let _env = EnvGuard::set(&[("HOME", home.path().to_str().unwrap())]);
    let data = workspace();
    let saved = save_workspace(data.clone()).await;
    let tag = saved.headers()["etag"].to_str().unwrap();
    let get = || {
        test_app().oneshot(
            Request::get("/api/goal-workspace")
                .header("accept", "application/vnd.vibeterm.goal-dict+json, application/json")
                .header("if-none-match", format!("W/{tag}"))
                .body(Body::empty())
                .unwrap(),
        )
    };
    let unchanged = get().await.unwrap();
    assert_eq!(unchanged.status(), StatusCode::NOT_MODIFIED);
    assert_eq!(unchanged.headers()["etag"], tag);
    assert_eq!(unchanged.headers()["cache-control"], "no-store");
    assert!(unchanged.into_body().collect().await.unwrap().to_bytes().is_empty());

    let mut changed = data;
    changed["workingCopies"][0]["title"] = json!("edited outside the browser");
    std::fs::write(home.path().join("promptgoal/workspace.json"), serde_json::to_vec(&changed).unwrap()).unwrap();
    let fresh = get().await.unwrap();
    assert_eq!(fresh.status(), StatusCode::OK);
    assert_ne!(fresh.headers()["etag"], tag);
    assert_eq!(body_json(fresh).await, changed);
}

#[tokio::test]
#[serial]
async fn goal_workspace_requires_a_revision_and_preserves_existing_data() {
    let temp = tempfile::TempDir::new().unwrap();
    let home = temp.path().to_string_lossy().to_string();
    let _env = EnvGuard::set(&[("HOME", home.as_str())]);
    assert_status(&save_workspace(workspace()).await, StatusCode::OK);
    let response = send_post_json(test_app(), "/api/goal-workspace", workspace()).await;
    assert_status(&response, StatusCode::PRECONDITION_REQUIRED);
    assert_eq!(
        body_json(response).await["error"],
        "workspace_revision_required"
    );
    let response = send_get(test_app(), "/api/goal-workspace").await;
    assert_eq!(response.headers()["cache-control"], "no-store");
    assert_eq!(body_json(response).await, workspace());
}

#[tokio::test]
#[serial]
async fn concurrent_goal_workspace_saves_allow_only_one_writer_per_revision() {
    let temp = tempfile::TempDir::new().unwrap();
    let home = temp.path().to_string_lossy().to_string();
    let _env = EnvGuard::set(&[("HOME", home.as_str())]);
    assert_status(&save_workspace(workspace()).await, StatusCode::OK);
    let response = send_get(test_app(), "/api/goal-workspace").await;
    let etag = response.headers()["etag"].to_str().unwrap().to_string();
    let mut first = workspace();
    first["templates"][0]["body"] = json!("first editor");
    let mut second = workspace();
    second["templates"][0]["body"] = json!("second editor");
    let (a, b) = tokio::join!(
        post_workspace(first.clone(), &etag),
        post_workspace(second.clone(), &etag),
    );
    let first_won = a.status() == StatusCode::OK;
    assert_eq!(
        a.status(),
        if first_won { StatusCode::OK } else { StatusCode::CONFLICT }
    );
    assert_eq!(
        b.status(),
        if first_won { StatusCode::CONFLICT } else { StatusCode::OK }
    );
    let response = send_get(test_app(), "/api/goal-workspace").await;
    assert_ne!(response.headers()["etag"], etag);
    assert_eq!(body_json(response).await, if first_won { first } else { second });
}

#[tokio::test]
#[serial]
async fn goal_workspace_detects_agent_edits_on_disk_before_an_old_page_saves() {
    let temp = tempfile::TempDir::new().unwrap();
    let home = temp.path().to_string_lossy().to_string();
    let _env = EnvGuard::set(&[("HOME", home.as_str())]);
    assert_status(&save_workspace(workspace()).await, StatusCode::OK);
    let response = send_get(test_app(), "/api/goal-workspace").await;
    let etag = response.headers()["etag"].to_str().unwrap().to_string();
    let path = temp.path().join("promptgoal/workspace.json");
    let mut agent_edit = workspace();
    agent_edit["templates"][0]["body"] = json!("new mother prompt from agent");
    let bytes = serde_json::to_vec_pretty(&agent_edit).unwrap();
    std::fs::write(&path, &bytes).unwrap();
    let mut page_edit = workspace();
    page_edit["workingCopies"][0]["title"] = json!("page draft");
    let response = post_workspace(page_edit, &etag).await;
    assert_status(&response, StatusCode::CONFLICT);
    assert_eq!(body_json(response).await["error"], "workspace_conflict");
    assert_eq!(std::fs::read(path).unwrap(), bytes);
}

#[tokio::test]
#[serial]
async fn goal_workspace_rejects_invalid_json_ids_and_variable_names() {
    let temp = tempfile::TempDir::new().unwrap();
    let home = temp.path().to_string_lossy().to_string();
    let _env = EnvGuard::set(&[("HOME", home.as_str())]);

    let response = send_post_bytes(
        test_app(),
        "/api/goal-workspace",
        "application/json",
        b"{not json".to_vec(),
    )
    .await;
    assert_status(&response, StatusCode::BAD_REQUEST);
    assert_eq!(body_json(response).await["error"], "invalid_json");

    let mut invalid_id = workspace();
    invalid_id["templates"][0]["id"] = json!("../escape");
    let response = save_workspace(invalid_id).await;
    assert_status(&response, StatusCode::BAD_REQUEST);
    assert_eq!(body_json(response).await["error"], "invalid_workspace");

    let mut duplicate_variable = workspace();
    duplicate_variable["templates"][0]["variables"] = json!([
        {"name": "TEST_HINT", "defaultValue": "one"},
        {"name": "test_hint", "defaultValue": "two"}
    ]);
    let response = save_workspace(duplicate_variable).await;
    assert_status(&response, StatusCode::BAD_REQUEST);
    assert_eq!(body_json(response).await["error"], "invalid_workspace");
}

#[tokio::test]
#[serial]
async fn goal_dump_is_copy_scoped_preserves_bytes_and_rejects_empty_text() {
    let temp = tempfile::TempDir::new().unwrap();
    let home = temp.path().to_string_lossy().to_string();
    let _env = EnvGuard::set(&[("HOME", home.as_str())]);
    assert_status(
        &save_workspace(workspace()).await,
        StatusCode::OK,
    );

    let text = "  selected 中文\n\nlast line\n";
    let response = send_post_json(
        test_app(),
        "/api/goal-dump",
        json!({"workingCopyId": "copy-1", "text": text}),
    )
    .await;
    assert_status(&response, StatusCode::OK);
    let path = std::path::PathBuf::from(body_json(response).await["path"].as_str().unwrap());
    assert_eq!(
        path.parent().unwrap(),
        temp.path().join("promptgoal/attachments/copy-1")
    );
    assert_eq!(std::fs::read(path).unwrap(), text.as_bytes());

    let empty = send_post_json(
        test_app(),
        "/api/goal-dump",
        json!({"workingCopyId": "copy-1", "text": ""}),
    )
    .await;
    assert_status(&empty, StatusCode::BAD_REQUEST);
    assert_eq!(body_json(empty).await["error"], "empty_text");

    let unknown = send_post_json(
        test_app(),
        "/api/goal-dump",
        json!({"workingCopyId": "copy-2", "text": "context"}),
    )
    .await;
    assert_status(&unknown, StatusCode::NOT_FOUND);

    let traversal = send_post_json(
        test_app(),
        "/api/goal-dump",
        json!({"workingCopyId": "../copy-1", "text": "context"}),
    )
    .await;
    assert_status(&traversal, StatusCode::BAD_REQUEST);
}

#[tokio::test]
#[serial]
async fn goal_dump_rejects_text_over_fifty_megabytes() {
    let temp = tempfile::TempDir::new().unwrap();
    let home = temp.path().to_string_lossy().to_string();
    let _env = EnvGuard::set(&[("HOME", home.as_str())]);
    assert_status(
        &save_workspace(workspace()).await,
        StatusCode::OK,
    );

    let response = send_post_json(
        test_app(),
        "/api/goal-dump",
        json!({
            "workingCopyId": "copy-1",
            "text": "x".repeat(50 * 1024 * 1024 + 1)
        }),
    )
    .await;
    assert_status(&response, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(body_json(response).await["error"], "body_too_large");
}

#[tokio::test]
#[serial]
async fn first_get_merges_each_goal_group_without_modifying_source() {
    let temp = tempfile::TempDir::new().unwrap();
    let home = temp.path().to_string_lossy().to_string();
    let _env = EnvGuard::set(&[("HOME", home.as_str())]);
    let legacy = r#"{
      "presetGroups": [
      {
        "id": "daily",
        "label": "日常使用",
        "presets": [{"label": "Ignore", "text": "not a goal"}]
      },
      {
        "id": "codex-goal-mobile",
        "label": "Codex Goal｜移动完整",
        "presets": [
          {"label": "01｜总目标", "text": "before\n【变量区】\n\n\nTEST_HINT = fast\n\n\n【执行区】\n\n\ncommon start"},
          {"label": "02｜TEST_HINTS", "text": "P3 测试补充信息\nTEST_HINTS = test library first line\nsecond line"},
          {"label": "02A｜BOE 部署", "text": "boe deploy"},
          {"label": "02B｜PPE 部署", "text": "ppe deploy"},
          {"label": "03A｜BOE 飞书测试", "text": "boe lark test"},
          {"label": "03B｜BOE Nexus 测试", "text": "boe nexus test"},
          {"label": "03C｜非 IM 测试", "text": "non im test"},
          {"label": "03D｜PPE 测试", "text": "ppe test"},
          {"label": "04｜公共完成条件", "text": "【变量区】\nTEST_HINT = ignored duplicate\nOTHER = two\n【执行区】\ncommon finish"},
          {"label": "05A｜BOE 回归", "text": "boe regression"},
          {"label": "05B｜PPE 回归", "text": "ppe regression"},
          {"label": "临时测试提示", "text": "temporary scratch content"}
        ]
      },
      {
        "id": "ccgoal-test",
        "label": "CC Goal｜测试起",
        "presets": [{"label": "01｜完整内容", "text": "another full goal"}]
      }]
    }"#;
    std::fs::write(temp.path().join(".vibeterm.json"), legacy).unwrap();

    let response = send_get(test_app(), "/api/goal-workspace").await;
    assert_status(&response, StatusCode::OK);
    let body = body_json(response).await;
    assert_eq!(body["templates"].as_array().unwrap().len(), 5);
    for template in body["templates"].as_array().unwrap() {
        assert!(!template["body"].as_str().unwrap().contains("\n\n\n"));
    }
    assert_eq!(
        body["templates"][0]["title"],
        "Codex Goal｜移动完整｜BOE 飞书"
    );
    assert_eq!(
        body["templates"][1]["title"],
        "Codex Goal｜移动完整｜BOE Nexus"
    );
    assert_eq!(body["templates"][2]["title"], "Codex Goal｜移动完整｜非 IM");
    assert_eq!(body["templates"][3]["title"], "Codex Goal｜移动完整｜PPE");
    assert_eq!(body["templates"][4]["title"], "CC Goal｜测试起");
    assert_ne!(body["templates"][0]["id"], body["templates"][1]["id"]);
    assert_eq!(body["templates"][0]["variables"][0]["name"], "TEST_HINT");
    assert_eq!(body["templates"][0]["variables"][0]["defaultValue"], "fast");
    assert_eq!(body["templates"][0]["variables"][1]["name"], "OTHER");
    assert_eq!(body["templates"][0]["variables"][2]["name"], "TEST_HINTS");
    assert_eq!(
        body["templates"][0]["variables"][2]["defaultValue"],
        "test library first line\nsecond line"
    );
    let boe_lark = body["templates"][0]["body"].as_str().unwrap();
    assert!(boe_lark.contains("common start"));
    assert!(boe_lark.contains("boe deploy"));
    assert!(boe_lark.contains("boe lark test"));
    assert!(boe_lark.contains("common finish"));
    assert!(boe_lark.contains("boe regression"));
    assert!(!boe_lark.contains("ppe deploy"));
    assert!(!boe_lark.contains("boe nexus test"));
    assert!(!boe_lark.contains("non im test"));
    assert!(!boe_lark.contains("ppe test"));
    assert!(!boe_lark.contains("temporary scratch content"));
    assert!(!boe_lark.contains("P3 测试补充信息"));
    assert!(!boe_lark.contains("test library first line"));
    let boe_nexus = body["templates"][1]["body"].as_str().unwrap();
    assert!(boe_nexus.contains("boe deploy"));
    assert!(boe_nexus.contains("boe nexus test"));
    assert!(boe_nexus.contains("boe regression"));
    assert!(!boe_nexus.contains("boe lark test"));
    let non_im = body["templates"][2]["body"].as_str().unwrap();
    assert!(non_im.contains("boe deploy"));
    assert!(non_im.contains("non im test"));
    assert!(non_im.contains("boe regression"));
    let ppe = body["templates"][3]["body"].as_str().unwrap();
    assert!(ppe.contains("ppe deploy"));
    assert!(ppe.contains("ppe test"));
    assert!(ppe.contains("ppe regression"));
    assert!(!ppe.contains("boe deploy"));
    assert!(!boe_lark.contains("TEST_HINT = fast"));
    assert_eq!(body["templates"][4]["body"], "another full goal");
    assert_eq!(
        std::fs::read_to_string(temp.path().join(".vibeterm.json")).unwrap(),
        legacy
    );
    assert!(temp.path().join("promptgoal/workspace.json").is_file());
}

#[tokio::test]
#[serial]
async fn get_moves_existing_test_hints_into_templates_and_working_copies() {
    let temp = tempfile::TempDir::new().unwrap();
    let home = temp.path().to_string_lossy().to_string();
    let _env = EnvGuard::set(&[("HOME", home.as_str())]);
    let promptgoal = temp.path().join("promptgoal");
    std::fs::create_dir_all(&promptgoal).unwrap();
    let mut saved = workspace();
    saved["templates"][0]["variables"] = json!([]);
    saved["templates"][0]["body"] = json!(
        "before\n\nP3 测试补充信息\nTEST_HINTS = template first\ntemplate second\n\nP3 测试（BOE / 飞书 IM）\nafter"
    );
    saved["workingCopies"][0]["variables"] = json!([]);
    saved["workingCopies"][0]["body"] = json!(
        "before copy\n\nP3 测试补充信息\nTEST_HINTS = pasted content\nwith another line\n\nP3 测试（BOE / 飞书 IM）\nafter copy"
    );
    std::fs::write(
        promptgoal.join("workspace.json"),
        serde_json::to_vec_pretty(&saved).unwrap(),
    )
    .unwrap();

    let response = send_get(test_app(), "/api/goal-workspace").await;
    assert_status(&response, StatusCode::OK);
    let body = body_json(response).await;
    assert_eq!(body["templates"][0]["variables"][0]["name"], "TEST_HINTS");
    assert_eq!(
        body["templates"][0]["variables"][0]["defaultValue"],
        "template first\ntemplate second"
    );
    assert_eq!(
        body["templates"][0]["body"],
        "before\n\nP3 测试（BOE / 飞书 IM）\nafter"
    );
    assert_eq!(
        body["workingCopies"][0]["variables"][0]["name"],
        "TEST_HINTS"
    );
    assert_eq!(
        body["workingCopies"][0]["variables"][0]["value"],
        "pasted content\nwith another line"
    );
    assert_eq!(
        body["workingCopies"][0]["body"],
        "before copy\n\nP3 测试（BOE / 飞书 IM）\nafter copy"
    );

    let persisted: Value =
        serde_json::from_slice(&std::fs::read(promptgoal.join("workspace.json")).unwrap()).unwrap();
    assert_eq!(persisted, body);
}

#[tokio::test]
#[serial]
async fn clean_workspace_is_not_resynced_from_legacy_prompt_library() {
    let temp = tempfile::TempDir::new().unwrap();
    let home = temp.path().to_string_lossy().to_string();
    let _env = EnvGuard::set(&[("HOME", home.as_str())]);
    let saved = workspace();
    assert_status(
        &save_workspace(saved.clone()).await,
        StatusCode::OK,
    );
    std::fs::write(
        temp.path().join(".vibeterm.json"),
        r#"{"presetGroups":[{"id":"new-goal","label":"Legacy Goal","presets":[{"label":"01｜正文","text":"legacy replacement"}]}]}"#,
    )
    .unwrap();

    let response = send_get(test_app(), "/api/goal-workspace").await;
    assert_status(&response, StatusCode::OK);
    assert_eq!(body_json(response).await, saved);
}

#[tokio::test]
#[serial]
async fn get_repairs_old_per_prompt_migration_when_no_working_copies_exist() {
    let temp = tempfile::TempDir::new().unwrap();
    let home = temp.path().to_string_lossy().to_string();
    let _env = EnvGuard::set(&[("HOME", home.as_str())]);
    let promptgoal = temp.path().join("promptgoal");
    std::fs::create_dir_all(&promptgoal).unwrap();
    std::fs::write(
        promptgoal.join("workspace.json"),
        serde_json::to_vec(&json!({
            "version": 1,
            "templates": [
                {
                    "id": "template-migrated-1",
                    "title": "Codex Goal / 01",
                    "variables": [],
                    "body": "old first block",
                    "createdAt": "2026-07-21T00:00:00Z",
                    "updatedAt": "2026-07-21T00:00:00Z"
                },
                {
                    "id": "template-migrated-2",
                    "title": "Codex Goal / 02",
                    "variables": [],
                    "body": "old second block",
                    "createdAt": "2026-07-21T00:00:00Z",
                    "updatedAt": "2026-07-21T00:00:00Z"
                }
            ],
            "workingCopies": [],
            "activeItem": {"kind": "template", "id": "template-migrated-1"}
        }))
        .unwrap(),
    )
    .unwrap();
    std::fs::write(
        temp.path().join(".vibeterm.json"),
        r#"{"presetGroups":[{"id":"codex-goal","label":"Codex Goal","presets":[{"label":"01｜开始","text":"first"},{"label":"02｜结束","text":"second"}]}]}"#,
    )
    .unwrap();

    let response = send_get(test_app(), "/api/goal-workspace").await;
    assert_status(&response, StatusCode::OK);
    let body = body_json(response).await;
    assert_eq!(body["templates"].as_array().unwrap().len(), 1);
    assert_eq!(body["templates"][0]["title"], "Codex Goal");
    assert_eq!(body["templates"][0]["body"], "first\n\nsecond");
    assert!(body["templates"][0]["id"]
        .as_str()
        .unwrap()
        .starts_with("template-goal-"));
}

#[tokio::test]
#[serial]
async fn goal_file_history_round_trips_with_real_dump_and_legacy_workspace() {
    let temp = tempfile::TempDir::new().unwrap();
    let home = temp.path().to_string_lossy().to_string();
    let _env = EnvGuard::set(&[("HOME", home.as_str())]);
    let mut saved = workspace();
    assert_status(
        &save_workspace(saved.clone()).await,
        StatusCode::OK,
    );
    let text = "【变量区】\nTEST_HINT = 原样保留\n\n【执行区】\n第一行\n第二行\n";
    let response = send_post_json(
        test_app(),
        "/api/goal-dump",
        json!({"workingCopyId": "copy-1", "text": text}),
    )
    .await;
    assert_status(&response, StatusCode::OK);
    let payload = body_json(response).await;
    let path = payload["path"].as_str().unwrap();
    assert_eq!(std::fs::read_to_string(path).unwrap(), text);
    saved["workingCopies"][0]["contentRevision"] = json!(3);
    saved["workingCopies"][0]["files"] = json!([
        {"id": "file-1", "path": path, "kind": "goal", "label": "完整 Goal", "createdAt": "2026-09-11T00:00:00Z", "revision": 2},
        {"id": "file-2", "path": path, "kind": "attachment", "label": "测试参考", "createdAt": "2026-09-11T00:01:00Z", "revision": 3}
    ]);
    assert_status(
        &save_workspace(saved.clone()).await,
        StatusCode::OK,
    );
    assert_eq!(
        body_json(send_get(test_app(), "/api/goal-workspace").await).await,
        saved
    );
    let disk: Value = serde_json::from_slice(
        &std::fs::read(temp.path().join("promptgoal/workspace.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(disk, saved);
}

#[tokio::test]
#[serial]
async fn goal_workspace_compresses_large_responses_without_changing_data() {
    use axum::{body::Body, http::Request};
    use http_body_util::BodyExt;
    use std::io::Read;
    use tower::ServiceExt;

    let temp = tempfile::TempDir::new().unwrap();
    let home = temp.path().to_string_lossy().to_string();
    let _env = EnvGuard::set(&[("HOME", home.as_str())]);
    let mut data = workspace();
    data["workingCopies"][0]["body"] = json!("完整 Goal 正文\n".repeat(10000));
    let response = save_workspace(data.clone()).await;
    assert_status(&response, StatusCode::OK);
    let response = test_app().oneshot(Request::builder()
        .uri("/api/goal-workspace")
        .header("accept-encoding", "gzip")
        .body(Body::empty()).unwrap()).await.unwrap();
    assert_status(&response, StatusCode::OK);
    assert_eq!(response.headers()["content-encoding"], "gzip");
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    assert!(bytes.len() < serde_json::to_vec(&data).unwrap().len() / 10);
    let mut decoded = String::new();
    flate2::read::GzDecoder::new(bytes.as_ref()).read_to_string(&mut decoded).unwrap();
    assert_eq!(serde_json::from_str::<Value>(&decoded).unwrap(), data);
}

#[tokio::test]
#[serial]
async fn compressed_workspace_saves_preserve_revision_and_decoded_size_checks() {
    use flate2::{write::GzEncoder, Compression};
    use std::io::Write;

    let home = tempfile::tempdir().unwrap();
    let _env = EnvGuard::set(&[("HOME", home.path().to_str().unwrap())]);
    let response = send_get(test_app(), "/api/goal-workspace").await;
    assert_eq!(response.headers()["accept-encoding"], "gzip, identity");
    let revision = response.headers()["etag"].to_str().unwrap();
    let post = |gzip: Vec<u8>| {
        test_app().oneshot(
            Request::post("/api/goal-workspace")
                .header("content-type", "application/json")
                .header("if-match", revision)
                .header("content-encoding", "gzip")
                .body(Body::from(gzip))
                .unwrap(),
        )
    };
    let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
    encoder
        .write_all(&serde_json::to_vec(&workspace()).unwrap())
        .unwrap();
    let valid = encoder.finish().unwrap();
    assert_eq!(post(valid.clone()).await.unwrap().status(), StatusCode::OK);
    assert_eq!(post(valid).await.unwrap().status(), StatusCode::CONFLICT);
    let mut oversized = GzEncoder::new(Vec::new(), Compression::fast());
    for _ in 0..801 {
        oversized.write_all(&[b' '; 64 * 1024]).unwrap();
    }
    assert_eq!(
        post(oversized.finish().unwrap()).await.unwrap().status(),
        StatusCode::PAYLOAD_TOO_LARGE
    );
    assert_eq!(
        body_json(send_get(test_app(), "/api/goal-workspace").await).await,
        workspace()
    );
}

async fn patch_workspace(body: Value, revision: Option<&str>, content_type: &str) -> Response {
    let mut req = Request::patch("/api/goal-workspace").header("content-type", content_type);
    if let Some(tag) = revision {
        req = req.header("if-match", tag);
    }
    test_app()
        .oneshot(
            req.body(Body::from(serde_json::to_vec(&body).unwrap()))
                .unwrap(),
        )
        .await
        .unwrap()
}

#[tokio::test]
#[serial]
async fn goal_patch_checks_version_then_edits_only_existing_items_and_valid_fields() {
    let dir = tempfile::tempdir().unwrap();
    let _env = EnvGuard::set(&[("HOME", dir.path().to_str().unwrap())]);
    let mut original = workspace();
    original["workingCopies"][0]["files"] = json!([{"id":"file1","path":"/tmp/goal-1","kind":"goal","label":"first","createdAt":"before","revision":1}]);
    assert_status(&save_workspace(original.clone()).await, StatusCode::OK);
    let path = dir.path().join("promptgoal/workspace.json");
    let start = send_get(test_app(), "/api/goal-workspace").await;
    let etag = start.headers()["etag"].to_str().unwrap().to_owned();
    let media = start.headers()["accept-patch"].to_str().unwrap();
    let edit = json!([
        {"op":"template","id":"template-1","fields":{"title":"new title","variables":[{"name":"X","defaultValue":"\n🧪"}],"body":"更新"}},
        {"op":"select","item":{"kind":"template","id":"template-1"}}
    ]);
    let changed = patch_workspace(edit.clone(), Some(&etag), media).await;
    assert_status(&changed, StatusCode::OK);
    let current = changed.headers()["etag"].to_str().unwrap().to_owned();
    assert_ne!(current, etag);
    let disk = std::fs::read(&path).unwrap();
    let value: Value = serde_json::from_slice(&disk).unwrap();
    assert_eq!(value["workingCopies"], original["workingCopies"]);
    assert_eq!(value["templates"][0]["title"], json!("new title"));
    assert_eq!(
        value["templates"][0]["variables"],
        edit[0]["fields"]["variables"]
    );
    assert_eq!(value["activeItem"], edit[1]["item"]);
    assert_eq!(
        patch_workspace(edit.clone(), Some(&etag), media)
            .await
            .status(),
        409
    );
    assert_eq!(
        patch_workspace(edit.clone(), None, media).await.status(),
        428
    );
    assert_eq!(
        patch_workspace(edit.clone(), Some(&current), "application/json")
            .await
            .status(),
        415
    );
    for invalid in [
        json!([{"op":"select","item":{"kind":"copy","id":"absent"}}]),
        json!([{"op":"select"}]),
        json!([{"op":"copy","id":"absent","fields":{"title":"??"}}]),
        json!([{"op":"copy","id":"copy-1","fields":{"variables":{"index":0,"name":"wrong","value":"discard"}}}]),
        json!([{"op":"copy","id":"copy-1","fields":{"files":[]}}]),
        json!([{"op":"copy","id":"copy-1","fields":{"title":null}}]),
        json!([{"op":"copy","id":"copy-1","fields":{"variables":[{"name":"A","value":""},{"name":"a","value":""}]}}]),
        json!([{"op":"template","id":"template-1","fields":{"contentRevision":2}}]),
        json!([{"op":"select","item":null},{"op":"select","item":null}]),
        json!([{"op":"edit","id":"template-1"}]),
    ] {
        assert_eq!(
            patch_workspace(invalid, Some(&current), media)
                .await
                .status(),
            400
        );
    }
    let large = json!([{"op":"copy","id":"copy-1","fields":{"body":"x".repeat(32768)}}]);
    assert_eq!(
        patch_workspace(large, Some(&current), media).await.status(),
        413
    );
    let noop = patch_workspace(json!([]), Some(&current), media).await;
    assert_eq!(noop.headers()["etag"].to_str().unwrap(), current);
    assert_eq!(std::fs::read(&path).unwrap(), disk);
    let single = json!([{"op":"copy","id":"copy-1","fields":{"variables":{"index":0,"name":"TEST_HINT","value":"small edit"}}}]);
    let changed = patch_workspace(single, Some(&current), media).await;
    assert_eq!(changed.status(), 200);
    let current = changed.headers()["etag"].to_str().unwrap().to_owned();
    let disk: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    assert_eq!(
        disk["workingCopies"][0]["variables"][0]["value"],
        "small edit"
    );
    assert_eq!(
        disk["workingCopies"][0]["files"],
        original["workingCopies"][0]["files"]
    );
    let smaller = json!([{"op":"copy","id":"copy-1","fields":{"title":"edited","contentRevision":9,"updatedAt":"new"}}]);
    let (a, b) = tokio::join!(
        patch_workspace(smaller, Some(&current), media),
        post_workspace(original, &current)
    );
    let mut statuses = [a.status().as_u16(), b.status().as_u16()];
    statuses.sort();
    assert_eq!(statuses, [200, 409]);
}

#[tokio::test]
#[serial]
async fn goal_dictionary_is_opt_in_reversible_and_uses_the_same_revision() {
    let dir = tempfile::tempdir().unwrap();
    let _env = EnvGuard::set(&[("HOME", dir.path().to_str().unwrap())]);
    const MEDIA: &str = "application/vnd.vibeterm.goal-dict+json";
    let get = |accept: &str| {
        test_app().oneshot(
            Request::get("/api/goal-workspace")
                .header("accept", accept)
                .body(Body::empty())
                .unwrap(),
        )
    };
    let small = get(MEDIA).await.unwrap();
    assert_eq!(small.headers()["content-type"], "application/json");
    let shared = "中文 / 引号\" 🧪\n".repeat(2200);
    let mut source = workspace();
    source["templates"][0]["body"] = json!(shared);
    source["templates"][0]["variables"][0]["defaultValue"] = json!(shared);
    source["workingCopies"][0]["body"] = json!(shared);
    source["workingCopies"][0]["variables"][0]["value"] = json!(shared);
    source["workingCopies"][0]["contentRevision"] = json!(11);
    assert_eq!(save_workspace(source.clone()).await.status(), 200);
    let full = get("*/*").await.unwrap();
    let tag = full.headers()["etag"].to_str().unwrap().to_owned();
    assert_eq!(full.headers()["content-type"], "application/json");
    assert_eq!(body_json(full).await, source);
    let packed = get(&format!("{MEDIA}, application/json")).await.unwrap();
    assert_eq!(packed.headers()["etag"].to_str().unwrap(), tag);
    assert!(packed.headers()["vary"]
        .to_str()
        .unwrap()
        .to_ascii_lowercase()
        .split(',')
        .any(|s| s.trim() == "accept"));
    assert_eq!(packed.headers()["content-type"], MEDIA);
    let mut wire = body_json(packed).await;
    assert_eq!(wire[0], json!([shared]));
    assert_eq!(wire[1]["workingCopies"][0]["contentRevision"], 11);
    for (group, var_value) in [("templates", "defaultValue"), ("workingCopies", "value")] {
        assert_eq!(wire[1][group][0]["body"], 0);
        assert_eq!(wire[1][group][0]["variables"][0][var_value], 0);
        wire[1][group][0]["body"] = wire[0][0].clone();
        wire[1][group][0]["variables"][0][var_value] = wire[0][0].clone();
    }
    assert_eq!(wire[1], source);
    assert_eq!(
        get(&format!("{MEDIA};q=0, application/json"))
            .await
            .unwrap()
            .headers()["content-type"],
        "application/json"
    );
    let mut unique = workspace();
    unique["templates"][0]["body"] = json!("a".repeat(80000));
    assert_eq!(post_workspace(unique, &tag).await.status(), 200);
    assert_eq!(
        get(MEDIA).await.unwrap().headers()["content-type"],
        "application/json"
    );
}
