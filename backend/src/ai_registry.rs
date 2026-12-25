use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use axum::{Extension, Json};
use serde::{Deserialize, Serialize};
use slog::{error, info, Logger};

use shengji_core::ai::AiWeights;
use shengji_mechanics::player::ModelSource;

/// A built-in preset model loaded from a weights file.
#[derive(Debug, Clone)]
pub struct PresetModel {
    pub description: String,
    pub weights: AiWeights,
}

/// A user-uploaded model.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UploadedModel {
    pub name: String,
    pub weights: AiWeights,
}

/// On-disk format of a preset weights file.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct PresetFile {
    name: String,
    #[serde(default)]
    description: String,
    weights: AiWeights,
}

#[derive(Debug, Serialize)]
pub struct PresetModelInfo {
    pub id: String,
    pub name: String,
    pub description: String,
    pub weights: AiWeights,
}

#[derive(Debug, Serialize)]
pub struct UploadedModelInfo {
    pub id: String,
    pub name: String,
}

/// A user-uploaded Shengji-Bot network (.npz), stored for browser execution.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BrowserModel {
    pub name: String,
}

#[derive(Debug, Serialize)]
pub struct AiModelsResponse {
    pub presets: Vec<PresetModelInfo>,
    pub uploaded: Vec<UploadedModelInfo>,
    pub browser: Vec<UploadedModelInfo>,
}

#[derive(Debug, Deserialize)]
pub struct UploadWeightsRequest {
    pub name: String,
    pub weights: AiWeights,
}

#[derive(Debug, Serialize)]
pub struct UploadWeightsResponse {
    pub id: String,
    pub name: String,
}

/// Registry of AI models: built-in presets plus user-uploaded weights.
#[derive(Clone)]
pub struct AiModelRegistry {
    logger: Logger,
    presets: Arc<HashMap<String, (String, PresetModel)>>,
    uploaded: Arc<std::sync::Mutex<HashMap<String, UploadedModel>>>,
    browser: Arc<std::sync::Mutex<HashMap<String, BrowserModel>>>,
    upload_dir: PathBuf,
    next_upload_id: Arc<AtomicUsize>,
}

const EMBEDDED_PRESETS: &[(&str, &str)] = &[
    ("random", include_str!("../ai_weights/random.json")),
    ("cautious", include_str!("../ai_weights/cautious.json")),
    ("aggressive", include_str!("../ai_weights/aggressive.json")),
    (
        "trump_hoarder",
        include_str!("../ai_weights/trump_hoarder.json"),
    ),
    (
        "point_hunter",
        include_str!("../ai_weights/point_hunter.json"),
    ),
];

impl AiModelRegistry {
    pub fn load(logger: Logger) -> Self {
        let mut presets: HashMap<String, (String, PresetModel)> = HashMap::new();

        // Load presets from a directory when available so users can tweak
        // weights without recompiling; fall back to the embedded copies.
        let dir = std::env::var("AI_WEIGHTS_DIR")
            .ok()
            .map(PathBuf::from)
            .or_else(|| {
                let local = PathBuf::from("ai_weights");
                if local.is_dir() {
                    Some(local)
                } else {
                    let parent = PathBuf::from("../backend/ai_weights");
                    if parent.is_dir() {
                        Some(parent)
                    } else {
                        None
                    }
                }
            });

        let mut loaded_from_dir = false;
        if let Some(dir) = dir {
            if let Ok(entries) = std::fs::read_dir(&dir) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    if path.extension().map(|e| e == "json").unwrap_or(false) {
                        match std::fs::read_to_string(&path)
                            .ok()
                            .and_then(|contents| serde_json::from_str::<PresetFile>(&contents).ok())
                        {
                            Some(preset) => {
                                if let Err(e) = preset.weights.validate() {
                                    error!(logger, "Invalid AI weights file, skipping"; "path" => format!("{:?}", path), "error" => e);
                                    continue;
                                }
                                let id = path
                                    .file_stem()
                                    .map(|s| s.to_string_lossy().to_string())
                                    .unwrap_or_else(|| preset.name.clone());
                                info!(logger, "Loaded AI preset"; "id" => &id, "name" => &preset.name);
                                presets.insert(
                                    id,
                                    (
                                        preset.name,
                                        PresetModel {
                                            description: preset.description,
                                            weights: preset.weights,
                                        },
                                    ),
                                );
                                loaded_from_dir = true;
                            }
                            None => {
                                error!(logger, "Failed to parse AI weights file, skipping"; "path" => format!("{:?}", path));
                            }
                        }
                    }
                }
            }
        }

        if !loaded_from_dir {
            for (id, contents) in EMBEDDED_PRESETS {
                match serde_json::from_str::<PresetFile>(contents) {
                    Ok(preset) => {
                        presets.insert(
                            id.to_string(),
                            (
                                preset.name,
                                PresetModel {
                                    description: preset.description,
                                    weights: preset.weights,
                                },
                            ),
                        );
                    }
                    Err(e) => {
                        error!(logger, "Failed to parse embedded AI preset"; "id" => *id, "error" => format!("{e:?}"));
                    }
                }
            }
        }

        let upload_dir = std::env::var("AI_UPLOAD_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| PathBuf::from("ai_uploads"));

        let registry = AiModelRegistry {
            logger: logger.clone(),
            presets: Arc::new(presets),
            uploaded: Arc::new(std::sync::Mutex::new(HashMap::new())),
            browser: Arc::new(std::sync::Mutex::new(HashMap::new())),
            upload_dir,
            next_upload_id: Arc::new(AtomicUsize::new(1)),
        };

        // Reload previously uploaded weights from disk, if any.
        if let Ok(entries) = std::fs::read_dir(&registry.upload_dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.extension().map(|e| e == "json").unwrap_or(false) {
                    let id = path
                        .file_stem()
                        .map(|s| s.to_string_lossy().to_string())
                        .unwrap_or_default();
                    if let Some(model) = std::fs::read_to_string(&path)
                        .ok()
                        .and_then(|c| serde_json::from_str::<UploadedModel>(&c).ok())
                    {
                        if model.weights.validate().is_ok() {
                            info!(logger, "Reloaded uploaded AI model"; "id" => &id);
                            registry.uploaded.lock().unwrap().insert(id, model);
                        }
                    }
                } else if path.extension().map(|e| e == "npz").unwrap_or(false) {
                    // Browser models: the .npz holds the weights, a sidecar
                    // .json holds the display name.
                    let id = path
                        .file_stem()
                        .map(|s| s.to_string_lossy().to_string())
                        .unwrap_or_default();
                    let sidecar = path.with_extension("npz.json");
                    let name = std::fs::read_to_string(&sidecar)
                        .ok()
                        .and_then(|c| serde_json::from_str::<BrowserModel>(&c).ok())
                        .map(|m| m.name)
                        .unwrap_or_else(|| id.clone());
                    info!(logger, "Reloaded browser AI model"; "id" => &id);
                    registry
                        .browser
                        .lock()
                        .unwrap()
                        .insert(id, BrowserModel { name });
                }
            }
        }

        registry
    }

    /// Resolves a model source to weights for SERVER execution. Only built-in
    /// presets run on the server; every custom model (uploaded weights,
    /// browser networks) and external agents return None and are driven from
    /// the host's browser or over the websocket.
    pub fn resolve(&self, model: &ModelSource) -> Option<AiWeights> {
        match model {
            ModelSource::Preset(id) => self.presets.get(id).map(|(_, m)| m.weights.clone()),
            ModelSource::Uploaded(_) | ModelSource::External | ModelSource::Browser(_) => None,
        }
    }

    pub fn list(&self) -> AiModelsResponse {
        let mut presets: Vec<PresetModelInfo> = self
            .presets
            .iter()
            .map(|(id, (name, m))| PresetModelInfo {
                id: id.clone(),
                name: name.clone(),
                description: m.description.clone(),
                weights: m.weights.clone(),
            })
            .collect();
        presets.sort_by(|a, b| a.id.cmp(&b.id));
        let uploaded = self
            .uploaded
            .lock()
            .unwrap()
            .iter()
            .map(|(id, m)| UploadedModelInfo {
                id: id.clone(),
                name: m.name.clone(),
            })
            .collect();
        let browser = self
            .browser
            .lock()
            .unwrap()
            .iter()
            .map(|(id, m)| UploadedModelInfo {
                id: id.clone(),
                name: m.name.clone(),
            })
            .collect();
        AiModelsResponse {
            presets,
            uploaded,
            browser,
        }
    }

    pub async fn add_upload(
        &self,
        name: String,
        weights: AiWeights,
    ) -> Result<UploadWeightsResponse, String> {
        weights.validate()?;
        let name = name.chars().take(64).collect::<String>();
        if name.is_empty() {
            return Err("name must not be empty".to_string());
        }
        let id = format!(
            "u{}-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0),
            self.next_upload_id.fetch_add(1, Ordering::Relaxed)
        );
        let model = UploadedModel {
            name: name.clone(),
            weights,
        };
        if let Err(e) = std::fs::create_dir_all(&self.upload_dir) {
            error!(self.logger, "Failed to create upload dir"; "error" => format!("{e:?}"));
        }
        let path = self.upload_dir.join(format!("{id}.json"));
        match std::fs::write(
            &path,
            serde_json::to_vec(&model).map_err(|e| e.to_string())?,
        ) {
            Ok(()) => info!(self.logger, "Stored uploaded AI model"; "id" => &id),
            Err(e) => {
                error!(self.logger, "Failed to persist uploaded AI model"; "error" => format!("{e:?}"));
            }
        }
        self.uploaded.lock().unwrap().insert(id.clone(), model);
        Ok(UploadWeightsResponse { id, name })
    }

    /// Stores an uploaded Shengji-Bot network (.npz) for BROWSER execution.
    /// The server never runs these weights; it only persists and serves the
    /// file so the host's browser can load it.
    pub async fn add_browser_upload(
        &self,
        name: String,
        bytes: Vec<u8>,
    ) -> Result<UploadWeightsResponse, String> {
        if bytes.is_empty() {
            return Err("empty model file".to_string());
        }
        if bytes.len() > 64 * 1024 * 1024 {
            return Err("model file too large (64 MiB limit)".to_string());
        }
        let name = name.chars().take(64).collect::<String>();
        if name.is_empty() {
            return Err("name must not be empty".to_string());
        }
        let id = format!(
            "b{}-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0),
            self.next_upload_id.fetch_add(1, Ordering::Relaxed)
        );
        if let Err(e) = std::fs::create_dir_all(&self.upload_dir) {
            error!(self.logger, "Failed to create upload dir"; "error" => format!("{e:?}"));
        }
        let path = self.upload_dir.join(format!("{id}.npz"));
        if let Err(e) = std::fs::write(&path, &bytes) {
            error!(self.logger, "Failed to persist browser model"; "error" => format!("{e:?}"));
            return Err(format!("failed to store model: {e}"));
        }
        let sidecar = self.upload_dir.join(format!("{id}.npz.json"));
        let meta = BrowserModel { name: name.clone() };
        if let Ok(contents) = serde_json::to_vec(&meta) {
            let _ = std::fs::write(&sidecar, contents);
        }
        info!(self.logger, "Stored browser AI model"; "id" => &id, "bytes" => bytes.len());
        self.browser.lock().unwrap().insert(id.clone(), meta);
        Ok(UploadWeightsResponse { id, name })
    }

    /// Reads back a stored browser model file for the host's browser.
    pub fn get_browser_upload(&self, id: &str) -> Option<Vec<u8>> {
        if !self.browser.lock().unwrap().contains_key(id) {
            return None;
        }
        // Reject path traversal: ids are generated, but validate anyway.
        if id.contains('/') || id.contains('\\') || id.contains("..") {
            return None;
        }
        let path = self.upload_dir.join(format!("{id}.npz"));
        std::fs::read(&path).ok()
    }

    /// Reads back a stored uploaded weights file for browser execution.
    pub fn get_uploaded_weights(&self, id: &str) -> Option<UploadedModel> {
        self.uploaded.lock().unwrap().get(id).cloned()
    }
}

pub async fn list_models(
    Extension(registry): Extension<AiModelRegistry>,
) -> Json<AiModelsResponse> {
    Json(registry.list())
}

pub async fn upload_weights(
    Extension(registry): Extension<AiModelRegistry>,
    Json(request): Json<UploadWeightsRequest>,
) -> Result<Json<UploadWeightsResponse>, (axum::http::StatusCode, String)> {
    match registry.add_upload(request.name, request.weights).await {
        Ok(resp) => Ok(Json(resp)),
        Err(e) => Err((axum::http::StatusCode::BAD_REQUEST, e)),
    }
}

#[derive(Debug, Deserialize)]
pub struct UploadNpzQuery {
    pub name: String,
}

/// Accepts an uploaded Shengji-Bot .npz network for browser execution.
pub async fn upload_npz(
    Extension(registry): Extension<AiModelRegistry>,
    axum::extract::Query(query): axum::extract::Query<UploadNpzQuery>,
    body: axum::body::Bytes,
) -> Result<Json<UploadWeightsResponse>, (axum::http::StatusCode, String)> {
    match registry
        .add_browser_upload(query.name, body.to_vec())
        .await
    {
        Ok(resp) => Ok(Json(resp)),
        Err(e) => Err((axum::http::StatusCode::BAD_REQUEST, e)),
    }
}

/// Serves a stored .npz network back to the host's browser.
pub async fn get_npz(
    Extension(registry): Extension<AiModelRegistry>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<axum::response::Response, (axum::http::StatusCode, String)> {
    use axum::response::IntoResponse;
    match registry.get_browser_upload(&id) {
        Some(bytes) => Ok((
            [(axum::http::header::CONTENT_TYPE, "application/octet-stream")],
            bytes,
        )
            .into_response()),
        None => Err((axum::http::StatusCode::NOT_FOUND, "no such model".to_string())),
    }
}

/// Serves a stored uploaded weights file back to the host's browser, which
/// executes it locally (custom models never run on the server).
pub async fn get_weights(
    Extension(registry): Extension<AiModelRegistry>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<Json<UploadedModel>, (axum::http::StatusCode, String)> {
    match registry.get_uploaded_weights(&id) {
        Some(model) => Ok(Json(model)),
        None => Err((axum::http::StatusCode::NOT_FOUND, "no such model".to_string())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_embedded_presets_parse_and_validate() {
        for (id, contents) in EMBEDDED_PRESETS {
            let preset: PresetFile = serde_json::from_str(contents)
                .unwrap_or_else(|e| panic!("preset {} failed to parse: {:?}", id, e));
            preset
                .weights
                .validate()
                .unwrap_or_else(|e| panic!("preset {} invalid: {}", id, e));
            assert!(!preset.name.is_empty());
        }
        assert_eq!(EMBEDDED_PRESETS.len(), 5);
    }
}
