mod common;
use serde_json::json;
use std::sync::{Arc, Mutex};

#[tokio::test]
#[serial_test::serial]
async fn sidebar_validates_live_local_panes_including_the_seen_turn() {
    use axum::{body::Body, http::Request};
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    let seen = Arc::new(Mutex::new("2"));
    let observed = seen.clone();
    let hc = common::fake_herdr(move |method, _| match method {
        "doc.get" => json!({"value":{"spaces":[{"id":"sp","tabs":[{"id":"tb","root":{
            "type":"row","children":[{"content":{"terminal":"t1"}},{"content":{"terminal":"remote/t2"}}]
        }}]}]}}),
        "terminal.list" => json!({"terminals":[
            {"address":"t1","state":"live","status":{"state":"idle","app":"codex"},
             "turn":3,"labels":{"herdr.seen":*observed.lock().unwrap()}},
            {"address":"remote/t2","state":"live"}
        ]}),
        _ => panic!("unexpected method {method}"),
    });
    let app = common::test_app();
    let read = |tag: Option<&str>| {
        let mut req = Request::get("/api/herdr/list?view=sidebar");
        if let Some(tag) = tag { req = req.header("if-none-match", tag); }
        app.clone().oneshot(req.body(Body::empty()).unwrap())
    };
    let first = read(None).await.unwrap();
    let tag = first.headers()["etag"].to_str().unwrap().to_owned();
    let body = common::body_json(first).await;
    assert_eq!(body["panes"].as_array().unwrap().len(), 1);
    assert_eq!(body["agents"][0]["agent_status"], "done");
    let same = read(Some(&tag)).await.unwrap();
    assert_eq!(same.status(), 304);
    assert!(same.into_body().collect().await.unwrap().to_bytes().is_empty());
    *seen.lock().unwrap() = "3";
    let changed = read(Some(&tag)).await.unwrap();
    assert_eq!(changed.status(), 200);
    assert_ne!(changed.headers()["etag"], tag);
    let body = common::body_json(changed).await;
    assert_eq!(body["panes"][0]["seen"], "3");
    assert_eq!(body["agents"][0]["agent_status"], "idle");
    assert_eq!(hc.calls.lock().unwrap().iter().filter(|c| c["method"] == "terminal.list").count(), 3);
}

#[tokio::test]
#[serial_test::serial]
async fn local_layout_edits_preserve_entry_order_and_unrelated_document_fields() {
    let doc = Arc::new(Mutex::new(
        json!({"version":7,"value":{"extension":"kept","spaces":[{"id":"sp1","name":"api","tabs":[{"id":"tb1","root":{"content":{"terminal":"t1"}}},{"id":"tb2","root":{"content":{"terminal":"devbox/t1"}}}]}]}}),
    ));
    let current = doc.clone();
    let hc = common::fake_herdr(move |m, p| match m {
        "doc.get" => current.lock().unwrap().clone(),
        "doc.set" => {
            let mut d = current.lock().unwrap();
            assert_eq!(p["version"], d["version"]);
            d["version"] = json!(d["version"].as_u64().unwrap() + 1);
            d["value"] = p["value"].clone();
            json!({"version":d["version"]})
        }
        "terminal.list" => {
            json!({"terminals":[{"address":"t1","state":"live","status":{"state":"idle","app":"codex"},"turn":3,"labels":{"herdr.seen":"2"}},{"address":"devbox/t1","state":"live"}]})
        }
        _ => panic!("unexpected core method {m}"),
    });
    let app = common::test_app();
    let response = common::send_post_json(
        app.clone(),
        "/api/herdr/rename",
        json!({"kind":"tab","id":"tb1","label":" logs "}),
    )
    .await;
    assert_eq!(response.status(), 200);
    let response = common::send_get(app.clone(), "/api/herdr/move?tab=tb1&index=2").await;
    assert_eq!(response.status(), 200);
    let view = common::body_json(common::send_get(app, "/api/herdr/list").await).await;
    assert_eq!(view["tabs"][1]["label"], "logs");
    assert_eq!(view["panes"].as_array().unwrap().len(), 1);
    assert_eq!(view["agents"][0]["agent_status"], "done");
    assert_eq!(doc.lock().unwrap()["value"]["extension"], "kept");
    assert!(hc
        .calls
        .lock()
        .unwrap()
        .iter()
        .all(|call| call["params"].get("on").is_none()));
}

#[tokio::test]
#[serial_test::serial]
async fn mark_only_the_observed_turn_and_reject_remote_targets() {
    let hc = common::fake_herdr(|m, _| match m {
        "terminal.get" => {
            json!({"status":{"app":"codex","state":"idle"},"turn":4,"labels":{"herdr.seen":"2"}})
        }
        "terminal.label" => json!({}),
        _ => panic!("unexpected call"),
    });
    let app = common::test_app();
    for (t, n, code) in [("t1", 3, 204), ("t1", 4, 204), ("box/t1", 4, 400)] {
        assert_eq!(
            common::send_post_json(
                app.clone(),
                "/api/herdr/seen",
                json!({"terminal":t,"turn":n})
            )
            .await
            .status(),
            code
        );
    }
    let calls = hc.calls.lock().unwrap();
    assert_eq!(calls.len(), 3);
    assert_eq!(calls[2]["params"]["labels"]["herdr.seen"], "4");
}

#[tokio::test]
#[serial_test::serial]
async fn list_exposes_split_axes_without_exposing_unavailable_terminals() {
    let _hc = common::fake_herdr(|method, _| match method {
        "doc.get" => json!({"value":{"spaces":[{"id":"sp1","tabs":[{"id":"tab1","root":{
            "type":"row","children":[
                {"content":{"terminal":"t1"},"size":{"weight":2}},
                {"type":"column","children":[
                    {"content":{"terminal":"t2"}},
                    {"content":{"terminal":"remote/t3"}},
                    {"content":{"terminal":"t4"},"hidden":true},
                    {"content":{"terminal":"t5"}}
                ]}
            ]
        }}]}]}}),
        "terminal.list" => json!({"terminals":[
            {"address":"t1","state":"live"}, {"address":"t2","state":"live"},
            {"address":"remote/t3","state":"live"}, {"address":"t4","state":"live"},
            {"address":"t5","state":"exited"}
        ]}),
        _ => panic!("unexpected method {method}"),
    });
    let view = common::body_json(common::send_get(common::test_app(), "/api/herdr/list").await).await;
    assert_eq!(view["panes"].as_array().unwrap().len(), 3);
    assert_eq!(view["tabs"][0]["layout"], json!({
        "axis":"row", "weights":[2.0,1.0], "children":["t1",{"axis":"column","children":["t2",null,null]}]
    }));
}

#[tokio::test]
#[serial_test::serial]
async fn configured_peer_keeps_duplicate_ids_separate_and_routes_actions() {
    let _env = common::EnvGuard::set(&[("HERDR_LOCAL_PEER", "botmux=sherlock")]);
    let hc = common::fake_herdr(|method, params| match method {
        "doc.get" => json!({"version":1,"value":{"spaces":[{"id":"sp","name":"agent-home","tabs":[
            {"id":"tab","root":{"type":"row","children":[{"content":{"terminal":"t1"}},{"content":{"terminal":"t2"}}]}}
        ]}]}}),
        "terminal.list" => json!({"machines":[{"name":"botmux","state":"connected"}],"terminals":[
            {"address":"t1","state":"live"},{"address":"botmux/t1","state":"live"},
            {"address":"botmux/t2","state":"live"},{"address":"other/t1","state":"live"}]}),
        "terminal.read" => json!({"text":params["terminal"]}),
        "doc.set" => {
            assert_eq!(params["on"], "botmux");
            assert_eq!(params["value"]["spaces"][0]["id"], "sp");
            assert_eq!(params["value"]["spaces"][0]["name"], "renamed");
            json!({})
        }
        _ => panic!("unexpected method {method}"),
    });
    let app = common::test_app();
    let snapshot = common::body_json(common::send_get(app.clone(), "/api/herdr/list").await).await;
    assert_eq!(snapshot["workspaces"][1]["machine_label"], "sherlock");
    assert_eq!(snapshot["workspaces"][1]["workspace_id"], "botmux/sp");
    assert_eq!(snapshot["tabs"][1]["tab_id"], "botmux/tab");
    assert_eq!(snapshot["tabs"][1]["layout"]["children"], json!(["botmux/t1","botmux/t2"]));
    assert_eq!(snapshot["panes"][0]["pane_id"], "t1");
    assert_eq!(snapshot["panes"][1]["pane_id"], "botmux/t1");
    let history = common::body_json(common::send_get(app.clone(), "/api/herdr/page-up?pane=botmux/t1").await).await;
    assert_eq!(history["lines"], json!(["botmux/t1"]));
    let rename = common::send_post_json(app.clone(), "/api/herdr/rename",
        json!({"kind":"workspace","id":"botmux/sp","label":"renamed"})).await;
    assert_eq!(rename.status(), 200);
    let count = hc.calls.lock().unwrap().len();
    for id in ["other/t1", "botmux/other/t1", "botmux/sp"] {
        assert_eq!(common::send_get(app.clone(), &format!("/api/herdr/page-up?pane={id}")).await.status(), 400);
    }
    assert_eq!(hc.calls.lock().unwrap().len(), count);
}
