//! Optional dictionary representation for large Goal libraries. IDs, timestamps,
//! file records and numeric revisions retain their native JSON types.
use crate::GoalWorkspace;
use serde_json::Value;
use std::collections::HashMap;

pub(super) const MEDIA: &str = "application/vnd.vibeterm.goal-dict+json";
const MAX_FIELDS: usize = 4096;
const MAX_DICTIONARY: usize = 1024;
const MAX_WORKSPACE: usize = 16 * 1024 * 1024;

pub(super) fn encode(workspace: &GoalWorkspace, original_size: usize) -> Option<Vec<u8>> {
    if !(64 * 1024..=MAX_WORKSPACE).contains(&original_size) {
        return None;
    }
    let mut seen: HashMap<&str, Option<usize>> = HashMap::new();
    let mut strings = Vec::new();
    let mut savings = 0;
    // Use borrowed keys, including for values seen only once. Repetitions
    // outside the bounded candidate set remain ordinary strings on the wire.
    fn record<'a>(
        value: &'a str,
        seen: &mut HashMap<&'a str, Option<usize>>,
        strings: &mut Vec<&'a str>,
        savings: &mut usize,
    ) {
        if value.len() < 256 {
            return;
        }
        if let Some(index) = seen.get_mut(value) {
            if index.is_none() {
                if strings.len() == MAX_DICTIONARY {
                    return;
                }
                *index = Some(strings.len());
                strings.push(value);
            }
            *savings += value.len();
        } else if seen.len() < MAX_FIELDS {
            seen.insert(value, None);
        }
    }
    let mut note = |s| record(s, &mut seen, &mut strings, &mut savings);
    for item in &workspace.templates {
        note(item.title.as_str());
        note(item.body.as_str());
        for var in &item.variables {
            note(var.name.as_str());
            note(var.default_value.as_str());
        }
    }
    for item in &workspace.working_copies {
        note(item.title.as_str());
        note(item.body.as_str());
        note(item.source_template_title.as_str());
        for var in &item.variables {
            note(var.name.as_str());
            note(var.value.as_str());
        }
    }
    if savings < original_size / 8 {
        return None;
    }
    let mut encoded = serde_json::to_value(workspace).ok()?;
    let replace = |object: &mut Value, field: &str| {
        if let Some(value) = object.get_mut(field) {
            if let Some(index) = value
                .as_str()
                .filter(|s| s.len() >= 256)
                .and_then(|s| seen.get(s))
                .copied()
                .flatten()
            {
                *value = Value::from(index);
            }
        }
    };
    for collection in ["templates", "workingCopies"] {
        for item in encoded.get_mut(collection)?.as_array_mut()? {
            for field in ["title", "body", "sourceTemplateTitle"] {
                replace(item, field);
            }
            for variable in item.get_mut("variables")?.as_array_mut()? {
                for field in ["name", "defaultValue", "value"] {
                    replace(variable, field);
                }
            }
        }
    }
    let bytes = serde_json::to_vec(&(strings, encoded)).ok()?;
    (bytes.len() < original_size - original_size / 8).then_some(bytes)
}
