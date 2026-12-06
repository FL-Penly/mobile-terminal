//! Herdr 2, local machine only. hc connect owns socket discovery and upgrades.
use serde_json::{json, Value};
use std::{process::Stdio, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, ChildStdout, Command},
    sync::Mutex,
};

pub mod layout;
pub type Result<T> = std::result::Result<T, String>;
fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}
pub fn local_address(v: &str) -> bool {
    v.strip_prefix('t').is_some_and(|s| {
        !s.is_empty()
            && s.bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
    })
}
pub fn check_address(v: &str) -> Result<()> {
    if local_address(v) {
        Ok(())
    } else {
        Err("expected a local core terminal address".into())
    }
}
struct Connection {
    child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
}
impl Connection {
    async fn start() -> Result<Self> {
        tokio::task::spawn_blocking(Self::launch).await.map_err(err)?
    }
    fn launch() -> Result<Self> {
        let launch = |bin: std::ffi::OsString| {
            Command::new(bin)
                .arg("connect")
                .kill_on_drop(true)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
        };
        let mut child = match std::env::var_os("HERDR_CORE_BIN") {
            Some(bin) => launch(bin),
            None => launch("hc".into()).or_else(|e| {
                if e.kind() != std::io::ErrorKind::NotFound {
                    return Err(e);
                }
                let home = std::env::var_os("HOME").ok_or(e)?;
                launch(
                    std::path::PathBuf::from(home)
                        .join(".local/bin/hc")
                        .into_os_string(),
                )
            }),
        }
        .map_err(err)?;
        Ok(Self {
            input: child.stdin.take().unwrap(),
            output: BufReader::new(child.stdout.take().unwrap()),
            child,
        })
    }
    async fn line(&mut self, method: &str, params: Value) -> Result<Value> {
        let mut data = json!({"jsonrpc":"2.0","id":1,"method":method,"params":params}).to_string();
        data.push('\n');
        self.input.write_all(data.as_bytes()).await.map_err(err)?;
        let mut line = String::new();
        self.output.read_line(&mut line).await.map_err(err)?;
        response(line.as_bytes())
    }
}
fn response(line: &[u8]) -> Result<Value> {
    let mut v: Value = serde_json::from_slice(line).map_err(err)?;
    if let Some(e) = v.get("error") {
        return Err(e.to_string());
    }
    if v["id"] != 1 || v.get("result").is_none() {
        return Err("unexpected core RPC reply".into());
    }
    Ok(v["result"].take())
}
/// Each connection has one outstanding RPC. Large history reads have their own
/// serial connection so a slow copy request does not queue unrelated controls.
#[derive(Clone, Default)]
pub struct Core {
    control: Arc<Mutex<Option<Connection>>>,
    history: Arc<Mutex<Option<Connection>>>,
}
impl Core {
    pub async fn request(&self, method: &str, params: Value) -> Result<Value> {
        if let Some(t) = params.get("terminal") {
            check_address(t.as_str().unwrap_or(""))?
        }
        if params.get("on").is_some() {
            return Err("remote machines are not served".into());
        }
        tokio::time::timeout(Duration::from_secs(10), async {
            let connection = if method == "terminal.read" {
                &self.history
            } else {
                &self.control
            };
            let mut slot = connection.lock().await;
            // Taking the connection also makes cancellation safe: a late reply
            // can never be mistaken for the next request's response.
            let mut connection = match slot.take() {
                Some(c) => c,
                None => Connection::start().await?,
            };
            let reply = connection.line(method, params).await?;
            *slot = Some(connection);
            Ok(reply)
        })
        .await
        .map_err(err)?
    }
    pub async fn list(&self) -> Result<Value> {
        let doc = layout::document(self).await?;
        let records = self.request("terminal.list", json!({})).await?;
        Ok(layout::snapshot(&doc["value"], &records["terminals"]))
    }
}

pub struct EventSubscription {
    connection: Connection,
}
impl EventSubscription {
    pub async fn connect() -> Result<Self> {
        let mut connection = Connection::start().await?;
        connection.line("events.subscribe", json!({})).await?;
        Ok(Self { connection })
    }
    pub async fn changed(&mut self) -> Result<()> {
        loop {
            let mut line = String::new();
            if self
                .connection
                .output
                .read_line(&mut line)
                .await
                .map_err(err)?
                == 0
            {
                return Err("core subscription closed".into());
            }
            let v: Value = serde_json::from_str(&line).map_err(err)?;
            let event = &v["params"];
            if v["method"] != "event" || event["type"] == "heartbeat" {
                continue;
            }
            if event["terminal"]
                .as_str()
                .is_some_and(|a| !local_address(a))
            {
                continue;
            }
            return Ok(());
        }
    }
}

pub enum TerminalEvent {
    Frame { bytes: bytes::Bytes },
    Closed(String),
}
struct Frame {
    channel: u32,
    kind: u8,
    data: Vec<u8>,
}
async fn read_frame(out: &mut BufReader<ChildStdout>) -> Result<Frame> {
    let channel = out.read_u32_le().await.map_err(err)?;
    let kind = out.read_u8().await.map_err(err)?;
    let len = out.read_u32_le().await.map_err(err)? as usize;
    if len > 16 * 1024 * 1024 {
        return Err("oversized core frame".into());
    }
    let mut data = vec![0; len];
    out.read_exact(&mut data).await.map_err(err)?;
    Ok(Frame {
        channel,
        kind,
        data,
    })
}
async fn write_frame(input: &mut ChildStdin, channel: u32, kind: u8, data: &[u8]) -> Result<()> {
    let mut frame = Vec::with_capacity(9 + data.len());
    frame.extend(channel.to_le_bytes());
    frame.push(kind);
    frame.extend((data.len() as u32).to_le_bytes());
    frame.extend(data);
    input.write_all(&frame).await.map_err(err)
}
#[derive(Clone)]
pub struct TerminalWriter {
    channel: u32,
    input: Arc<Mutex<ChildStdin>>,
}
impl TerminalWriter {
    async fn frame(&self, kind: u8, data: &[u8]) -> Result<()> {
        write_frame(&mut *self.input.lock().await, self.channel, kind, data).await
    }
    pub async fn send_input(&self, data: &[u8]) -> Result<()> {
        self.frame(0, data).await
    }
    pub async fn resize(&self, cols: u16, rows: u16) -> Result<()> {
        let mut size = cols.max(1).to_le_bytes().to_vec();
        size.extend(rows.max(1).to_le_bytes());
        self.frame(3, &size).await
    }
    pub async fn release(&self) -> Result<()> {
        self.frame(2, &[]).await
    }
}
pub struct TerminalReader {
    output: BufReader<ChildStdout>,
    writer: TerminalWriter,
}
impl TerminalReader {
    pub async fn next_event(&mut self) -> Result<TerminalEvent> {
        loop {
            let f = read_frame(&mut self.output).await?;
            if f.channel != self.writer.channel {
                continue;
            }
            match f.kind {
                0 => {
                    self.writer
                        .frame(1, &(f.data.len() as u32).to_le_bytes())
                        .await?;
                    return Ok(TerminalEvent::Frame {
                        bytes: f.data.into(),
                    });
                }
                2 => return Ok(TerminalEvent::Closed("terminal stream ended".into())),
                _ => {}
            }
        }
    }
}
pub struct TerminalController(Child, TerminalReader, TerminalWriter);
impl TerminalController {
    pub async fn spawn(address: &str, cols: u16, rows: u16) -> Result<Self> {
        check_address(address)?;
        let mut c = Connection::start().await?;
        c.line("hello", json!({"framed":true})).await?;
        let rpc = json!({"jsonrpc":"2.0","id":1,"method":"terminal.attach","params":{"terminal":address,"cols":cols.max(1),"rows":rows.max(1),"history":2000}});
        write_frame(&mut c.input, 0, 0, rpc.to_string().as_bytes()).await?;
        let f = read_frame(&mut c.output).await?;
        if f.channel != 0 {
            return Err("unexpected attach reply".into());
        }
        let result = response(&f.data)?;
        let channel = result["channel"].as_u64().ok_or("missing attach channel")? as u32;
        let writer = TerminalWriter {
            channel,
            input: Arc::new(Mutex::new(c.input)),
        };
        writer.frame(1, &(1024u32 * 1024).to_le_bytes()).await?;
        Ok(Self(
            c.child,
            TerminalReader {
                output: c.output,
                writer: writer.clone(),
            },
            writer,
        ))
    }
    pub fn split(self) -> (Child, TerminalReader, TerminalWriter) {
        (self.0, self.1, self.2)
    }
}
