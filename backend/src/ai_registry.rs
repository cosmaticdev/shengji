use std::collections::HashMap;
use std::path::PathBuf;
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
pub struct AiModelsResponse {
    pub presets: Vec<PresetModelInfo>,
}

/// Registry of AI models: built-in presets only. Custom models (uploaded
/// weights, Shengji-Bot networks) are stored exclusively in the host's
/// browser (IndexedDB) and run there; the server only ever sees an opaque
/// model id string in a player's `ai` field and never receives model bytes.
#[derive(Clone)]
pub struct AiModelRegistry {
    presets: Arc<HashMap<String, (String, PresetModel)>>,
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

        AiModelRegistry {
            presets: Arc::new(presets),
        }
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
        AiModelsResponse { presets }
    }
}

pub async fn list_models(
    Extension(registry): Extension<AiModelRegistry>,
) -> Json<AiModelsResponse> {
    Json(registry.list())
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
