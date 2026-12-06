use serde_json::{json, Value};
use std::{path::Path, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{UnixListener, UnixStream},
    process::Command,
    time::timeout,
};

type Peer = BufReader<UnixStream>;

async fn expect_request(peer: &mut Peer, method: &str) {
    let mut line = String::new();
    peer.read_line(&mut line).await.unwrap();
    let request: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(request["method"], method);
}

async fn reply(peer: &mut Peer, data: Value) {
    let mut line = serde_json::to_vec(&data).unwrap();
    line.push(b'\n');
    peer.get_mut().write_all(&line).await.unwrap();
}

async fn subscribe(listener: &UnixListener) -> Peer {
    let mut peer = BufReader::new(listener.accept().await.unwrap().0);
    expect_request(&mut peer, "events.subscribe").await;
    reply(&mut peer, json!({"id":1,"result":{}})).await;
    peer
}

async fn finish_list(control: &mut Peer, version: u32) {
    reply(control, json!({"id":1,"result":{"version":version,"value":{"spaces":[{"id":"s","name":format!("revision-{version}"),"tabs":[]}]}}})).await;
    expect_request(control, "terminal.list").await;
    reply(control, json!({"id":1,"result":{"terminals":[]}})).await;
}

#[tokio::test]
async fn refresh_coalesces_in_flight_events_and_releases_failed_subscriptions() {
    let dir = tempfile::tempdir().unwrap();
    let socket = dir.path().join("core.sock");
    let listener = UnixListener::bind(&socket).unwrap();
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/fake-hc.py");
    let _server = Command::new(env!("CARGO_BIN_EXE_rust-terminal"))
        .args(["--port", "0", "--shell", "sh"])
        .env("HERDR_CORE_BIN", fixture)
        .env("TEST_CORE_RPC_SOCKET", &socket)
        .env("TMUX_TMPDIR", dir.path())
        .env("RUST_TERMINAL_TMUX_SOCKET", "herdr-events-test")
        .current_dir(dir.path())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .unwrap();

    timeout(Duration::from_secs(12), async {
        let mut events = subscribe(&listener).await;
        let mut control = BufReader::new(listener.accept().await.unwrap().0);
        expect_request(&mut control, "doc.get").await;
        let event =
            b"{\"method\":\"event\",\"params\":{\"type\":\"labels\",\"terminal\":\"t1\"}}\n";
        events.get_mut().write_all(&event.repeat(50)).await.unwrap();
        events.get_mut().shutdown().await.unwrap();
        // Keep the first list in flight until all notifications and EOF have
        // been consumed. No timing window determines how many reads can merge.
        let mut byte = [0];
        assert_eq!(
            timeout(Duration::from_secs(4), events.read(&mut byte))
                .await
                .expect("the observer must consume EOF while the first list is blocked")
                .unwrap(),
            0
        );
        finish_list(&mut control, 1).await;
        expect_request(&mut control, "doc.get").await;
        finish_list(&mut control, 2).await;

        // An immediate third read would be redundant. The next subscription
        // must start first, and only its initial refresh should use this peer.
        let mut events = tokio::select! {
            result = control.fill_buf() => panic!("unexpected extra read: {result:?}"),
            events = listener.accept() => BufReader::new(events.unwrap().0),
        };
        expect_request(&mut events, "events.subscribe").await;
        reply(&mut events, json!({"id":1,"result":{}})).await;
        expect_request(&mut control, "doc.get").await;
        reply(
            &mut control,
            json!({"id":1,"error":{"code":-32000,"message":"read failed"}}),
        )
        .await;
        assert_eq!(events.read(&mut byte).await.unwrap(), 0);
    })
    .await
    .expect("subscriber must drain pending events and release its peer on failure");
}
