//! AI player types shared with the frontend.
//!
//! Model execution happens in the browser (see `frontend/src/shengjiBot`);
//! the server only stores each player's [`ModelSource`] and relays actions.
//! [`AiWeights`] remains part of the schema for the uploaded-weights
//! validation feature.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use shengji_mechanics::player::ModelSource;

/// Weights parameterizing the heuristic policy. All values are in `0.0..=1.0`.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(default, deny_unknown_fields)]
pub struct AiWeights {
    /// Probability of picking a random legal play instead of the best one.
    pub randomness: f32,
    /// Minimum hand strength (0..1) required before the bot will bid.
    pub bid_threshold: f32,
    /// Scales how many cards the bot bids and how often it bids on a whim.
    pub bid_aggression: f32,
    /// Penalty for playing point cards (5/10/K) when not contesting a trick.
    pub point_avoidance: f32,
    /// Bonus for winning tricks that contain points.
    pub point_greed: f32,
    /// Willingness to spend trump cards (high values use trump liberally).
    pub trump_eagerness: f32,
    /// Bonus for leading grouped cards (pairs, tractors) instead of singles.
    pub pair_preference: f32,
    /// Bonus for attempting multi-unit throws when leading.
    pub throw_eagerness: f32,
}

impl Default for AiWeights {
    fn default() -> Self {
        AiWeights {
            randomness: 0.05,
            bid_threshold: 0.35,
            bid_aggression: 0.5,
            point_avoidance: 0.5,
            point_greed: 0.5,
            trump_eagerness: 0.5,
            pair_preference: 0.5,
            throw_eagerness: 0.2,
        }
    }
}

impl AiWeights {
    /// Validates that all weights are finite and within `0.0..=1.0`.
    pub fn validate(&self) -> Result<(), String> {
        let fields = [
            ("randomness", self.randomness),
            ("bid_threshold", self.bid_threshold),
            ("bid_aggression", self.bid_aggression),
            ("point_avoidance", self.point_avoidance),
            ("point_greed", self.point_greed),
            ("trump_eagerness", self.trump_eagerness),
            ("pair_preference", self.pair_preference),
            ("throw_eagerness", self.throw_eagerness),
        ];
        for (name, value) in fields {
            if !value.is_finite() || !(0.0..=1.0).contains(&value) {
                return Err(format!(
                    "weight {name} must be a finite number in 0.0..=1.0"
                ));
            }
        }
        Ok(())
    }
}

/// Specification for adding an AI player to a lobby.
#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema)]
pub struct AiPlayerSpec {
    /// Requested player name; a unique default is generated when omitted.
    pub name: Option<String>,
    /// The model that should control the player.
    pub model: ModelSource,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_weights_validate() {
        assert!(AiWeights::default().validate().is_ok());
        let mut w = AiWeights::default();
        w.randomness = 1.5;
        assert!(w.validate().is_err());
        let mut w = AiWeights::default();
        w.bid_threshold = -0.1;
        assert!(w.validate().is_err());
    }

    #[test]
    fn test_weights_roundtrip() {
        let w = AiWeights::default();
        let json = serde_json::to_string(&w).unwrap();
        let parsed: AiWeights = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed.randomness, w.randomness);
        // Unknown fields are rejected.
        let bad = json.replace("\"randomness\"", "\"bogus_field\"");
        assert!(serde_json::from_str::<AiWeights>(&bad).is_err());
    }
}
