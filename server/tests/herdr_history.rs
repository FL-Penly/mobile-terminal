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

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
#[serial_test::serial]
async fn blocked_history_does_not_queue_a_layout_read() {
    use std::{
        sync::{mpsc, Arc, Mutex},
        time::Duration,
    };
    let started = Arc::new(tokio::sync::Notify::new());
    let notify = started.clone();
    let (release, waiting) = mpsc::channel();
    let waiting = Mutex::new(waiting);
    let _hc = common::fake_herdr(move |method, _| match method {
        "terminal.read" => {
            tokio::task::block_in_place(|| {
                notify.notify_one();
                waiting
                    .lock()
                    .unwrap()
                    .recv_timeout(Duration::from_secs(8))
                    .unwrap();
            });
            json!({"text":"history"})
        }
        "doc.get" => json!({"version":1,"value":{"spaces":[]}}),
        "terminal.list" => json!({"terminals":[]}),
        other => panic!("unexpected method {other}"),
    });
    let app = common::test_app();
    let history = tokio::spawn(common::send_get(app.clone(), "/api/herdr/page-up?pane=t1"));
    tokio::time::timeout(Duration::from_secs(4), started.notified())
        .await
        .unwrap();
    let list = tokio::time::timeout(
        Duration::from_secs(3),
        common::send_get(app, "/api/herdr/list"),
    )
    .await;
    release.send(()).unwrap();
    assert_eq!(list.unwrap().status(), 200);
    assert_eq!(
        common::body_json(history.await.unwrap()).await["lines"],
        json!(["history"])
    );
}
