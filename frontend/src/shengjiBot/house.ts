/**
 * House rules: the options of https://github.com/rbtying/shengji that change a
 * round — a TypeScript port of shengji_bot/house.py (format 5). Unlike the
 * engine's House row (which stores every field relative to its default), this
 * model holds ABSOLUTE values, exactly like house.py's HouseRules dataclass.
 *
 * Also maps the game server's propagated settings object (core/src/settings.rs
 * PropagatedState) onto HouseRules, per docs/format5/moves-house.md section B2.
 * Every enum string below was verified against frontend/src/gen-types.d.ts,
 * core/src/settings.rs and mechanics/src/{bidding,trick,scoring,deck}.rs.
 */

import type {
  BackToTwoSetting,
  BidPolicy,
  BidReinforcementPolicy,
  BonusLevelPolicy,
  BombPolicy,
  FirstLandlordSelectionPolicy,
  FriendSelectionPolicy,
  GameModeSettings,
  JokerBidPolicy,
  KittyBidPolicy,
  KittyPenalty,
  KittyTheftPolicy,
  MultipleJoinPolicy,
  ThrowEvaluationPolicy,
  ThrowPenalty,
  TrickDrawPolicy,
} from "../gen-types";

// ------------------------------------------------------------------- choices

/**
 * Choice order = the engine's numbering (house.py CHOICES); the first entry is
 * the default. The index of a value in its tuple is the engine row value.
 */
export const CHOICES = {
  bidding: ["joker", "suit", "longer"],
  joker_bids: ["two", "all", "all-but-one", "never"],
  reinforce: ["same", "overturn", "match"],
  kitty_bid: ["first", "rank"],
  friend_cards: ["plain", "any", "not-highest", "no-points"],
  protect: ["none", "longer", "tractors", "both", "all"],
  throw_win: ["all", "highest", "longest"],
  bombs: ["never", "any", "follow"],
} as const;

export type Bidding = (typeof CHOICES.bidding)[number];
export type JokerBids = (typeof CHOICES.joker_bids)[number];
export type Reinforce = (typeof CHOICES.reinforce)[number];
export type KittyBid = (typeof CHOICES.kitty_bid)[number];
export type FriendCards = (typeof CHOICES.friend_cards)[number];
export type Protect = (typeof CHOICES.protect)[number];
export type ThrowWin = (typeof CHOICES.throw_win)[number];
export type Bombs = (typeof CHOICES.bombs)[number];

// ----------------------------------------------------------------- house rules

/**
 * Absolute house-rule values, mirroring shengji_bot/house.py HouseRules
 * field-for-field (minus the between-round MATCH_ONLY fields advance and
 * last_rank, which the single-round engine never reads).
 */
export interface HouseRules {
  friends: number; // how many to name when finding friends; 0: half the players, less one
  kitty: number | null; // its size; null: the usual size
  power: boolean; // kitty points times 2^n rather than 2n for an n-card last trick unit
  throw_penalty: boolean; // ten points for a failed throw
  bonus: boolean; // an extra level for defending with fewer friends than named
  uncapped: boolean; // neither side is limited to three levels
  single_join: boolean; // a friend card played by a member of the team does not count
  first_bidder: boolean; // in the opening round the first bidder leads, not the highest
  bidding: Bidding;
  joker_bids: JokerBids;
  reinforce: Reinforce;
  kitty_bid: KittyBid;
  friend_cards: FriendCards;
  protect: Protect;
  throw_win: ThrowWin;
  tractor_width: number; // copies of each card a tractor needs
  tractor_length: number; // and how many cards in a row
  bombs: Bombs;
  rainbow: number; // fewest cards of one rank, over four suits, that may be led; 0: never
  jacks: boolean; // at rank jack, losing the last trick to one jack: defenders go to two
  steal: boolean; // after the kitty is buried, a higher bid may take it and change trump
  step: number; // points per level and deck
  step_extra: number; // added to the points per level, whatever the number of decks
  turnover: number; // levels' worth of points that win the attackers the deal
  deadzone: number; // further ones before they gain a level
  even_steps: boolean; // no special level for keeping the attackers to zero
  lowest: number[]; // the lowest rank in each deck; the others start from two
  no_small: number; // decks without a small joker
  no_big: number; // decks without a big joker
}

/** house.py's PAGE: the defaults of https://robertying.com/shengji/rules.html. */
export function defaultHouseRules(): HouseRules {
  return {
    friends: 0,
    kitty: null,
    power: false,
    throw_penalty: false,
    bonus: false,
    uncapped: false,
    single_join: false,
    first_bidder: false,
    bidding: "joker",
    joker_bids: "two",
    reinforce: "same",
    kitty_bid: "first",
    friend_cards: "plain",
    protect: "none",
    throw_win: "all",
    tractor_width: 2,
    tractor_length: 2,
    bombs: "never",
    rainbow: 0,
    jacks: false,
    steal: false,
    step: 20,
    step_extra: 0,
    turnover: 2,
    deadzone: 1,
    even_steps: false,
    lowest: [],
    no_small: 0,
    no_big: 0,
  };
}

/** house.py's PAGE constant (frozen; use defaultHouseRules() for a mutable copy). */
export const PAGE: HouseRules = Object.freeze({
  ...defaultHouseRules(),
  lowest: Object.freeze([]) as unknown as number[],
});

// --------------------------------------------------------------------- policy

/**
 * Trick rules that rules.ts's Trump takes — rules.pxd's Policy struct; zeros
 * are the usual ones. width/length are relative to two pairs.
 */
export interface Policy {
  protect: number;
  throw_win: number;
  width: number; // tractor_width - 2
  length: number; // tractor_length - 2
  bombs: number;
  rainbow: number;
}

export function defaultPolicy(): Policy {
  return { protect: 0, throw_win: 0, width: 0, length: 0, bombs: 0, rainbow: 0 };
}

/** house.py's trick_rules(): the Policy part of a HouseRules. */
export function policyFromHouse(house: HouseRules): Policy {
  return {
    protect: CHOICES.protect.indexOf(house.protect),
    throw_win: CHOICES.throw_win.indexOf(house.throw_win),
    width: house.tractor_width - 2,
    length: house.tractor_length - 2,
    bombs: CHOICES.bombs.indexOf(house.bombs),
    rainbow: house.rainbow,
  };
}

// ---------------------------------------------------------------------- scale

/** How points turn into levels (game.pxd's Scale), derived from absolute values. */
export interface Scale {
  step: number; // points per level
  need: number; // points that win the attackers the deal
  free: number; // and those from which they gain levels
  even: number; // 1: no special level for keeping the attackers to zero
}

/**
 * game.pyx's _make_deck scale, rewritten in absolute house values (the engine
 * stores step/turnover/deadzone relative to their defaults, which cancels out):
 * step = decks*step + step_extra, need = step*turnover, free = need+step*deadzone.
 * Defaults at 2 decks: step 40, need 80, free 120.
 */
export function computeScale(house: HouseRules, decks: number): Scale {
  const step = decks * house.step + house.step_extra;
  const need = step * house.turnover;
  const free = need + step * house.deadzone;
  return { step, need, free, even: house.even_steps ? 1 : 0 };
}

/** game.pyx's friends(): how many friends are named when the house does not say. */
export function friends(n: number): number {
  return Math.floor(n / 2) - 1;
}

// ------------------------------------------------------- server settings mapping

/** One entry of the server's special_decks (mechanics/src/deck.rs Deck). */
export interface SpecialDeck {
  exclude_small_joker?: boolean;
  exclude_big_joker?: boolean;
  min?: string; // a Number: "2".."10", "J", "Q", "K", "A"
}

/** The server's game_scoring_parameters (mechanics/src/scoring.rs). */
export interface ScoringParameters {
  step_size_per_deck?: number;
  step_adjustments?: Record<string, number>;
  num_steps_to_non_landlord_turnover?: number;
  deadzone_size?: number;
  truncate_zero_crossing_window?: boolean;
  bonus_level_policy?: BonusLevelPolicy;
}

/**
 * The subset of the server's PropagatedState (core/src/settings.rs) that maps
 * onto house rules. Every field is optional: an absent field takes the
 * server's own default. PropagatedState from gen-types.d.ts is assignable to
 * this interface.
 */
export interface HouseSettings {
  game_mode?: GameModeSettings;
  num_decks?: number | null;
  players?: unknown[]; // only the length is read, for the default deck count
  kitty_size?: number | null;
  special_decks?: SpecialDeck[];
  bid_policy?: BidPolicy;
  joker_bid_policy?: JokerBidPolicy;
  bid_reinforcement_policy?: BidReinforcementPolicy;
  kitty_bid_policy?: KittyBidPolicy;
  friend_selection_policy?: FriendSelectionPolicy;
  trick_draw_policy?: TrickDrawPolicy;
  throw_evaluation_policy?: ThrowEvaluationPolicy;
  tractor_requirements?: { min_count?: number; min_length?: number };
  bomb_policy?: BombPolicy;
  compound_formats?: { rainbows?: number | null };
  jack_variation?: BackToTwoSetting;
  kitty_theft_policy?: KittyTheftPolicy;
  kitty_penalty?: KittyPenalty;
  throw_penalty?: ThrowPenalty;
  multiple_join_policy?: MultipleJoinPolicy;
  first_landlord_selection_policy?: FirstLandlordSelectionPolicy;
  game_scoring_parameters?: ScoringParameters;
}

/** Whether the settings' game mode is FindingFriends (vs Tractor). */
export function findingFriends(settings: HouseSettings): boolean {
  const mode = settings.game_mode;
  return typeof mode === "object" && mode !== null && "FindingFriends" in mode;
}

// Server enum string -> house choice, per moves-house.md section B2 (verified
// against tests/test_site.py's ACTIONS in the Shengji-Bot clone).
const BIDDING: Record<string, Bidding> = {
  JokerOrGreaterLength: "joker",
  JokerOrHigherSuit: "suit",
  GreaterLength: "longer",
};
const JOKER_BIDS: Record<string, JokerBids> = {
  BothTwoOrMore: "two",
  BothNumDecks: "all",
  LJNumDecksHJNumDecksLessOne: "all-but-one",
  Disabled: "never",
};
const REINFORCE: Record<string, Reinforce> = {
  ReinforceWhileWinning: "same",
  OverturnOrReinforceWhileWinning: "overturn",
  ReinforceWhileEquivalent: "match",
};
const KITTY_BID: Record<string, KittyBid> = {
  FirstCard: "first",
  FirstCardOfLevelOrHighest: "rank",
};
const FRIEND_CARDS: Record<string, FriendCards> = {
  Unrestricted: "plain",
  TrumpsIncluded: "any",
  HighestCardNotAllowed: "not-highest",
  PointCardNotAllowed: "no-points",
};
const PROTECT: Record<string, Protect> = {
  NoProtections: "none",
  LongerTuplesProtected: "longer",
  OnlyDrawTractorOnTractor: "tractors",
  LongerTuplesProtectedAndOnlyDrawTractorOnTractor: "both",
  NoFormatBasedDraw: "all",
};
const THROW_WIN: Record<string, ThrowWin> = {
  All: "all",
  Highest: "highest",
  TrickUnitLength: "longest",
};
const BOMBS: Record<string, Bombs> = {
  NoBombs: "never",
  AllowBombs: "any",
  AllowBombsSuitFollowing: "follow",
};

const RANK_STRINGS = [
  "2",
  "3",
  "4",
  "5",
  "6",
  "7",
  "8",
  "9",
  "10",
  "J",
  "Q",
  "K",
  "A",
];

/** A server Number string ("2".."A") as a rank 0..12; absent/unknown -> 0. */
function rankFromNumberString(s: string | undefined): number {
  if (s === undefined) return 0;
  const i = RANK_STRINGS.indexOf(s);
  return i < 0 ? 0 : i;
}

function mapEnum<T extends string>(
  table: Record<string, T>,
  value: string | undefined,
  fallback: T,
): T {
  if (value === undefined) return fallback;
  return table[value] ?? fallback;
}

/**
 * Maps the game server's propagated settings object to HouseRules, exactly per
 * docs/format5/moves-house.md section B2. Absent fields take the server's
 * defaults, which coincide with PAGE except that bonus_level_policy defaults
 * to BonusLevelForSmallerLandlordTeam (bonus=true) and the server never caps
 * level deltas (uncapped is always true).
 *
 * `decks` is only needed to look up step_adjustments, which the server keys by
 * deck count; when omitted it is derived from num_decks, then from the player
 * count (the server's own default: players/2), and step_extra is 0 if neither
 * is known.
 */
export function houseFromSettings(
  settings: HouseSettings,
  decks?: number,
): HouseRules {
  const house = defaultHouseRules();
  house.bonus = true; // server default: BonusLevelForSmallerLandlordTeam
  house.uncapped = true; // the server never caps level deltas

  if (findingFriends(settings)) {
    const mode = settings.game_mode as {
      FindingFriends: { num_friends?: number | null };
    };
    // num_friends null: the server default, which the engine models as
    // friends(n) = n//2 - 1, i.e. house.friends = 0.
    house.friends = mode.FindingFriends.num_friends ?? 0;
  }

  if (settings.kitty_size !== undefined && settings.kitty_size !== null) {
    house.kitty = settings.kitty_size;
  }

  let noSmall = 0;
  let noBig = 0;
  const lowest: number[] = [];
  for (const deck of settings.special_decks ?? []) {
    if (deck.exclude_small_joker) noSmall += 1;
    if (deck.exclude_big_joker) noBig += 1;
    const low = rankFromNumberString(deck.min);
    if (low > 0) lowest.push(low);
  }
  // house.py normalizes lowest: zeros dropped, sorted ascending.
  lowest.sort((a, b) => a - b);
  house.no_small = noSmall;
  house.no_big = noBig;
  house.lowest = lowest;

  house.bidding = mapEnum(BIDDING, settings.bid_policy, "joker");
  house.joker_bids = mapEnum(JOKER_BIDS, settings.joker_bid_policy, "two");
  house.reinforce = mapEnum(
    REINFORCE,
    settings.bid_reinforcement_policy,
    "same",
  );
  house.kitty_bid = mapEnum(KITTY_BID, settings.kitty_bid_policy, "first");
  house.friend_cards = mapEnum(
    FRIEND_CARDS,
    settings.friend_selection_policy,
    "plain",
  );
  house.protect = mapEnum(PROTECT, settings.trick_draw_policy, "none");
  house.throw_win = mapEnum(
    THROW_WIN,
    settings.throw_evaluation_policy,
    "all",
  );
  house.bombs = mapEnum(BOMBS, settings.bomb_policy, "never");

  house.tractor_width = settings.tractor_requirements?.min_count ?? 2;
  house.tractor_length = settings.tractor_requirements?.min_length ?? 2;
  house.rainbow = settings.compound_formats?.rainbows ?? 0;

  house.jacks = (settings.jack_variation ?? "Disabled") === "SingleJack";
  house.steal =
    (settings.kitty_theft_policy ?? "NoKittyTheft") === "AllowKittyTheft";
  house.power = (settings.kitty_penalty ?? "Times") === "Power";
  house.throw_penalty =
    (settings.throw_penalty ?? "None") === "TenPointsPerAttempt";
  house.single_join =
    (settings.multiple_join_policy ?? "Unrestricted") === "NoDoubleJoin";
  house.first_bidder =
    (settings.first_landlord_selection_policy ?? "ByWinningBid") ===
    "ByFirstBid";

  const scoring = settings.game_scoring_parameters;
  house.step = scoring?.step_size_per_deck ?? 20;
  const deckCount =
    decks ??
    settings.num_decks ??
    (settings.players ? Math.floor(settings.players.length / 2) : undefined);
  house.step_extra =
    deckCount === undefined
      ? 0
      : (scoring?.step_adjustments?.[String(deckCount)] ?? 0);
  house.turnover = scoring?.num_steps_to_non_landlord_turnover ?? 2;
  house.deadzone = scoring?.deadzone_size ?? 1;
  // Inverted: the server truncates the zero-crossing window by default.
  house.even_steps = !(scoring?.truncate_zero_crossing_window ?? true);
  house.bonus =
    (scoring?.bonus_level_policy ?? "BonusLevelForSmallerLandlordTeam") ===
    "BonusLevelForSmallerLandlordTeam";

  return house;
}
