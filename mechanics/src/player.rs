use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::types::{Number, PlayerID, Rank};

/// Identifies the model that controls an AI player.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub enum ModelSource {
    /// One of the built-in preset weight files, identified by name.
    Preset(String),
    /// A user-uploaded weights file, identified by its upload id.
    Uploaded(String),
    /// Controlled live by an external agent over the game websocket.
    External,
}

impl ModelSource {
    pub fn description(&self) -> String {
        match self {
            ModelSource::Preset(name) => format!("preset model {name}"),
            ModelSource::Uploaded(name) => format!("uploaded model {name}"),
            ModelSource::External => "external websocket agent".to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct Player {
    pub id: PlayerID,
    pub name: String,
    pub level: Rank,
    pub metalevel: usize,
    /// Set when this player is controlled by an AI model rather than a human.
    #[serde(default)]
    pub ai: Option<ModelSource>,
}

impl Player {
    pub fn new(id: PlayerID, name: String) -> Player {
        Player {
            id,
            name,
            level: Rank::Number(Number::Two),
            metalevel: 1,
            ai: None,
        }
    }

    pub fn rank(&self) -> Rank {
        self.level
    }

    pub fn set_rank(&mut self, level: Rank) {
        self.level = level;
    }

    pub fn set_meta_rank(&mut self, metalevel: usize) {
        self.metalevel = metalevel;
    }

    pub fn reset_rank(&mut self) {
        self.level = Rank::Number(Number::Two);
    }

    pub fn advance(&mut self, max_rank: Rank) {
        match self.level.successor() {
            Some(next_level) if self.level != max_rank => {
                self.level = next_level;
            }
            None | Some(_) => {
                self.metalevel += 1;
                self.level = Rank::Number(Number::Two);
            }
        }
    }
}
