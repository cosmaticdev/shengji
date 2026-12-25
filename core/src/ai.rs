//! Heuristic AI player policy engine.
//!
//! The policy is parameterized by [`AiWeights`], so different "models" can be
//! defined purely by weight files. The backend resolves a player's
//! [`ModelSource`] to weights and calls [`choose_action`] whenever the room
//! state changes; the returned [`Action`] is applied like any human action.

use std::collections::HashMap;

use rand::Rng;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use shengji_mechanics::bidding::Bid;
use shengji_mechanics::hands::Hands;
use shengji_mechanics::player::{ModelSource, Player};
use shengji_mechanics::trick::{Trick, TrickFormat};
use shengji_mechanics::types::{Card, EffectiveSuit, Number, PlayerID, Rank, Trump, FULL_DECK};

use crate::game_state::draw_phase::DrawPhase;
use crate::game_state::exchange_phase::ExchangePhase;
use crate::game_state::play_phase::PlayPhase;
use crate::game_state::GameState;
use crate::interactive::Action;
use crate::settings::{
    FriendSelection, FriendSelectionPolicy, GameMode, GameStartPolicy, PropagatedState,
};

/// How long the room state must be unchanged before "slow" actions fire, so
/// human players get a chance to react (bid, over-bid, start the next game).
pub const SLOW_ACTION_STABLE_MS: u64 = 2000;
/// How long the state must be unchanged before a bot force-bids to break a
/// deadlock where nobody wants to bid.
pub const FORCE_BID_STABLE_MS: u64 = 6000;
/// How long the state must be unchanged before an all-AI lobby automatically
/// starts (or restarts) a game.
pub const AUTO_START_STABLE_MS: u64 = 3000;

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

/// Computes the action an AI player should take right now, if any.
///
/// `stable_ms` is how long the room state has been unchanged; "slow" actions
/// (advancing phases, starting games) only fire once the state has been stable
/// for a while so humans can react.
pub fn choose_action(
    state: &GameState,
    id: PlayerID,
    weights: &AiWeights,
    rng: &mut impl Rng,
    stable_ms: u64,
) -> Option<Action> {
    match state {
        GameState::Initialize(p) => choose_initialize(p.propagated(), id, stable_ms),
        GameState::Draw(p) => choose_draw(p, id, weights, rng, stable_ms),
        GameState::Exchange(p) => choose_exchange(p, id, rng, stable_ms),
        GameState::Play(p) => choose_play(p, id, weights, rng, stable_ms),
    }
}

fn first_ai_player(propagated: &PropagatedState) -> Option<PlayerID> {
    propagated
        .players()
        .iter()
        .find(|p| p.ai.is_some())
        .map(|p| p.id)
}

fn all_players_are_ai(propagated: &PropagatedState) -> bool {
    !propagated.players().is_empty() && propagated.players().iter().all(|p| p.ai.is_some())
}

fn choose_initialize(propagated: &PropagatedState, id: PlayerID, stable_ms: u64) -> Option<Action> {
    // Only auto-start when every player is an AI; otherwise wait for a human.
    if !all_players_are_ai(propagated) || propagated.players().len() < 4 {
        return None;
    }
    if stable_ms < AUTO_START_STABLE_MS {
        return None;
    }
    let actor = if propagated.game_start_policy == GameStartPolicy::AllowLandlordOnly {
        match propagated.landlord() {
            Some(landlord)
                if propagated
                    .players()
                    .iter()
                    .any(|p| p.id == landlord && p.ai.is_some()) =>
            {
                landlord
            }
            _ => return None,
        }
    } else {
        first_ai_player(propagated)?
    };
    if actor == id {
        Some(Action::StartGame)
    } else {
        None
    }
}

fn choose_draw(
    p: &DrawPhase,
    id: PlayerID,
    weights: &AiWeights,
    rng: &mut impl Rng,
    stable_ms: u64,
) -> Option<Action> {
    let propagated = p.propagated();
    if !p.deck().is_empty() {
        if p.next_player().ok()? == id {
            return Some(Action::DrawCard);
        }
        return None;
    }

    let bids = p.bids();
    let autobid = p.autobid();
    let already_bid = bids.iter().any(|b| b.id == id);

    // Bid if we haven't yet and the model wants to.
    if !already_bid && autobid.is_none() {
        if let Ok(valid_bids) = Bid::valid_bids(
            id,
            bids,
            p.hands(),
            propagated.players(),
            propagated.landlord(),
            0,
            propagated.bid_policy,
            propagated.bid_reinforcement_policy,
            propagated.joker_bid_policy,
            p.num_decks(),
        ) {
            if !valid_bids.is_empty() {
                let strength = hand_strength(p.hands(), id, propagated.players());
                let wants_to_bid = strength >= weights.bid_threshold
                    || rng.gen::<f32>() < weights.bid_aggression * 0.25;
                let force = bids.is_empty()
                    && propagated.landlord().is_none()
                    && stable_ms >= FORCE_BID_STABLE_MS;
                if wants_to_bid || force {
                    return pick_bid(&valid_bids, weights, rng)
                        .map(|(card, count)| Action::Bid(card, count));
                }
            }
        }
    }

    // Advance to the exchange phase if we are the landlord-to-be. This is
    // slow-gated so that bidding (a fast action) happens first.
    if p.next_player().ok()? == id && stable_ms >= SLOW_ACTION_STABLE_MS {
        return Some(Action::PickUpKitty);
    }

    // If nobody bid at all and the landlord is set, reveal kitty cards to
    // force an automatic bid.
    if bids.is_empty()
        && autobid.is_none()
        && propagated.landlord() == Some(id)
        && stable_ms >= SLOW_ACTION_STABLE_MS
    {
        return Some(Action::RevealCard);
    }

    None
}

/// Estimates hand strength in `0.0..=1.0` from jokers, level cards and pairs.
fn hand_strength(hands: &Hands, id: PlayerID, players: &[Player]) -> f32 {
    let counts = match hands.counts(id) {
        Some(c) => c,
        None => return 0.0,
    };
    let level = players
        .iter()
        .find(|p| p.id == id)
        .map(|p| p.rank())
        .unwrap_or(Rank::Number(Number::Two));
    let mut total = 0usize;
    let mut strong = 0usize;
    for (card, count) in counts {
        total += count;
        let is_level = match level {
            Rank::Number(n) => card.number() == Some(n),
            Rank::NoTrump => false,
        };
        if card.is_joker() || is_level || *count >= 2 {
            strong += count;
        }
    }
    if total == 0 {
        0.0
    } else {
        strong as f32 / total as f32
    }
}

/// Picks a bid from the list of valid bids, scaled by bid aggression.
fn pick_bid(valid_bids: &[Bid], weights: &AiWeights, rng: &mut impl Rng) -> Option<(Card, usize)> {
    // Prefer the bid with the most cards; break ties towards non-joker cards
    // and then randomly.
    let max_count = valid_bids.iter().map(|b| b.count).max()?;
    let mut top: Vec<&Bid> = valid_bids.iter().filter(|b| b.count == max_count).collect();
    // Prefer bidding a suited level card over jokers (jokers make no-trump).
    let non_joker: Vec<&&Bid> = top.iter().filter(|b| !b.card.is_joker()).collect();
    if !non_joker.is_empty() {
        top = non_joker.into_iter().copied().collect();
    }
    let chosen = if top.len() == 1 {
        top[0]
    } else {
        top[rng.gen_range(0..top.len())]
    };
    // Scale the count by aggression, staying within the valid bids for the
    // chosen card.
    let desired =
        1 + ((max_count.saturating_sub(1)) as f32 * weights.bid_aggression).round() as usize;
    let mut best: Option<&Bid> = None;
    for b in valid_bids.iter().filter(|b| b.card == chosen.card) {
        let better = match best {
            None => true,
            Some(prev) => {
                (b.count as isize - desired as isize).abs()
                    < (prev.count as isize - desired as isize).abs()
            }
        };
        if better {
            best = Some(b);
        }
    }
    best.map(|b| (b.card, b.count))
}

fn choose_exchange(
    p: &ExchangePhase,
    id: PlayerID,
    rng: &mut impl Rng,
    stable_ms: u64,
) -> Option<Action> {
    if p.next_player().ok()? != id {
        return None;
    }

    if id == p.exchanger() && !p.finalized() {
        let kitty_len = p.kitty().len();
        let kitty_size = p.kitty_size();
        if kitty_len < kitty_size {
            // Bury the worst card in hand.
            let card = worst_card_to_bury(p.hands(), id, p.trump())?;
            return Some(Action::MoveCardToKitty(card));
        }
        if !p.kitty_taken() {
            return Some(Action::TakeKitty);
        }
        return Some(Action::PutDownKitty);
    }

    if id == p.landlord() && p.finalized() {
        if let GameMode::FindingFriends {
            num_friends,
            ref friends,
        } = p.game_mode()
        {
            if friends.len() != *num_friends {
                let selection = choose_friends(p, id, *num_friends, rng)?;
                return Some(Action::SetFriends(selection));
            }
        }
        if stable_ms >= SLOW_ACTION_STABLE_MS {
            return Some(Action::BeginPlay);
        }
    }

    None
}

/// Picks the least useful card to bury in the kitty: low, non-point, non-trump.
fn worst_card_to_bury(hands: &Hands, id: PlayerID, trump: Trump) -> Option<Card> {
    let counts = hands.counts(id)?;
    counts
        .keys()
        .filter(|c| **c != Card::Unknown)
        .min_by(|a, b| {
            bury_score(**a, trump)
                .partial_cmp(&bury_score(**b, trump))
                .unwrap_or(std::cmp::Ordering::Equal)
        })
        .copied()
}

fn bury_score(card: Card, trump: Trump) -> f32 {
    let mut score = card_value(card, trump);
    if card.points().is_some() {
        score += 10.0;
    }
    if trump.effective_suit(card) == EffectiveSuit::Trump {
        score += 5.0;
    }
    score
}

/// Chooses friend cards for Finding Friends: cards the landlord does not hold.
fn choose_friends(
    p: &ExchangePhase,
    id: PlayerID,
    num_friends: usize,
    rng: &mut impl Rng,
) -> Option<Vec<FriendSelection>> {
    let propagated = p.propagated();
    let trump = p.trump();
    let hand = p.hands().counts(id)?;
    let num_decks = propagated.num_decks();
    let policy = propagated.friend_selection_policy;

    let mut candidates: Vec<Card> = vec![];
    for card in FULL_DECK {
        if hand.contains_key(&card) {
            continue;
        }
        if policy != FriendSelectionPolicy::TrumpsIncluded {
            if card.is_joker() || card.number() == trump.number() {
                continue;
            }
            if trump.suit().is_some() && card.suit() == trump.suit() {
                continue;
            }
        }
        if policy == FriendSelectionPolicy::HighestCardNotAllowed {
            match card.number() {
                Some(Number::Ace) => continue,
                Some(Number::King) if trump.number() == Some(Number::Ace) => continue,
                _ => (),
            }
        }
        if policy == FriendSelectionPolicy::PointCardNotAllowed && card.points().is_some() {
            // Kings are allowed when the landlord is on Ace.
            if !(trump.number() == Some(Number::Ace) && card.number() == Some(Number::King)) {
                continue;
            }
        }
        candidates.push(card);
    }

    if candidates.len() < num_friends {
        return None;
    }

    // Shuffle and take the first num_friends candidates.
    for i in (1..candidates.len()).rev() {
        let j = rng.gen_range(0..=i);
        candidates.swap(i, j);
    }
    Some(
        candidates
            .into_iter()
            .take(num_friends)
            .map(|card| FriendSelection {
                card,
                initial_skip: if num_decks > 0 {
                    rng.gen_range(0..num_decks)
                } else {
                    0
                },
            })
            .collect(),
    )
}

fn choose_play(
    p: &PlayPhase,
    id: PlayerID,
    weights: &AiWeights,
    rng: &mut impl Rng,
    stable_ms: u64,
) -> Option<Action> {
    let propagated = p.propagated();

    if p.game_finished() {
        // Restart automatically only when every player is an AI.
        if all_players_are_ai(propagated)
            && stable_ms >= AUTO_START_STABLE_MS
            && first_ai_player(propagated) == Some(id)
        {
            return Some(Action::StartNewGame);
        }
        return None;
    }

    let trick = p.trick();
    match trick.next_player() {
        Some(next) => {
            if next != id {
                return None;
            }
            let cards = choose_cards(p, id, weights, rng)?;
            Some(Action::PlayCards(cards))
        }
        None => {
            // The trick is complete; any AI player can end it. Restrict to the
            // first AI in player order so exactly one bot acts per pass.
            if first_ai_player(propagated) == Some(id) {
                Some(Action::EndTrick)
            } else {
                None
            }
        }
    }
}

/// A candidate play: the cards plus derived features used for scoring.
#[derive(Debug, Clone)]
struct Candidate {
    cards: Vec<Card>,
    value: f32,
    points: usize,
    trump_cards: usize,
    units: usize,
}

fn make_candidate(cards: Vec<Card>, trump: Trump) -> Candidate {
    let value = if cards.is_empty() {
        0.0
    } else {
        cards.iter().map(|c| card_value(*c, trump)).sum::<f32>() / cards.len() as f32
    };
    let points = cards.iter().map(|c| c.points().unwrap_or(0)).sum();
    let trump_cards = cards
        .iter()
        .filter(|c| trump.effective_suit(**c) == EffectiveSuit::Trump)
        .count();
    Candidate {
        units: count_units(&cards, trump),
        cards,
        value,
        points,
        trump_cards,
    }
}

/// Approximate number of trick units in a play (1 for singles, 2+ for throws).
fn count_units(cards: &[Card], trump: Trump) -> usize {
    let mut counts: HashMap<Card, usize> = HashMap::new();
    for c in cards {
        *counts.entry(*c).or_default() += 1;
    }
    let mut units = 0usize;
    let mut sorted: Vec<Card> = counts.keys().copied().collect();
    sorted.sort_by(|a, b| trump.compare(*a, *b));
    let mut i = 0;
    while i < sorted.len() {
        let count = counts[&sorted[i]];
        if count >= 2 {
            // A pair (or longer tuple) counts as one unit; try to extend a
            // tractor over consecutive same-suit cards.
            let mut j = i;
            while j + 1 < sorted.len()
                && counts[&sorted[j + 1]] >= 2
                && trump.effective_suit(sorted[j]) == trump.effective_suit(sorted[j + 1])
                && adjacent_in_trump_order(sorted[j], sorted[j + 1])
            {
                j += 1;
            }
            units += 1;
            i = j + 1;
        } else {
            units += 1;
            i += 1;
        }
    }
    units
}

fn adjacent_in_trump_order(a: Card, b: Card) -> bool {
    match (a.number(), b.number()) {
        (Some(na), Some(nb)) => {
            // Adjacent numbers, ignoring trump-level rank subtleties; candidate
            // validation filters out anything illegal.
            let oa = number_ordinal(na);
            let ob = number_ordinal(nb);
            oa + 1 == ob
        }
        _ => false,
    }
}

fn number_ordinal(n: Number) -> usize {
    match n {
        Number::Two => 0,
        Number::Three => 1,
        Number::Four => 2,
        Number::Five => 3,
        Number::Six => 4,
        Number::Seven => 5,
        Number::Eight => 6,
        Number::Nine => 7,
        Number::Ten => 8,
        Number::Jack => 9,
        Number::Queen => 10,
        Number::King => 11,
        Number::Ace => 12,
    }
}

/// Rough normalized strength of a card in `0.0..=1.0` under the given trump.
fn card_value(card: Card, trump: Trump) -> f32 {
    match card {
        Card::Unknown => 0.0,
        Card::SmallJoker => 0.95,
        Card::BigJoker => 1.0,
        Card::Suited { suit, number } => {
            let n = number_ordinal(number) as f32 / 12.0;
            if trump.number() == Some(number) {
                // Level cards are high trumps; the trump-suit one is highest.
                0.8 + 0.15 * n
                    + if trump.suit() == Some(suit) {
                        0.05
                    } else {
                        0.0
                    }
            } else if trump.effective_suit(card) == EffectiveSuit::Trump {
                0.6 + 0.2 * n
            } else {
                0.5 * n
            }
        }
    }
}

fn choose_cards(
    p: &PlayPhase,
    id: PlayerID,
    weights: &AiWeights,
    rng: &mut impl Rng,
) -> Option<Vec<Card>> {
    let trick = p.trick();
    let trump = trick.trump();
    let counts = p.hands().counts(id)?;
    let mut hand: Vec<Card> = vec![];
    for (card, count) in counts {
        if *card == Card::Unknown {
            continue;
        }
        for _ in 0..*count {
            hand.push(*card);
        }
    }
    if hand.is_empty() {
        return None;
    }

    let format = trick.trick_format();
    let raw_candidates = match format {
        None => lead_candidates(&hand, trump, weights, rng),
        Some(tf) => follow_candidates(&hand, trump, tf),
    };

    let mut legal: Vec<Candidate> = vec![];
    for cards in raw_candidates {
        if cards.is_empty() || cards.len() > hand.len() {
            continue;
        }
        if p.can_play_cards(id, &cards).is_ok() {
            legal.push(make_candidate(cards, trump));
        }
    }

    if legal.is_empty() {
        // Emergency fallback: try every single card, then every pair, then
        // bounded combinations of the format size from the full hand. This
        // guarantees a legal play in almost all situations (e.g. weird draw
        // policies our candidate generator didn't anticipate).
        let mut distinct: Vec<Card> = hand.clone();
        distinct.sort_by(|a, b| trump.compare(*a, *b));
        distinct.dedup();
        for card in &distinct {
            if p.can_play_cards(id, &[*card]).is_ok() {
                legal.push(make_candidate(vec![*card], trump));
            }
        }
        if legal.is_empty() {
            for card in &distinct {
                if counts.get(card).copied().unwrap_or(0) >= 2
                    && p.can_play_cards(id, &[*card, *card]).is_ok()
                {
                    legal.push(make_candidate(vec![*card, *card], trump));
                }
            }
        }
        if legal.is_empty() {
            if let Some(tf) = format {
                let mut sorted_hand = hand.clone();
                sorted_hand.sort_by(|a, b| trump.compare(*a, *b));
                for combo in card_combos(&sorted_hand, tf.size(), 5000) {
                    if p.can_play_cards(id, &combo).is_ok() {
                        legal.push(make_candidate(combo, trump));
                        if legal.len() >= 50 {
                            break;
                        }
                    }
                }
            }
        }
    }

    if legal.is_empty() {
        return None;
    }

    if rng.gen::<f32>() < weights.randomness {
        return Some(legal[rng.gen_range(0..legal.len())].cards.clone());
    }

    legal
        .into_iter()
        .max_by(|a, b| {
            score_candidate(a, weights, format.is_some(), trick)
                .partial_cmp(&score_candidate(b, weights, format.is_some(), trick))
                .unwrap_or(std::cmp::Ordering::Equal)
        })
        .map(|c| c.cards)
}

fn score_candidate(cand: &Candidate, weights: &AiWeights, following: bool, trick: &Trick) -> f32 {
    let mut score = 0.0f32;
    if !following {
        // Leading: prefer low, non-point cards; reward grouped units and
        // (per the model) throws. Trump is spent reluctantly unless the model
        // is trump-eager.
        score -= cand.value;
        score -= weights.point_avoidance * cand.points as f32 * 0.2;
        score += weights.pair_preference * (cand.cards.len() - cand.units) as f32 * 0.15;
        score += weights.throw_eagerness * cand.units.saturating_sub(1) as f32 * 0.3;
        score -= (1.0 - weights.trump_eagerness) * cand.trump_cards as f32 * 0.1;
    } else {
        let cards_left_after = trick.player_queue().count().saturating_sub(1);
        let last_to_play = cards_left_after == 0;
        let trick_points: usize = trick
            .played_cards()
            .iter()
            .flat_map(|pc| pc.cards.iter())
            .map(|c| c.points().unwrap_or(0))
            .sum();
        if last_to_play && trick_points > 0 {
            // Both teams want to win tricks containing points: the attacking
            // team captures them, the landlord team denies them.
            score += cand.value * (1.0 + 2.0 * weights.point_greed);
            score += weights.point_greed * cand.points as f32 * 0.1;
        } else {
            // Otherwise play as low as possible and avoid shedding points.
            score -= cand.value;
            score -= weights.point_avoidance * cand.points as f32 * 0.2;
        }
        // Prefer not to burn trump when following a plain suit.
        let led_suit = trick
            .trick_format()
            .map(|tf| tf.suit())
            .unwrap_or(EffectiveSuit::Unknown);
        if led_suit != EffectiveSuit::Trump {
            score -= (1.0 - weights.trump_eagerness) * cand.trump_cards as f32 * 0.15;
        }
    }
    score
}

/// Generates bounded lead candidates: single units (singles, tuples, tractors)
/// plus full-suit dumps as throw attempts.
fn lead_candidates(
    hand: &[Card],
    trump: Trump,
    weights: &AiWeights,
    rng: &mut impl Rng,
) -> Vec<Vec<Card>> {
    let mut out: Vec<Vec<Card>> = vec![];
    let mut counts: HashMap<Card, usize> = HashMap::new();
    for c in hand {
        *counts.entry(*c).or_default() += 1;
    }
    let mut distinct: Vec<Card> = counts.keys().copied().collect();
    distinct.sort_by(|a, b| trump.compare(*a, *b));

    // Singles and repeated tuples.
    for card in &distinct {
        let count = counts[card];
        out.push(vec![*card]);
        for n in 2..=count.min(4) {
            out.push(vec![*card; n]);
        }
    }

    // Tractors: consecutive same-effective-suit cards each with count >= 2.
    let mut i = 0;
    while i < distinct.len() {
        if counts[&distinct[i]] < 2 {
            i += 1;
            continue;
        }
        let mut j = i;
        while j + 1 < distinct.len()
            && counts[&distinct[j + 1]] >= 2
            && trump.effective_suit(distinct[j]) == trump.effective_suit(distinct[j + 1])
            && adjacent_in_trump_order(distinct[j], distinct[j + 1])
        {
            j += 1;
        }
        let run_len = j - i + 1;
        if run_len >= 2 {
            for start in i..=j {
                for end in (start + 1)..=j.min(start + 3) {
                    let mut tractor = vec![];
                    for card in &distinct[start..=end] {
                        tractor.push(*card);
                        tractor.push(*card);
                    }
                    out.push(tractor);
                }
            }
        }
        i = j + 1;
    }

    // Full-suit dumps as throw attempts, gated by throw eagerness.
    if weights.throw_eagerness > 0.0 && rng.gen::<f32>() < weights.throw_eagerness {
        let mut by_suit: HashMap<EffectiveSuit, Vec<Card>> = HashMap::new();
        for c in hand {
            by_suit
                .entry(trump.effective_suit(*c))
                .or_default()
                .push(*c);
        }
        for (_, cards) in by_suit {
            if cards.len() > 1 {
                out.push(cards);
            }
        }
    }

    out
}

/// Generates bounded follow candidates: combinations of hand units whose total
/// size matches the trick format size.
fn follow_candidates(hand: &[Card], trump: Trump, tf: &TrickFormat) -> Vec<Vec<Card>> {
    let target = tf.size();
    if target == 0 {
        return vec![];
    }
    let required_suit = tf.suit();

    let mut in_suit: Vec<Card> = vec![];
    let mut off_suit: Vec<Card> = vec![];
    for c in hand {
        if trump.effective_suit(*c) == required_suit {
            in_suit.push(*c);
        } else {
            off_suit.push(*c);
        }
    }
    in_suit.sort_by(|a, b| trump.compare(*a, *b));
    off_suit.sort_by(|a, b| trump.compare(*a, *b));

    if in_suit.len() < target {
        // We cannot fill the led suit: legal plays must include ALL of our
        // in-suit cards plus off-suit filler cards to reach the format size.
        let needed = target - in_suit.len();
        let mut out: Vec<Vec<Card>> = vec![];
        for filler in card_combos(&off_suit, needed, 500) {
            let mut play = in_suit.clone();
            play.extend(filler);
            out.push(play);
        }
        return out;
    }

    let pool = in_suit;
    let mut pool_counts: HashMap<Card, usize> = HashMap::new();
    for c in &pool {
        *pool_counts.entry(*c).or_default() += 1;
    }
    let mut distinct: Vec<Card> = pool_counts.keys().copied().collect();
    distinct.sort_by(|a, b| trump.compare(*a, *b));

    // Build units from the pool.
    let mut units: Vec<Vec<Card>> = vec![];
    for card in &distinct {
        let count = pool_counts[card];
        units.push(vec![*card]);
        for n in 2..=count.min(target) {
            units.push(vec![*card; n]);
        }
    }
    // Tractors within the pool.
    let mut i = 0;
    while i < distinct.len() {
        if pool_counts[&distinct[i]] < 2 {
            i += 1;
            continue;
        }
        let mut j = i;
        while j + 1 < distinct.len()
            && pool_counts[&distinct[j + 1]] >= 2
            && trump.effective_suit(distinct[j]) == trump.effective_suit(distinct[j + 1])
            && adjacent_in_trump_order(distinct[j], distinct[j + 1])
        {
            j += 1;
        }
        if j > i {
            for start in i..=j {
                for end in (start + 1)..=j.min(start + 2) {
                    let mut tractor = vec![];
                    for card in &distinct[start..=end] {
                        tractor.push(*card);
                        tractor.push(*card);
                    }
                    if tractor.len() <= target {
                        units.push(tractor);
                    }
                }
            }
        }
        i = j + 1;
    }

    // Enumerate combinations of units summing to the target size, preferring
    // lower cards, capped to keep the search bounded.
    const MAX_CANDIDATES: usize = 400;
    let mut out: Vec<Vec<Card>> = vec![];
    units.sort_by(|a, b| {
        a.len()
            .cmp(&b.len())
            .then_with(|| trump.compare(a[0], b[0]))
    });
    let mut current: Vec<Card> = vec![];
    enumerate_combos(&units, 0, target, &mut current, &mut out, MAX_CANDIDATES);
    out
}

fn enumerate_combos(
    units: &[Vec<Card>],
    start: usize,
    remaining: usize,
    current: &mut Vec<Card>,
    out: &mut Vec<Vec<Card>>,
    cap: usize,
) {
    if out.len() >= cap {
        return;
    }
    if remaining == 0 {
        out.push(current.clone());
        return;
    }
    for idx in start..units.len() {
        let unit = &units[idx];
        if unit.len() > remaining {
            continue;
        }
        // Skip duplicate units (same cards) to avoid redundant candidates.
        if idx > start && units[idx - 1] == *unit {
            continue;
        }
        current.extend(unit.iter().copied());
        enumerate_combos(units, idx + 1, remaining - unit.len(), current, out, cap);
        current.truncate(current.len() - unit.len());
        if out.len() >= cap {
            return;
        }
    }
}

/// Enumerates bounded combinations of exactly `k` cards from `cards` (which
/// may contain duplicates), preferring lower cards first.
fn card_combos(cards: &[Card], k: usize, cap: usize) -> Vec<Vec<Card>> {
    fn rec(
        cards: &[Card],
        k: usize,
        start: usize,
        current: &mut Vec<Card>,
        out: &mut Vec<Vec<Card>>,
        seen: &mut std::collections::HashSet<Vec<Card>>,
        cap: usize,
    ) {
        if out.len() >= cap {
            return;
        }
        if k == 0 {
            if seen.insert(current.clone()) {
                out.push(current.clone());
            }
            return;
        }
        for i in start..cards.len() {
            if cards.len() - i < k {
                break;
            }
            current.push(cards[i]);
            rec(cards, k - 1, i + 1, current, out, seen, cap);
            current.pop();
            if out.len() >= cap {
                return;
            }
        }
    }
    let mut out = vec![];
    let mut seen = std::collections::HashSet::new();
    let mut current = vec![];
    rec(cards, k, 0, &mut current, &mut out, &mut seen, cap);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand::SeedableRng;

    fn test_rng() -> rand::rngs::StdRng {
        rand::rngs::StdRng::seed_from_u64(42)
    }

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

    #[test]
    fn test_card_value_ordering() {
        use shengji_mechanics::types::cards::*;
        let trump = Trump::Standard {
            suit: shengji_mechanics::types::Suit::Hearts,
            number: Number::Two,
        };
        assert!(card_value(H_2, trump) > card_value(S_2, trump));
        assert!(card_value(S_2, trump) > card_value(S_3, trump));
        assert!(card_value(Card::BigJoker, trump) > card_value(H_2, trump));
        assert!(card_value(S_A, trump) > card_value(S_K, trump));
    }

    #[test]
    fn test_count_units() {
        use shengji_mechanics::types::cards::*;
        let trump = Trump::NoTrump { number: None };
        assert_eq!(count_units(&[S_2], trump), 1);
        assert_eq!(count_units(&[S_2, S_2], trump), 1);
        assert_eq!(count_units(&[S_2, S_3], trump), 2);
        assert_eq!(count_units(&[S_2, S_2, S_3, S_3], trump), 1);
        assert_eq!(count_units(&[S_2, S_2, S_4, S_4], trump), 2);
    }

    #[test]
    fn test_lead_candidates_bounded() {
        use shengji_mechanics::types::cards::*;
        let trump = Trump::NoTrump { number: None };
        let hand = vec![
            S_2,
            S_2,
            S_3,
            S_3,
            S_4,
            S_4,
            H_5,
            H_5,
            D_7,
            C_9,
            C_9,
            Card::BigJoker,
        ];
        let mut rng = test_rng();
        let weights = AiWeights::default();
        let candidates = lead_candidates(&hand, trump, &weights, &mut rng);
        assert!(!candidates.is_empty());
        assert!(candidates.len() < 200);
        // All candidates must be sub-multisets of the hand.
        for cand in &candidates {
            let mut hand_counts = Card::count(hand.iter().copied());
            for c in cand {
                let entry = hand_counts.get_mut(c).unwrap();
                *entry -= 1;
            }
        }
    }

    #[test]
    fn test_choose_action_initialize_waits_for_humans() {
        let state =
            GameState::Initialize(crate::game_state::initialize_phase::InitializePhase::new());
        let mut rng = test_rng();
        let weights = AiWeights::default();
        assert!(choose_action(&state, PlayerID(0), &weights, &mut rng, 100000).is_none());
    }

    #[test]
    fn test_follow_candidates_insufficient_suit() {
        // Regression test: following a pair when holding only one card of the
        // led suit must produce "all in-suit cards + off-suit fillers".
        use shengji_mechanics::types::cards::*;
        let trump = Trump::Standard {
            suit: shengji_mechanics::types::Suit::Spades,
            number: Number::Two,
        };
        // Led format: a pair of trump cards.
        let tf = TrickFormat::from_cards(
            trump,
            shengji_mechanics::trick::TractorRequirements::default(),
            &[S_2, S_2],
            None,
            shengji_mechanics::trick::CompoundFormats::default(),
        )
        .unwrap();
        // Hand: one trump (S_3, a spade) plus off-suit cards.
        let hand = vec![S_3, H_5, D_7, C_9];
        let candidates = follow_candidates(&hand, trump, &tf);
        assert!(!candidates.is_empty());
        for cand in &candidates {
            assert_eq!(cand.len(), 2);
            // Every candidate must include the only in-suit card.
            assert!(cand.contains(&S_3));
        }
    }

    #[test]
    fn test_follow_candidates_void_in_suit() {
        use shengji_mechanics::types::cards::*;
        let trump = Trump::Standard {
            suit: shengji_mechanics::types::Suit::Spades,
            number: Number::Two,
        };
        let tf = TrickFormat::from_cards(
            trump,
            shengji_mechanics::trick::TractorRequirements::default(),
            &[H_5, H_5],
            None,
            shengji_mechanics::trick::CompoundFormats::default(),
        )
        .unwrap();
        // Hand has no hearts at all.
        let hand = vec![S_3, D_7, C_9, C_9];
        let candidates = follow_candidates(&hand, trump, &tf);
        assert!(!candidates.is_empty());
        for cand in &candidates {
            assert_eq!(cand.len(), 2);
        }
    }
}
