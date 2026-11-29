mod common;
use serde_json::json;
#[tokio::test]
#[serial_test::serial]
async fn pages_local_terminal_history_without_attaching_or_sending_input() {
    let hc = common::fake_herdr(|m, p| {
        assert_eq!(m, "terminal.read");
        assert_eq!(p["terminal"], "t1");
        json!({"text":(0..1100).map(|i|i.to_string()).collect::<Vec<_>>().join("\n")})
    });
    let app = common::test_app();
    let first =
        common::body_json(common::send_get(app.clone(), "/api/herdr/page-up?pane=t1").await).await;
    assert_eq!(first["lines"][0], "100");
    assert_eq!(first["cursor"], 1000);
    let older = common::body_json(
        common::send_get(app.clone(), "/api/herdr/page-up?pane=t1&before=1000").await,
    )
    .await;
    assert_eq!(older["lines"][0], "0");
    assert_eq!(older["hasMore"], false);
    let denied = common::send_get(app, "/api/herdr/page-up?pane=other/t1").await;
    assert_eq!(denied.status(), 400);
    assert_eq!(hc.calls.lock().unwrap().len(), 2);
}
