use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

use rand::{Rng, SeedableRng};
use slog::{debug, error, info, o, warn, Logger};

use shengji_core::interactive::InteractiveGame;
use shengji_mechanics::player::ModelSource;
use shengji_mechanics::types::PlayerID;
use shengji_types::GameMessage;
use storage::Storage;

use crate::ai_registry::AiModelRegistry;
use crate::serving_types::VersionedGame;
use crate::utils::execute_operation;

/// Websocket id used for server-initiated (AI) actions. Real websocket ids
/// start at 1, so 0 never collides with a connected client.
const SYSTEM_WS_ID: usize = 0;
/// How often the driver scans rooms for AI moves.
const TICK_MS: u64 = 400;
/// Maximum number of AI actions applied per room per tick.
const MAX_ACTIONS_PER_TICK: usize = 16;

struct RoomMemory {
    /// Last seen state version and when it was first seen, for stability
    /// gating of slow actions.
    version: u64,
    since: Instant,
    /// Actions that failed for the current version, to avoid hot loops.
    failed: HashSet<String>,
}

/// Runs the AI driver loop forever: scans all rooms, and whenever it is an AI
/// player's turn, computes and applies an action on their behalf.
pub async fn run_driver<S: Storage<VersionedGame, E>, E: std::fmt::Debug + Send>(
    storage: S,
    registry: AiModelRegistry,
    logger: Logger,
) {
    let mut memory: HashMap<Vec<u8>, RoomMemory> = HashMap::new();
    let mut rng = rand::rngs::StdRng::from_entropy();
    info!(logger, "AI driver started");
    loop {
        tokio::time::sleep(Duration::from_millis(TICK_MS)).await;
        let keys = match storage.clone().get_all_keys().await {
            Ok(keys) => keys,
            Err(e) => {
                error!(logger, "Failed to list rooms"; "error" => format!("{e:?}"));
                continue;
            }
        };
        for key in &keys {
            if let Err(e) =
                process_room(&storage, &registry, &logger, key, &mut memory, &mut rng).await
            {
                debug!(logger, "AI driver room processing failed"; "error" => format!("{e:?}"));
            }
        }
        memory.retain(|k, _| keys.contains(k));
    }
}

async fn process_room<S: Storage<VersionedGame, E>, E: std::fmt::Debug + Send>(
    storage: &S,
    registry: &AiModelRegistry,
    logger: &Logger,
    key: &[u8],
    memory: &mut HashMap<Vec<u8>, RoomMemory>,
    rng: &mut impl Rng,
) -> Result<(), anyhow::Error> {
    let room_name = String::from_utf8_lossy(key).to_string();
    let vg = storage
        .clone()
        .get(key.to_vec())
        .await
        .map_err(|e| anyhow::anyhow!("storage get failed: {e:?}"))?;

    let ai_players: Vec<(PlayerID, ModelSource)> = vg
        .game
        .propagated()
        .players()
        .iter()
        .filter_map(|p| p.ai.clone().map(|m| (p.id, m)))
        .collect();
    if ai_players.is_empty() {
        return Ok(());
    }

    let now = Instant::now();
    let mem = memory.entry(key.to_vec()).or_insert_with(|| RoomMemory {
        version: vg.monotonic_id,
        since: now,
        failed: HashSet::new(),
    });
    if mem.version != vg.monotonic_id {
        mem.version = vg.monotonic_id;
        mem.since = now;
        mem.failed.clear();
    }

    for _ in 0..MAX_ACTIONS_PER_TICK {
        // Reload state each iteration: earlier actions in this tick may have
        // changed whose turn it is.
        let vg = storage
            .clone()
            .get(key.to_vec())
            .await
            .map_err(|e| anyhow::anyhow!("storage get failed: {e:?}"))?;
        let mem = memory.entry(key.to_vec()).or_insert_with(|| RoomMemory {
            version: vg.monotonic_id,
            since: now,
            failed: HashSet::new(),
        });
        if mem.version != vg.monotonic_id {
            mem.version = vg.monotonic_id;
            mem.since = Instant::now();
            mem.failed.clear();
        }
        let stable_ms = Instant::now().duration_since(mem.since).as_millis() as u64;

        let ai_players: Vec<(PlayerID, ModelSource)> = vg
            .game
            .propagated()
            .players()
            .iter()
            .filter_map(|p| p.ai.clone().map(|m| (p.id, m)))
            .collect();

        let mut decisions: Vec<(PlayerID, shengji_core::interactive::Action)> = vec![];
        for (pid, model) in &ai_players {
            let weights = match registry.resolve(model) {
                Some(w) => w,
                // Custom models (uploaded weights, browser networks) run in
                // the host's browser; external agents connect over the
                // websocket. The server only executes built-in presets.
                None => continue,
            };
            if let Some(action) =
                shengji_core::ai::choose_action(&vg.game, *pid, &weights, rng, stable_ms)
            {
                decisions.push((*pid, action));
            }
        }

        let mut applied = false;
        for (pid, action) in decisions {
            let tag = format!("{action:?}");
            let tag = if tag.len() > 200 {
                tag.chars().take(200).collect::<String>()
            } else {
                tag
            };
            if memory
                .get(key)
                .map(|m| m.failed.contains(&tag))
                .unwrap_or(false)
            {
                continue;
            }
            let logger = logger.new(o!("room" => room_name.clone(), "player_id" => pid.0));
            let action_for_closure = action.clone();
            let closure_logger = logger.clone();
            let ok = execute_operation(
                SYSTEM_WS_ID,
                &room_name,
                storage.clone(),
                move |g: &mut InteractiveGame, _, _| {
                    Ok(g.interact(action_for_closure, pid, &closure_logger)?
                        .into_iter()
                        .map(|(data, message)| GameMessage::Broadcast { data, message })
                        .collect())
                },
                "apply AI action",
            )
            .await;
            if ok {
                debug!(logger, "Applied AI action"; "action" => &tag);
                applied = true;
                break;
            } else {
                warn!(logger, "AI action failed"; "action" => &tag);
                if let Some(m) = memory.get_mut(key) {
                    m.failed.insert(tag);
                }
            }
        }
        if !applied {
            break;
        }
    }

    Ok(())
}
