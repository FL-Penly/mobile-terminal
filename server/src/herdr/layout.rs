use super::{check_address, local_address, Core, Result, Source};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::Read;

async fn scoped_request(
    core: &Core,
    source: Source<'_>,
    method: &str,
    mut params: Value,
) -> Result<Value> {
    if let Some(machine) = source.machine {
        params["on"] = json!(machine);
    }
    core.request(method, params).await
}

pub async fn document(core: &Core, source: Source<'_>) -> Result<Value> {
    scoped_request(core, source, "doc.get", json!({"name":"herdr-app"})).await
}
fn rows(v: &Value) -> impl Iterator<Item = &Value> {
    v.as_array().into_iter().flatten()
}
fn label<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or("")
}
fn leaves<'a>(n: &'a Value, out: &mut Vec<&'a Value>) {
    if n["content"]["terminal"].is_string() {
        out.push(n)
    }
    for c in rows(&n["children"]) {
        leaves(c, out)
    }
}
/// Keep the split topology, including anonymous slots for unavailable terminals and mods.
fn split_layout(node: &Value, live: &HashMap<&str, &Value>) -> Value {
    if let Some(address) = node["content"]["terminal"].as_str() {
        return live
            .get(address)
            .map_or(Value::Null, |rec| rec["address"].clone());
    }
    let axis = label(node, "type");
    if !matches!(axis, "row" | "column") {
        return Value::Null;
    }
    let visible: Vec<_> = rows(&node["children"])
        .filter(|child| child["hidden"] != true)
        .collect();
    if visible.len() == 1 {
        return split_layout(visible[0], live);
    }
    let children: Vec<_> = visible
        .iter()
        .map(|child| split_layout(child, live))
        .collect();
    let mut split = json!({ "axis": axis, "children": children });
    // Pixel-sized blocks need the desktop viewport. Leave those splits schematic.
    if visible.iter().all(|child| child["size"]["px"].is_null())
        && visible
            .iter()
            .any(|child| child["size"]["weight"].is_number())
    {
        split["weights"] = json!(visible
            .iter()
            .map(|child| {
                child["size"]["weight"]
                    .as_f64()
                    .filter(|w| *w > 0.0)
                    .unwrap_or(1.0)
            })
            .collect::<Vec<_>>());
    }
    split
}
pub fn agent_state(record: &Value) -> &'static str {
    match record["status"]["state"].as_str() {
        None => "unknown",
        Some("working") => "working",
        Some("blocked" | "error") => "blocked",
        raw => match record["labels"]["herdr.seen"]
            .as_str()
            .and_then(|s| s.parse::<u64>().ok())
        {
            Some(seen) if record["turn"].as_u64().unwrap_or(0) > seen => "done",
            None if raw == Some("done") => "done",
            _ => "idle",
        },
    }
}
pub fn pane_record(rec: &Value) -> Value {
    let app = match rec["status"]["app"].as_str() {
        Some("claude-code") => Some("claude"),
        other => other,
    };
    let mut tokens = serde_json::Map::new();
    for key in ["lens_goal", "lens_ctx", "lens_bg"] {
        if let Some(label) = rec["labels"][key].as_str() {
            tokens.insert(key.into(), json!(label));
        }
    }
    json!({"pane_id":rec["address"],"cwd":rec["cwd"],"foreground_cwd":rec["foreground"]["cwd"],"terminal_title_stripped":rec["title"],"agent":app,"agent_status":agent_state(rec),"turn":rec["turn"],"seen":rec["labels"]["herdr.seen"],"tokens":tokens})
}
#[derive(Default)]
pub struct Sidebar {
    workspaces: Vec<Value>,
    tabs: Vec<Value>,
    panes: Vec<Value>,
    agents: Vec<Value>,
}

impl Sidebar {
    pub fn add_source(
        &mut self,
        layout: &Value,
        records: &Value,
        source: Source<'_>,
        machine_label: Option<&str>,
    ) {
        let live: HashMap<_, _> = rows(records)
            .filter(|r| r["state"] == "live")
            .filter_map(|r| Some((source.local_id(r["address"].as_str()?)?, r)))
            .filter(|(a, _)| local_address(a))
            .collect();
        let Self {
            workspaces,
            tabs,
            panes,
            agents,
        } = self;
        for space in rows(&layout["spaces"]) {
            let name = label(space, "name");
            let folder = std::path::Path::new(label(space, "folder"));
            let display = if name.is_empty() {
                folder.file_name().and_then(|s| s.to_str()).unwrap_or("~")
            } else {
                name
            };
            let sid = source.qualify(label(space, "id"));
            let mut workspace = json!({"workspace_id":sid,"label":display,"cwd":space["folder"]});
            if let Some(label) = machine_label {
                workspace["machine"] = json!(source.machine);
                workspace["machine_label"] = json!(label);
            }
            workspaces.push(workspace);
            for (i, tab) in rows(&space["tabs"]).enumerate() {
                let mut nodes = vec![];
                leaves(&tab["root"], &mut nodes);
                let tid = source.qualify(label(tab, "id"));
                let mut entry = json!({"tab_id":tid,"workspace_id":sid,"label":if label(tab,"name").is_empty(){(i+1).to_string()}else{label(tab,"name").to_owned()}});
                let start = panes.len();
                for n in nodes {
                    if let Some(rec) = live.get(label(&n["content"], "terminal")) {
                        let mut pane = pane_record(rec);
                        pane["workspace_id"] = json!(sid);
                        pane["tab_id"] = json!(tid);
                        pane["label"] = n["title"].clone();
                        if !pane["agent"].is_null() {
                            agents.push(pane.clone())
                        }
                        panes.push(pane);
                    }
                }
                if panes.len() - start > 1 && tab["root"]["hidden"] != true {
                    entry["layout"] = split_layout(&tab["root"], &live);
                }
                tabs.push(entry);
            }
        }
    }

    pub fn into_payload(self) -> Value {
        let Self {
            workspaces,
            tabs,
            panes,
            agents,
        } = self;
        json!({"mux":"herdr","workspaces":workspaces,"tabs":tabs,"panes":panes,"agents":agents})
    }
}
fn array(v: &mut Value) -> Result<&mut Vec<Value>> {
    v.as_array_mut().ok_or_else(|| "invalid core layout".into())
}
async fn edit(
    core: &Core,
    source: Source<'_>,
    mut change: impl FnMut(&mut Vec<Value>) -> Result<()>,
) -> Result<()> {
    for _ in 0..6 {
        let d = document(core, source).await?;
        let mut layout = d["value"].clone();
        if layout.is_null() {
            layout = json!({"spaces":[]})
        }
        change(array(&mut layout["spaces"])?)?;
        if layout == d["value"] {
            return Ok(());
        }
        match scoped_request(
            core,
            source,
            "doc.set",
            json!({"name":"herdr-app","version":d["version"],"value":layout}),
        )
        .await
        {
            Ok(_) => return Ok(()),
            Err(s) if s.contains("conflict") || s.contains("version") => continue,
            Err(s) => return Err(s),
        }
    }
    Err("layout changed concurrently; retry the operation".into())
}
fn id(prefix: &str) -> Result<String> {
    let mut buf = [0u8; 16];
    std::fs::File::open("/dev/urandom")
        .and_then(|mut f| f.read_exact(&mut buf))
        .map_err(|e| e.to_string())?;
    Ok(format!("{prefix}{:032x}", u128::from_be_bytes(buf)))
}
pub async fn create(
    core: &Core,
    space: Option<&str>,
    name: &str,
    cwd: Option<&str>,
) -> Result<String> {
    let (source, space) = match space {
        Some(id) => {
            let (source, bare) = core.resolve(id)?;
            (source, Some(bare))
        }
        None => (Source::default(), None),
    };
    let existing = document(core, source).await?;
    let folder = match space {
        Some(s) => {
            let w = rows(&existing["value"]["spaces"])
                .find(|w| w["id"] == s)
                .ok_or("unknown local space")?;
            cwd.unwrap_or(label(w, "folder")).to_owned()
        }
        None => cwd
            .map(str::to_owned)
            .or_else(|| std::env::var("HOME").ok())
            .ok_or("missing home")?,
    };
    let sid = match space {
        Some(s) => s.to_string(),
        None => id("sp")?,
    };
    let tid = id("tb")?;
    let pid = id("p")?;
    let result=scoped_request(core,source,"terminal.run",json!({"keep":true,"no_parent":true,"cwd":folder,"labels":{"herdr.space":sid,"herdr.tab":tid,"herdr.seen":"0"}})).await?;
    let addr = result["address"]
        .as_str()
        .ok_or("core returned no address")?
        .to_owned();
    let local = source
        .local_id(&addr)
        .ok_or("created terminal on unexpected source")?;
    check_address(local)?;
    let saved=edit(core,source,|spaces|{
        let w=if let Some(w)=spaces.iter_mut().find(|w|w["id"]==sid){w}else{
            if space.is_some(){return Err("space closed during create".into())}
            spaces.push(json!({"id":sid,"name":name,"folder":folder,"tabs":[]}));spaces.last_mut().unwrap()
        };
        if space.is_none(){w["name"]=json!(name);w["folder"]=json!(folder);}
        let tabs=array(&mut w["tabs"])?;
        if let Some(t)=tabs.iter_mut().find(|t|t["id"]==tid){if space.is_some(){t["name"]=json!(name);}}
        else{tabs.push(json!({"id":tid,"name":if space.is_some(){name}else{""},"root":{"id":tid,"type":"row","children":[{"id":pid,"type":"block","content":{"terminal":local}}]}}))}
        Ok(())
    }).await;
    if let Err(e) = saved {
        core.request("terminal.kill", json!({"terminal":addr}))
            .await?;
        return Err(e);
    }
    Ok(addr)
}
pub async fn change(
    core: &Core,
    kind: &str,
    target: &str,
    name: Option<&str>,
    index: Option<usize>,
) -> Result<()> {
    let (source, target) = core.resolve(target)?;
    edit(core, source, |spaces| {
        let items = match kind {
            "workspace" => spaces,
            "tab" => spaces
                .iter_mut()
                .filter_map(|w| w["tabs"].as_array_mut())
                .find(|ts| ts.iter().any(|t| t["id"] == target))
                .ok_or("unknown local tab")?,
            _ => return Err("invalid layout kind".into()),
        };
        let i = items
            .iter()
            .position(|v| v["id"] == target)
            .ok_or("unknown local layout id")?;
        if let Some(n) = name {
            items[i]["name"] = json!(n)
        }
        if let Some(n) = index {
            let value = items.remove(i);
            items.insert(n.saturating_sub(usize::from(i < n)).min(items.len()), value)
        }
        Ok(())
    })
    .await
}
fn prune(node: &mut Value, closed: &[String]) -> bool {
    if let Some(address) = node["content"]["terminal"].as_str() {
        return closed.iter().any(|s| s == address);
    }
    let Some(children) = node["children"].as_array_mut() else {
        return false;
    };
    let had_children = !children.is_empty();
    children.retain_mut(|child| !prune(child, closed));
    had_children && children.is_empty()
}
pub async fn close(core: &Core, pane: Option<String>, space: Option<String>) -> Result<()> {
    let (source, id) = core.resolve(
        pane.as_deref()
            .or(space.as_deref())
            .ok_or("missing close target")?,
    )?;
    let doc = document(core, source).await?;
    let mut targets = vec![];
    let mut selected_tabs = vec![];
    match (pane.as_deref(), space.as_deref()) {
        (Some(_), None) => {
            check_address(id)?;
            targets.push(id.to_owned())
        }
        (None, Some(_)) => {
            let row = rows(&doc["value"]["spaces"])
                .find(|w| w["id"] == id)
                .ok_or("unknown local space")?;
            let mut nodes = vec![];
            for tab in rows(&row["tabs"]) {
                selected_tabs.push(tab["id"].clone());
                leaves(&tab["root"], &mut nodes)
            }
            for n in nodes {
                let a = label(&n["content"], "terminal");
                check_address(a)?;
                targets.push(a.to_owned())
            }
        }
        _ => return Err("expected one local terminal or space".into()),
    }
    let mut closed = vec![];
    let mut failure = None;
    for local in targets {
        let address = source.qualify(&local);
        let r = core
            .request("terminal.get", json!({"terminal":address}))
            .await;
        let result = match r {
            Ok(record) if record["state"] == "live" => core
                .request("terminal.kill", json!({"terminal":address}))
                .await
                .map(|_| ()),
            Ok(_) => Ok(()),
            Err(e) if e.contains("not_found") => Ok(()),
            Err(e) => Err(e),
        };
        if let Err(e) = result {
            failure = Some(e);
            break;
        }
        closed.push(local)
    }
    edit(core, source, |spaces| {
        spaces.retain_mut(|w| {
            let closing_space = space.is_some() && w["id"] == id;
            let Some(tabs) = w["tabs"].as_array_mut() else {
                return true;
            };
            let before = tabs.len();
            tabs.retain_mut(|t| {
                if prune(&mut t["root"], &closed) {
                    return false;
                }
                if closing_space && failure.is_none() && selected_tabs.contains(&t["id"]) {
                    let mut remaining = vec![];
                    leaves(&t["root"], &mut remaining);
                    return !remaining.is_empty();
                }
                true
            });
            !tabs.is_empty() || (before == 0 && !closing_space)
        });
        Ok(())
    })
    .await?;
    match failure {
        Some(e) => Err(e),
        None => Ok(()),
    }
}

/// Split the existing core terminal's tab. The desktop may already have
/// adopted the labelled terminal; replace that provisional position on retry.
pub async fn split(core: &Core, target: &str, axis: &str, folder: Option<&str>) -> Result<String> {
    let (source, bare_target) = core.resolve(target)?;
    check_address(bare_target)?;
    let parent = core
        .request("terminal.get", json!({"terminal":target}))
        .await?;
    let space = parent["labels"]["herdr.space"]
        .as_str()
        .ok_or("terminal has no space")?;
    let tab = parent["labels"]["herdr.tab"]
        .as_str()
        .ok_or("terminal has no tab")?;
    let cwd = folder
        .or(parent["foreground"]["cwd"].as_str())
        .or(parent["cwd"].as_str())
        .ok_or("terminal has no folder")?;
    let block_id = id("p")?;
    let wrapper_id = id("n")?;
    let new=scoped_request(core,source,"terminal.run",json!({"cwd":cwd,"keep":true,"no_parent":true,"labels":{"herdr.space":space,"herdr.tab":tab,"herdr.seen":"0"}})).await?;
    let address = new["address"]
        .as_str()
        .ok_or("core returned no address")?
        .to_owned();
    let local = source
        .local_id(&address)
        .ok_or("created terminal on unexpected source")?;
    check_address(local)?;
    let result=edit(core,source,|spaces|{
        let w=spaces.iter_mut().find(|s|s["id"]==space).ok_or("space closed during split")?;
        let t=array(&mut w["tabs"])?.iter_mut().find(|t|t["id"]==tab).ok_or("tab closed during split")?;
        let root=&mut t["root"];
        prune(root,&[local.to_owned()]);
        let leaf=find_leaf(root,bare_target).ok_or("source pane moved during split")?;
        let mut old=leaf.take();
        let size=old.as_object_mut().and_then(|o|o.remove("size"));
        *leaf=json!({"type":axis,"id":wrapper_id,"children":[old,{"type":"block","id":block_id,"content":{"terminal":local}}]});
        if let Some(size)=size{leaf["size"]=size}
        Ok(())
    }).await;
    if let Err(e) = result {
        core.request("terminal.kill", json!({"terminal":address}))
            .await?;
        return Err(e);
    }
    Ok(address)
}
fn find_leaf<'a>(node: &'a mut Value, address: &str) -> Option<&'a mut Value> {
    if node["content"]["terminal"] == address {
        return Some(node);
    }
    node["children"]
        .as_array_mut()?
        .iter_mut()
        .find_map(|c| find_leaf(c, address))
}
