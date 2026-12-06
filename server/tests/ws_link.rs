mod common;

use futures_util::{SinkExt, StreamExt};
use rust_terminal::{build_router, AppState};
use serde_json::{json, Value};
use serial_test::serial;

use std::{path::PathBuf, time::Duration};

use tokio::{net::TcpStream, task::JoinHandle};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{client::IntoClientRequest, Message},
    MaybeTlsStream, WebSocketStream,
};

// ─── Real HTTP upgrade harness ─────────────────────────────────────────────

type Client = WebSocketStream<MaybeTlsStream<TcpStream>>;

struct Server {
    url: String,
    task: JoinHandle<()>,
    _env: common::EnvGuard,
}

impl Server {
    async fn start(extra_env: &[(&'static str, &str)]) -> Self {
        let fixture =
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/fake-hc.py");
        let mut env = vec![("HERDR_CORE_BIN", fixture.to_str().unwrap())];
        env.extend_from_slice(extra_env);
        let guard = common::EnvGuard::set(&env);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!(
            "ws://{}/ws?mux=herdr&pane=t1",
            listener.local_addr().unwrap()
        );
        let task = tokio::spawn(async move {
            axum::serve(
                listener,
                build_router(AppState::new("zsh", PathBuf::from("/nonexistent"))),
            )
            .await
            .unwrap();
        });
        Self {
            url,
            task,
            _env: guard,
        }
    }

    async fn connect(&self, features: Option<&[&str]>) -> Client {
        let (mut client, _) = connect_async(&self.url).await.unwrap();
        let mut init = json!({"AuthToken":"", "columns":80, "rows":24});
        if let Some(features) = features {
            init["features"] = json!(features);
        }
        client
            .send(Message::Binary(init.to_string().into_bytes().into()))
            .await
            .unwrap();
        client
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn receive(client: &mut Client) -> Message {
    tokio::time::timeout(Duration::from_secs(6), client.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap()
}

fn control(message: Message) -> Value {
    let Message::Binary(data) = message else {
        panic!("expected binary control");
    };
    assert_eq!(data[0], b'4');
    serde_json::from_slice(&data[1..]).unwrap()
}

#[tokio::test]
#[serial]
async fn finished_and_unknown_panes_send_a_permanent_close() {
    for kind in ["finished", "not_found"] {
        let server = Server::start(&[("TEST_ATTACH_ERROR", kind)]).await;
        let features = if kind == "finished" { Some(&["heartbeat"][..]) } else { None };
        let mut client = server.connect(features).await;
        if features.is_some() {
            assert_eq!(control(receive(&mut client).await)["type"], "hello");
            assert_eq!(control(receive(&mut client).await), json!({
                "type": "closed", "reason": "Herdr terminal is no longer available", "retry": false
            }));
        }
        let Message::Close(Some(frame)) = receive(&mut client).await else {
            panic!("expected a close without a terminal output frame");
        };
        assert_eq!(u16::from(frame.code), 4404);
        assert_eq!(frame.reason, "Herdr terminal is no longer available");
    }
}

#[tokio::test]
#[serial]
async fn upgrade_works_with_accept_encoding_gzip() {
    let server = Server::start(&[]).await;
    let mut request = server.url.clone().into_client_request().unwrap();
    request
        .headers_mut()
        .insert("accept-encoding", "gzip".parse().unwrap());
    let (mut client, response) = connect_async(request).await.unwrap();
    assert_eq!(response.status(), 101);
    client.close(None).await.unwrap();
}

#[tokio::test]
#[serial]
async fn legacy_client_gets_no_hello_and_raw_output() {
    let server = Server::start(&[]).await;
    let mut client = server.connect(None).await;
    assert_eq!(receive(&mut client).await.into_data(), &b"0FULL-1"[..]);
    client
        .send(Message::Binary(b"0x".to_vec().into()))
        .await
        .unwrap();
    assert_eq!(receive(&mut client).await.into_data(), &b"0ECHO:x"[..]);
    assert!(tokio::time::timeout(Duration::from_secs(6), client.next())
        .await
        .is_err());
    client.close(None).await.unwrap();
}

#[tokio::test]
#[serial]
async fn modern_client_gets_hello_before_output() {
    let server = Server::start(&[]).await;
    let mut client = server
        .connect(Some(&["heartbeat", "deflate", "flow", "unknown"]))
        .await;
    assert_eq!(
        control(receive(&mut client).await),
        json!({"type":"hello","features":["heartbeat","deflate"]})
    );
    assert!(matches!(receive(&mut client).await, Message::Binary(_)));
    client.close(None).await.unwrap();
}

#[tokio::test]
#[serial]
async fn heartbeat_arrives_within_interval() {
    let server = Server::start(&[]).await;
    let mut client = server.connect(Some(&["heartbeat"])).await;
    assert_eq!(control(receive(&mut client).await)["type"], "hello");
    assert_eq!(receive(&mut client).await.into_data(), &b"0FULL-1"[..]);
    assert_eq!(
        control(receive(&mut client).await),
        json!({"type":"heartbeat"})
    );
    client.close(None).await.unwrap();
}

#[tokio::test]
#[serial]
async fn modern_client_receives_deflated_output() {
    let server = Server::start(&[]).await;
    let mut client = server.connect(Some(&["deflate"])).await;
    assert_eq!(control(receive(&mut client).await)["type"], "hello");
    let mut decoder = flate2::Decompress::new(false);
    for expected in ["FULL-1", "ECHO:x"] {
        if expected.starts_with("ECHO") {
            client
                .send(Message::Binary(b"0x".to_vec().into()))
                .await
                .unwrap();
        }
        let frame = receive(&mut client).await.into_data();
        assert_eq!(frame[0], b'5');
        let mut decoded = [0; 64];
        let before = decoder.total_out();
        decoder
            .decompress(&frame[1..], &mut decoded, flate2::FlushDecompress::Sync)
            .unwrap();
        assert_eq!(
            &decoded[..(decoder.total_out() - before) as usize],
            expected.as_bytes()
        );
    }
    client.close(None).await.unwrap();
}

#[tokio::test]
#[serial]
async fn silent_herdr_client_is_reclaimed_after_ten_minutes() {
    let server = Server::start(&[]).await;
    let mut client = server.connect(None).await;
    assert_eq!(receive(&mut client).await.into_data(), &b"0FULL-1"[..]);
    // Keep virtual time from auto-advancing while the real socket becomes readable.
    let (clock_guard, clock_wait) = std::sync::mpsc::channel::<()>();
    let clock_task = tokio::task::spawn_blocking(move || clock_wait.recv());
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(599)).await;
    assert!(matches!(
        client.next().await.unwrap().unwrap(),
        Message::Ping(_)
    ));
    // Do not read/write again before the deadline: that would flush an automatic Pong.
    tokio::time::advance(Duration::from_secs(2)).await;
    tokio::task::yield_now().await;
    tokio::time::resume();
    let closed = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            match client.next().await {
                None | Some(Err(_)) | Some(Ok(Message::Close(_))) => break,
                _ => {}
            }
        }
    })
    .await;
    drop(clock_guard);
    let _ = clock_task.await;
    assert!(closed.is_ok(), "silent herdr connection was not reclaimed");
}

#[tokio::test]
#[serial]
async fn measured_herdr_upgrade_starts_without_a_second_init_message() {
    let server = Server::start(&[]).await;
    let mut request = format!("{}&size=52x46", server.url).into_client_request().unwrap();
    request.headers_mut().insert("sec-websocket-protocol", "tty.herdr.v1, tty".parse().unwrap());
    let (mut client, response) = connect_async(request).await.unwrap();
    assert_eq!(response.headers()["sec-websocket-protocol"], "tty.herdr.v1");
    assert!(control(receive(&mut client).await)["features"].as_array().unwrap().contains(&json!("attach-cache")));
    assert_eq!(receive(&mut client).await.into_data()[0], b'5');
    client.close(None).await.unwrap();
}

#[tokio::test]
#[serial]
async fn resume_negotiates_only_for_a_known_decoded_prefix() {
    let server = Server::start(&[]).await;
    let mut initial = server.connect(Some(&["attach-cache", "attach-resume"])).await;
    let hello = control(receive(&mut initial).await);
    let token = hello["resume"].as_str().unwrap();
    assert_eq!(token.len(), 32);
    assert_eq!(receive(&mut initial).await.into_data(), &b"0FULL-1"[..]);
    let mut input = vec![b'0'];
    input.extend(vec![b'x'; 4096]);
    initial.send(Message::Binary(input.into())).await.unwrap();
    assert_eq!(receive(&mut initial).await.into_data()[0], b'7');
    initial.close(None).await.unwrap();

    for (size, count, hit) in [("80x24", 1, true), ("80x24", 128, false), ("81x24", 1, false)] {
        let offer = format!("tty.herdr.resume.{token}.{count}");
        let mut request = format!("{}&size={size}", server.url).into_client_request().unwrap();
        request.headers_mut().insert("sec-websocket-protocol", format!("{offer}, tty").parse().unwrap());
        let (mut ws, response) = connect_async(request).await.unwrap();
        if hit {
            assert_eq!(response.headers()["sec-websocket-protocol"], offer);
            let hello = control(receive(&mut ws).await);
            assert_ne!(hello["resume"].as_str().unwrap(), token);
            assert_eq!(receive(&mut ws).await.into_data()[0], b'5');
        } else {
            assert_eq!(response.headers()["sec-websocket-protocol"], "tty");
            ws.send(Message::Text(r#"{"columns":80,"rows":24,"features":["rtt"]}"#.into())).await.unwrap();
            assert_eq!(control(receive(&mut ws).await)["features"], json!(["rtt"]));
            assert_eq!(receive(&mut ws).await.into_data(), &b"0FULL-1"[..]);
        }
        ws.close(None).await.unwrap();
    }
}

#[tokio::test]
#[serial]
async fn measured_pty_upgrade_negotiates_only_pty_features() {
    let server = Server::start(&[]).await;
    let url = server.url.split('?').next().unwrap();
    for (size, protocol) in [("52x46", "tty.pty.v1"), ("0x46", "tty"), ("65536x2", "tty")] {
        let mut request = format!("{url}?size={size}").into_client_request().unwrap();
        request.headers_mut().insert("sec-websocket-protocol", "tty.pty.v1, tty".parse().unwrap());
        let (mut client, response) = connect_async(request).await.unwrap();
        assert_eq!(response.headers()["sec-websocket-protocol"], protocol);
        if protocol == "tty" {
            // Legacy initialization still owns both the feature set and size.
            client.send(Message::Text(r#"{"columns":80,"rows":24,"features":["rtt"]}"#.into())).await.unwrap();
            assert_eq!(control(receive(&mut client).await)["features"], json!(["rtt"]));
        } else {
            assert_eq!(control(receive(&mut client).await)["features"], json!(["deflate", "rtt"]));
        }
        client.close(None).await.unwrap();
    }
}
