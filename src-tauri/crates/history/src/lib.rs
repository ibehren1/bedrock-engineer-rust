//! Chat history — port of `src/main/store/chatSession.ts` (`ChatSessionManager`), which backed
//! `window.chatHistory` in the Electron preload.
//!
//! On-disk format (unchanged, so Electron history loads as-is):
//!
//! - `<userData>/chat-sessions/<sessionId>.json` — one `ChatSession` per file,
//!   `JSON.stringify(session, null, 2)` (two-space indent, no trailing newline).
//! - `<userData>/chat-sessions-meta.json` — an electron-store file (tab indent) with
//!   `{ recentSessions: string[], metadata: { [id]: SessionMetadata }, activeSessionId? }`.
//!
//! Folders (an addition of this fork): the metadata file's `folders` key holds
//! `[{ id, name, createdAt }]`, and a chat in a folder has a top-level `folderId` in its session
//! file, copied into its metadata entry. A missing `folders` key is an empty list (it is not a
//! default, so opening an older file doesn't rewrite it), and a `folderId` naming a folder that
//! no longer exists counts as no folder.
//!
//! Sessions and messages are handled as JSON values rather than typed structs, so fields this
//! port doesn't know about (message metadata, tool state, future additions) and key order survive
//! a read-modify-write untouched.
//!
//! Error behaviour follows the TS: read failures make a session "not found", failed writes and
//! deletes are logged and otherwise ignored, and invalid message indexes are logged no-ops.
//!
//! Data safety beyond the TS:
//!
//! - Files are parsed like `JSON.parse` (lone UTF-16 surrogate escapes are accepted), so a title
//!   with half an emoji doesn't make a session unreadable.
//! - Metadata updates are single read-modify-writes of the current file; when the metadata file
//!   can't be read, nothing is written (see [`meta`]).
//! - Session ids must be plain file names ([`common::json_file::is_safe_file_id`]); any other id
//!   is treated as an unknown session, so it can never address a file outside `chat-sessions/`.

use common::json_file::{is_safe_file_id, parse_lenient};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// A knowledge base the user turned on for a chat, by id. Grants saved before knowledge bases
/// were shared also name the agent that owned it (kept so the knowledge base service can find
/// one whose id changed when it moved).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeBaseGrant {
    pub kb_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
}

/// The agents and knowledge bases a chat may use, kept as the session's `mentionGrants`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MentionGrants {
    #[serde(default)]
    pub agent_ids: Vec<String>,
    #[serde(default)]
    pub knowledge_bases: Vec<KnowledgeBaseGrant>,
}

pub mod meta;
pub use meta::MetaFile;

const CATEGORY: &str = "chat:history";

/// Directory under userData holding one JSON file per session.
pub const SESSIONS_DIR: &str = "chat-sessions";
/// electron-store name (`<userData>/<name>.json`) of the metadata file.
pub const META_FILE: &str = "chat-sessions-meta.json";
/// `updateRecentSessions` keeps this many ids.
pub const MAX_RECENT: usize = 10;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
}

pub type Result<T> = std::result::Result<T, Error>;

/// `Date.now()`.
pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or_default()
}

/// `Chat ${new Date().toLocaleString()}` for the en-US locale (`9/30/2026, 3:04:05 PM`). The
/// renderer passes its own locale's string when it can; this is the fallback.
pub fn default_session_title() -> String {
    format!(
        "Chat {}",
        chrono::Local::now().format("%-m/%-d/%Y, %-I:%M:%S %p")
    )
}

/// What `chat_history_snapshot` returns to hydrate the renderer's synchronous getters.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub active_session_id: Option<String>,
    pub metadata: Vec<Value>,
    /// The chat history's folders, in creation order.
    pub folders: Vec<Value>,
    pub recent: Vec<Value>,
    /// Full sessions for the active session and the recent list. Other sessions are fetched on
    /// demand (see BRIDGE.md).
    pub sessions: Map<String, Value>,
}

/// `ChatSessionManager`.
#[derive(Debug)]
pub struct ChatSessionManager {
    sessions_dir: PathBuf,
    meta: MetaFile,
}

impl ChatSessionManager {
    /// `new ChatSessionManager()` with `store.get('userDataPath')` = `user_data_path`.
    pub fn new(user_data_path: &Path) -> Result<Self> {
        let sessions_dir = user_data_path.join(SESSIONS_DIR);
        fs::create_dir_all(&sessions_dir)?;
        let defaults = json!({ "recentSessions": [], "metadata": {} });
        let meta = MetaFile::open(
            user_data_path.join(META_FILE),
            defaults.as_object().expect("object"),
        )?;
        let manager = Self { sessions_dir, meta };
        manager.initialize_metadata();
        Ok(manager)
    }

    pub fn sessions_dir(&self) -> &Path {
        &self.sessions_dir
    }

    /// On first run (or when the metadata is empty), rebuild it from the session files.
    fn initialize_metadata(&self) {
        match self.meta.try_read() {
            Ok(m)
                if m.get("metadata")
                    .and_then(Value::as_object)
                    .is_some_and(|m| !m.is_empty()) =>
            {
                return
            }
            Ok(_) => {}
            Err(e) => {
                tracing::error!(category = CATEGORY, error = %e, "Error initializing metadata");
                return;
            }
        }
        let entries = match fs::read_dir(&self.sessions_dir) {
            Ok(e) => e,
            Err(e) => {
                tracing::error!(category = CATEGORY, error = %e, "Error initializing metadata");
                return;
            }
        };
        let mut files: Vec<String> = entries
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|f| f.ends_with(".json"))
            .collect();
        files.sort();
        let mut rebuilt = Map::new();
        for file in files {
            // `file.replace('.json', '')` replaces the first occurrence.
            let session_id = file.replacen(".json", "", 1);
            if let Some(session) = self.read_session_file(&session_id) {
                rebuilt.insert(session_id, session_metadata(&session));
            }
        }
        let result = self.meta.update_key("metadata", |current| {
            let mut metadata = as_map(current);
            metadata.extend(rebuilt);
            Value::Object(metadata)
        });
        if let Err(e) = result {
            tracing::error!(category = CATEGORY, error = %e, "Error initializing metadata");
            return;
        }
        tracing::info!(category = CATEGORY, "Metadata initialized successfully");
    }

    /// `<sessions dir>/<id>.json`, or `None` (logged) for an id that isn't a plain file name.
    fn session_file_path(&self, session_id: &str) -> Option<PathBuf> {
        if !is_safe_file_id(session_id) {
            tracing::error!(
                category = CATEGORY,
                session_id,
                "Rejected invalid session id"
            );
            return None;
        }
        Some(self.sessions_dir.join(format!("{session_id}.json")))
    }

    fn read_session_file(&self, session_id: &str) -> Option<Value> {
        let path = self.session_file_path(session_id)?;
        // A file that fails to parse is left where it is (and never written over: every writer
        // reads the session first and gives up when that fails).
        let parsed = fs::read_to_string(&path)
            .map_err(Error::from)
            .and_then(|s| parse_lenient::<Value>(&s).map_err(Error::from));
        match parsed {
            Ok(v) => Some(v),
            Err(e) => {
                tracing::error!(category = CATEGORY, session_id, error = %e, "Error reading session file");
                None
            }
        }
    }

    fn write_session_file(&self, session_id: &str, session: &Value) {
        let Some(path) = self.session_file_path(session_id) else {
            return;
        };
        let result = meta::to_json(session, b"  ").and_then(|b| meta::write_atomic(&path, &b));
        if let Err(e) = result {
            tracing::error!(category = CATEGORY, session_id, error = %e, "Error writing session file");
        }
    }

    fn metadata(&self) -> Map<String, Value> {
        match self.meta.get("metadata") {
            Some(Value::Object(m)) => m,
            _ => Map::new(),
        }
    }

    fn recent_ids(&self) -> Vec<String> {
        match self.meta.get("recentSessions") {
            Some(Value::Array(a)) => a
                .into_iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect(),
            _ => Vec::new(),
        }
    }

    /// One read-modify-write of a metadata key; logged and skipped when the file can't be read.
    fn update_meta(&self, key: &str, f: impl FnOnce(Option<Value>) -> Value) {
        if let Err(e) = self.meta.update_key(key, f) {
            tracing::error!(category = CATEGORY, key, error = %e, "Error writing chat session metadata");
        }
    }

    fn update_metadata(&self, session_id: &str, session: &Value) {
        let entry = session_metadata(session);
        self.update_meta("metadata", |current| {
            let mut m = as_map(current);
            m.insert(session_id.to_string(), entry);
            Value::Object(m)
        });
    }

    fn remove_from_recent(&self, ids: &HashSet<&str>) {
        self.update_meta("recentSessions", |current| {
            let recent: Vec<String> = as_ids(current)
                .into_iter()
                .filter(|id| !ids.contains(id.as_str()))
                .collect();
            json!(recent)
        });
    }

    fn update_recent_sessions(&self, session_id: &str) {
        self.update_meta("recentSessions", |current| {
            let mut updated = vec![session_id.to_string()];
            updated.extend(as_ids(current).into_iter().filter(|id| id != session_id));
            updated.truncate(MAX_RECENT);
            json!(updated)
        });
    }

    /// `createSession(agentId, modelId, systemPrompt?)` → the new session id.
    pub fn create_session(
        &self,
        agent_id: &str,
        model_id: &str,
        system_prompt: Option<&str>,
        title: Option<&str>,
    ) -> String {
        let id = format!("session_{}", now_ms());
        let mut session = Map::new();
        session.insert("id".into(), json!(id));
        session.insert(
            "title".into(),
            json!(title
                .map(str::to_owned)
                .unwrap_or_else(default_session_title)),
        );
        session.insert("createdAt".into(), json!(now_ms()));
        session.insert("updatedAt".into(), json!(now_ms()));
        session.insert("messages".into(), json!([]));
        session.insert("agentId".into(), json!(agent_id));
        session.insert("modelId".into(), json!(model_id));
        if let Some(p) = system_prompt {
            session.insert("systemPrompt".into(), json!(p));
        }
        let session = Value::Object(session);
        self.write_session_file(&id, &session);
        self.update_metadata(&id, &session);
        self.update_recent_sessions(&id);
        id
    }

    /// `addMessage`: append, bump `updatedAt`, move the session to the front of the recent list.
    /// No-op for an unknown session.
    pub fn add_message(&self, session_id: &str, message: Value) {
        let Some(mut session) = self.read_session_file(session_id) else {
            return;
        };
        let Some(messages) = messages_mut(&mut session) else {
            return;
        };
        messages.push(message);
        set_updated_at(&mut session);
        self.write_session_file(session_id, &session);
        self.update_metadata(session_id, &session);
        self.update_recent_sessions(session_id);
    }

    /// `getSession`: the parsed session file, or `None` if it's missing or unreadable.
    pub fn get_session(&self, session_id: &str) -> Option<Value> {
        self.read_session_file(session_id)
    }

    /// `updateSessionTitle` (does not touch `updatedAt` or the recent list).
    pub fn update_session_title(&self, session_id: &str, title: &str) {
        let Some(mut session) = self.read_session_file(session_id) else {
            return;
        };
        if let Some(obj) = session.as_object_mut() {
            obj.insert("title".into(), json!(title));
        }
        self.write_session_file(session_id, &session);
        self.update_metadata(session_id, &session);
    }

    /// Sets the session's top-level `useMemoryItems` flag (whether the chat's system prompt gets
    /// the memory list; a session without the field counts as `true`). Like the title, it doesn't
    /// touch `updatedAt` or the recent list. Unknown sessions are a no-op.
    pub fn set_use_memory_items(&self, session_id: &str, value: bool) {
        let Some(mut session) = self.read_session_file(session_id) else {
            return;
        };
        if let Some(obj) = session.as_object_mut() {
            obj.insert("useMemoryItems".into(), json!(value));
        }
        self.write_session_file(session_id, &session);
    }

    /// Sets the session's top-level `mentionGrants`: the agents and knowledge bases the user
    /// turned on for this chat by @mentioning them (or with the chat's grant buttons). Like the
    /// title, it doesn't touch `updatedAt` or the recent list. Unknown sessions are a no-op.
    pub fn set_mention_grants(&self, session_id: &str, grants: &MentionGrants) {
        let Some(mut session) = self.read_session_file(session_id) else {
            return;
        };
        if let Some(obj) = session.as_object_mut() {
            obj.insert("mentionGrants".into(), json!(grants));
        }
        self.write_session_file(session_id, &session);
    }

    /// Merges `paths` into the session's top-level `touchedFiles` list (project-relative paths
    /// of files this chat wrote): existing entries keep their order, new ones are appended once,
    /// empty strings are dropped. Doesn't touch `updatedAt` or the recent list, and writes
    /// nothing when no path is new. Unknown sessions are a no-op.
    pub fn add_touched_files(&self, session_id: &str, paths: &[String]) {
        let Some(mut session) = self.read_session_file(session_id) else {
            return;
        };
        let Some(obj) = session.as_object_mut() else {
            return;
        };
        let mut list: Vec<String> = match obj.get("touchedFiles") {
            Some(Value::Array(a)) => a
                .iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect(),
            _ => Vec::new(),
        };
        let mut seen: HashSet<String> = list.iter().cloned().collect();
        let before = list.len();
        for p in paths {
            if !p.is_empty() && seen.insert(p.clone()) {
                list.push(p.clone());
            }
        }
        if list.len() == before && obj.contains_key("touchedFiles") {
            return;
        }
        obj.insert("touchedFiles".into(), json!(list));
        self.write_session_file(session_id, &session);
    }

    /// The session's `touchedFiles` (`[]` when missing).
    pub fn touched_files(&self, session_id: &str) -> Vec<String> {
        self.read_session_file(session_id)
            .and_then(|s| s.get("touchedFiles").cloned())
            .and_then(|v| serde_json::from_value(v).ok())
            .unwrap_or_default()
    }

    /// Replace the session's `touchedFiles` (after its files moved). Doesn't touch `updatedAt`.
    /// Unknown sessions are a no-op.
    pub fn set_touched_files(&self, session_id: &str, paths: &[String]) {
        let Some(mut session) = self.read_session_file(session_id) else {
            return;
        };
        let Some(obj) = session.as_object_mut() else {
            return;
        };
        if obj.get("touchedFiles") == Some(&json!(paths)) {
            return;
        }
        obj.insert("touchedFiles".into(), json!(paths));
        self.write_session_file(session_id, &session);
    }

    /// The session's `(createdAt, updatedAt)` from the metadata, in epoch ms.
    pub fn session_times(&self, session_id: &str) -> Option<(f64, f64)> {
        let meta = self.metadata();
        let entry = meta.get(session_id)?;
        let created = entry.get("createdAt")?.as_f64()?;
        let updated = entry
            .get("updatedAt")
            .and_then(Value::as_f64)
            .unwrap_or(created);
        Some((created, updated))
    }

    /// Files listed by the other chats that were active while this one was (their
    /// `[createdAt, updatedAt]` overlaps `[from_ms, until_ms]`). Only those chats can have
    /// written the same files, so the rest of the history (possibly hundreds of large session
    /// files) is not read.
    pub fn touched_files_of_overlapping_sessions(
        &self,
        session_id: &str,
        from_ms: f64,
        until_ms: f64,
    ) -> HashSet<String> {
        let mut out = HashSet::new();
        for (id, entry) in self.metadata() {
            if id == session_id {
                continue;
            }
            let created = entry
                .get("createdAt")
                .and_then(Value::as_f64)
                .unwrap_or(0.0);
            let updated = entry
                .get("updatedAt")
                .and_then(Value::as_f64)
                .unwrap_or(f64::MAX);
            if created <= until_ms && updated >= from_ms {
                out.extend(self.touched_files(&id));
            }
        }
        out
    }

    /// The folders, in display order (`[]` when the key is missing or not a list).
    pub fn folders(&self) -> Vec<Value> {
        match self.meta.get("folders") {
            Some(Value::Array(a)) => a,
            _ => Vec::new(),
        }
    }

    fn folder_exists(&self, folder_id: &str) -> bool {
        self.folders()
            .iter()
            .any(|f| f.get("id").and_then(Value::as_str) == Some(folder_id))
    }

    /// Adds a folder named `name` (trimmed) at the end of the list and returns its id, or `None`
    /// for an empty name or when the metadata file can't be written.
    pub fn create_folder(&self, name: &str) -> Option<String> {
        let name = name.trim();
        if name.is_empty() {
            return None;
        }
        let taken: HashSet<String> = self
            .folders()
            .iter()
            .filter_map(|f| f.get("id").and_then(Value::as_str).map(str::to_owned))
            .collect();
        let mut stamp = now_ms();
        while taken.contains(&format!("folder_{stamp}")) {
            stamp += 1;
        }
        let id = format!("folder_{stamp}");
        let folder = json!({ "id": id, "name": name, "createdAt": now_ms() });
        let result = self.meta.update_key("folders", |current| {
            let mut list = match current {
                Some(Value::Array(a)) => a,
                _ => Vec::new(),
            };
            list.push(folder);
            Value::Array(list)
        });
        match result {
            Ok(()) => Some(id),
            Err(e) => {
                tracing::error!(category = CATEGORY, error = %e, "Error writing chat session metadata");
                None
            }
        }
    }

    /// Renames a folder; an empty name or unknown id is a no-op.
    pub fn rename_folder(&self, folder_id: &str, name: &str) {
        let name = name.trim();
        if name.is_empty() || !self.folder_exists(folder_id) {
            return;
        }
        self.update_meta("folders", |current| {
            let mut list = match current {
                Some(Value::Array(a)) => a,
                _ => Vec::new(),
            };
            for f in &mut list {
                if f.get("id").and_then(Value::as_str) == Some(folder_id) {
                    if let Some(obj) = f.as_object_mut() {
                        obj.insert("name".into(), json!(name));
                    }
                }
            }
            Value::Array(list)
        });
    }

    /// Puts the folders in the order of `folder_ids`. Unknown ids are ignored; folders missing
    /// from `folder_ids` keep their relative order after the listed ones.
    pub fn reorder_folders(&self, folder_ids: &[String]) {
        self.update_meta("folders", |current| {
            let mut rest: Vec<Value> = match current {
                Some(Value::Array(a)) => a,
                _ => Vec::new(),
            };
            let mut list = Vec::with_capacity(rest.len());
            for id in folder_ids {
                if let Some(i) = rest
                    .iter()
                    .position(|f| f.get("id").and_then(Value::as_str) == Some(id.as_str()))
                {
                    list.push(rest.remove(i));
                }
            }
            list.extend(rest);
            Value::Array(list)
        });
    }

    /// Removes a folder. Its chats are kept and move back out of any folder.
    pub fn delete_folder(&self, folder_id: &str) {
        let in_folder: Vec<String> = self
            .metadata()
            .into_iter()
            .filter(|(_, m)| m.get("folderId").and_then(Value::as_str) == Some(folder_id))
            .map(|(id, _)| id)
            .collect();
        self.set_folder_id(&in_folder, None);
        self.update_meta("folders", |current| {
            let list: Vec<Value> = match current {
                Some(Value::Array(a)) => a,
                _ => Vec::new(),
            }
            .into_iter()
            .filter(|f| f.get("id").and_then(Value::as_str) != Some(folder_id))
            .collect();
            Value::Array(list)
        });
    }

    /// Puts chats in `folder_id`, or takes them out of any folder with `None`. Like the title,
    /// this doesn't touch `updatedAt` or the recent list. An unknown folder is a logged no-op;
    /// unknown chats are skipped.
    pub fn move_sessions_to_folder(&self, session_ids: &[String], folder_id: Option<&str>) {
        if let Some(id) = folder_id {
            if !self.folder_exists(id) {
                tracing::error!(category = CATEGORY, folder_id = id, "Unknown chat folder");
                return;
            }
        }
        self.set_folder_id(session_ids, folder_id);
    }

    fn set_folder_id(&self, session_ids: &[String], folder_id: Option<&str>) {
        for session_id in session_ids {
            let Some(mut session) = self.read_session_file(session_id) else {
                continue;
            };
            let Some(obj) = session.as_object_mut() else {
                continue;
            };
            let changed = match folder_id {
                Some(id) => obj.insert("folderId".into(), json!(id)) != Some(json!(id)),
                None => obj.shift_remove("folderId").is_some(),
            };
            if changed {
                self.write_session_file(session_id, &session);
                self.update_metadata(session_id, &session);
            }
        }
    }

    /// `deleteSession`. The metadata entry is only removed when the file could be deleted; the id
    /// is always dropped from the recent list. The active session id is left alone.
    pub fn delete_session(&self, session_id: &str) {
        let Some(path) = self.session_file_path(session_id) else {
            return;
        };
        match fs::remove_file(path) {
            Ok(()) => self.update_meta("metadata", |current| {
                let mut m = as_map(current);
                m.shift_remove(session_id);
                Value::Object(m)
            }),
            Err(e) => {
                tracing::error!(category = CATEGORY, session_id, error = %e, "Error deleting session file");
            }
        }
        self.remove_from_recent(&HashSet::from([session_id]));
    }

    /// `deleteSessions`: bulk delete with one metadata write; clears the active session id if it
    /// was among them.
    pub fn delete_sessions(&self, session_ids: &[String]) {
        if session_ids.is_empty() {
            return;
        }
        let mut seen = HashSet::new();
        let ids: Vec<&String> = session_ids
            .iter()
            .filter(|id| seen.insert(id.as_str()))
            .collect();
        for id in &ids {
            let Some(path) = self.session_file_path(id) else {
                continue;
            };
            if let Err(e) = fs::remove_file(path) {
                tracing::error!(category = CATEGORY, session_id = %id, error = %e, "Error deleting session file");
            }
        }
        self.update_meta("metadata", |current| {
            let mut m = as_map(current);
            for id in &ids {
                m.shift_remove(id.as_str());
            }
            Value::Object(m)
        });
        self.remove_from_recent(&seen);

        if let Some(active) = self.get_active_session_id() {
            if seen.contains(active.as_str()) {
                if let Err(e) = self.meta.delete("activeSessionId") {
                    tracing::error!(category = CATEGORY, error = %e, "Error writing chat session metadata");
                }
            }
        }
    }

    /// `deleteAllSessions`: remove every `*.json` in the sessions directory and reset the metadata.
    pub fn delete_all_sessions(&self) {
        let result = (|| -> Result<()> {
            for entry in fs::read_dir(&self.sessions_dir)? {
                let entry = entry?;
                if entry.file_name().to_string_lossy().ends_with(".json") {
                    fs::remove_file(entry.path())?;
                }
            }
            self.meta.set("metadata", json!({}))?;
            self.meta.set("recentSessions", json!([]))?;
            self.meta.delete("activeSessionId")?;
            Ok(())
        })();
        match result {
            Ok(()) => tracing::info!(
                category = CATEGORY,
                "All sessions have been deleted successfully"
            ),
            Err(e) => {
                tracing::error!(category = CATEGORY, error = %e, "Error deleting all sessions")
            }
        }
    }

    /// `getRecentSessions`: metadata for the recent ids whose file exists and that have messages.
    pub fn get_recent_sessions(&self) -> Vec<Value> {
        let metadata = self.metadata();
        self.recent_ids()
            .iter()
            .filter_map(|id| metadata.get(id))
            .filter(|m| self.meta_file_exists(m) && has_messages(m))
            .cloned()
            .collect()
    }

    /// `getAllSessionMetadata`: sessions whose file exists and that have messages, newest
    /// `updatedAt` first.
    pub fn get_all_session_metadata(&self) -> Vec<Value> {
        let mut list: Vec<Value> = self
            .metadata()
            .into_iter()
            .map(|(_, m)| m)
            .filter(|m| self.meta_file_exists(m) && has_messages(m))
            .collect();
        let updated = |m: &Value| {
            m.get("updatedAt")
                .and_then(Value::as_f64)
                .unwrap_or(f64::NAN)
        };
        list.sort_by(|a, b| {
            updated(b)
                .partial_cmp(&updated(a))
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        list
    }

    fn meta_file_exists(&self, meta: &Value) -> bool {
        meta.get("id")
            .and_then(Value::as_str)
            .filter(|id| is_safe_file_id(id))
            .is_some_and(|id| self.sessions_dir.join(format!("{id}.json")).exists())
    }

    /// `setActiveSession`. electron-store throws on `set(key, undefined)`; `None` clears the key
    /// instead.
    pub fn set_active_session(&self, session_id: Option<&str>) {
        let result = match session_id {
            Some(id) => self.meta.set("activeSessionId", json!(id)),
            None => self.meta.delete("activeSessionId"),
        };
        if let Err(e) = result {
            tracing::error!(category = CATEGORY, error = %e, "Error writing chat session metadata");
        }
    }

    pub fn get_active_session_id(&self) -> Option<String> {
        self.meta
            .get("activeSessionId")
            .and_then(|v| v.as_str().map(str::to_owned))
    }

    /// `updateMessageContent`: replace the message at `message_index` and bump `updatedAt`
    /// (the recent list is not touched).
    pub fn update_message_content(&self, session_id: &str, message_index: i64, updated: Value) {
        self.edit_message(session_id, message_index, |messages, i| {
            messages[i] = updated
        });
    }

    /// `deleteMessage`: remove the message at `message_index` and bump `updatedAt`.
    pub fn delete_message(&self, session_id: &str, message_index: i64) {
        self.edit_message(session_id, message_index, |messages, i| {
            messages.remove(i);
        });
    }

    /// `compactMessages`: mark the messages with an id in `compacted_ids` as compacted
    /// (`metadata.compacted = true`; they stay in the file and the chat, but are no longer sent to
    /// the model) and insert `summary` before the message with id `before_id`, or at the end when
    /// that is `None` or not found. By id rather than index: the renderer's list can hold
    /// messages that were never saved (timeouts, errors).
    pub fn compact_messages(
        &self,
        session_id: &str,
        compacted_ids: &[String],
        summary: Value,
        before_id: Option<&str>,
    ) {
        let Some(mut session) = self.read_session_file(session_id) else {
            return;
        };
        let Some(messages) = messages_mut(&mut session) else {
            return;
        };
        let ids: std::collections::HashSet<&str> =
            compacted_ids.iter().map(String::as_str).collect();
        let id_of = |m: &Value| m.get("id").and_then(Value::as_str).map(str::to_owned);
        for m in messages.iter_mut() {
            if !id_of(m).is_some_and(|id| ids.contains(id.as_str())) {
                continue;
            }
            let Some(obj) = m.as_object_mut() else {
                continue;
            };
            let meta = obj.entry("metadata").or_insert_with(|| json!({}));
            if !meta.is_object() {
                *meta = json!({});
            }
            if let Some(meta) = meta.as_object_mut() {
                meta.insert("compacted".into(), json!(true));
            }
        }
        let at = before_id
            .and_then(|b| messages.iter().position(|m| id_of(m).as_deref() == Some(b)))
            .unwrap_or(messages.len());
        messages.insert(at, summary);
        set_updated_at(&mut session);
        self.write_session_file(session_id, &session);
        self.update_metadata(session_id, &session);
    }

    fn edit_message(
        &self,
        session_id: &str,
        message_index: i64,
        edit: impl FnOnce(&mut Vec<Value>, usize),
    ) {
        let Some(mut session) = self.read_session_file(session_id) else {
            return;
        };
        let Some(messages) = messages_mut(&mut session) else {
            return;
        };
        if message_index < 0 || message_index as usize >= messages.len() {
            tracing::error!(category = CATEGORY, message_index, "Invalid message index");
            return;
        }
        edit(messages, message_index as usize);
        set_updated_at(&mut session);
        self.write_session_file(session_id, &session);
        self.update_metadata(session_id, &session);
    }

    /// Everything the renderer's synchronous getters need at startup.
    pub fn snapshot(&self) -> Snapshot {
        let active_session_id = self.get_active_session_id();
        let metadata = self.get_all_session_metadata();
        let recent = self.get_recent_sessions();
        let mut sessions = Map::new();
        let ids = active_session_id.iter().cloned().chain(
            recent
                .iter()
                .filter_map(|m| m.get("id").and_then(Value::as_str).map(str::to_owned)),
        );
        for id in ids {
            if sessions.contains_key(&id) {
                continue;
            }
            if let Some(s) = self.get_session(&id) {
                sessions.insert(id, s);
            }
        }
        Snapshot {
            active_session_id,
            metadata,
            folders: self.folders(),
            recent,
            sessions,
        }
    }
}

/// `updateMetadata`'s `SessionMetadata` object for a session (absent fields stay absent, the way
/// `JSON.stringify` drops `undefined`).
pub fn session_metadata(session: &Value) -> Value {
    let mut m = Map::new();
    let copy = |m: &mut Map<String, Value>, k: &str| {
        if let Some(v) = session.get(k) {
            m.insert(k.to_string(), v.clone());
        }
    };
    for k in ["id", "title", "createdAt", "updatedAt"] {
        copy(&mut m, k);
    }
    let count = session
        .get("messages")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    m.insert("messageCount".into(), json!(count));
    for k in ["agentId", "modelId", "systemPrompt", "folderId"] {
        copy(&mut m, k);
    }
    Value::Object(m)
}

fn as_map(v: Option<Value>) -> Map<String, Value> {
    match v {
        Some(Value::Object(m)) => m,
        _ => Map::new(),
    }
}

fn as_ids(v: Option<Value>) -> Vec<String> {
    match v {
        Some(Value::Array(a)) => a
            .into_iter()
            .filter_map(|v| v.as_str().map(str::to_owned))
            .collect(),
        _ => Vec::new(),
    }
}

fn has_messages(meta: &Value) -> bool {
    meta.get("messageCount")
        .and_then(Value::as_f64)
        .is_some_and(|n| n > 0.0)
}

fn messages_mut(session: &mut Value) -> Option<&mut Vec<Value>> {
    let obj = session.as_object_mut()?;
    if !obj.get("messages").is_some_and(Value::is_array) {
        tracing::error!(category = CATEGORY, "session file has no messages array");
        return None;
    }
    obj.get_mut("messages").and_then(Value::as_array_mut)
}

fn set_updated_at(session: &mut Value) {
    if let Some(obj) = session.as_object_mut() {
        obj.insert("updatedAt".into(), json!(now_ms()));
    }
}

/// `readChatTitle` (`src/main/lib/chatSessionTitle.ts`): a chat's current title straight from its
/// session file, for naming folders after the chat without going through the renderer.
pub fn read_chat_title(user_data_path: &Path, session_id: &str) -> Option<String> {
    if !is_safe_file_id(session_id) {
        return None;
    }
    let file = user_data_path
        .join(SESSIONS_DIR)
        .join(format!("{session_id}.json"));
    let text = fs::read_to_string(file).ok()?;
    let parsed: Value = parse_lenient(&text).ok()?;
    parsed.get("title")?.as_str().map(str::to_owned)
}

#[cfg(test)]
mod tests;
